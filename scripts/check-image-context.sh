#!/usr/bin/env bash
# scripts/check-image-context.sh - prove the ONE c11n image's build stages can
# build, without a Docker daemon.
#
# deploy/c11n/Dockerfile is built from the REPO ROOT and has two build stages
# that can fail only on a builder (minutes later, on a machine with a daemon):
#
#   * overlay - `npm ci` plus `npm run build -w packages/overlay` from a COPY
#     set of workspace manifests and packages/overlay. A COPY that forgets a
#     workspace manifest, or a .dockerignore entry that excludes a source dir,
#     only shows up as a failed `docker build` in CI.
#   * build   - `go build ./cmd/c11n` in a copy of the Go tree + embedded assets. A missing file, a
#     dependency that only exists in a sibling module, or a CGO assumption only
#     shows up on the builder.
#
# This copies exactly the paths the Dockerfile's COPY lines name into a scratch
# directory (no other repo files, so a missing COPY fails here too) and runs the
# same commands natively. Slow-ish (~a minute), so it is not part of `npm test`;
# CI runs it in the docker job.
#
# Usage: scripts/check-image-context.sh
# Exit: 0 the overlay and the binary build from the copied set, 1 otherwise.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WORK="${C11N_IMAGE_CONTEXT_DIR:-$REPO_ROOT/.stack/image-context}"
DOCKERFILE="$REPO_ROOT/deploy/c11n/Dockerfile"

log() { printf '%s\n' "$*" >&2; }

[ -f "$DOCKERFILE" ] || { log "error: $DOCKERFILE is missing"; exit 1; }

# The COPY sources of the overlay stage and the build stage, verbatim. Keep in
# sync with deploy/c11n/Dockerfile (a source added there must be added here,
# which is the point of the check).
COPY_PATHS=(
	package.json
	package-lock.json
	packages/overlay/package.json
	examples/demo-vue/package.json
	examples/demo-go-server/go.mod
	e2e/package.json
	packages/overlay
	packages/signin
	go.mod
	go.sum
	cmd
	internal
)

command -v npm >/dev/null || { log "error: npm is not on PATH"; exit 1; }
command -v go >/dev/null || { log "error: go is not on PATH (see .tool-versions)"; exit 1; }

# The ARG defaults are the pins. They are checked against .tool-versions here as
# well as in check-pins.mjs, because a drifted ARG is exactly the kind of thing
# that builds fine and ships a different toolchain than CI tested.
node_pin="$(sed -n 's/^nodejs //p' "$REPO_ROOT/.tool-versions")"
go_pin="$(sed -n 's/^golang //p' "$REPO_ROOT/.tool-versions")"
node_arg="$(sed -n 's/^ARG NODE_VERSION=//p' "$DOCKERFILE" | head -n1)"
go_arg="$(sed -n 's/^ARG GO_VERSION=//p' "$DOCKERFILE" | head -n1)"
[ "$node_arg" = "$node_pin" ] || { log "error: Dockerfile NODE_VERSION=$node_arg != .tool-versions nodejs $node_pin"; exit 1; }
[ "$go_arg" = "$go_pin" ] || { log "error: Dockerfile GO_VERSION=$go_arg != .tool-versions golang $go_pin"; exit 1; }

if grep -qE 'deploy/(caddy|pocketbase)/Dockerfile|c11n-caddy|c11n-pocketbase' "$DOCKERFILE"; then
	log "error: the Dockerfile still mentions the retired caddy/pocketbase images"
	exit 1
fi

rm -rf "$WORK"
mkdir -p "$WORK"
for path in "${COPY_PATHS[@]}"; do
	if [ ! -e "$REPO_ROOT/$path" ]; then
		log "error: the Dockerfile COPYs $path but it does not exist"
		exit 1
	fi
	mkdir -p "$WORK/$(dirname "$path")"
	if [ -d "$REPO_ROOT/$path" ]; then
		# Copy contents, not the directory itself: a manifest copied earlier
		# already created this path, and `cp -R dir dir` would nest it.
		mkdir -p "$WORK/$path"
		cp -R "$REPO_ROOT/$path/." "$WORK/$path/"
	else
		cp "$REPO_ROOT/$path" "$WORK/$path"
	fi
done

# node_modules must come from the lockfile, not from the copy.
rm -rf "$WORK/packages/overlay/node_modules" "$WORK/packages/overlay/dist"

log "check-image-context: installing from the copied manifests ($WORK)"
(cd "$WORK" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null)

log "check-image-context: building packages/overlay"
(cd "$WORK" && npm run build -w packages/overlay >/dev/null)

if [ ! -s "$WORK/packages/overlay/dist/overlay.js" ]; then
	log "error: the build produced no packages/overlay/dist/overlay.js"
	exit 1
fi

# ---- the c11n binary --------------------------------------------------------
# deploy/c11n/Dockerfile copies go.mod, cmd, internal, packages/signin and the
# overlay's embed.go + built dist, then
# `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/c11n ./cmd/c11n`
# from /src. The overlay and sign-in page are //go:embed-ed. Reproduce that from the copy: same cwd, same flags, only
# what the Dockerfile COPYs. CGO_ENABLED=0 is the image's promise (modernc
# sqlite is pure Go); if it ever stops being true, this fails here.
log "check-image-context: building cmd/c11n from the copied tree"
if ! ( cd "$WORK" \
	&& CGO_ENABLED=0 GOFLAGS=-mod=mod go build -trimpath -ldflags="-s -w" -o "$WORK/c11n" ./cmd/c11n ); then
	log "error: the c11n binary does not build from the copied tree; check the Dockerfile's COPY set and WORKDIR"
	exit 1
fi
if [ ! -s "$WORK/c11n" ]; then
	log "error: the go build produced no binary"
	exit 1
fi
if command -v file >/dev/null 2>&1 && file "$WORK/c11n" | grep -q 'dynamically linked'; then
	log "error: the binary is dynamically linked; CGO_ENABLED=0 no longer holds"
	exit 1
fi

log "check-image-context: ok - the overlay stage and the c11n binary build from their COPY sets"
