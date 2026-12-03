#!/usr/bin/env bash
# scripts/cluster/install-closedcloud.sh - install c11n on a closedcloud test
# cluster, with a real upstream, and print the owner sign-in link.
#
#   1. builds the ONE c11n image in the cluster builder
#        c11n       from deploy/c11n/Dockerfile (repo-root context)
#      plus the test upstream
#        c11n-demo  from examples/demo-go-server/Dockerfile
#   2. applies the demo upstream (Deployment + Service "demo")
#   3. helm upgrade --install the chart, plain http behind Traefik
#   4. waits for the one StatefulSet and reads the owner bootstrap line
#   5. prints the owner link, the port-forwards and the admin UI note
#
# ONE WORKLOAD: StatefulSet <fullname> runs one pod - PocketBase on 8090 (raw
# mux: admin UI, superuser API) and the public proxy on 8080, in one binary
# (plan D5). The chart's NetworkPolicy is ON by default and k3s enforces it.
#
# HOST-NETWORK INGRESS: Traefik on k3s/closedcloud runs with hostNetwork: true,
# so its requests reach the pod from the NODE's IP. No namespaceSelector can
# match that (a host-network pod has no pod IP), and the policy would 502 every
# request with the pod Ready. This script probes the Traefik pod's
# spec.hostNetwork and, when true, admits each node's InternalIP plus its
# podCIDR network and .1 address as /32s (on flannel that is the real source).
#
# IMAGES ARE PINNED BY DIGEST when `closedcloud build` returns one; the tag
# carries an epoch otherwise, because a bare short sha is a moving tag and a
# rebuild would be masked by IfNotPresent.
#
# The PocketBase admin UI is NOT published unless ADMIN_INGRESS=1.
#
# It NEVER runs `closedcloud up`, `down` or `scale`, and never touches TLS:
# tls.mode=none is deliberate (Traefik serves plain http here), and the session
# cookie is not Secure because it follows the public URL's scheme.
#
# USAGE:
#   scripts/cluster/install-closedcloud.sh
#   DRY_RUN=1 scripts/cluster/install-closedcloud.sh   # print the commands
#
# OVERRIDES:
#   RELEASE=c11n  NAMESPACE=c11n  HOST=c11n.closedcloud.test
#   OWNER_EMAIL=owner@c11n.test  TAG=<git short sha>-<epoch>
#   UPSTREAM_URL=http://demo:15174  SKIP_BUILD=1  ADMIN_INGRESS=1
#   NETWORK_POLICY=0  INGRESS_HOST_NETWORK=1|0  E2E_PORT_FORWARD=1
#   PUBLIC_PORT=28080  ADMIN_PORT=28090   (local port-forwards; the local e2e
#     stack of another agent owns 18080/18090, so cluster forwards use 28080/28090)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

RELEASE="${RELEASE:-c11n}"
NAMESPACE="${NAMESPACE:-c11n}"
HOST="${HOST:-c11n.closedcloud.test}"
ADMIN_HOST="${ADMIN_HOST:-admin.${HOST}}"
OWNER_EMAIL="${OWNER_EMAIL:-owner@c11n.test}"
UPSTREAM_URL="${UPSTREAM_URL:-http://demo:15174}"
DRY_RUN="${DRY_RUN:-0}"
SKIP_BUILD="${SKIP_BUILD:-0}"
ADMIN_INGRESS="${ADMIN_INGRESS:-0}"
NETWORK_POLICY="${NETWORK_POLICY:-1}"
E2E_PORT_FORWARD="${E2E_PORT_FORWARD:-0}"
INGRESS_HOST_NETWORK="${INGRESS_HOST_NETWORK:-}"
PUBLIC_PORT="${PUBLIC_PORT:-28080}"
ADMIN_PORT="${ADMIN_PORT:-28090}"

case "$RELEASE" in
*c11n*) FULLNAME="$RELEASE" ;;
*) FULLNAME="$RELEASE-c11n" ;;
esac

TAG="${TAG:-$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)-$(date +%s)}"

OUT="${OUT:-${TMPDIR:-/tmp}/c11n-cluster-install}"
JSON_GET="$REPO_ROOT/scripts/cluster/json-get.mjs"

