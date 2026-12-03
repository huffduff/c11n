// Command c11n is the single c11n binary: PocketBase (with the repo's JS hooks
// and migrations) plus the public reverse proxy that used to be Caddy.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"runtime/debug"
	"strings"
	"time"

	"github.com/pocketbase/pocketbase"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/plugins/jsvm"
	"github.com/pocketbase/pocketbase/plugins/migratecmd"

	"github.com/huffduff/c11n/server/internal/config"
	"github.com/huffduff/c11n/server/internal/proxy"
)

func main() {
	app := pocketbase.New()

	// The CLI identifies itself as c11n while reporting the embedded
	// PocketBase version (cobra renders "c11n version <Version>").
	app.RootCmd.Version = pocketBaseVersion()

	var hooksDir string
	app.RootCmd.PersistentFlags().StringVar(&hooksDir, "hooksDir", "", "the directory with the JS app hooks")

	var hooksWatch bool
	app.RootCmd.PersistentFlags().BoolVar(&hooksWatch, "hooksWatch", false, "auto restart the app on pb_hooks file change")

	var hooksPool int
	app.RootCmd.PersistentFlags().IntVar(&hooksPool, "hooksPool", 15, "the total prewarm goja.Runtime instances for the JS app hooks execution")

	var migrationsDir string
	app.RootCmd.PersistentFlags().StringVar(&migrationsDir, "migrationsDir", "", "the directory with the user defined migrations")

	// Like examples/base: parse the flags before the plugins read their config,
	// otherwise --hooksDir/--migrationsDir are still empty at jsvm.MustRegister.
	app.RootCmd.ParseFlags(os.Args[1:])

	// D3: hooks and migrations stay JS, loaded through jsvm.
	jsvm.MustRegister(app, jsvm.Config{
		MigrationsDir: migrationsDir,
		HooksDir:      hooksDir,
		HooksWatch:    hooksWatch,
		HooksPoolSize: hooksPool,
	})

	migratecmd.MustRegister(app, app.RootCmd, migratecmd.Config{
		TemplateLang: migratecmd.TemplateLangJS,
		Automigrate:  false,
		Dir:          migrationsDir,
	})

	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		// Validated only for serve, and before se.Next() binds the public
		// listener: a bad upstream or missing static root is a clear,
		// nonzero exit, not a half-working review site.
		cfg, err := config.LoadServe(os.Getenv, se.Server.Addr)
		if err != nil {
			return fmt.Errorf("invalid configuration: %w", err)
		}

		// D5: the raw PocketBase mux on a separate listener. Binding it before
		// the public listener means a port clash fails start-up cleanly.
		adminLn, err := net.Listen("tcp", cfg.AdminAddr)
		if err != nil {
			return fmt.Errorf("admin listener: %w", err)
		}

		// Next() builds PocketBase's mux (se.Server.Handler) and binds the
		// public listener; the hook chain returns before serving starts, so
		// the public handler can still be replaced here.
		if err := se.Next(); err != nil {
			_ = adminLn.Close()
			return err
		}
		rawPB := se.Server.Handler

		public, err := proxy.New(proxy.Options{
			PocketBase:  rawPB,
			Upstream:    cfg.Upstream,
			InsecureTLS: cfg.InsecureUpstream(),
			OverlayDir:  cfg.OverlayDir,
			SigninDir:   cfg.SigninDir,
		})
		if err != nil {
			_ = adminLn.Close()
			return fmt.Errorf("public routes: %w", err)
		}
		se.Server.Handler = public

		adminSrv := &http.Server{
			Handler:           rawPB,
			ReadHeaderTimeout: 10 * time.Second,
		}
		go func() {
			if err := adminSrv.Serve(adminLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("c11n: admin listener: %v", err)
			}
		}()

		app.OnTerminate().BindFunc(func(e *core.TerminateEvent) error {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = adminSrv.Shutdown(ctx)
			return e.Next()
		})

		log.Printf("c11n %s: %s public=%s", app.RootCmd.Version, cfg.Redacted(), se.Server.Addr)
		return nil
	})

	if err := app.Start(); err != nil {
		log.Fatal(err)
	}
}

// pocketBaseVersion is the version of the embedded library. The library build
// leaves pocketbase.Version as "(untracked)" (release builds inject it with
// ldflags), so fall back to the module version recorded by the Go build.
func pocketBaseVersion() string {
	if pocketbase.Version != "" && pocketbase.Version != "(untracked)" {
		return pocketbase.Version
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, dep := range info.Deps {
			if dep.Path == "github.com/pocketbase/pocketbase" {
				return strings.TrimPrefix(dep.Version, "v")
			}
		}
	}
	return pocketbase.Version
}
