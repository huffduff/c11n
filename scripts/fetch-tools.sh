#!/usr/bin/env bash
# Build the c11n binary that the e2e stack and the check:* scripts run.
#
#   C11N_BIN  when set and executable, that binary is used as-is and nothing
#             is built (a CI cache entry, or a prebuilt binary)
#   otherwise the overlay is built (it is embedded in the binary) and
#             .tools/c11n is compiled with
#             `go build -trimpath -o .tools/c11n ./cmd/c11n`
#
# PocketBase is an ordinary Go dependency of this module now (go.mod), so
# there is no release zip to download, no checksum to verify and no Caddy /
# xcaddy / replace-response build: the whole local proxy is this one binary.
# Go's build cache makes a rerun after a no-op rebuild cheap.
#
# Later scripts locate the binary through scripts/tools-lib.sh, which
# implements the same resolution: ${C11N_BIN:-<repo>/.tools/c11n}.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TOOLS_DIR="$REPO_ROOT/.tools"

log() { printf '%s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

mkdir -p "$TOOLS_DIR"

if [ -n "${C11N_BIN:-}" ]; then
	[ -x "$C11N_BIN" ] || die "C11N_BIN=$C11N_BIN is not executable"
	log "c11n: using C11N_BIN=$C11N_BIN (skipping build)"
else
	command -v go >/dev/null 2>&1 ||
		die "go is required to build c11n (pinned in .tool-versions; run 'asdf install'). Set C11N_BIN to skip the build"
	# The overlay bundle and sign-in page are //go:embed-ed, so packages/overlay/dist
	# must exist before the compile (the build fails without it).
	command -v npm >/dev/null 2>&1 ||
		die "npm is required to build the overlay that c11n embeds. Set C11N_BIN to skip the build"
	log "c11n: npm run build -w packages/overlay (embedded into the binary)"
	(cd "$REPO_ROOT" && npm run build -w packages/overlay >/dev/null)
	log "c11n: go build -trimpath -o $TOOLS_DIR/c11n ./cmd/c11n"
	(cd "$REPO_ROOT" && go build -trimpath -o "$TOOLS_DIR/c11n" ./cmd/c11n)
fi

C11N_EXE="${C11N_BIN:-$TOOLS_DIR/c11n}"
[ -x "$C11N_EXE" ] || die "c11n at $C11N_EXE is not executable"
log "c11n:       $C11N_EXE ($("$C11N_EXE" --version 2>/dev/null | head -n1 || true))"