log() { printf '%s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

run() {
	printf '+ %s\n' "$*" >&2
	[ "$DRY_RUN" = 1 ] && return 0
	"$@"
}

[ -n "${KUBECONFIG:-}" ] || die "KUBECONFIG is not set; run 'closedcloud up' first (this script never does)"
command -v kubectl >/dev/null || die "kubectl is not on PATH"
command -v helm >/dev/null || die "helm is not on PATH"
command -v node >/dev/null || die "node is not on PATH (json-get.mjs needs it)"
[ -f "$REPO_ROOT/deploy/helm/c11n/Chart.yaml" ] || die "chart missing at deploy/helm/c11n"

mkdir -p "$OUT"
log "c11n install: release=$RELEASE namespace=$NAMESPACE host=$HOST tag=$TAG dry_run=$DRY_RUN"

BUILD_REPO=""
BUILD_TAG=""
BUILD_DIGEST=""

# build_image <name> <context> <dockerfile|""> <tag>
build_image() {
	local name="$1" context="$2" dockerfile="$3" tag="$4" json
	json="$OUT/$name.json"
	BUILD_REPO=""
	BUILD_TAG=""
	BUILD_DIGEST=""

	if [ "$DRY_RUN" = 1 ]; then
		if [ -n "$dockerfile" ]; then
			printf '+ closedcloud build %s -f %s -t %s:%s > %s\n' "$context" "$dockerfile" "$name" "$tag" "$json" >&2
		else
			printf '+ closedcloud build %s -t %s:%s > %s\n' "$context" "$name" "$tag" "$json" >&2
		fi
		BUILD_REPO="registry.closedcloud.internal/$name"
		BUILD_TAG="$tag"
		return 0
	fi

	if [ "$SKIP_BUILD" = 1 ] && [ -s "$json" ]; then
		log "reusing $json (SKIP_BUILD=1)"
	else
		if [ -n "$dockerfile" ]; then
			(cd "$REPO_ROOT" && closedcloud build "$context" -f "$dockerfile" -t "$name:$tag") >"$json"
		else
			(cd "$REPO_ROOT" && closedcloud build "$context" -t "$name:$tag") >"$json"
		fi
	fi

	BUILD_REPO="$(node "$JSON_GET" repository "$json")"
	BUILD_TAG="$(node "$JSON_GET" tag "$json")"
	BUILD_DIGEST="$(node "$JSON_GET" reference "$json" 2>/dev/null | sed -n 's/.*@\(sha256:[0-9a-f]\{64\}\)$/\1/p' || true)"
	log "$name -> $BUILD_REPO:$BUILD_TAG${BUILD_DIGEST:+ (digest $BUILD_DIGEST)}"
}

# ---- 1. images -------------------------------------------------------------
build_image c11n . deploy/c11n/Dockerfile "$TAG"
C11N_REPO="$BUILD_REPO"
C11N_TAG="$BUILD_TAG"
C11N_DIGEST="$BUILD_DIGEST"

build_image c11n-demo . examples/demo-go-server/Dockerfile "$TAG"
DEMO_REPO="$BUILD_REPO"
DEMO_TAG="$BUILD_TAG"
DEMO_DIGEST="$BUILD_DIGEST"

DEMO_IMAGE="$DEMO_REPO:$DEMO_TAG"
if [ -n "$DEMO_DIGEST" ]; then
	DEMO_IMAGE="$DEMO_REPO@$DEMO_DIGEST"
fi

# ---- 2. the demo upstream --------------------------------------------------
# The namespace has to exist before the demo manifest (helm --create-namespace
# comes later); creating it here also keeps this script inside the c11n-*
# namespaces it is allowed to touch.
if [ "$DRY_RUN" = 1 ]; then
	printf '+ kubectl create namespace %s   # only if missing\n' "$NAMESPACE" >&2
elif ! kubectl get namespace "$NAMESPACE" >/dev/null 2>&1; then
	run kubectl create namespace "$NAMESPACE"
fi

demo_manifest="$OUT/demo-upstream.yaml"
if [ "$DRY_RUN" = 1 ]; then
	printf '+ sed s|__DEMO_IMAGE__|%s| scripts/cluster/demo-upstream.yaml | kubectl apply -n %s -f -\n' \
		"$DEMO_IMAGE" "$NAMESPACE" >&2
else
	sed "s|__DEMO_IMAGE__|$DEMO_IMAGE|" "$REPO_ROOT/scripts/cluster/demo-upstream.yaml" >"$demo_manifest"
	run kubectl apply -n "$NAMESPACE" -f "$demo_manifest"
	run kubectl rollout status deploy/demo -n "$NAMESPACE" --timeout=180s
fi

# ---- 3. the chart ----------------------------------------------------------
IMAGE_ARGS=(--set "image.repository=$C11N_REPO")
if [ -n "$C11N_DIGEST" ]; then
	IMAGE_ARGS+=(--set "image.digest=$C11N_DIGEST")
else
	IMAGE_ARGS+=(--set "image.tag=$C11N_TAG")
fi

ADMIN_ARGS=()
if [ "$ADMIN_INGRESS" = 1 ]; then
	ADMIN_ARGS+=(--set "adminIngress.enabled=true" --set "adminIngress.host=$ADMIN_HOST")
fi

ingress_is_host_network() {
	local out
	out="$(kubectl -n kube-system get pods -l app.kubernetes.io/name=traefik \
		-o jsonpath='{.items[*].spec.hostNetwork}' 2>/dev/null || true)"
	case "$out" in
	*true*) return 0 ;;
	*) return 1 ;;
	esac
}

