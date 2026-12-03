#!/usr/bin/env bash
# scripts/stack.sh up|down|status - the real c11n stack from native binaries.
#
# Starts the background services the e2e suite needs, without Docker:
#   pocketbase :18090  (data, migrations and hooks copied into $C11N_STACK_DIR)
#   upstream   :15173  (C11N_FIXTURE=vite, the default: demo-vue via vite dev)
#              :15174  (C11N_FIXTURE=go: the built demo-vue served by
#                       examples/demo-go-server, the production topology)
#              :15175  (C11N_FIXTURE=realworld: the Phase 4 target,
#                       mutoe/vue3-realworld-example-app @ REALWORLD_REF via
#                       vite dev, from an unmodified checkout)
#   caddy      :18080  (deploy/Caddyfile via C11N_* env overrides)
#
# The demo fixtures exist because the dogfood app is served by Vite in dev and
# by a Go backend in production (ADR 0001). The proxy has to be proven in front
# of both, so the same generic suite runs twice, once per demo fixture. The
# realworld fixture runs the compatibility probe against a third-party app
# (ADR 0009) and never the demo specs.
#
# Binaries resolve through scripts/tools-lib.sh: $CADDY_BIN / $POCKETBASE_BIN
# when set, else .tools/ (run scripts/fetch-tools.sh first).
#
# State ($C11N_STACK_DIR, default <repo>/.stack, gitignored):
#   <svc>.log      service stdout/stderr
#   <svc>.pid      PID of the service's process group leader (setsid)
#   creds.json     superuser credentials + base URLs for the e2e suite
#   realworld.json the realworld checkout path + API origin (that fixture only)
#
# `down` kills only what our pidfiles point at, by process group. It never
# uses pkill/pgrep patterns: a `pkill -f` pattern matches the shell running it
# (it killed the assessment session), and a stray `killall` can take out an
# unrelated dev server on the same box.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/tools-lib.sh
. "$SCRIPT_DIR/tools-lib.sh"

STATE_DIR="${C11N_STACK_DIR:-$REPO_ROOT/.stack}"
PB_PORT=18090
DEMO_PORT=15173
# Keep in sync with GO_PORT in e2e/fixtures.ts (specs cannot read this file).
GO_PORT=15174
# Keep in sync with REALWORLD_PORT in e2e/fixtures.ts.
REALWORLD_PORT=15175
CADDY_PORT=18080
FIXTURE="${C11N_FIXTURE:-vite}"
case "$FIXTURE" in
vite | go | realworld) ;;
*)
	printf "error: C11N_FIXTURE must be 'vite', 'go' or 'realworld' (got '%s')\n" "$FIXTURE" >&2
	exit 1
	;;
esac
# The pinned upstream (realworld) lives with the other pins.
# shellcheck source=scripts/tools.env
. "$SCRIPT_DIR/tools.env"
# The port Caddy proxies to, and the port preflight must guard.
case "$FIXTURE" in
go)
	UPSTREAM_PORT="$GO_PORT"
	;;
realworld)
	UPSTREAM_PORT="$REALWORLD_PORT"
	;;
*)
	UPSTREAM_PORT="$DEMO_PORT"
	;;
esac
# The upstream origin. Every fixture here is plain http: the realworld app's
# vite dev server speaks http on 127.0.0.1 (ADR 0009).
UPSTREAM_URL="http://127.0.0.1:$UPSTREAM_PORT"
# The demo vite is the workspace's hoisted install: never `npx vite`, which
# would silently download an unpinned copy when node_modules is missing.
DEMO_DIR="$REPO_ROOT/examples/demo-vue"
VITE_BIN="$REPO_ROOT/node_modules/.bin/vite"
GO_SERVER_DIR="$REPO_ROOT/examples/demo-go-server"
GO_BIN="$STATE_DIR/demo-go-server"
ADMIN_EMAIL="e2e-admin@c11n.test"
SERVICES="pocketbase demo caddy"
START_TIMEOUT="${C11N_STACK_TIMEOUT:-30}"
# Set to 1 only once `up` has every service healthy; the EXIT trap reads it.
C11N_UP_OK=0

log() { printf '%s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

pid_file() { printf '%s/%s.pid' "$STATE_DIR" "$1"; }
log_file() { printf '%s/%s.log' "$STATE_DIR" "$1"; }

# is_alive <pid>: the process exists. Zombies and unrelated pids are filtered
# by callers that also compare the process group.
is_alive() {
	[ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null
}

read_pid() {
	local file
	file="$(pid_file "$1")"
	[ -s "$file" ] || return 1
	head -n1 "$file"
}

# pgid_of <pid>: prints the process group id, empty if the pid is gone.
pgid_of() {
	ps -o pgid= -p "$1" 2>/dev/null | tr -d ' '
}

# service_markers <name>: substrings of the command line(s) we expect for that
# service, one per line. Killing by pidfile is only safe while the pid still
# runs what we started: after a crash or reboot the pid may have been reused by
# an unrelated process, and the pgid==pid check alone cannot tell the
# difference.
#
# `demo` lists both fixtures' commands on purpose: `down` runs from the e2e
# teardown, which may or may not be handed the C11N_FIXTURE that started the
# stack. Each marker carries its port (and, for go, the .stack binary path), so
# an unrelated `vite` on this box can never match.
service_markers() {
	case "$1" in
	pocketbase) printf '%s\n' 'pocketbase serve' ;;
	caddy) printf '%s\n' 'caddy run' ;;
	demo)
		printf '%s\n' "--port $DEMO_PORT" "--port $REALWORLD_PORT" \
			"$GO_BIN --addr 127.0.0.1:$GO_PORT"
		;;
	*) return 1 ;;
	esac
}

