package hooks

import (
	"fmt"
	"strings"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/security"
)

// Hooks is c11n's server-side behaviour, registered on a PocketBase app.
type Hooks struct {
	cfg Config
}

// Register installs every route and hook on app. Call it before app.Start.
//
// Routes and the bootstrap/backup steps hang off OnServe, which runs after the
// migrations have been applied (apis.Serve calls RunAllMigrations first), so
// the schema is guaranteed to exist: the JS version had no OnServe and had to
// do this work from "first request" middleware.
func Register(app core.App, cfg Config) *Hooks {
	h := &Hooks{cfg: cfg}
	h.registerRecordHooks(app)

	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		h.registerIdentityRoutes(se.Router)
		se.Router.POST("/api/c11n/errors", h.overlayError)

		h.bootstrapOwner(se.App)
		h.applyBackupSettings(se.App)
		return se.Next()
	})
	return h
}

// bootstrapOwner creates the first owner on a fresh deployment.
//
// `users.createRule` is nil (public signup is closed), so nobody can invite
// anybody until an owner exists. The chicken-and-egg is broken by the
// deployment itself: with no owner and C11N_OWNER_EMAIL set, create that user
// with the owner role and mint one copy-link invite, then PRINT THE LINK so the
// operator can read it with `kubectl logs`.
//
// The invite is a normal row in `invites`: single use, the same TTL as any
// other and the same verifier. The raw token exists only in this log line; the
// database stores its sha256. A no-op once an owner exists, so a restart never
// mints a second owner or link.
//
// A failure is an operator problem (bad env, DB locked): it is logged and
// start-up continues.
func (h *Hooks) bootstrapOwner(app core.App) {
	owners, err := app.CountRecords("users", dbx.HashExp{"role": "owner"})
	if err != nil {
		app.Logger().Error("c11n bootstrap: failed", "error", err.Error())
		fmt.Printf("c11n bootstrap: failed: %v\n", err)
		return
	}
	if owners > 0 {
		return
	}
	email := h.cfg.OwnerEmail
	if email == "" {
		app.Logger().Info("c11n bootstrap: no owner user and C11N_OWNER_EMAIL is unset; set it to bootstrap the first owner")
		return
	}

	token, invite, err := h.createOwner(app, email)
	if err != nil {
		app.Logger().Error("c11n bootstrap: failed", "error", err.Error())
		fmt.Printf("c11n bootstrap: failed: %v\n", err)
		return
	}

	// STDOUT ONLY. app.Logger() persists to PocketBase's `_logs` table, so
	// logging the link there would put a working single-use token in a
	// queryable table. Stdout is where an operator reads it (kubectl logs,
	// docker logs) and what e2e/fixtures.ts parses. The logger line keeps the
	// audit trail (which invite was minted) without the secret.
	link := h.cfg.PublicURL + "/__c11n/auth/#t=" + token
	fmt.Printf("c11n bootstrap: owner invite for %s (single use, expires in %dh): %s\n", email, h.cfg.LinkTTLHours, link)
	app.Logger().Info("c11n bootstrap: owner invite minted", "email", email, "invite", invite.Id)
}

func (h *Hooks) createOwner(app core.App, email string) (string, *core.Record, error) {
	users, err := app.FindCollectionByNameOrId("users")
	if err != nil {
		return "", nil, err
	}
	owner := core.NewRecord(users)
	owner.Set("email", email)
	owner.Set("name", strings.SplitN(email, "@", 2)[0])
	owner.Set("role", "owner")
	owner.Set("verified", true)
	// Random, never-shared: password auth is off, and the account must not be
	// password-guessable anyway.
	owner.SetPassword(security.RandomStringWithAlphabet(40, passAlphabet))
	if err := app.Save(owner); err != nil {
		return "", nil, err
	}
	return h.mintInvite(app, email, "owner", owner.Id, "")
}

// applyBackupSettings configures PocketBase's scheduled S3 backups from the
// C11N_BACKUP_* environment. When C11N_BACKUP_CRON is empty the settings are
// NOT touched at all: an operator who configured backups in the admin UI keeps
// them, and a chart with no backup values produces no surprise uploads.
//
// CONSEQUENCE: with backup values set, this is the source of truth and
// re-applies them on every process start. A backup setting changed in the admin
// UI is REVERTED by the next restart.
//
// SECRETS: the access key and secret are never logged and never written to
// `_logs`; only the bucket, endpoint, region, cron and keep count are.
func (h *Hooks) applyBackupSettings(app core.App) {
	b := h.cfg.Backup
	if b.Cron == "" {
		return
	}
	if b.Bucket == "" {
		// Scheduled backups with nowhere to put them would fail on every tick
		// and fill the logs. Say so once and leave the settings alone.
		const m = "c11n backups: C11N_BACKUP_CRON is set but C11N_BACKUP_S3_BUCKET is empty; scheduled backups are NOT enabled"
		app.Logger().Error(m)
		fmt.Println(m)
		return
	}

	settings := app.Settings()
	settings.Backups.Cron = b.Cron
	settings.Backups.CronMaxKeep = b.Keep
	settings.Backups.S3.Enabled = true
	settings.Backups.S3.Bucket = b.Bucket
	settings.Backups.S3.Region = b.Region
	settings.Backups.S3.Endpoint = b.Endpoint
	settings.Backups.S3.AccessKey = b.AccessKey
	settings.Backups.S3.Secret = b.Secret
	settings.Backups.S3.ForcePathStyle = b.ForcePathStyle
	if err := app.Save(settings); err != nil {
		app.Logger().Error("c11n backups: failed to apply settings", "error", err.Error())
		fmt.Printf("c11n backups: failed to apply settings: %v\n", err)
		return
	}

	at := ""
	if b.Endpoint != "" {
		at = " at " + b.Endpoint
	}
	fmt.Printf("c11n backups: scheduled '%s' to s3 bucket %s%s keeping %d\n", b.Cron, b.Bucket, at, b.Keep)
	app.Logger().Info("c11n backups: settings applied",
		"cron", b.Cron,
		"keep", fmt.Sprint(b.Keep),
		"bucket", b.Bucket,
		"endpoint", b.Endpoint,
		"forcePathStyle", fmt.Sprint(b.ForcePathStyle),
	)
}
