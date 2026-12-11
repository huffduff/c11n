# c11n on Kubernetes: runbook

One c11n release per reviewed site (ADR 0005). A release is **one workload** —
a single-replica StatefulSet running the `c11n` binary, which is PocketBase
(embedded as a library, with c11n's Go hooks and schema), the public proxy,
the session gate and the overlay injection in one process — with `pb_data` on
its own claim, fronted by one Ingress and closed by one NetworkPolicy that is
on by default.

This is the operating manual. The chart is `deploy/helm/c11n`; its `values.yaml`
documents every knob, and `templates/NOTES.txt` repeats the three commands you
need right after an install.

Throughout, `<ns>` is the namespace and `<host>` the review hostname, and the
commands use the names a release called `c11n` produces. Read the next section
before copying one.

## Object names (why they are `c11n-…`, not `<release>-c11n-…`)

Every object name comes from Helm's `fullname`, which is the **release name**
when that already contains the chart name, and `<release>-c11n` otherwise:

| Object | Release `c11n` | Release `c11n-acme` |
|---|---|---|
| StatefulSet (and its pod) | `c11n`, `c11n-0` | `c11n-acme`, `c11n-acme-0` |
| container | `c11n` | `c11n` |
| Services | `c11n`, `c11n-admin`, `c11n-headless` | `c11n-acme`, `c11n-acme-admin`, `c11n-acme-headless` |
| Ingress | `c11n` | `c11n-acme` |
| admin Ingress | `c11n-admin` | `c11n-acme-admin` |
| NetworkPolicy | `c11n` | `c11n-acme` |
| pb_data claim | `pb-data-c11n-0` | `pb-data-c11n-acme-0` |
| credentials Secret | `c11n-secrets` | `c11n-acme-secrets` |

Naming rules worth knowing:

- The **Ingress** keeps the bare fullname (`c11n`), because it is the review
  host's front door and its name is the one people already type; its backend is
  the `c11n` Service on 8080.
- The workload and its public Service keep the bare fullname too. Everything
  else is component-suffixed (`-admin`, `-headless`). A release named `c11n`
  therefore has a StatefulSet `c11n` (there is no `c11n-c11n`). If your release
  is named differently, substitute that fullname; `helm template <release>
  deploy/helm/c11n --set host=… --set upstream.url=… | grep
  '^  name:'` prints the exact set.
- The **claim** name is derived by Kubernetes from the StatefulSet
  (`<template>-<sts>-<ordinal>`), not chosen by the chart: it changes if you
  rename the release. Adopting an existing volume after a rename needs a manual
  `kubectl patch pvc … volumeName: …` — see §10.

---

## 1. Install

Prerequisites: a cluster with an Ingress controller, a default (or named) RWO
block StorageClass, and the image. The image comes from GHCR, built per tag by
`.github/workflows/release.yml`:

- `ghcr.io/huffduff/c11n:<version>`

The chart defaults the repository to GHCR and the tag to `appVersion`, so a
chart release installs the matching image with no image values. A private GHCR
package needs `imagePullSecrets` set to a pull secret in the namespace.

**Bump `deploy/helm/c11n/Chart.yaml` before tagging.** `version` and
`appVersion` must both equal the tag without its `v` (`v1.2.3` → `1.2.3`):
`appVersion` is the image tag the chart installs, so a tag cut without the bump
would deploy the previous release's image. The `chart` job in
`.github/workflows/release.yml` fails the release (before any image is pushed)
when they disagree.

```sh
helm upgrade --install c11n deploy/helm/c11n \
  --namespace <ns> --create-namespace \
  --set host=review.example.com \
  --set upstream.url=https://staging.example.com \
  --set ingress.className=traefik \
  --set tls.mode=certManager \
  --set tls.issuer=letsencrypt-prod \
  --set persistence.storageClass=gp3 \
  --set persistence.size=10Gi \
  --wait --timeout 10m
```

It creates one `c11n` StatefulSet, the `c11n` Service on 8080, the
`c11n-admin` Service on 8090 and the `c11n-headless` Service that governs the
StatefulSet; the claim (`pb-data-c11n-0`) is created empty on first boot. The
NetworkPolicy is on: leave `networkPolicy.ingressNamespace` at `kube-system` on
k3s/Traefik, set it to `ingress-nginx` on ingress-nginx, or the review host
answers 504 (see §9). If the controller runs with `hostNetwork: true` (Traefik
on k3s and closedcloud does), also set `networkPolicy.additionalAllowedCidrs`
to the node CIDR / InternalIPs — otherwise the policy 502s it. The cluster
install script detects that case and does it for you.

Two values are required and the render fails without them (by design, with a
message naming the value): `host`, `upstream.url`. The first owner is not a
value: create them with `c11n invite` after the install (§2).

Where the environment differs, it is a value — nothing is hardcoded:

| What | Values |
|---|---|
| hostname / origin in invite links | `host`, `publicUrl` (default `https://<host>`) |
| ingress class and extra annotations | `ingress.className`, `ingress.annotations` |
| TLS | `tls.mode`: `certManager` (+`tls.issuer`), `existingSecret` (+`tls.secretName`), `none` (requires `publicUrl`) |
| admin UI TLS | `adminIngress.tls.secretName` (default `<adminHost>-tls`, never the review host's Secret) |
| storage | `persistence.storageClass` (empty = cluster default), `persistence.size` |
| the reviewed site | `upstream.url`, `upstream.tls` (`verify`\|`insecure`) |
| identity | `session.ttlDays`, `invite.ttlHours`, `invite.ratePerHour` (the cookie is Secure unless `publicUrl` is an explicit http URL) |
| backups | `backup.cron`, `backup.keep`, `backup.s3.*` |
| mail (inert until post-MVP) | `smtp.*` |
| the image | `image.repository`, `image.tag`, `image.digest`, `image.pullPolicy` |
| admin UI exposure | `adminIngress.enabled` (default false), `adminIngress.host` |
| network policy | `networkPolicy.enabled` (default **true**), `networkPolicy.ingressNamespace` (default `kube-system`), `networkPolicy.ingressPodSelector`, `networkPolicy.additionalAllowedCidrs` (required for a `hostNetwork` ingress controller) |
| sizing / placement | `resources`, `nodeSelector`, `tolerations`, `affinity` (one pod, so no per-component overrides) |

On a disposable test cluster (closedcloud),
`scripts/cluster/install-closedcloud.sh` does the whole install, including
building the image in-cluster. It pins the image by digest
(`closedcloud build`'s `reference`) so a rebuild of the same commit is never
masked by `IfNotPresent`, and it leaves the admin Ingress **off**
(`ADMIN_INGRESS=1` turns it on) — the port-forward below is the default way in.

## 2. The first owner (the only way in)

There is no password, no sign-up and no admin UI on the review host, and the
server **never prints a sign-in link**: a link in the pod log would be a
working credential in every log pipeline it reaches. A fresh install has no
users at all. Create the first owner and get their link in the running
container:

```sh
kubectl exec statefulset/c11n -n <ns> -c c11n -- \
  c11n invite you@example.com --role owner
```

No `--dir` is needed: the container sets `C11N_DATA_DIR=/pb/pb_data`, the
default data directory of every `c11n` command, and `kubectl exec` inherits
it. The link is the only thing on stdout (a one-line summary goes to stderr), so
`LINK=$(kubectl exec … )` works. It is not written to the container log: exec
output is not container output. The database stores only its sha256; it is
single use and expires after `invite.ttlHours` (72 h default).

Lost the link, or it expired? Run the command again, without `--role` if you
like (an existing user keeps their role; a new one becomes a `client`). That
also closes the user's older unused links.

`--name "Ann Lee"` names a new user; without it the name comes from the email
(`ann.lee@…` → "Ann Lee"). An existing user's name is never changed by an
invite. Either way, the person confirms or changes it the first time they sign
in, and can edit it later from their avatar's menu.

The start-up log says what to run:

```
c11n 0.40.6 is serving
  review site: https://review.example.com
  listening on: http://127.0.0.1:8080
  upstream (tls=verify): https://staging.example.com
  get a sign-in link: /usr/local/bin/c11n invite EMAIL --role owner
  admin UI (superusers only, keep private): http://127.0.0.1:8090/_/
```

(`listening on` and the admin UI are the pod's own addresses; reach them
through the Ingress and a port-forward.)

Open the link and click **Continue to review**. The token stays in the URL
fragment, so a link preview or an email scanner cannot spend it.

## 3. Inviting people

Owners and team members invite from the overlay's **People** dialog (the
avatars in the toolbar), which also lists members and revokes them. The MVP
is copy-the-link: the overlay shows a URL you pass on through Slack or email.
There is no outbound mail yet, and `smtp.*` values are wired into the environment
but nothing reads them (ADR 0006, MVP scope).

Invites are single use and last `invite.ttlHours`; `invite.ratePerHour` caps how
many one person can mint per hour (default 30). Unknown emails get the same
answer as known ones, so the form reveals nothing about who is invited.

## 4. Upgrade

There is one workload, so an upgrade replaces the pod and restarts the
database. That is the accepted cost of one binary (ADR 0011). Measured on k3s
during the packaging task: about **12 seconds** of sign-in unavailability.

| What changed | What rolls | Outage |
|---|---|---|
| `host`, `publicUrl`, `upstream.*`, `owner.*`, `session.*`, `invite.*`, `backup.*`, `smtp.*`, `image.*` | the one StatefulSet (its `checksum/config` moves), or the image | **the pod is replaced**: old pod deleted, new pod starts, migrations run, PocketBase boots. The public listener binds and readiness (`/__c11n/auth/`) returns before migrations finish, so the sign-in page comes back first; gated routes 401/502 until the database is up — about 12 s on k3s |
| `tls.*`, `ingress.*`, `adminIngress.*`, `networkPolicy.*` | only the Ingress / NetworkPolicy objects | none: no pod template changes |
| `resources` / `nodeSelector` / `tolerations` / `affinity` | the pod spec | as above |
| `persistence.size` | nothing (deliberately not in `checksum/config`) | none, and it does **not** resize an existing claim (see §5) |

`checksum/config` covers what the process reads at start-up, so a values edit
that the binary never reads does not restart it. `scripts/check-chart.mjs`
asserts this.

```sh
# 1. the new image exists (a v* tag builds it)
helm upgrade c11n deploy/helm/c11n -n <ns> --reuse-values \
  --set image.tag=1.2.3 \
  --wait --timeout 10m
```

- `--reuse-values` keeps the site's configuration; only the tag changes. (A
  fresh `-f site-values.yaml` is better practice if you keep one per site.)
- PocketBase migrations are forward-only and run at boot; the startup probe
  allows ~2 minutes for them. **Back up before an upgrade** (§5) if the release
  notes mention a migration.
- Verify: `curl -sI https://<host>/__c11n/auth/` → 200; `https://<host>/`
  redirects to the sign-in page when signed out; a signed-in page loads the
  overlay.
- Roll back only with a compatible older image AND a database backup: an older
  image against a newer schema is not supported by PocketBase.
- The pod is a StatefulSet with `replicas: 1` hardcoded (SQLite, one writer).
  Do not scale it: two pods on one volume corrupt it, two pods on two volumes
  are two different review sites. There is no PDB to configure.

## 5. Backup and restore

### 5.1 Scheduled backups to S3 (optional, recommended)

PocketBase's own backup machinery, configured from values and applied by
the c11n binary (`server/internal/hooks`) once, at start-up:

```yaml
backup:
  cron: "0 3 * * *"      # standard 5-field cron; empty = off (the default)
  keep: 14               # how many zips stay in the bucket
  s3:
    endpoint: https://s3.eu-central-1.amazonaws.com   # MinIO: https://minio:9000
    bucket: c11n-review-example
    region: eu-central-1
    accessKey: …
    secretKey: …
    forcePathStyle: false   # true for MinIO and most non-AWS S3
```

- The access key and secret land in a chart-managed Secret, not in the pod spec;
  the binary never logs either (only bucket/endpoint/region/cron/keep).
- These values are then the source of truth: the hook re-applies them on every
  pod start, so a change made on the admin UI's Backups page is **reverted by
  the next restart**. Change the values and `helm upgrade`.
- Each run uploads a zip of `pb_data` (database + uploads) and prunes to `keep`.
- What this is **not**: it is not a restore, and it does not back up the PVC's
  other files. It is also inside the same failure domain as the pod's credentials
  — keep a second, independent copy of critical sites (bucket versioning, or a
  `kubectl cp` of a manual backup, see 5.2).

Check it worked: `kubectl exec statefulset/c11n -c c11n -- ls /pb/pb_data/backups`
(local copies are kept too) and look in the bucket. Failures show in the
container log (`kubectl logs … -c c11n | grep -i backup`).

The claim does **not** grow when `persistence.size` changes: a StatefulSet's
`volumeClaimTemplates` is only read when the claim is created. To grow it, patch
the claim for a StorageClass that allows expansion:

```sh
kubectl patch pvc pb-data-c11n-0 -n <ns> -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'
```

and leave `persistence.size` in step so a later re-create matches.

### 5.2 A manual backup (admin UI, no S3 needed)

```sh
kubectl port-forward svc/c11n-admin -n <ns> 8090:8090
# open http://127.0.0.1:8090/_/  (superuser account, see §8)
# Settings → Backups → "Create backup", then download the zip
```

Or over the API, which is what the CI check does (`scripts/check-backups.mjs`):

```sh
TOKEN=$(curl -s -X POST http://127.0.0.1:8090/api/collections/_superusers/auth-with-password \
  -H 'content-type: application/json' \
  -d '{"identity":"su@example.com","password":"…"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
curl -s -X POST http://127.0.0.1:8090/api/backups -H "authorization: $TOKEN"
curl -s http://127.0.0.1:8090/api/backups -H "authorization: $TOKEN"
```

### 5.3 Restore

A restore **replaces all of `pb_data`** with the zip's contents and restarts
PocketBase. Anyone signed in with a session minted after the backup will find it
gone; that is expected.

1. Back up the current state first (5.2) — a restore is not undoable.
2. Put the zip where PocketBase can see it. The two practical routes:
   - **Admin UI / API**: upload the zip in Settings → Backups (or
     `POST /api/backups/upload`), then click **Restore** (or
     `POST /api/backups/<key>/restore`).
   - **Copy the file in**: `kubectl cp ./pb_backup_….zip <ns>/<pod>:/pb/pb_data/backups/ -c c11n`
     (the pod runs as uid 65532; the directory is writable by it).
3. Restore. It is asynchronous: PocketBase unpacks the zip and re-execs. Watch
   for restarts and a second "c11n … is serving" banner:
   `kubectl logs -f statefulset/c11n -c c11n`.
4. Verify: sign in with the owner link from that backup (it was single use, so
   mint a new one — §8), and check the overlays' comments are the expected set.
5. A restore of a backup taken on a **different image version** runs that
   version's migrations on the next boot, exactly like an upgrade.

## 6. Rotating secrets

| Secret | Where it lives | How to rotate |
|---|---|---|
| S3 access key / secret | chart Secret `c11n-secrets` (from values) | change `backup.s3.accessKey/secretKey`, `helm upgrade --reuse-values --set …`; the hook re-applies settings on the next pod start (it is a one-shot per process) |
| PocketBase superuser password | the database | admin UI → superuser → change password, or `kubectl exec statefulset/c11n -c c11n -- c11n superuser update <email> <password>` |
| SMTP password | chart Secret (inert today) | change the value; nothing reads it yet |
| Session cookies | — | rotate `session.ttlDays` (shorter sessions) and restart; existing cookies keep their original expiry. There is no server-side session revocation: a stolen cookie is valid until it expires. Removing the user does invalidate it (the gate re-reads the user). |
| Invite links | database rows | they are single use and expire; delete unused rows to revoke them |

Rotating a chart value is a `helm upgrade`, and it replaces the one pod: every
value the binary reads (including the S3 credentials) is in `checksum/config`.
So rotation is a short outage of the gated routes; the sign-in page returns as
soon as the new pod's public listener is up. See §4.

## 7. Reaching the PocketBase admin UI

The admin UI is **not** on the review host: the public listener answers 404 for
`/__c11n/pb/_/*` on purpose. Use a port-forward to the `-admin` Service, which
is the raw PocketBase mux on 8090:

```sh
kubectl port-forward svc/c11n-admin -n <ns> 8090:8090
# http://127.0.0.1:8090/_/
```

`adminIngress.enabled=true` exists for operators who need it published, but it
puts the superuser login on a real hostname with no gate in front of it. If you
use it, put TLS, an IP allowlist or an auth proxy in front, and turn it off
when you are done. Its Ingress gets its own TLS Secret (`<adminHost>-tls` by
default): cert-manager keeps one certificate per Secret, so it must not share
the review host's. It is also the **only** thing that makes the chart's
NetworkPolicy open 8090 to the ingress controller (see §9).

PocketBase's admin Service is ClusterIP, but internal-only is a *network* fact,
not a Service-type one: subject to the CNI, any pod in the cluster can dial
`c11n-admin.<ns>.svc:8090` and use the PocketBase API. That is exactly what the
NetworkPolicy prevents — without `adminIngress.enabled` there is no rule for
8090 at all.

Superuser accounts are separate from c11n users: the owner and reviewers do not
have admin UI accounts.

## 8. The owner lost their link / there is no owner

There is no email channel. An owner or team member can mint a fresh link from
the overlay (**Invite** → same email → copy the link).

If nobody can sign in (or the owner account is gone), mint one from the pod:

```sh
kubectl exec statefulset/c11n -n <ns> -c c11n -- \
  c11n invite you@example.com --role owner
```

`c11n invite` writes the database directly, so it needs no superuser and no
port-forward. It skips the inviter role table (ADR 0008) because whoever can
exec into the pod already holds the database.

## 9. Troubleshooting

### Sign-in loops, or every page bounces to `/__c11n/auth/`

Symptom: the sign-in page works, the claim appears to succeed, and the next page
sends you straight back.

1. **Plain http with a public URL that says https.** The cookie is Secure
   unless `C11N_PUBLIC_URL` is an explicit `http://` URL (unset defaults to
   Secure). If the deployment's public URL says `https://` but the origin
   reviewers actually visit is plain http, the browser stores nothing: every
   request arrives anonymous, so every page redirects to sign-in. Check the
   scheme in `publicUrl`. Browsers exempt `localhost` and `127.0.0.1` from the
   Secure rule (Chromium; WebKit does not, which is why a mismatched flag shows
   up as "WebKit only" sign-in failure). A `tls.mode=none` render refuses to
   start without `publicUrl`, precisely so this cannot be guessed wrong.
2. **`publicUrl` does not match the origin users visit.** Invite links are
   absolute; a link minted for `https://a.example.com` used on
   `http://b.example.com` has a mismatched `Origin` and the claim is refused
   (that is the CSRF check doing its job).
3. **The cookie is dropped somewhere in between.** A proxy or CDN in front of the
   Ingress that strips `Set-Cookie`, or terminates TLS and does not forward
   `X-Forwarded-Proto`, produces the same loop.
4. **Stale page from cache.** Gated HTML is `private, no-store`; if a page is
   being served from a cache anyway, that cache is misconfigured.

Diagnose from inside the pod. Both listeners are in it, so one `kubectl exec`
sees the public half and the PocketBase half:

```sh
kubectl exec statefulset/c11n -c c11n -- wget -qO- --header 'Host: <host>' http://127.0.0.1:8080/__c11n/auth/
kubectl exec statefulset/c11n -c c11n -- wget -qO- http://127.0.0.1:8090/api/health
kubectl logs statefulset/c11n -c c11n | tail -50   # claim refusals are logged
```

### 504 from the ingress, or a timeout, with the pod Ready

The classic NetworkPolicy failure: the pod is healthy (its probes are local),
but the ingress controller cannot reach 8080, so every request times out or
504s.

1. **Wrong ingress namespace.** `networkPolicy.ingressNamespace` must be the
   namespace the controller's *pods* run in — `kube-system` on k3s/Traefik (the
   chart's default), `ingress-nginx` on ingress-nginx. Check with
   `kubectl get pods -A | grep -Ei 'traefik|ingress'` and fix the value.
2. **The controller runs with `hostNetwork: true`.** Traefik on k3s and
   closedcloud does. A host-network pod has no pod IP, so a `namespaceSelector`
   can never match its traffic. Every request 502s (Traefik reports the upstream
   connect failure) with the pod Ready, and the container log shows nothing —
   the packet never reached it.

   **The source address the policy sees is CNI-dependent, and it is often not
   the node InternalIP.** Verified on k3s with flannel VXLAN: Traefik on node A
   reaching the pod on node B arrives from A's `flannel.1` address (A's podCIDR
   network address, e.g. `10.42.1.0`); on the same node it arrives from the
   `cni0` bridge (podCIDR `.1`). InternalIP `/32`s alone still 502'd. Confirm
   and fix:

   ```sh
   kubectl -n kube-system get pods -l app.kubernetes.io/name=traefik \
     -o jsonpath='{.items[*].spec.hostNetwork}'      # "true"
   kubectl get nodes \
     -o jsonpath='{.items[*].status.addresses[?(@.type=="InternalIP")].address}'
   kubectl get nodes -o jsonpath='{.items[*].spec.podCIDR}'
   # then, per node: InternalIP/32, podCIDR network/32, podCIDR .1/32, e.g.
   # --set networkPolicy.additionalAllowedCidrs={172.31.1.104/32,10.42.1.0/32,10.42.1.1/32,...}
   ```

   `scripts/cluster/install-closedcloud.sh` does this probe and sets all three
   per node automatically. Do NOT use the whole pod CIDR (e.g. `10.42.0.0/16`):
   that admits every pod in the cluster and defeats the policy. On other CNIs
   (Calico, Cilium), find the real source with a temporary wide CIDR plus the
   access log, then narrow it.
