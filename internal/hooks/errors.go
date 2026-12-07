package hooks

import (
	"crypto/sha256"
	"encoding/hex"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/security"
)

const (
	errWritesPerMinute        = 60
	errNewSignaturesPerMinute = 20
	errCountMax               = 1_000_000_000
	pbDateLayout              = "2006-01-02 15:04:05.000Z"
)

// overlayError is POST /api/c11n/errors: the overlay's error beacon. The
// overlay calls it through the proxy at /__c11n/pb/api/c11n/errors, so the
// proxy has already turned the httpOnly session cookie into Authorization.
//
// Why a route and not the collection's createRule:
//   - same-origin JSON is required (a cross-site form cannot send it);
//   - the caller must be an enabled `users` account, and the row's `user` is the
//     server's answer, never the body's;
//   - identical message+stack+context reports collapse into one row per user
//     (unique signature), with an atomic count increment;
//   - at most 20 NEW signatures per user per minute, and at most 60 writes
//     (inserts AND dedupe updates) per user per minute. Dedupe updates count on
//     purpose: a loop on one error would otherwise rewrite the same row forever
//     while the row count stays at 1.
//
// The dedupe is a find-then-insert with a unique-index backstop, not a
// transaction: the insert either wins or fails, and the loser retries as an
// atomic UPDATE. Two tabs cannot create two rows and no increment is lost.
//
// Field sizes are capped here as well as on the collection (a hostile page can
// post anything): truncation, never rejection, because a beacon that fails
// because its stack was long is useless. The client never throws on a failed
// report, so this route may answer 400/401/403/429 freely.
func (h *Hooks) overlayError(e *core.RequestEvent) error {
	e.Response.Header().Set("Cache-Control", noStore)

	if r := h.sameOriginJSON(e, "this route requires application/json", "cross-origin request refused"); r != nil {
		return msg(e, r.status, r.message)
	}
	superuser, caller := callerOf(e)
	if !superuser && caller == nil {
		return msg(e, http.StatusUnauthorized, "sign in to report an error")
	}
	if caller != nil && caller.GetBool("disabled") {
		return msg(e, http.StatusForbidden, "this account is disabled")
	}

	body := requestBody(e)
	text := func(key string, max int) string {
		v := str(body[key])
		if runes := []rune(v); len(runes) > max {
			return string(runes[:max])
		}
		return v
	}
	message := strings.TrimSpace(text("message", 1024))
	if message == "" {
		return msg(e, http.StatusBadRequest, "message is required")
	}
	stack := text("stack", 4096)
	url := text("url", 1024)
	ua := text("ua", 512)
	version := text("version", 64)
	// The overlay call site that reported the error ("api.request", "vue:render").
	// Part of the signature: the same message from two overlay paths is two
	// findings, not one.
	context := text("context", 64)

	// Client-side batching sends one report with a count; a hostile body cannot
	// claim more than 1000 events in one request.
	count := 1
	if f, ok := body["count"].(float64); ok && !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 1 {
		count = int(math.Min(math.Floor(f), 1000))
	}

	now := time.Now().UTC()
	nowText := now.Format(pbDateLayout)
	userID := ""
	if caller != nil {
		userID = caller.Id
	} else {
		userID = str(body["user"])
	}
	bucketUser := userID
	if bucketUser == "" {
		bucketUser = "-"
	}

	// Write budget: one atomic upsert, so concurrent requests cannot lose a
	// count. The check is AFTER the increment on purpose: rejected attempts are
	// writes too.
	var writes int
	err := e.App.DB().
		NewQuery("INSERT INTO overlay_error_writes (id, user, minute, writes) VALUES ({:id}, {:user}, {:minute}, 1) " +
			"ON CONFLICT(user, minute) DO UPDATE SET writes = writes + 1 RETURNING writes").
		Bind(dbx.Params{
			"id":     security.RandomStringWithAlphabet(15, idAlphabet),
			"user":   bucketUser,
			"minute": now.Format("2006-01-02T15:04"),
		}).
		Row(&writes)
	if err != nil {
		e.App.Logger().Error("overlay error write counter failed", "error", err.Error())
		return msg(e, http.StatusInternalServerError, "error reporting is unavailable")
	}
	if writes == 1 {
		// A fresh bucket: prune buckets older than 10 minutes. There is no timer,
		// and once per user-minute keeps it to one cheap statement.
		cut := now.Add(-10 * time.Minute).Format("2006-01-02T15:04")
		_, _ = e.App.DB().NewQuery("DELETE FROM overlay_error_writes WHERE minute < {:cut}").
			Bind(dbx.Params{"cut": cut}).Execute()
	}
	if writes > errWritesPerMinute {
		return msg(e, http.StatusTooManyRequests, "error report write limit reached; try again later")
	}

	// The identity of the error: sha256(message \n stack \n context).
	sum := sha256.Sum256([]byte(message + "\n" + stack + "\n" + context))
	signature := hex.EncodeToString(sum[:])

	findBySignature := func() *core.Record {
		var rec *core.Record
		var ferr error
		if userID == "" {
			rec, ferr = e.App.FindFirstRecordByFilter("overlay_errors",
				"signature = {:signature} && user = ''", dbx.Params{"signature": signature})
		} else {
			rec, ferr = e.App.FindFirstRecordByFilter("overlay_errors",
				"user = {:user} && signature = {:signature}", dbx.Params{"user": userID, "signature": signature})
		}
		if ferr != nil {
			return nil
		}
		return rec
	}

	// Atomic, clamped increment. Built by hand so an absent optional field is
	// simply not overwritten.
	bump := func(existing *core.Record) error {
		set := "count = MIN(count + {:add}, {:max}), lastSeen = {:now}"
		params := dbx.Params{"add": count, "max": errCountMax, "now": nowText, "id": existing.Id}
		for _, f := range []struct{ col, val string }{{"url", url}, {"ua", ua}, {"version", version}} {
			if f.val != "" {
				set += ", " + f.col + " = {:" + f.col + "}"
				params[f.col] = f.val
			}
		}
		var total int
		if err := e.App.DB().
			NewQuery("UPDATE overlay_errors SET " + set + " WHERE id = {:id} RETURNING count").
			Bind(params).Row(&total); err != nil {
			return err
		}
		return e.JSON(http.StatusOK, map[string]any{"id": existing.Id, "count": total, "deduped": true})
	}

	if existing := findBySignature(); existing != nil {
		return bump(existing)
	}

	// Rate limit: 20 new signatures per user per minute.
	if userID != "" {
		var n int
		if err := e.App.DB().
			NewQuery("SELECT COUNT(*) FROM overlay_errors WHERE user = {:user} AND created >= {:cut}").
			Bind(dbx.Params{"user": userID, "cut": now.Add(-time.Minute).Format(pbDateLayout)}).
			Row(&n); err != nil {
			return err
		}
		if n >= errNewSignaturesPerMinute {
			return msg(e, http.StatusTooManyRequests, "error report rate limit reached; try again later")
		}
	}

	// Create; a concurrent identical insert loses to the unique index.
	collection, err := e.App.FindCollectionByNameOrId("overlay_errors")
	if err != nil {
		return err
	}
	record := core.NewRecord(collection)
	record.Set("message", message)
	record.Set("stack", stack)
	record.Set("url", url)
	record.Set("ua", ua)
	record.Set("version", version)
	record.Set("context", context)
	record.Set("count", count)
	record.Set("signature", signature)
	record.Set("firstSeen", nowText)
	record.Set("lastSeen", nowText)
	if userID != "" {
		record.Set("user", userID)
	}
	if err := e.App.Save(record); err != nil {
		// Someone else inserted the same (user, signature) between our SELECT
		// and this INSERT: fold into their row with the same atomic increment.
		winner := findBySignature()
		if winner == nil {
			e.App.Logger().Error("overlay error insert failed", "error", err.Error())
			return err
		}
		return bump(winner)
	}
	return e.JSON(http.StatusOK, map[string]any{"id": record.Id, "count": count, "deduped": false})
}
