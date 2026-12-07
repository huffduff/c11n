# ADR 0005: One k8s deployment per reviewed site; compose for dev only

**Status:** Accepted 2026-11-25 (Tom); revised 2026-11-26 (Tom) — see
"Revision 2026-11-26" below; **revised again 2026-12-03 (ADR 0011): one
workload**, which supersedes the 2026-11-26 two-workload packaging. Tom's
original three points:

- "K8s for final destination, so 1 container per service is fine."
- Cluster, ingress and domain: "All of this should be configurable."
- "One docker (k8s) hosted per site is fine. Compose just for dev work."

## Decision (accepted)

- Each reviewed site gets its own c11n deployment, hosted on Kubernetes.
  There is no multi-tenant routing.
- `deploy/docker-compose.yml` stays as the **dev** environment only. It is
  not a supported production path.

## Revision 2026-12-03 (ADR 0011): one workload

**Revised 2026-12-03 (Tom, via ADR 0011): the proxy and PocketBase are one
process again — not because the 2026-11-26 reasons were wrong, but because
Caddy is gone.** One Go binary (`c11n`) embeds PocketBase as a library, so
there is no second process to shape a workload around. This supersedes the
2026-11-26 packaging, which is kept below as history.

- **Everything about the target environment is a Helm value, with nothing
  hardcoded.** Same list as before, minus the `caddy.*` replica/PDB and
  image knobs:
  - the hostname, `publicUrl`
  - `ingressClassName` and ingress annotations
  - TLS: a cert-manager `ClusterIssuer` name, an existing secret, or none
    (TLS terminated upstream)
  - the storage class and size
  - resources, node selectors, tolerations and affinity for the one pod
  - the upstream URL and TLS mode
  - the optional S3 backup target
  - the optional SMTP settings
  - the optional admin Ingress
  (The first owner is not a value: `c11n invite --role owner`, ADR 0006.)
  A startup probe

  The chart must work on k3s/Traefik and on ingress-nginx with no template
  changes.
- One Helm chart, `deploy/helm/c11n` (version 1.0.0 — a breaking values
  change from the 0.x two-workload chart). One release per reviewed site.
- **One workload:** a single-replica StatefulSet (`<fullname>`),
  `replicas: 1` hardcoded, `podManagementPolicy: OrderedReady`, with
  `volumeClaimTemplates` holding `pb_data` (claim
  `pb-data-<fullname>-0`). The pod runs the one image and listens on 8080
  (public) and 8090 (the raw PocketBase mux: admin UI, superuser API).
  `persistentVolumeClaimRetentionPolicy: {whenDeleted: Retain, whenScaled:
  Retain}` still means deleting the workload or uninstalling never deletes
  the reviewed site's data.
- **Three Services, all ClusterIP:** `<fullname>` (public 8080, the review
  Ingress's backend), `<fullname>-admin` (8090, the admin Ingress's backend
  when enabled), `<fullname>-headless` (governs the StatefulSet, carries no
  traffic).
- **One NetworkPolicy is on by default.** 8080 accepts only the ingress
  controller's namespace (plus any operator-supplied pod selector or CIDRs).
  8090 has a rule only when the admin Ingress is enabled; without that opt-in
  nothing outside the pod can reach it. Egress is deliberately unrestricted:
  the binary proxies to an arbitrary upstream and uploads to an arbitrary S3
  endpoint.
- **Probes test different halves.** Readiness is `/__c11n/auth/` on 8080, the
  static sign-in page, which does not need the database — so the ingress
  keeps serving a real page during a restart. Liveness is `/api/health` on
  8090, PocketBase's own endpoint: a wedged database layer restarts the pod.
  A startup probe gates liveness through the migration window.
- Ingress with TLS terminates at the cluster. The public listener speaks
  plain HTTP inside the pod.
- Configuration comes from values and Secrets: upstream URL, public
  hostname, SMTP, S3 backup target.
- The image is versioned as a whole: the overlay, sign-in page, hooks and
  migrations are baked in, and there is no volume mount like compose uses.

### What this gives up, honestly

The 2026-11-26 revision existed to avoid "a proxy change restarts the
database". With one binary, every deploy restarts the database: about 12
seconds of sign-in unavailability measured on k3s during the packaging task
(the old pod is deleted before the new one is ready). That is the accepted
cost of Option C (ADR 0011); the same trade deletes an image, a workload and
a NetworkPolicy, and removes the `networkPolicy.ingressNamespace` footgun's
second half.

## Superseded revision 2026-11-26 (Tom): two workloads

**Superseded 2026-12-03 (ADR 0011).** Kept for the record: it was the
packaging for five weeks, and its reasoning about pod shape still holds — it
simply no longer applies when there is only one process.

Tom's reasoning, in his words: *"sharing a pod isn't k8s best practice, and
there's no immediate need for it."*

The original packaging (one pod, two containers) is kept below as the
**superseded** position, with the reasons it was dropped.

## Superseded packaging (revised 2026-11-26)