3. **Narrowed pod selector.** If you set `networkPolicy.ingressPodSelector`,
   its labels must match the controller's pods (`kubectl get pods -n <ns>
   --show-labels`).
4. **The controller is outside the cluster** (a load balancer talking to node
   ports): add its CIDR to `networkPolicy.additionalAllowedCidrs`.
5. Prove it is the policy: `helm upgrade … --reuse-values --set
   networkPolicy.enabled=false`, retry, and re-enable once the source is known.
   The policy is ingress-only, so DNS and the upstream are never affected.
6. A CNI without a policy controller ignores the object entirely — the site
   then works and the policy protects nothing. Check the CNI, not the chart.

`kubectl port-forward` traffic is usually outside the policy (it is SNAT'd by
the kubelet), which is why the NOTES.txt port-forwards normally keep working
with the policy on. That is CNI-dependent: if a port-forward hangs, add the node
subnet to `additionalAllowedCidrs` or disable the policy. Use
`scripts/cluster/port-forward.sh <target> <port:port>` rather than a bare
`kubectl port-forward` when a rollout is expected: the bare command is pinned to
one pod and dies (`failed to find sandbox`) when that pod is replaced.

### 502/503 from the ingress

The pod is not Ready (start-up or a restart), the upstream is unreachable, or
PocketBase is wedged — the gate and the database are in the same process, so an
unresponsive PocketBase takes the public half down until liveness restarts the
pod. Check readiness, then:

```sh
kubectl logs statefulset/c11n -c c11n | tail -50
kubectl exec statefulset/c11n -c c11n -- wget -qO- --spider <upstream.url>
```

A 502 that starts the moment an upgrade begins and clears when the pod is Ready
is the expected window (§4), not a fault. A 502 that *never* clears, with the
pod Ready and nothing in the log, is the hostNetwork ingress case described in
the 504 section above: the request is being dropped before it reaches the pod,
so add the node CIDRs.

### Upstream TLS errors

`upstream.tls=verify` is the default and the right answer for a real certificate.
For an https upstream with a self-signed certificate, set `upstream.tls=insecure`
— accepting that the proxy no longer authenticates the reviewed site. The
binary refuses `insecure` on a plain-http upstream, and the chart fails the
render with that message rather than shipping a config that cannot load.

### Pod stuck in startup / restarts at boot

On a fresh database the first boot runs every migration, which takes longer than
the liveness probe's first window — that is why the startupProbe allows ~2
minutes. If it still restarts, read the previous container's log
(`kubectl logs … --previous`): a failed migration leaves a clear SQL error. A
full PVC (`kubectl exec … -- df -h /pb/pb_data`) also fails migrations.

### The admin listener will not start

`c11n serve` refuses to start when `--http` and `C11N_ADMIN_ADDR` name the same
listener, with a message naming both. The defaults (and the image's) are 8080
and 8090; if you override one, keep the ports different.

### `c11n invite` says "no c11n schema"

It opened a different database from the server's. Every command defaults to
`C11N_DATA_DIR` (`/pb/pb_data` in the image); a command run with a different
environment or an explicit `--dir` creates an empty database elsewhere.

It also refuses a `C11N_PUBLIC_URL` that is not a bare origin
(`scheme://host[:port]`), or that points a loopback host at the admin port
(`http://localhost:8090`): that listener has no review routes, so every link
would 404.