node_internal_ips() {
	kubectl get nodes \
		-o jsonpath='{.items[*].status.addresses[?(@.type=="InternalIP")].address}' 2>/dev/null || true
}

node_pod_cidrs() {
	kubectl get nodes -o jsonpath='{.items[*].spec.podCIDR}' 2>/dev/null || true
}

# "10.42.1.0/24" -> "10.42.1.0/32,10.42.1.1/32" (network + first host)
pod_cidr_gateways() {
	local net="${1%/*}" a b c d
	IFS=. read -r a b c d <<<"$net"
	printf '%s.%s.%s.%s/32,%s.%s.%s.%s/32' "$a" "$b" "$c" "$d" "$a" "$b" "$c" "$((d + 1))"
}

NETPOL_ARGS=()
if [ "$NETWORK_POLICY" != 1 ]; then
	NETPOL_ARGS+=(--set "networkPolicy.enabled=false")
else
	HOST_NETWORK="$INGRESS_HOST_NETWORK"
	if [ "$DRY_RUN" = 1 ]; then
		printf '+ kubectl -n kube-system get pods -l app.kubernetes.io/name=traefik -o jsonpath={.items[*].spec.hostNetwork}\n' >&2
		if [ -z "$HOST_NETWORK" ]; then
			printf '  # dry run: cluster not queried. If that prints true, the real run also sets\n' >&2
			printf '  # networkPolicy.additionalAllowedCidrs to the nodes InternalIPs (/32).\n' >&2
		fi
	elif [ -z "$HOST_NETWORK" ]; then
		if ingress_is_host_network; then
			HOST_NETWORK=1
		else
			HOST_NETWORK=0
		fi
		log "ingress: hostNetwork=$HOST_NETWORK"
	fi

	if [ "$HOST_NETWORK" = 1 ]; then
		if [ "$DRY_RUN" = 1 ]; then
			printf '+ kubectl get nodes -o jsonpath={.items[*].status.addresses[?(@.type=="InternalIP")].address}\n' >&2
			printf '+ kubectl get nodes -o jsonpath={.items[*].spec.podCIDR}\n' >&2
			NETPOL_ARGS+=(--set "networkPolicy.additionalAllowedCidrs={<node InternalIP>/32,<podCIDR net>/32,<podCIDR gw>/32,...}")
		else
			NODE_IPS="$(node_internal_ips)"
			[ -n "$NODE_IPS" ] || die "the ingress runs with hostNetwork but 'kubectl get nodes' returned no InternalIP; set networkPolicy.additionalAllowedCidrs yourself"
			NODE_CIDRS=""
			for ip in $NODE_IPS; do
				NODE_CIDRS="${NODE_CIDRS:+$NODE_CIDRS,}$ip/32"
			done
			for pc in $(node_pod_cidrs); do
				case "$pc" in *:*) continue ;; esac
				NODE_CIDRS="$NODE_CIDRS,$(pod_cidr_gateways "$pc")"
			done
			NETPOL_ARGS+=(--set "networkPolicy.additionalAllowedCidrs={$NODE_CIDRS}")
			log "ingress: hostNetwork=true; admitting node addresses: $NODE_CIDRS"
		fi
	fi
fi

PUBLIC_URL="http://$HOST"
if [ "$E2E_PORT_FORWARD" = 1 ]; then
	PUBLIC_URL="http://127.0.0.1:$PUBLIC_PORT"
