package hooks

import (
	"fmt"

	"github.com/pocketbase/pocketbase/core"
)

// Hooks is c11n's server-side behaviour, registered on a PocketBase app.
type Hooks struct {
	cfg      Config
	presence *presence
}

// Register installs every route and hook on app. Call it before app.Start.
//
// Routes and the backup settings hang off OnServe, which runs after the
// migrations have been applied (apis.Serve calls RunAllMigrations first), so
// the schema is guaranteed to exist.
//
// There is no first-owner bootstrap: the operator creates the first owner the
// same way as anyone else, with `c11n invite <email> --role owner`.
func Register(app core.App, cfg Config) *Hooks {
	h := &Hooks{cfg: cfg}
	h.registerRecordHooks(app)
	h.registerRealtimeHooks(app)

	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		h.registerIdentityRoutes(se.Router)
		se.Router.POST("/api/c11n/errors", h.overlayError)

		h.applyBackupSettings(se.App)
		return se.Next()
	})
	return h
}

// SetPublicURL replaces C11N_PUBLIC_URL as read by LoadConfig with the value
// `serve` validated or derived (config.ResolvePublicURL). Call it before the
// listeners serve: handlers read it without a lock.
func (h *Hooks) SetPublicURL(u string) { h.cfg.PublicURL = u }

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
