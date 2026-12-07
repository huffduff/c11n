# c11n: one image for one reviewed site.
#
# The image is ONE Go binary (`c11n`) with everything compiled in: the overlay
# bundle (built from packages/overlay and //go:embed-ed by it), the sign-in
# page (packages/signin, embedded the same way), and the PocketBase hooks and
# schema (internal/hooks, internal/migrations). There is
# no Caddy, no xcaddy, no separate PocketBase release zip: PocketBase is a Go
# module compiled into the binary.
#
# BUILD CONTEXT IS THE REPO ROOT (the overlay is an npm workspace package):
#
#   docker build -f deploy/c11n/Dockerfile -t c11n:dev .
#
# Three stages:
#   1. overlay - node builds packages/overlay/dist from the workspace
#   2. build   - go compiles the static binary (CGO_ENABLED=0, pure Go sqlite),
#                embedding the overlay dist from stage 1
#   3. runtime - alpine + ca-certificates + tzdata + the binary. Non-root,
#                read-only-rootfs ready, no file capabilities.
#
# KEEP THE ARG DEFAULTS IN SYNC WITH .tool-versions: the binary is built and
# tested with those exact toolchains, so an image built from a different Go or
# Node release ships something CI never ran (scripts/check-pins.mjs and
# scripts/check-image-context.sh fail on drift).
ARG NODE_VERSION=24.19.0
ARG GO_VERSION=1.27.2
ARG ALPINE_VERSION=3.20.10

# ---- 1. overlay bundle ------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS overlay
ARG NODE_VERSION
WORKDIR /src

# Only the manifests first, so the dependency layer is cached across source
# edits. Every workspace member's manifest is needed even though only the
# overlay is built: npm ci resolves the whole workspace tree from the root
# lockfile, and a missing member manifest makes it fail.
COPY package.json package-lock.json ./
COPY packages/overlay/package.json packages/overlay/
COPY examples/demo-vue/package.json examples/demo-vue/
COPY examples/demo-go-server/go.mod examples/demo-go-server/
COPY e2e/package.json e2e/
RUN npm ci --ignore-scripts --no-audit --no-fund

# Source of the overlay only. Its vite config emits dist/overlay.js.
COPY packages/overlay packages/overlay
RUN npm run build -w packages/overlay

# ---- 2. the c11n binary -----------------------------------------------------
# Built for the TARGET platform from the build platform: `--platform=$BUILDPLATFORM`
# with GOOS/GOARCH from the buildx TARGETOS/TARGETARCH args keeps the compile
# native for the builder (fast) and cross-compiles the static binary (pure Go,
# CGO off, so no cross toolchain is needed).
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-alpine AS build
ARG GO_VERSION
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src

# go.mod/go.sum first: the module download layer survives source edits.
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download

COPY cmd ./cmd
COPY internal ./internal
# The embedded assets: the sign-in page, and the overlay package's Go file plus
# the bundle stage 1 built (packages/overlay/dist is not in git or the context).
COPY packages/signin ./packages/signin
COPY packages/overlay/embed.go ./packages/overlay/embed.go
COPY --from=overlay /src/packages/overlay/dist ./packages/overlay/dist
# -trimpath and -s -w: no build paths and no symbol table in what we ship.
# CGO_ENABLED=0 is load-bearing: PocketBase's sqlite driver is modernc.org/sqlite
# (pure Go), so the binary is static and needs no libc in the runtime image.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-amd64} \
    go build -trimpath -ldflags="-s -w" -o /out/c11n ./cmd/c11n

# ---- 3. runtime -------------------------------------------------------------
FROM alpine:${ALPINE_VERSION}
ARG ALPINE_VERSION

# ca-certificates for the reviewed upstream's TLS and S3; tzdata so the backup
# cron's local-time fields mean what the operator wrote. The capability
# assertion below adds libcap for one layer and removes it again.
# hadolint ignore=DL3018
RUN apk add --no-cache ca-certificates tzdata \
 && mkdir -p /pb/pb_data \
 && addgroup -g 65532 -S nonroot \
 && adduser -u 65532 -S -G nonroot -H -s /sbin/nologin nonroot \
 && chown 65532:65532 /pb/pb_data

# The binary (static, root-owned, world-readable/executable). The overlay and
# sign-in page are inside it: nothing else to copy or mount.
COPY --from=build --chmod=0755 /out/c11n /usr/local/bin/c11n

# No file capabilities. The old Caddy image had cap_net_bind_service set on the
# binary by its base image, and a pod with `capabilities.drop: [ALL]` failed with
# `exec /usr/bin/caddy: operation not permitted` (execve refuses a file cap that
# is not in the bounding set). c11n binds 8080/8090, both unprivileged, so it
# needs none - and the build fails if one ever appears. libcap is installed only
# for this assertion and removed in the same layer.
# hadolint ignore=DL3018
RUN apk add --no-cache libcap \
 && test -z "$(getcap /usr/local/bin/c11n)" \
 && apk del libcap >/dev/null

# C11N_DATA_DIR is the default --dir for every command (serve, invite,
# superuser, migrate), so `kubectl exec ... c11n invite <email>` opens the
# server's database without a flag.
ENV TZ=UTC \
    C11N_ADMIN_ADDR=0.0.0.0:8090 \
    C11N_DATA_DIR=/pb/pb_data

# 8080 is the public proxy (the review host); 8090 is the raw PocketBase mux
# (admin UI, superuser API) and must never be published by the review Ingress.
EXPOSE 8080 8090

# The binary is the ENTRYPOINT and the default arguments the CMD. The split is
# load-bearing in Kubernetes: a container's `args` REPLACE the image CMD and
# leave the ENTRYPOINT alone. With a single CMD naming the binary, `args: [serve,
# ...]` makes the kubelet exec `serve` itself - the `exec: "serve": executable
# file not found in $PATH` crash-loop this chart hit on k3s before.
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/c11n"]
CMD ["serve", "--http=0.0.0.0:8080"]