### PVC pending

Normal on a `WaitForFirstConsumer` StorageClass: the claim binds when the pod
schedules. `kubectl describe pvc pb-data-c11n-0 -n <ns>` and
`kubectl describe pod c11n-0 -n <ns>` say which constraint failed
(cpu/memory, nodeSelector, volume zone). Never use NFS for this volume: SQLite
on a network filesystem corrupts.

## 10. Uninstall, and reinstall over the retained data

```sh
helm uninstall c11n -n <ns>
```

What happens to the data: the StatefulSet sets
`persistentVolumeClaimRetentionPolicy: {whenDeleted: Retain, whenScaled: Retain}`,
so **deleting the StatefulSet (which the uninstall does) leaves the claim
`pb-data-c11n-0` and its volume behind.** Nothing has to be annotated
`helm.sh/resource-policy: keep` any more — the retention policy is a property of
the workload, and it also covers `kubectl delete statefulset`, which the old
annotation did not.

Reinstall with the SAME release name and namespace. The StatefulSet is created
again with the same metadata name, so it looks for the same claim; Kubernetes
adopts it, and the site comes back exactly as it was (the migrations are already
at the release's version):

```sh
helm upgrade --install c11n deploy/helm/c11n -n <ns> -f site-values.yaml --wait --timeout 10m
```

- `--take-ownership` is no longer needed for the data: the **PVC is not a Helm
  object** (it is created by the StatefulSet), so there are no release ownership
  annotations on it to fight over. You may still need the flag for other
  objects if you are adopting a namespace that already has them.
- A different `persistence.storageClass` is ignored on reinstall: the existing
  claim keeps the class it was created with.
- Renaming the release renames the StatefulSet, hence the claim name, and the
  new pod starts on an **empty** volume. Do not "fix" that by deleting the old
  claim: rename the PVC's `spec.volumeName` onto a fresh claim, or restore from
  a backup (§5.3).

To delete everything, including the reviewed site's data:

```sh
helm uninstall c11n -n <ns>
kubectl delete pvc pb-data-c11n-0 -n <ns>
# the StorageClass's reclaim policy then decides the volume's fate (Delete on
# most dynamic provisioners; `kubectl get pv` to confirm nothing is orphaned)
```

The chart's Secret (`c11n-secrets`) goes with the release, as do the workload,
the three Services, the Ingresses and the NetworkPolicy. Take a backup first if
the data matters — this is the step with no undo.

### Migrating from a pre-1.0.0 layout

Releases installed before the single binary have either two workloads
(Deployment `c11n-caddy` + StatefulSet `c11n-pocketbase`, claim
`pb-data-c11n-pocketbase-0`) or, older still, one pod with claim `c11n-pb-data`.
The new claim is `pb-data-c11n-0`, so a plain `helm upgrade` starts the new pod
on an **empty** database: nothing copies data across, by design (the chart
never mutates a volume), and a 0.x values file does not install on this chart.
The upgrade also prunes the old workloads (they are no longer in the chart);
their claims are retained by the old StatefulSet's retention policy.

For a real site, copy `pb_data` before switching:

```sh
# 1. stop the old workload so nothing writes during the copy
kubectl scale deploy/c11n-caddy --replicas=0 -n <ns>      # two-workload layout
kubectl scale statefulset/c11n-pocketbase --replicas=0 -n <ns>
# 2. install the new chart with site values, then stop its pod too
helm upgrade --install c11n deploy/helm/c11n -n <ns> -f site-values.yaml
kubectl scale statefulset/c11n --replicas=0 -n <ns>
# 3. run a one-off pod that mounts BOTH claims (the old one, e.g.
#    pb-data-c11n-pocketbase-0, and pb-data-c11n-0, at /old and /new) and
#    `cp -a /old/. /new/` as uid 65532. The chart has no value for this on
#    purpose: it is a manual, reviewed step, and the helper pod must be
#    deleted afterwards.
# 4. delete the old claim, then bring c11n back
kubectl delete pvc pb-data-c11n-pocketbase-0 -n <ns>
kubectl scale statefulset/c11n --replicas=1 -n <ns>
```

On a disposable cluster the honest shortcut is a fresh install and a new owner
link: there is no production c11n install yet.