# cmdline_of <pid>: the full argv of the process, empty if it is gone.
cmdline_of() {
	ps -o args= -p "$1" 2>/dev/null | head -n1
}

# pid_is_service <name> <pid>: live, group leader, and its argv still matches
# the service. Anything else means the pidfile outlived what it described.
pid_is_service() {
	local name="$1" pid="$2" pgid marker args
	is_alive "$pid" || return 1
	pgid="$(pgid_of "$pid" || true)"
	[ "$pgid" = "$pid" ] || return 1
	args="$(cmdline_of "$pid" || true)"
	while IFS= read -r marker; do
		[ -n "$marker" ] || continue
		case "$args" in
		*"$marker"*) return 0 ;;
		esac
	done < <(service_markers "$name" || true)
	return 1
}

# port_in_use <port>: succeeds when something accepts TCP on 127.0.0.1:<port>
# or [::1]:<port>. A bash /dev/tcp probe: `ss`/`lsof` are not installed
# everywhere, and this is the check that keeps `up` from adopting a foreign
# listener as our service. The IPv6 probe is best effort: where bash or the
# kernel does not support /dev/tcp on ::1 that probe just fails and the v4
# check alone decides.
port_in_use() {
	local host
	for host in 127.0.0.1 ::1; do
		( : </dev/tcp/"$host"/"$1" ) 2>/dev/null && return 0
	done
	return 1
}

# preflight_ports: refuse to start on top of anything already listening. A
# foreign listener would otherwise answer the health checks while our own
# process died ("port in use"), and caddy would happily proxy it.
#
# Both demo fixture ports and the realworld upstream port are checked whichever
# fixture was selected: switching C11N_FIXTURE between runs is normal, and a
# stack left behind by another fixture still owns its upstream port.
preflight_ports() {
	local port name busy=""
	for port in "$PB_PORT" "$DEMO_PORT" "$GO_PORT" "$REALWORLD_PORT" "$CADDY_PORT"; do
		case "$port" in
		"$PB_PORT") name=pocketbase ;;
		"$DEMO_PORT") name="demo upstream (vite fixture)" ;;
		"$GO_PORT") name="demo upstream (go fixture)" ;;
		"$REALWORLD_PORT") name="realworld upstream (realworld fixture)" ;;
		*) name=caddy ;;
		esac
		if port_in_use "$port"; then
			log "error: port $port ($name) is already in use by another process"
			busy=1
		fi
	done
	if [ -n "$busy" ]; then
		log "refusing to start: those ports belong to a process that is not this stack"
		log "  inspect the owner with: ss -ltnp | grep -E ':($PB_PORT|$DEMO_PORT|$GO_PORT|$REALWORLD_PORT|$CADDY_PORT)\\b'"
		log "  or stop a previous stack with: scripts/stack.sh down"
		exit 1
	fi
}

# start_service <name> <command...>
# Runs the command in its own session (so the whole tree - node -> vite, and
# any shell wrapper - shares one process group), logging to <name>.log.
# setsid is required: without it the child never becomes a process-group
# leader, so `down` could not kill the whole tree safely.
start_service() {
	local name="$1"
	shift
	local log_path pidfile pid pgid i
	log_path="$(log_file "$name")"
	pidfile="$(pid_file "$name")"

	: >"$log_path"
	setsid nohup "$@" >>"$log_path" 2>&1 <"/dev/null" &
	pid=$!
	printf '%s\n' "$pid" >"$pidfile"

	# In a non-interactive shell the child is not a group leader, so setsid
	# execs in place and $! is the new session/group leader. If that ever
	# stops holding, fail loudly instead of killing the wrong group later.
	# Poll: the pgid read can lag the fork by a few ms, and a service that
	# exits this early must be reported as such, not as a pgid mismatch.
	pgid=""
	for i in $(seq 1 20); do
		if ! is_alive "$pid"; then
			printf 'error: %s exited during startup (pid %s)\n' "$name" "$pid" >&2
			log "---- $log_path (tail) ----"
			tail -n 40 "$log_path" >&2 || true
			return 1
		fi
		pgid="$(pgid_of "$pid" || true)"
		[ "$pgid" = "$pid" ] && break
		sleep 0.1
	done
	if [ "$pgid" != "$pid" ]; then
		printf 'error: %s did not start in its own process group (pid=%s pgid=%s)\n' \
			"$name" "$pid" "${pgid:-gone}" >&2
		log "---- $log_path (tail) ----"
		tail -n 40 "$log_path" >&2 || true
		return 1
	fi
	log "$name: started (pid $pid, log $log_path)"
}