- **Everything about the target environment is a Helm value, with nothing
  hardcoded.** That covers:
  - the hostname
  - `ingressClassName` and ingress annotations
  - TLS: a cert-manager `ClusterIssuer` name, an existing secret, or none
    (TLS terminated upstream)
  - the storage class and size
  - resources, node selectors, tolerations and affinity — per component,
    defaulting to a top-level value
  - the upstream URL and TLS mode
  - the bootstrap owner email
  - the optional S3 backup target
  - the optional SMTP settings
  - the caddy replica count (and its optional PodDisruptionBudget)

  The chart must work on k3s/Traefik and on ingress-nginx with no template
  changes.

- One Helm chart, `deploy/helm/c11n`. One release per reviewed site.
- **Two workloads, one per service:**
  - `caddy` is a **Deployment** (`<fullname>-caddy`), stateless: the overlay
    bundle and the sign-in page are baked into the image, and the pod's only
    writable state is an autosaved config and a temp dir (emptyDirs). It can
    therefore scale (`caddy.replicas`, default 1) and roll
    (`RollingUpdate`, `maxUnavailable: 0`, `maxSurge: 1`) without an outage.
    It reaches PocketBase at `C11N_PB_ADDR=<fullname>-pocketbase:8090`.
  - `pocketbase` is a **StatefulSet** (`<fullname>-pocketbase`) with
    `replicas: 1` **hardcoded** and `podManagementPolicy: OrderedReady`. Its
    `volumeClaimTemplates` holds `pb_data` (claim
    `pb-data-<fullname>-pocketbase-0`), with
    `persistentVolumeClaimRetentionPolicy: {whenDeleted: Retain, whenScaled:
    Retain}` so deleting the workload never deletes the reviewed site's data.
    A headless Service gives it stable pod DNS.
  - The two are joined by ClusterIP Services: `<fullname>-caddy` (the Ingress
    backend) and `<fullname>-pocketbase` (internal; the admin Ingress's backend
    when that opt-in is on).
- **NetworkPolicy is on by default.** PocketBase's 8090 accepts connections
  only from caddy pods (and from the ingress controller's namespace when the
  admin Ingress publishes it); caddy's 8080 accepts only the ingress
  controller's namespace (plus any operator-supplied pod selector or CIDRs).
  Egress is deliberately unrestricted: caddy proxies to an arbitrary upstream
  and PocketBase uploads to an arbitrary S3 endpoint.
- Ingress with TLS terminates at the cluster. Caddy listens on plain HTTP
  inside its pod.
- Configuration comes from values and Secrets: upstream URL, public
  hostname, SMTP, bootstrap owner email, S3 backup target.
- The images are versioned together. The overlay is baked into the Caddy
  image, so there is no volume mount like compose uses.

### Superseded: one pod, two containers (2026-11-25 → 2026-11-26)

What the chart did until this revision, kept for the record. It was not wrong
for a single-site toy, but Tom's call is that it is not how a k8s workload
should be shaped:

- **One pod, two containers:** `caddy` and `pocketbase` shared the pod network,
  so Caddy reached PocketBase on `localhost:8090`.
- `replicas: 1` and `strategy: Recreate` on the single Deployment, because
  SQLite has a single writer, so every upgrade — even an overlay-only change —
  was a full outage of the site. A standalone PVC annotated
  `helm.sh/resource-policy: keep` held `pb_data`.
- One Service on 8080, gaining an 8090 port only when the admin Ingress was
  enabled.

Why it was dropped:

- Sharing a pod couples two processes' lifecycles: a proxy change restarted the
  database, and any crash of either container restarted both (the pod's
  restartPolicy is per pod, not per container).
- It gave up the stateless/scalable half: caddy could not be replicated or
  rolled without taking PocketBase down with it.
- A NetworkPolicy can only select pods, so "the proxy may talk to 8090 and the
  ingress controller may not" was inexpressible while both shared a label set —
  port 8090 was effectively cluster-wide reachable.

## Consequences (2026-12-03)

- No shared state between sites, which keeps client data separate by
  construction.
- Every upgrade is a short, complete outage of the gated routes: the pod is
  replaced, migrations run, PocketBase boots — about 12 seconds of sign-in
  unavailability on k3s, with the sign-in page still served because readiness
  does not depend on the database. "Restart the database to deploy" is the
  price of one process.
- The chart is smaller than the two-workload version: one StatefulSet
  template, three Services, one NetworkPolicy, one image. What is left to get
  wrong is the `networkPolicy.ingressNamespace` value (a 504 while the pod is
  Ready) and, on a host-network ingress controller, the
  `networkPolicy.additionalAllowedCidrs` set.
- Enforcement is CNI-dependent; on a CNI without a policy controller the
  policy is documentation, not a control.
- The chart is verified on an ephemeral k3s cluster (closedcloud) before the
  dogfood deploy (plan Phase 5).

## Consequences of the 2026-11-26 revision (superseded 2026-12-03)

- Upgrades were asymmetric: a caddy change rolled with no outage; a
  pocketbase change restarted the database only, with caddy still serving the
  sign-in page. This replaced "every upgrade is a short outage" — and ADR
  0011 put that back, deliberately.
- The chart was larger (two workload templates, three Services, two
  NetworkPolicies) and had one more moving part: the
  `networkPolicy.ingressNamespace` value had to match where the ingress
  controller runs, or the site 504'd while every pod was Ready.
- Enforcement is CNI-dependent, as above.
- Verified on an ephemeral k3s cluster before the dogfood deploy.
