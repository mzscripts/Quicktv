# Playback reliability implementation

## Verified root cause

The existing relay streamed response bodies with Node's `pipe`; media bytes were not buffered in full by the relay. The confirmed process-restart risk came from the combined 512 MiB container workload, VLC/MovieBox process memory, downloads, WebSocket output, diagnostics, and connection lifecycle pressure rather than evidence of whole-file Node buffering.

Two playback defects were verified:

- The upstream HTTP request used an unconditional 20-second timeout, so activity did not distinguish a healthy stream from a stalled connection.
- Transport failures could call capability revocation, causing an isolated resource failure to invalidate the whole playback capability.

The terminal session also did not revoke its playback capabilities when it terminated; that lifecycle gap is now closed.

## Immediate relay changes

- Separate upstream connection, response-header, and idle-response-body policies.
- Remove the 20-second overall request/socket timeout.
- Reset the idle timer on upstream response data.
- Destroy only the failed or disconnected request.
- Return HTTP 504 for upstream connection/header/idle timeouts.
- Preserve isolated 5xx/401/403/404 status responses without revoking the capability.
- Preserve range and media response headers.
- Preserve upstream cache-control when provided and otherwise use `private, no-store`.
- Configurable diagnostic interval and memory-warning threshold.
- Terminal/session shutdown revokes only capabilities owned by that session.

Environment variables:

- `PLAYBACK_UPSTREAM_CONNECTION_TIMEOUT_MS` (default 10000)
- `PLAYBACK_UPSTREAM_HEADER_TIMEOUT_MS` (default 30000)
- `PLAYBACK_UPSTREAM_IDLE_TIMEOUT_MS` (default 90000)
- `RUNNER_DIAGNOSTICS_INTERVAL_MS` (default 15000)
- `RUNNER_MEMORY_WARNING_THRESHOLD_PERCENT` (default 80)

## Architecture status

The existing control plane remains intact. Render creates a short-lived in-memory capability and proxies media bytes through the legacy relay. A separate Cloudflare Worker scaffold now exists in `cloudflare-media-worker/`. It validates HMAC-SHA256 capabilities and streams upstream response bodies without buffering media files.

The Worker is not connected to the browser or production DNS in this change. Dynamic MovieBox sidecar/source mapping was not inferred from the repository and therefore was not deployed or hardcoded.

## Worker transport

Set `VITE_PLAYBACK_TRANSPORT=worker` and `VITE_MEDIA_WORKER_URL=https://...` only after deploying the Worker.
The frontend remains in `legacy` mode by default. In Worker mode, it requests an issuance URL from the existing playback capability; sidecar captures and signed direct URLs safely fall back to the legacy Relay.

The Worker capability is AES-GCM encrypted and HMAC authenticated. It contains an exact upstream origin, manifest/resource scope, expiry and allowed operations. Traversal and alternate origins are rejected.

Local sidecar DASH sources cannot be moved to Cloudflare until an authorized public upstream URL or origin mapping is available. The Worker must not be given a live Render-side proxy route.

## Hardening status

- Worker media capabilities support exact-resource and explicit directory scope modes. `manifest-resources` requires a non-empty explicit resource list and never infers access from `basePath`.
- Missing or malformed `UPSTREAM_ALLOWED_ORIGINS` fails closed. HTTPS origins are required unless an explicit test-only HTTP localhost mode is enabled.
- DASH manifests are read incrementally with a 10 MiB actual-byte limit.
- Browser CORS is emitted by a shared response helper for success and relevant error paths.
- Client aborts remain attached through media streaming and cancel the upstream reader.
- Worker capability renewal is delivered as a replacement URL; native/DASH playback is reinitialized while preserving the playback position.