# wait_for <name> <url> [<url>...]: poll until every URL answers, bounded by
# START_TIMEOUT seconds. On timeout, dump the service's log tail.
#
# The recorded pid must be alive on every poll: a URL that answers while our
# own process is dead means something else owns the port, and reporting "up"
# then would hand the whole suite to a foreign server.
wait_for() {
	local name="$1"
	shift
	local deadline=$((SECONDS + START_TIMEOUT)) url ok pid
	while :; do
		pid="$(read_pid "$name" || true)"
		if [ -z "$pid" ] || ! is_alive "$pid"; then
			printf 'error: %s exited during startup (pid %s is gone; %s)\n' \
				"$name" "${pid:-unknown}" "$*" >&2
			log "---- $(log_file "$name") (tail) ----"
			tail -n 40 "$(log_file "$name")" >&2 || true
			return 1
		fi
		ok=1
		for url in "$@"; do
			curl -fs -o /dev/null --max-time 2 "$url" 2>/dev/null || ok=0
		done
		[ "$ok" -eq 1 ] && return 0
		if [ "$SECONDS" -ge "$deadline" ]; then
			printf 'error: %s did not become healthy within %ss (%s)\n' \
				"$name" "$START_TIMEOUT" "$*" >&2
			log "---- $(log_file "$name") (tail) ----"
			tail -n 40 "$(log_file "$name")" >&2 || true
			return 1
		fi
		sleep 0.5
	done
}

# running_services: names whose pidfile points at a live process group that
# still looks like the service.
running_services() {
	local svc pid
	for svc in $SERVICES; do
		pid="$(read_pid "$svc" || true)"
		[ -n "$pid" ] || continue
		pid_is_service "$svc" "$pid" && printf '%s\n' "$svc"
	done
	return 0
}

# up_cleanup: EXIT trap while `up` runs. A failure after the first service
# starts would otherwise leave it (and its port) behind, and the next `up`
# would refuse to start. Every failure path therefore ends in `down`.
up_cleanup() {
	local status=$?
	trap - EXIT
	if [ "${C11N_UP_OK:-0}" -ne 1 ]; then
		log "startup failed; stopping services that did start"
		cmd_down || true
	fi
	exit "$status"
}

# build_go_fixture: build the SPA bundle and the Go server binary. The binary
# (not `go run`) is what start_service launches: with `go run` the group leader
# would be the go tool, the real server a child of it, and the cmd marker check
# would have nothing meaningful to match.
build_go_fixture() {
	local build_log
	build_log="$(log_file demo-build)"
	command -v go >/dev/null 2>&1 ||
		die "go is required for C11N_FIXTURE=go (pinned in .tool-versions; run 'asdf install')"
	: >"$build_log"
	log "demo: building the SPA bundle (npm run build -w examples/demo-vue)"
	if ! (cd "$REPO_ROOT" && npm run build -w examples/demo-vue) >>"$build_log" 2>&1; then
		log "---- $build_log (tail) ----"
		tail -n 40 "$build_log" >&2 || true
		die "building examples/demo-vue failed"
	fi
	log "demo: go build -o $GO_BIN ."
	if ! (cd "$GO_SERVER_DIR" && go build -o "$GO_BIN" .) >>"$build_log" 2>&1; then
		log "---- $build_log (tail) ----"
		tail -n 40 "$build_log" >&2 || true
		die "building examples/demo-go-server failed"
	fi
}

# ---- realworld fixture (ADR 0009) -------------------------------------------
# The Phase 4 target is a PUBLIC app that must run at a pinned commit from an
# UNMODIFIED checkout, because "the probe passed" has to mean "this commit
# passed". Two ways to get one:
#   - C11N_REALWORLD_DIR set: use that checkout, but only if HEAD is exactly
#     REALWORLD_REF and its TRACKED files are clean.
#   - otherwise: a shallow clone of REALWORLD_REF into $STATE_DIR, reused by a
#     later run only after the same checks.
# A different commit or a dirty tree is refused; C11N_REALWORLD_ALLOW_DIRTY=1
# is the explicit opt-out for someone testing a local change (it warns loudly:
# a pass is then not evidence about the pin). Untracked files are ignored —
# node_modules is the only thing an install writes there, and it is gitignored.
#
# `pnpm install --frozen-lockfile` runs the checkout's own `prepare` script
# (simple-git-hooks), which would write .git/hooks and so MODIFY the checkout.
# SKIP_INSTALL_SIMPLE_GIT_HOOKS=1 is simple-git-hooks' documented switch for
# that, and the install is bracketed by a snapshot of the non-sample hooks: a
# hook the install creates or rewrites fails loudly here instead of silently
# dirtying the pin, while hooks the operator already had are left alone. No
# tracked file is written: the install stamp lives in $STATE_DIR, not in the
# checkout.

realworld_dir() { printf '%s' "${C11N_REALWORLD_DIR:-$STATE_DIR/vue3-realworld-example-app}"; }

# realworld_node_version: the node the checkout's vite runs on.
#
# The checkout has no .tool-versions of its own, and its engines allow
# node >= 20. Running it on c11n's pinned node (the one this suite already
# uses) is what keeps a run reproducible on a box whose global node is
# something else: ASDF_NODEJS_VERSION overrides the per-directory resolution
# for asdf's nodejs plugin, and is harmless where asdf is not installed.
realworld_node_version() {
	local v="${C11N_REALWORLD_NODE_VERSION:-}"
	if [ -z "$v" ]; then
		v="$(awk '$1 == "nodejs" { print $2; exit }' "$REPO_ROOT/.tool-versions" 2>/dev/null || true)"
	fi
	[ -n "$v" ] || die "could not determine a node version for the realworld fixture (set C11N_REALWORLD_NODE_VERSION)"
	printf '%s' "$v"
}