fi

run helm upgrade --install "$RELEASE" "$REPO_ROOT/deploy/helm/c11n" \
	--namespace "$NAMESPACE" --create-namespace \
	--wait --timeout 10m \
	--set "host=$HOST" \
	--set "publicUrl=$PUBLIC_URL" \
	--set "upstream.url=$UPSTREAM_URL" \
	--set "upstream.tls=verify" \
	--set "owner.email=$OWNER_EMAIL" \
	--set "ingress.className=traefik" \
	--set "tls.mode=none" \
	--set "persistence.storageClass=gp3" \
	--set "persistence.size=1Gi" \
	"${IMAGE_ARGS[@]}" \
	"${ADMIN_ARGS[@]}" \
	"${NETPOL_ARGS[@]}" \
	--set "resources.requests.cpu=25m" \
	--set "resources.requests.memory=96Mi" \
	--set "resources.limits.memory=320Mi"

# ---- 4. the one workload ---------------------------------------------------
run kubectl rollout status "statefulset/$FULLNAME" -n "$NAMESPACE" --timeout=300s

# ---- 5. the owner link -----------------------------------------------------
# Printed on the first HTTP request the binary serves (the startup probe is
# usually that request), so it is normally there by the time --wait returns.
owner_link() {
	local i out
	for i in $(seq 1 40); do
		out="$(kubectl logs "statefulset/$FULLNAME" -n "$NAMESPACE" -c c11n 2>/dev/null | grep -m1 'c11n bootstrap: owner invite' || true)"
		if [ -n "$out" ]; then
			printf '%s\n' "$out"
			return 0
		fi
		sleep 1
	done
	return 1
}

printf '\n'
if [ "$DRY_RUN" = 1 ]; then
	printf 'DRY RUN: nothing was built or installed. Re-run without DRY_RUN=1.\n'
	printf '\nOn the cluster the owner link is:\n'
	printf "  kubectl logs statefulset/%s -n %s -c c11n | grep 'c11n bootstrap'\n" "$FULLNAME" "$NAMESPACE"
	printf '\nAnd the two port-forwards (scripts/cluster/port-forward.sh keeps them alive\nacross a rollout; two different Services, so two commands):\n'
	printf "  scripts/cluster/port-forward.sh svc/%s %s:8080\n" "$FULLNAME" "$PUBLIC_PORT"
	printf "  scripts/cluster/port-forward.sh svc/%s-admin %s:8090\n" "$FULLNAME" "$ADMIN_PORT"
	exit 0
fi

printf 'c11n installed: %s\n' "$RELEASE"
printf '  review URL:  http://%s/  (via Traefik at the cluster address)\n' "$HOST"
if [ "$E2E_PORT_FORWARD" = 1 ]; then
	printf '  e2e:         external mode configured for http://127.0.0.1:%s (cookie follows publicUrl: not Secure)\n' "$PUBLIC_PORT"
	printf '               scripts/cluster/e2e-against-ingress.md\n'
fi
if [ "$ADMIN_INGRESS" = 1 ]; then
	printf '  admin UI:    http://%s/_/  (ADMIN_INGRESS=1; prefer a port-forward in real use)\n' "$ADMIN_HOST"
else
	printf '  admin UI:    not published (ADMIN_INGRESS=0); use the port-forward below\n'
fi
printf '  port-forward (review): scripts/cluster/port-forward.sh svc/%s %s:8080\n' "$FULLNAME" "$PUBLIC_PORT"
printf '  port-forward (admin):  scripts/cluster/port-forward.sh svc/%s-admin %s:8090\n' "$FULLNAME" "$ADMIN_PORT"
printf '  network policy: %s (ingressNamespace=kube-system)\n' "$([ "$NETWORK_POLICY" = 1 ] && printf 'ON (default)' || printf 'OFF (NETWORK_POLICY=0)')"
printf '\n'
if link_line="$(owner_link)"; then
	printf 'OWNER SIGN-IN LINK (single use, copy it now):\n'
	printf '  %s\n' "${link_line##*: }"
else
	printf 'No bootstrap line yet. Get it with:\n'
	printf "  kubectl logs statefulset/%s -n %s -c c11n | grep 'c11n bootstrap'\n" "$FULLNAME" "$NAMESPACE"
fi
printf '\nNext: scripts/cluster/e2e-against-ingress.md (run the Playwright suite against this install).\n'
