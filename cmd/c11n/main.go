// Command c11n is the single c11n binary: PocketBase (with c11n's hooks and
// schema compiled in) plus the public reverse proxy that used to be Caddy.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase"
	pbcmd "github.com/pocketbase/pocketbase/cmd"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/plugins/migratecmd"
	"github.com/pocketbase/pocketbase/tools/osutils"
	"github.com/spf13/cobra"

	"github.com/huffduff/c11n/internal/config"
	"github.com/huffduff/c11n/internal/hooks"
	_ "github.com/huffduff/c11n/internal/migrations" // registers the schema
	"github.com/huffduff/c11n/internal/proxy"
	"github.com/huffduff/c11n/packages/overlay"
	"github.com/huffduff/c11n/packages/signin"
)

func main() {
	// PocketBase's own banner describes a single listener at the root (/_/,
	// /api/), which is wrong for both of ours; c11n prints its own below.
	// DefaultDev mirrors pocketbase.New().
	dataDir := defaultDataDir()
	app := pocketbase.NewWithConfig(pocketbase.Config{
		DefaultDev:      osutils.IsProbablyGoRun(),
		DefaultDataDir:  dataDir,
		HideStartBanner: true,
	})

	// The CLI identifies itself as c11n while reporting the embedded
	// PocketBase version (cobra renders "c11n version <Version>").
	app.RootCmd.Version = pocketBaseVersion()

	// Hooks and the schema are Go, compiled into the binary: no directories to
	// ship or mount. The hooks read their C11N_* environment once, here.
	h := hooks.Register(app, hooks.LoadConfig(os.Getenv, nil))
	app.RootCmd.AddCommand(newInviteCommand(app, h))

	// `migrate up/down/collections` for the schema in internal/migrations.
	// Automigrate stays off: the schema is written by hand.
	migratecmd.MustRegister(app, app.RootCmd, migratecmd.Config{
		TemplateLang: migratecmd.TemplateLangGo,
		Automigrate:  false,
	})

	// serve --overlay-dev, set when cobra parses serve's flags.
	var overlayDev bool

	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		// Validated only for serve, and before se.Next() binds the public
		// listener: a bad upstream is a clear,
		// nonzero exit, not a half-working review site.
		cfg, err := config.LoadServe(os.Getenv, se.Server.Addr)
		if err != nil {
			return fmt.Errorf("invalid configuration: %w", err)
		}
		// The validated (or, for a loopback --http, derived) origin is the one
		// invite links, the same-origin checks and the cookie's Secure flag use.
		h.SetPublicURL(cfg.PublicURL)
		if overlayDev {
			cfg.OverlayDev = config.OverlayDevURL(se.Server.Addr)
		}

		// No first-run installer. It prints a 30-minute superuser token to
		// stdout (i.e. into the pod log and any aggregator), tries to open a
		// browser, and builds the URL from the public listener, where /_/ does
		// not exist. The banner names the CLI instead.
		se.InstallerFunc = nil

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
			Overlay:     overlay.FS,
			Signin:      signin.FS,
			OverlayDev:  cfg.OverlayDev,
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

		// The command hints must reproduce how serve found its database and
		// origin: only a non-default --dir or (derived-origin) --http is spelled
		// out, so the hint is as short as the command really is.
		inviteArgs := "EMAIL"
		if count(app, "users", dbx.HashExp{"role": "owner"}) == 0 {
			inviteArgs = "EMAIL --role owner"
		}
		if strings.TrimSpace(os.Getenv("C11N_PUBLIC_URL")) == "" && cfg.PublicURL != "" && se.Server.Addr != config.DefaultPublicAddr {
			inviteArgs += " --http=" + se.Server.Addr
		}
		dirArg := ""
		if app.DataDir() != dataDir {
			dirArg = " --dir=" + app.DataDir()
		}
		fmt.Print(cfg.Banner(config.BannerInfo{
			Version:       app.RootCmd.Version,
			PublicAddr:    se.Server.Addr,
			Executable:    os.Args[0],
			DirArg:        dirArg,
			InviteArgs:    inviteArgs,
			NeedSuperuser: count(app, core.CollectionNameSuperusers, nil) == 0,
		}))
		return nil
	})

	// What app.Start() does (register serve and superuser, then Execute), but
	// with c11n's public default for `serve --http`.
	app.RootCmd.AddCommand(pbcmd.NewSuperuserCommand(app))
	app.RootCmd.AddCommand(newServeCommand(app, &overlayDev))
	if err := app.Execute(); err != nil {
		log.Fatal(err)
	}
}

// newServeCommand is PocketBase's serve command with c11n's --http default
// and --overlay-dev. PocketBase defaults --http to 127.0.0.1:8090, the same
// address as the admin listener, so a bare `c11n serve` refused to start. The
// flag is only filled in when it was not given and no domain arguments
// (PocketBase's autocert mode, which picks :80/:443 itself) were passed.
func newServeCommand(app core.App, overlayDev *bool) *cobra.Command {
	serve := pbcmd.NewServeCommand(app, false)
	serve.Flags().BoolVar(overlayDev, "overlay-dev", false,
		"load the overlay from its vite dev server (npm run dev -w packages/overlay) on the --http host, port "+config.OverlayDevPort+", with HMR")
	if f := serve.PersistentFlags().Lookup("http"); f != nil {
		f.DefValue = config.DefaultPublicAddr
		f.Usage = "TCP address of the public listener, the review site (the admin listener is C11N_ADMIN_ADDR, default " + config.DefaultAdminAddr + ")"
	}
	run := serve.RunE
	serve.RunE = func(c *cobra.Command, args []string) error {
		if len(args) == 0 && !c.Flags().Changed("http") {
			if err := c.Flags().Set("http", config.DefaultPublicAddr); err != nil {
				return err
			}
		}
		return run(c, args)
	}
	return serve
}

// defaultDataDir is --dir's default for every command: C11N_DATA_DIR, else
// PocketBase's own (pb_data next to the binary, or in the working directory
// under `go run`). The image sets C11N_DATA_DIR, because "next to the binary"
// is /usr/local/bin/pb_data there: with it, serve, invite, superuser and
// migrate in the container all open the same database without a flag.
func defaultDataDir() string {
	if dir := strings.TrimSpace(os.Getenv("C11N_DATA_DIR")); dir != "" {
		return dir
	}
	base := filepath.Dir(os.Args[0])
	if osutils.IsProbablyGoRun() {
		base, _ = os.Getwd()
	}
	return filepath.Join(base, "pb_data")
}

// count is the number of matching records, or -1 when the count fails, so a
// broken database prints no misleading "none yet" hint.
func count(app core.App, collection string, where dbx.Expression) int64 {
	var exprs []dbx.Expression
	if where != nil {
		exprs = append(exprs, where)
	}
	n, err := app.CountRecords(collection, exprs...)
	if err != nil {
		return -1
	}
	return n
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