# realworld_tracked_changes <dir>: porcelain for TRACKED files only.
#
# The one definition of "the tree the probe sees is the pinned tree": the
# env-dir branch, the managed-clone branch and the post-install re-check all go
# through it, so they cannot drift apart. A failing `git status` is an error,
# not an empty result: an unreadable tree must not pass as clean.
realworld_tracked_changes() {
	git -C "$1" status --porcelain --untracked-files=no
}

# realworld_check_tracked_clean <dir> <label>...
# <label> is how the caller names the checkout to the operator ("C11N_REALWORLD_DIR=<dir>"
# or "realworld checkout at <dir>"), so the fix-it advice points at the right knob.
realworld_check_tracked_clean() {
	local dir="$1" label="$2" dirty
	if ! dirty="$(realworld_tracked_changes "$dir")"; then
		die "git status failed in $label; refusing to treat a checkout whose state cannot be read as clean (is it a git checkout, and readable?)"
	fi
	[ -n "$dirty" ] || return 0
	if [ "${C11N_REALWORLD_ALLOW_DIRTY:-0}" = 1 ]; then
		log "WARNING: $label has uncommitted changes to tracked files; a pass is NOT evidence about the pin (C11N_REALWORLD_ALLOW_DIRTY=1):"
		printf '%s\n' "$dirty" | sed 's/^/  /' >&2
		return 0
	fi
	die "$label has uncommitted changes to tracked files:
$(printf '%s\n' "$dirty" | sed 's/^/  /')
The probe must run against a clean checkout of REALWORLD_REF. Commit or stash them (untracked files such as node_modules are fine), or set C11N_REALWORLD_ALLOW_DIRTY=1 to run against that tree anyway (a pass is then not evidence about the pin)."
}

# realworld_hooks_snapshot <dir>: `sha256  name` for every non-sample hook in
# the checkout, sorted, or nothing when there is none. Names alone would miss a
# hook the install REWRITES in place (simple-git-hooks does exactly that), so
# the content hash is what makes "changed" visible.
realworld_hooks_snapshot() {
	local dir="$1" hooks f
	hooks="$dir/.git/hooks"
	[ -d "$hooks" ] || return 0
	find "$hooks" -maxdepth 1 -type f ! -name '*.sample' -print0 2>/dev/null |
		while IFS= read -r -d '' f; do
			printf '%s  %s\n' "$(sha256sum "$f" | cut -d' ' -f1)" "${f##*/}"
		done | sort
}

# realworld_check_no_hooks <dir> <before-file>: the install must not have
# created or modified a hook.
#
# Hooks present BEFORE the install are the operator's own — a checkout someone
# installed normally has pre-commit/pre-push written by simple-git-hooks, and
# that is not this run's doing, so it is not an error. Only a hook that appears
# or changes across the install is. A hook is not tracked, so `git status` would
# never show it, and the next `git commit` in that tree would run it.
realworld_check_no_hooks() {
	local dir="$1" before="$2" after_file changed
	[ -f "$before" ] || die "internal: the hook snapshot $before is missing; realworld_install_deps must take it before installing"
	after_file="$STATE_DIR/realworld-hooks.after"
	realworld_hooks_snapshot "$dir" >"$after_file"
	changed="$(comm -13 "$before" "$after_file" || true)"
	rm -f "$after_file"
	[ -z "$changed" ] && return 0
	die "the dependency install created or modified git hooks in $dir/.git/hooks:
$(printf '%s\n' "$changed" | sed 's/^/  /')
(the left column is the sha256 of the hook as it is now; entries are hooks that were absent from, or differed from, the snapshot taken before the install)
The checkout must stay unmodified apart from node_modules. Delete the hooks the install wrote and investigate why SKIP_INSTALL_SIMPLE_GIT_HOOKS=1 was not honoured."
}

