// Package hooks is c11n's server-side behaviour on top of PocketBase: the
// identity routes (invite, claim, session, me, logout, renew, members, revoke),
// the first-owner bootstrap, the comment and reply guards, the overlay error
// beacon and the backup settings. Everything runs in-process in Go.
package hooks

import (
	"fmt"
	"strconv"
	"strings"
)

// Config is read from the environment once, at start-up.
type Config struct {
	// PublicURL is C11N_PUBLIC_URL: the origin invite links point at, the
	// authoritative origin for the same-origin checks, and (by its scheme) the
	// session cookie's Secure flag. Trailing slashes are trimmed.
	PublicURL string
	// OwnerEmail is C11N_OWNER_EMAIL: the first owner on a fresh database.
	OwnerEmail string
	// SessionTTLDays is C11N_SESSION_TTL_DAYS (default 365, 1..400).
	SessionTTLDays int
	// LinkTTLHours is C11N_LINK_TTL_HOURS (default 72, 1..168).
	LinkTTLHours int
	// InviteRatePerHour is C11N_INVITE_RATE_PER_HOUR (default 30, 1..10000).
	InviteRatePerHour int

	Backup BackupConfig

	// Warnf receives the "ignoring X=..." lines. LoadConfig sets it to a
	// stdout printer; tests may replace it.
	Warnf func(format string, args ...any)
}

// BackupConfig is the C11N_BACKUP_* family. Cron == "" leaves PocketBase's
// backup settings alone.
type BackupConfig struct {
	Cron           string
	Keep           int
	Endpoint       string
	Bucket         string
	Region         string
	AccessKey      string
	Secret         string
	ForcePathStyle bool
}

// LoadConfig reads and validates the environment. A bad numeric value falls
// back to its default with a warning instead of failing: a typo must not
// become a 0-day cookie or a 0-hour link, and must not stop the server either.
func LoadConfig(getenv func(string) string, warnf func(string, ...any)) Config {
	if warnf == nil {
		warnf = func(format string, args ...any) { fmt.Printf(format+"\n", args...) }
	}
	c := Config{
		PublicURL:  strings.TrimRight(strings.TrimSpace(getenv("C11N_PUBLIC_URL")), "/"),
		OwnerEmail: strings.ToLower(strings.TrimSpace(getenv("C11N_OWNER_EMAIL"))),
		Warnf:      warnf,
	}
	c.SessionTTLDays = envInt(getenv, warnf, "C11N_SESSION_TTL_DAYS", 365, 1, 400)
	c.LinkTTLHours = envInt(getenv, warnf, "C11N_LINK_TTL_HOURS", 72, 1, 168)
	c.InviteRatePerHour = envInt(getenv, warnf, "C11N_INVITE_RATE_PER_HOUR", 30, 1, 10000)

	b := &c.Backup
	b.Cron = strings.TrimSpace(getenv("C11N_BACKUP_CRON"))
	b.Keep = 14
	if raw := strings.TrimSpace(getenv("C11N_BACKUP_KEEP")); raw != "" {
		if n, err := strconv.Atoi(raw); err != nil || n < 1 || n > 365 {
			warnf("c11n backups: ignoring C11N_BACKUP_KEEP=%s (expected 1..365); using %d", raw, b.Keep)
		} else {
			b.Keep = n
		}
	}
	b.Endpoint = strings.TrimSpace(getenv("C11N_BACKUP_S3_ENDPOINT"))
	b.Bucket = strings.TrimSpace(getenv("C11N_BACKUP_S3_BUCKET"))
	b.Region = strings.TrimSpace(getenv("C11N_BACKUP_S3_REGION"))
	b.AccessKey = strings.TrimSpace(getenv("C11N_BACKUP_S3_ACCESS_KEY"))
	b.Secret = strings.TrimSpace(getenv("C11N_BACKUP_S3_SECRET"))
	switch strings.ToLower(strings.TrimSpace(getenv("C11N_BACKUP_S3_FORCE_PATH_STYLE"))) {
	case "true", "1":
		b.ForcePathStyle = true
	}
	return c
}

func envInt(getenv func(string) string, warnf func(string, ...any), name string, fallback, min, max int) int {
	raw := strings.TrimSpace(getenv(name))
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < min || n > max {
		warnf("c11n: ignoring %s=%s (expected an integer %d..%d), using %d", name, raw, min, max, fallback)
		return fallback
	}
	return n
}