ensure_realworld_checkout() {
	local dir url head reused=0
	: "${REALWORLD_REPO:?REALWORLD_REPO is not set in scripts/tools.env}"
	: "${REALWORLD_REF:?REALWORLD_REF is not set in scripts/tools.env}"
	dir="$(realworld_dir)"

	if [ -n "${C11N_REALWORLD_DIR:-}" ]; then
		[ -d "$dir/.git" ] || die "C11N_REALWORLD_DIR=$dir is not a git checkout"
		head="$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)"
		if [ "$head" != "$REALWORLD_REF" ]; then
			if [ "${C11N_REALWORLD_ALLOW_DIRTY:-0}" = 1 ]; then
				log "WARNING: realworld checkout HEAD ${head:0:12} != REALWORLD_REF ${REALWORLD_REF:0:12}; a pass is NOT evidence about the pin (C11N_REALWORLD_ALLOW_DIRTY=1)"
			else
				die "C11N_REALWORLD_DIR=$dir is at ${head:0:12} (${head:-no HEAD}), but REALWORLD_REF is ${REALWORLD_REF:0:12}. Check out the pin (git -C $dir fetch origin $REALWORLD_REF && git -C $dir checkout --detach $REALWORLD_REF), or set C11N_REALWORLD_ALLOW_DIRTY=1 to run against that tree anyway (a pass is then not evidence about the pin)."
			fi
		fi
		realworld_check_tracked_clean "$dir" "C11N_REALWORLD_DIR=$dir"
		log "realworld: using C11N_REALWORLD_DIR=$dir @ ${head:0:12}"
		return 0
	fi

	url="https://github.com/${REALWORLD_REPO}.git"
	if [ -d "$dir/.git" ] && git -C "$dir" rev-parse --verify -q "$REALWORLD_REF^{commit}" >/dev/null; then
		reused=1
	else
		log "realworld: cloning $REALWORLD_REPO @ ${REALWORLD_REF:0:12} into $dir"
		rm -rf "$dir"
		mkdir -p "$dir"
		git -C "$dir" init -q
		git -C "$dir" remote add origin "$url"
		# The repo is public, so no credential is involved anywhere here. One
		# commit deep, no tags: the clone is only ever the pin.
		if ! git -C "$dir" fetch -q --depth 1 --no-tags "$url" "$REALWORLD_REF" \
			>>"$(log_file realworld-checkout)" 2>&1; then
			log "---- $(log_file realworld-checkout) (tail) ----"
			tail -n 20 "$(log_file realworld-checkout)" >&2 || true
			die "git fetch of $REALWORLD_REPO@$REALWORLD_REF failed (network, or the pin no longer exists upstream)"
		fi
		if ! git -C "$dir" checkout -q --detach "$REALWORLD_REF" >>"$(log_file realworld-checkout)" 2>&1; then
			die "checking out $REALWORLD_REF in $dir failed (see $(log_file realworld-checkout))"
		fi
	fi
	head="$(git -C "$dir" rev-parse HEAD)"
	[ "$head" = "$REALWORLD_REF" ] ||
		die "realworld checkout at $dir is at $head, expected $REALWORLD_REF"
	# The reuse path is a checkout a previous run (or a person) left behind, so
	# it gets the same rule as a caller-supplied tree.
	realworld_check_tracked_clean "$dir" "realworld checkout at $dir"
	# Logged only now that HEAD is verified and the tree is clean: a "reusing"
	# line printed before the check would be a claim the run had not tested yet.
	if [ "$reused" = 1 ]; then
		log "realworld: reusing $dir @ ${head:0:12}"
	else
		log "realworld: checked out ${head:0:12} in $dir"
	fi
}

# realworld_pnpm_version: the pinned pnpm, resolved from the checkout's own
# declaration. The checkout pins it in `packageManager` and a mismatch with
# REALWORLD_PNPM is refused: a lockfile's shape depends on the major, so
# "close enough" is not. corepack runs that version without a global install.
realworld_pnpm_version() {
	local dir="$1" declared
	declared="$(sed -n 's/.*"packageManager"[[:space:]]*:[[:space:]]*"pnpm@\([^"]*\)".*/\1/p' "$dir/package.json")"
	[ -n "$declared" ] ||
		die "the realworld checkout at $dir declares no pnpm packageManager; this fixture only runs an app pinned to a pnpm version"
	[ "$declared" = "$REALWORLD_PNPM" ] ||
		die "the realworld checkout pins pnpm@$declared but scripts/tools.env says REALWORLD_PNPM=$REALWORLD_PNPM. Bump the pin in the same commit as REALWORLD_REF."
	printf '%s' "$declared"
}

# realworld_install_deps: install only when the manifests changed, from the
# checkout's frozen lockfile.
#
# The stamp is `<dir> <sha256 of package.json + pnpm-workspace.yaml +
# pnpm-lock.yaml>` in $STATE_DIR, NOT in the checkout: a stamp inside the tree
# would itself be a modification, and pnpm already writes node_modules there
# (gitignored).
realworld_install_deps() {
	local dir stamp want log_path pnpm_version node_version hooks_before
	dir="$(realworld_dir)"
	stamp="$STATE_DIR/realworld-pnpm-install.stamp"
	[ -f "$dir/package.json" ] ||
		die "the realworld checkout at $dir has no package.json"
	for f in pnpm-lock.yaml pnpm-workspace.yaml; do
		[ -f "$dir/$f" ] ||
			die "the realworld checkout at $dir has no $f; the fixture installs only from the pinned, frozen lockfile"
	done
	pnpm_version="$(realworld_pnpm_version "$dir")"
	node_version="$(realworld_node_version)"
	want="$dir $(cat "$dir/package.json" "$dir/pnpm-workspace.yaml" "$dir/pnpm-lock.yaml" | sha256sum | cut -d' ' -f1)"
	# Taken BEFORE the install: only a hook that appears or changes across it is
	# this run's doing (see realworld_check_no_hooks).
	hooks_before="$STATE_DIR/realworld-hooks.before"
	realworld_hooks_snapshot "$dir" >"$hooks_before"
	if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ] && [ -x "$dir/node_modules/.bin/vite" ]; then
		log "realworld: node_modules matches the manifests (skipping install)"
	else
		command -v corepack >/dev/null 2>&1 ||
			die "corepack is required for C11N_FIXTURE=realworld (it ships with node; this stack pins node $(grep '^nodejs' "$REPO_ROOT/.tool-versions" 2>/dev/null | awk '{print $2}'))"
		log_path="$(log_file realworld-install)"
		log "realworld: pnpm@$pnpm_version install --frozen-lockfile in $dir (node $node_version)"
		if ! (cd "$dir" &&
			ASDF_NODEJS_VERSION="$node_version" \
				SKIP_INSTALL_SIMPLE_GIT_HOOKS=1 \
				COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
				corepack "pnpm@$pnpm_version" install --frozen-lockfile) >>"$log_path" 2>&1; then
			log "---- $log_path (tail) ----"
			tail -n 40 "$log_path" >&2 || true
			die "pnpm install --frozen-lockfile in $dir failed"
		fi
		printf '%s\n' "$want" >"$stamp"
	fi
	# Both checks are about what THIS run's install did: a hook or a tracked
	# change it introduced fails the run.
	realworld_check_no_hooks "$dir" "$hooks_before"
	realworld_check_tracked_clean "$dir" "realworld checkout at $dir (after pnpm install)"
	rm -f "$hooks_before"
}

# realworld_api_host <dir>: the origin the app's own bundle calls, i.e. what the
# browser mocks in e2e/specs/upstream-compat.spec.ts must intercept. Read from
# the checkout's .env (Vite loads it in dev) and handed to the specs through
# $STATE_DIR/realworld.json, so the mocks can never target a different host
# than the one the app resolves.
#
# Vite's own precedence (.env < .env.local < .env.[mode] < .env.[mode].local)
# decides the effective value, and `.env.development` is loaded in `vite dev`.
# A file with a HIGHER precedence than .env that sets VITE_API_HOST would make
# the app call an origin this function never reads, so its presence is refused
# rather than silently mis-mocked.
realworld_api_host() {
	local dir="$1" host f
	for f in .env.local .env.development .env.development.local; do
		[ -f "$dir/$f" ] || continue
		if grep -Eq '^[[:space:]]*(export[[:space:]]+)?VITE_API_HOST[[:space:]]*=' "$dir/$f"; then
			die "the realworld checkout at $dir has $f, which sets VITE_API_HOST and, by Vite's load order, takes precedence over .env; this fixture only reads .env. Remove that line from $f, or run against a checkout that has none."
		fi
	done
	[ -f "$dir/.env" ] ||
		die "the realworld checkout at $dir has no .env; VITE_API_HOST is what decides the API origin, and the probe's mocks must target it"
	# `export VITE_API_HOST=...` and a trailing ` # comment` are both legal in
	# .env files (Vite's dotenv accepts the former), so accept them here: the
	# value must be what the app would actually use.
	host="$(sed -n -E 's/^[[:space:]]*(export[[:space:]]+)?VITE_API_HOST[[:space:]]*=[[:space:]]*//p' "$dir/.env" | tail -n1)"
	host="${host%$'\r'}"
	host="${host%%[[:space:]]#*}"
	host="$(printf '%s' "$host" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
	case "$host" in
	\"*\") host="${host#\"}"; host="${host%\"}" ;;
	\'*\') host="${host#\'}"; host="${host%\'}" ;;
	esac
	[ -n "$host" ] || die "no VITE_API_HOST set in $dir/.env"
	printf '%s' "${host%/}"
}

# write_realworld_env: $STATE_DIR/realworld.json, the fixture's facts the specs
# cannot derive (the checkout path and the mocked API origin).
write_realworld_env() {
	local dir api
	dir="$(realworld_dir)"
	api="$(realworld_api_host "$dir")"
	case "$dir$api" in
	*\"* | *\\*)
		die "the realworld checkout path or API host contains a quote or backslash ($dir, $api); refusing to write $STATE_DIR/realworld.json"
		;;
	esac
	printf '{"dir":"%s","apiHost":"%s"}\n' "$dir" "$api" >"$STATE_DIR/realworld.json"
}

# start_realworld_upstream: the checkout's own vite on 127.0.0.1:$REALWORLD_PORT,
# plain http, --strictPort (the port is ours; a silent fallback would let the
# proxy talk to something else).
#
# The binary is node_modules/.bin/vite from the frozen install, never `npx
# vite` (which downloads an unpinned copy when the install is missing) and never
# `pnpm dev` (its `--port 4173` default and an extra process between the group
# leader and vite would both hide the real server from `down`). `env` execs, so
# the session leader IS vite.
start_realworld_upstream() {
	local dir vite_bin node_version
	dir="$(realworld_dir)"
	vite_bin="$dir/node_modules/.bin/vite"
	[ -x "$vite_bin" ] || die "$vite_bin is missing after the dependency install"
	node_version="$(realworld_node_version)"
	(
		cd "$dir"
		start_service demo env \
			ASDF_NODEJS_VERSION="$node_version" \
			"$vite_bin" --host 127.0.0.1 --port "$REALWORLD_PORT" --strictPort
	)
}

cmd_up() {
	local svc pid pw pb caddy running
	running="$(running_services | tr '\n' ' ')"
	if [ -n "${running// /}" ]; then
		die "stack already running (${running% }); run 'scripts/stack.sh down' first"
	fi

	# Before anything starts: a listener on our ports is not ours (or is a
	# stack whose pidfiles we cannot see), and adopting it is worse than failing.
	preflight_ports

	command -v setsid >/dev/null 2>&1 ||
		die "setsid is required (util-linux): each service must run in its own process group so 'down' can stop its whole tree"

	# The local stack's upstream is always plain http, so verifying TLS is the
	# only meaningful setting. An ambient C11N_UPSTREAM_TLS would either be
	# silently ignored or (as "insecure") misdescribe the stack; refuse instead.
	case "${C11N_UPSTREAM_TLS:-verify}" in
	"" | verify) ;;
	*)
		die "C11N_UPSTREAM_TLS=${C11N_UPSTREAM_TLS} does not apply to the local stack: its upstream is http://127.0.0.1:$UPSTREAM_PORT (plain http, no TLS). Unset it, or set C11N_UPSTREAM_TLS=verify."
		;;
	esac

	if [ "$FIXTURE" != realworld ]; then
		[ -x "$VITE_BIN" ] ||
			die "$VITE_BIN is missing; run 'npm ci' at the repo root (the demo must not fetch its own vite)"
	fi

	[ -f "$REPO_ROOT/packages/overlay/dist/overlay.js" ] ||
		die "packages/overlay/dist/overlay.js is missing; run 'npm run build' at the repo root"

	# Fail fast: the go fixture's build and the realworld checkout + frozen
	# install are the slowest and most failure-prone steps of `up`, so they run
	# before anything is started (and before the EXIT trap can have something to
	# clean up).
	if [ "$FIXTURE" = go ]; then
		mkdir -p "$STATE_DIR"
		build_go_fixture
	elif [ "$FIXTURE" = realworld ]; then
		mkdir -p "$STATE_DIR"
		ensure_realworld_checkout
		realworld_install_deps
		write_realworld_env
	fi

	C11N_UP_OK=0
	trap up_cleanup EXIT

	pb="$(pocketbase_bin)"
	caddy="$(caddy_bin)"

	# Fresh state for the services, but keep pb_data across runs so the demo
	# keeps its comments unless the caller removes the directory.
	mkdir -p "$STATE_DIR/pb_data" "$STATE_DIR/caddy/data" "$STATE_DIR/caddy/config"
	rm -rf "$STATE_DIR/pb_migrations" "$STATE_DIR/pb_hooks"
	cp -a "$REPO_ROOT/deploy/pocketbase/pb_migrations" "$STATE_DIR/pb_migrations"
	cp -a "$REPO_ROOT/deploy/pocketbase/pb_hooks" "$STATE_DIR/pb_hooks"

	pw="$(openssl rand -hex 16 2>/dev/null ||
		head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
	[ -n "$pw" ] || die "could not generate a superuser password"

	# Phase 3 identity (ADR 0006). `pb_hooks/bootstrap.pb.js` creates the first
	# owner when the users collection has none, and prints a single-use invite
	# link. The link lands in $STATE_DIR/pocketbase.log, which is where
	# e2e/fixtures.ts (bootstrapInviteLink) reads it from — proving an operator
	# can find it the same way. Both values can be overridden from the caller's
	# environment; they are exported here so the hook, which runs inside BOTH
	# children below (the upsert CLI boots the app with this hooks dir, then
	# serve), sees them. The hook is a no-op once an owner exists, so re-running
	# `up` on an existing pb_data does not mint a second owner or link.
	export C11N_OWNER_EMAIL="${C11N_OWNER_EMAIL-owner@c11n.test}"
	# Explicit, not inherited-or-empty: the session cookie's Secure flag is the
	# DEFAULT and only an explicit http:// public URL turns it off. The stack is
	# plain http, so leaving this unset would mint Secure cookies that WebKit
	# silently refuses, and every WebKit sign-in would fail.
	export C11N_PUBLIC_URL="${C11N_PUBLIC_URL-http://127.0.0.1:$CADDY_PORT}"

	# Bootstrap before serve: the CLI applies migrations and writes the
	# superuser while it holds the database exclusively. Doing it against a
	# running serve hits the same SQLite file from a second process.
	log "pocketbase: upserting superuser $ADMIN_EMAIL"
	if ! "$pb" superuser upsert "$ADMIN_EMAIL" "$pw" \
		--dir "$STATE_DIR/pb_data" \
		--migrationsDir "$STATE_DIR/pb_migrations" \
		--hooksDir "$STATE_DIR/pb_hooks" \
		>>"$(log_file pocketbase)" 2>&1; then
		log "---- $(log_file pocketbase) (tail) ----"
		tail -n 40 "$(log_file pocketbase)" >&2 || true
		die "pocketbase superuser upsert failed"
	fi

	# umask 077 in a subshell: the file is never briefly world-readable, which
	# a post-hoc chmod would allow.
	(
		umask 077
		printf '{"email":"%s","password":"%s","pbUrl":"http://127.0.0.1:%s","baseUrl":"http://127.0.0.1:%s"}\n' \
			"$ADMIN_EMAIL" "$pw" "$PB_PORT" "$CADDY_PORT" >"$STATE_DIR/creds.json"
	)
	chmod 600 "$STATE_DIR/creds.json"

	start_service pocketbase "$pb" serve \
		--http "127.0.0.1:$PB_PORT" \
		--dir "$STATE_DIR/pb_data" \
		--migrationsDir "$STATE_DIR/pb_migrations" \
		--hooksDir "$STATE_DIR/pb_hooks"
	wait_for pocketbase "http://127.0.0.1:$PB_PORT/api/health"

	if [ "$FIXTURE" = go ]; then
		start_service demo "$GO_BIN" \
			--addr "127.0.0.1:$GO_PORT" \
			--dir "$DEMO_DIR/dist"
	elif [ "$FIXTURE" = realworld ]; then
		start_realworld_upstream
	else
		(
			cd "$DEMO_DIR"
			start_service demo "$VITE_BIN" --host 127.0.0.1 --port "$DEMO_PORT" --strictPort
		)
	fi
	wait_for demo "$UPSTREAM_URL/"

	(
		export C11N_LISTEN=":$CADDY_PORT"
		export C11N_PB_ADDR="127.0.0.1:$PB_PORT"
		export C11N_OVERLAY_DIR="$REPO_ROOT/packages/overlay/dist"
		export C11N_SIGNIN_DIR="$REPO_ROOT/packages/signin"
		export C11N_UPSTREAM="$UPSTREAM_URL"
		# Always "verify": the upstream is plain http (see the guard in up), and
		# an empty value would make Caddy read it as set.
		export C11N_UPSTREAM_TLS="verify"
		export XDG_DATA_HOME="$STATE_DIR/caddy/data"
		export XDG_CONFIG_HOME="$STATE_DIR/caddy/config"
		start_service caddy "$caddy" run \
			--config "$REPO_ROOT/deploy/Caddyfile" \
			--adapter caddyfile
	)
	# The sign-in page, not /__c11n/pb/api/health: everything but
	# /__c11n/auth/* is behind the session gate (3.8), so a health check there
	# would (correctly) answer 401 and this would never come up.
	wait_for caddy "http://127.0.0.1:$CADDY_PORT/__c11n/auth/"

	log "caddy:      http://127.0.0.1:$CADDY_PORT (overlay + proxied PocketBase)"
	log "pocketbase: http://127.0.0.1:$PB_PORT (admin: /_/)"
	log "upstream:   $UPSTREAM_URL ($FIXTURE fixture)"
	log "credentials: $STATE_DIR/creds.json (superuser $ADMIN_EMAIL)"
	if [ "$FIXTURE" = realworld ]; then
		log "realworld:  $(realworld_dir) @ ${REALWORLD_REF:0:12} (specs read $STATE_DIR/realworld.json)"
	fi
	C11N_UP_OK=1
	trap - EXIT
	log "stack is up"
}

# stop_service <name>: terminate the recorded process group, by pidfile only.
stop_service() {
	local name="$1" pidfile pid pgid i marker args matched one
	pidfile="$(pid_file "$name")"
	pid="$(read_pid "$name" || true)"
	if [ -z "$pid" ]; then
		rm -f "$pidfile"
		return 0
	fi
	if ! is_alive "$pid"; then
		log "$name: not running (stale pidfile)"
		rm -f "$pidfile"
		return 0
	fi
	marker="$(service_markers "$name" | tr '\n' ' ' || true)"
	args="$(cmdline_of "$pid" || true)"
	matched=""
	while IFS= read -r one; do
		[ -n "$one" ] || continue
		case "$args" in
		*"$one"*) matched=1 ;;
		esac
	done < <(service_markers "$name" || true)
	if [ -n "$marker" ] && [ -z "$matched" ]; then
		log "warning: $name pid $pid does not look like '$marker' (cmd: ${args:-unreadable}); leaving it alone"
		log "$name: removed stale pidfile $pidfile"
		rm -f "$pidfile"
		return 0
	fi
	pgid="$(pgid_of "$pid" || true)"
	if [ "$pgid" != "$pid" ]; then
		log "warning: $name pid $pid is not a process-group leader (pgid ${pgid:-?}); leaving it alone"
		log "$name: removed stale pidfile $pidfile"
		rm -f "$pidfile"
		return 0
	fi
	kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
	for i in $(seq 1 40); do
		is_alive "$pid" || break
		sleep 0.25
	done
	if is_alive "$pid"; then
		log "$name: still alive after SIGTERM; sending SIGKILL"
		kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
		sleep 0.5
	fi
	rm -f "$pidfile"
	log "$name: stopped"
}

cmd_down() {
	local svc
	for svc in caddy demo pocketbase; do
		stop_service "$svc"
	done
	log "stack is down"
}

cmd_status() {
	local svc pid state
	for svc in $SERVICES; do
		pid="$(read_pid "$svc" || true)"
		if [ -n "$pid" ] && pid_is_service "$svc" "$pid"; then
			state="running (pid $pid)"
		else
			state="stopped"
		fi
		printf '%-11s %s\n' "$svc" "$state"
	done
	if [ -f "$STATE_DIR/creds.json" ]; then
		printf '%-11s %s\n' "creds" "$STATE_DIR/creds.json"
	fi
	return 0
}

case "${1:-}" in
up) cmd_up ;;
down) cmd_down ;;
status) cmd_status ;;
*)
	printf 'usage: %s up|down|status\n' "$(basename "$0")" >&2
	exit 2
	;;
esac
