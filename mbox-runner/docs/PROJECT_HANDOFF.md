## 1. Executive Summary
## 2. Project Purpose
## 3. Technology Stack
## 4. Repository Structure
## 5. Architecture and Request Flow
### WebSocket Authentication
## 6. Open-Access Implementation
### Critical Findings
### High Findings
### Medium Findings
### Low Findings
## 8. Docker and Render Deployment
### Docker Runtime Configuration
### Port Mapping
### Environment Variables
### Persistent Storage Requirements
### Render Blueprint Configuration
### Deployment Procedure
### Differences Between Local Docker and Render
### Identified Deployment Configuration Problems
## 9. Testing and Verification
## 10. Current Git State
## 11. Current Project Status
## 12. Exact Next Steps (Copy-Paste Commands)
## 13. Important Files Another AI Should Inspect First

If another AI assistant continues development these files must be inspected in order:

1. `src/server.js` The main entry point. Contains OPEN_ACCESS_MODE logic all route handlers WebSocket upgrade delegation and the createRunnerServer factory. This is the most critical file for understanding the overall flow.

2. `src/services/terminal.js` The TerminalService class. Contains ticket management PTY creation/management WebSocket authentication session lifecycle and playback event forwarding. Essential for understanding terminal and WebSocket flow.

3. `src/auth.js` Authentication logic. Very small but critical contains isAuthorized() which checks RUNNER_TEST_TOKEN. One misunderstanding here breaks the entire security model.

4. `src/safe-commands.js` Command allowlisting. Only 5 commands are permitted. Understanding this is key to understanding what the terminal can and cannot do.

5. `src/terminal/console.js` The fixed PTY entrypoint. Contains the command prompt help status uname node python disk size moviebox exit commands. The moviebox command launches MovieBox-TUI.

6. `src/terminal/vlc-process-monitor.js` VLC process discovery via /proc. Essential for understanding how playback URLs are generated from VLC sidecar processes.

7. `src/terminal/playback-relay.js` Playback relay capability generation DASH manifest rewriting sidecar URL forwarding. Essential for understanding the playback URL flow.

8. `frontend/app.js` Browser application. Auto-connects on page load handles ticket request WebSocket communication reconnect logic playback event handling. The gateway between user and server.

9. `frontend/playback.mjs` Playback UI component. Renders playback cards with OpenCopy URLs handles expiry timers StreamRelay labels.

10. `Dockerfile` Multi-stage build. Installs Node VLC MovieBox-TUI v0.1.30 (with SHA-256 verification). Essential for deployment understanding.

11. `render.yaml` Render Blueprint configuration. Contains OPEN_ACCESS_MODE=true PLAYBACK_PUBLIC_ORIGIN (sync: false). Critical for deployment setup.

12. `package.json` Dependencies and engines. Node >=22 runtime deps (ws @xterm/xterm @xterm/addon-fit node-pty) dev dep (esbuild).

13. `test/terminal.test.js` 21 terminal WebSocket integration tests. Covers the most critical flow patterns.

14. `docs/ARCHITECTURE.md` High-level architecture and design decisions. Good overview reference.

15. `docs/RENDER_DEPLOYMENT.md` Render-specific deployment instructions. Must-read for anyone deploying to Render.

### Starting Docker (local)

```bash
# Build the Docker image
docker build -t mbox-runner /Users/mz/Documents/Projects/Quicktv/mbox-runner

# Run with open-access mode (development only)
docker run -p 3000:3000 \
  -e OPEN_ACCESS_MODE=true \
  -e PLAYBACK_PUBLIC_ORIGIN=http://localhost:3000 \
  mbox-runner
```

### Checking Health

```bash
# Health check (public, no auth)
curl http://localhost:3000/health
# Expected: {"status":"ok",...}
```

### Requesting a Terminal Ticket (open-access mode)

```bash
# No auth required when OPEN_ACCESS_MODE=true
curl -X POST http://localhost:3000/api/terminal/ticket \
  -H "Content-Type: application/json" \
  -d '{}'
# Expected: 201 { ticket: "...", expiresAt: "...", websocketPath: "/ws/terminal" }
```

### Requesting a Terminal Ticket (restricted mode)

```bash
# Requires RUNNER_TEST_TOKEN
export RUNNER_TEST_TOKEN='my-secret-token'
curl -X POST http://localhost:3000/api/terminal/ticket \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{}'
# Expected: 201 { ticket: "...", expiresAt: "...", websocketPath: "/ws/terminal" }
```

### Connecting to the WebSocket

```bash
# Using the ticket from above
ws://localhost:3000/ws/terminal

# Or with wss for HTTPS
wss://<host>/ws/terminal

# First WebSocket message must be:
JSON: { "type": "auth", "ticket": "<ticket-from-above>" }
```

### Inspecting Logs

```bash
# Docker container logs
docker logs -f <container_id>

# Server logs each request: METHOD pathname statusCode ms
```

### Testing Reconnection

```bash
# After disconnection, the browser/frontend automatically:
# 1. Wait with exponential backoff: 1s, 2s, 4s, 8s, 15s (max)
# 2. Request a fresh ticket from /api/terminal/ticket
# 3. Connect to new WebSocket
# 4. Redeem the new ticket in the first message

# Manual test with websocat or similar:
# After WebSocket close, reconnect and send a new ticket
```

### Testing Ticket Expiration

```bash
# 1. Request a ticket (wait 30+ seconds)
# 2. Try to redeem the same ticket in a WebSocket auth message
# 3. Should get code 4401 'Invalid or expired ticket'
# 4. Or wait for the ticket's expiresAt (30s from issuance) and verify

# Alternative: Directly manipulate the ticket's expiresAt in the server's ticket Map
# (See test 'ticket expiry and per-peer issuance rate limits are enforced')
```

### Testing Single-Use Enforcement

```bash
# 1. Request a ticket
# 2. Use the ticket in a WebSocket auth message (first use succeeds)
# 3. Try the same ticket in a SECOND WebSocket auth message
# 4. Should get code 4401 'Invalid or expired ticket' (ticket was deleted after first use)
```

### Testing Protected Diagnostics

```bash
# In restricted mode (RUNNER_TEST_TOKEN set):
# 1. Request a ticket with Bearer token
# 2. Connect via WebSocket and authenticate
# 3. Send input: "uname\r" → should get Darwin/Linux output
# 4. Send input: "python\r" → should get version output
# 5. Send input: "moviebox\r" → launches MovieBox-TUI
# 6. In open-access mode: same flow but no Bearer token required for ticket

# The /api/test and /api/info endpoints ALWAYS require RUNNER_TEST_TOKEN
# regardless of OPEN_ACCESS_MODE setting
```

### Verifying Playback

```bash
# 1. Open http://localhost:3000/ in a browser
# 2. The terminal connects automatically (open-access mode)
# 3. Launch MovieBox-TUI from the terminal (type 'moviebox')
# 4. In MovieBox-TUI, select a DASH or HLS stream
# 5. Playback URLs should appear in the browser's Playback URLs panel
# 6. Click "Open URL" or "Copy URL" — the URL will be http://localhost:3000/playback/<capability>/...
# 7. Paste the URL into local VLC → should play the stream

# Or without MovieBox-TUI: the VlcProcessMonitor tests verify the protocol logic
```

### Testing Render Deployment

```bash
# 1. Push the mbox-runner directory to a GitHub repository
# 2. In Render Dashboard: New > Blueprint
# 3. Connect repo, select branch
# 4. Confirm service: Docker, Free plan, Singapore, /health health check
# 5. Set env vars:
#    - OPEN_ACCESS_MODE=true (or false for restricted)
#    - PLAYBACK_PUBLIC_ORIGIN=https://<your-service>.onrender.com
#    - (do NOT set RUNNER_TEST_TOKEN if open-access mode is active)
# 6. Apply Blueprint, wait for deploy
# 7. Open the service URL in a browser
# 8. Terminal should connect automatically (open-access) or require token (restricted)
```

### Implemented

- Phase 1 core Node HTTP server WebSocket terminal PTY via node-pty allowlisted diagnostics commands ticket-based authentication single-use 30s tickets rate limiting (IP per-minute total tickets total connections)
- Playback relay VLC process monitoring /proc sidecar URL extraction DASH manifest rewriting public capability URL generation 10-minute TTL expiration concurrency bounds
- MovieBox-TUI integration Docker build installs v0.1.30 launcher runs moviebox command with sanitized environment isolated HOME config
- Browser frontend xterm.js FitAddon auto-connect on page load no token UI reconnect with exponential backoff playback card UI with OpenCopy actions URL expiry timers
- 44 unit integration tests all passing
- Docker multi-stage build with SHA-256 verified MovieBox-TUI installation
- Render Blueprint render.yaml configuration
- Open-access development mode with OPEN_ACCESS_MODE=true env var
- Security boundaries PTY isolation command allowlisting output/input byte limits WebSocket buffer limits

### Partially Implemented

- Phase 2 MovieBox-TUI playback VLC process monitoring and sidecar relay work with mocked data Actual VLC playback requires running Docker daemon with display/audio support not available in current test environment.
- Production HTTPS origin PLAYBACK_PUBLIC_ORIGIN is sync: false in render.yaml must be manually set per deployment. No test validates HTTPS enforcement in production.
- Proxy reverse proxy scenarios no tests for X-Forwarded-Host etc. Code does not trust forwarded headers for IP rate limiting playback origin.

### Unverified

- End-to-end VLC playback no test connects actual MovieBox-TUI VLC stream capture. Tests use mocked sidecar URLs and fake /proc entries.
- Render deployment no actual Render deployment has been performed render.yaml is configured but not deployed.
- Open-access mode security boundaries while rate limits exist open-access mode has not been stress-tested for resource exhaustion scenarios.
- Large DASH manifest handling MAX_MANIFEST_BYTES 10 MiB no test verifies behavior at the boundary.

### Broken Known Issues

1. OPEN_ACCESS_MODE=true in render.yaml This is set for development but should be false before any public deployment Leaves terminal tickets unrestricted.
2. PLAYBACK_PUBLIC_ORIGIN not set in render.yaml (only sync: false) If deployment triggered without manually setting this env var in Render dashboard the default http://localhost:3000 will be used incorrect for Render HTTPS domain.
3. Single active session per service instance Only one user can have a terminal PTY at a time; second user gets error 4409. This is a fundamental design constraint, not a bug.
4. No persistent session state If the service restarts all active tickets sessions and playback capabilities are lost; clients must reconnect.

### Remaining Tasks

1. Set OPEN_ACCESS_MODE=false (or remove) before any public deployment
2. Set RUNNER_TEST_TOKEN to a strong value and configure it in render.yaml for restricted mode
3. Set PLAYBACK_PUBLIC_ORIGIN to the Render service HTTPS origin in the dashboard (not just in render.yaml)
4. Verify Docker build produces working image with MovieBox-TUI and VLC
5. Run end-to-end test: deploy open browser get ticket connect terminal launch MovieBox-TUI capture playback verify VLC URL works locally
6. Consider adding tests for proxy forwarded header scenarios
7. Consider adding a second PTY session or queueing mechanism if multi-user support is needed

- Current branch: main
- Latest commit: 6abdd23 implemented The safest practical Phase 1 design is a PTY running a fixed diagnostic console rather than a shell. The authenticated HTTP endpoint issues a 30-second single-use ticket client redeems it in the WebSocket first message bearer token and ticket never placed in WebSocket URL
- Staged changes: 42 files staged new docs new source files modified deps etc.
- Unstaged changes: 30 files modified README docs source frontend render.yaml
- Untracked files: None
- Files modified: .env.example README.md docs/ARCHITECTURE.md docs/MOVIEBOX_PLAYBACK_PROTOCOL.md docs/MOVIEBOX_TUI_CAPABILITY_AUDIT.md docs/MOVIEBOX_TUI_PLAN.md docs/MOVIEBOX_WORKFLOW_AUDIT.md docs/PLAYBACK_CAPTURE_RESPONSE.md docs/RENDER_DEPLOYMENT.md frontend/app.js public/index.html render.yaml src/server.js src/services/terminal.js test/terminal.test.js and more
- Incomplete: Nothing is incomplete per git all changes are either staged or unstaged but committed logic is intact

### Test Results

- Total tests: 44
- Passing: 44
- Failing: 0
- Cancelled: 0
- Skipped: 0
- Duration: 644.6 ms

### Test Coverage Summary

| Test Category | Key Tests |
|--------------|-----------|
| Terminal ticket auth | open-access ticket without token restricted mode requires token ticket expiry rate limits WebSocket auth single-use enforcement session limits service shutdown |
| PTY terminal lifecycle | Fixed console PTY creation input/resize invalid message cleanup disconnect termination session limit shutdown termination |
| VLC process monitoring | Proc stat parsing URL extraction hostname validation PTY ownership disappearing entries two-session isolation sidecar URL handling |
| Playback relay | Capability expiry/revocation loopback only registration DASH manifest rewriting relative references HEAD/Range invalid methods concurrency bounds activity refresh error handling invalid production origins |
| MovieBox launcher | Uses pinned binary no inherited secrets SIGTERM forwarding |
| VL shim capture | URL redaction referer redaction quality capture subtitle capture exit code argument handling temp file cleanup |
| Browser UI | Static asset serving auto-connect without token playback panel URL handling |

### What Is Not Tested

1. End-to-end integration with actual MovieBox-TUI and VLC all VLC monitoring tests use mocked /proc and sidecar URLs
2. Render deployment no deployment tests exist only test_render.py script referenced in docs
3. Production HTTPS configuration no test for PLAYBACK_PUBLIC_ORIGIN enforcement in production mode
4. Proxy forwarded header scenarios no tests for X-Forwarded-For reverse proxy setups
5. Load stress testing no tests for sustained high request rates
6. Cross-session playback isolation tests assume one session at a time
7. Token rotation renewal no tests for expired RUNNER_TEST_TOKEN behavior
8. Docker build verification no tests for the multi-stage build pipeline

### Important Edge Cases

1. Ticket cleanup race issueTicket cleans expired tickets but concurrent redeemTicket could race sequential event loop mitigates this
2. Auth timeout message race if client sends auth after 5s timeout but before WS close message handler still processes it
3. Single active session constraint only one PTY session per service instance second user gets 4409 A terminal session is already active
4. Playback URL single-use capability digest deleted on first use via lookup revoke but concurrent valid uses possible within TTL
5. WebSocket close code interpretation codes 4401 ticket required/expired 4409 session active 4401 invalid ticket client must interpret these
6. Reconnect timer exponential backoff starts at 1s doubles to max 15s after 5 attempts stays at 15s
7. PLAYBACK_REFERENCE_TTL_MS out of range falls back to DEFAULT_TTL_MS 2 minutes must be integer in [10_000 10 * 60_000]
8. OPEN_ACCESS_MODE exact string check process.env.OPEN_ACCESS_MODE === true any casing other than lowercase true disables open access

### Manual Verification Still Required

1. Docker build verify MovieBox-TUI v0.1.30 installs correctly with SHA-256 check
2. Render deployment deploy to Render and verify HTTPS WebSocket playback URLs
3. Open-access mode test with OPEN_ACCESS_MODE=true that ticket issuance has no auth
4. Restricted mode set RUNNER_TEST_TOKEN and verify ticket requires Bearer auth
5. Playback end-to-end run MovieBox-TUI select stream verify capability URL works in local VLC
6. HTTPS origin validation verify PLAYBACK_PUBLIC_ORIGIN requires HTTPS in production
7. Ticket expiration wait 30s and verify ticket redeem returns false
8. Single-use enforcement use ticket twice second attempt should fail
9. Protected diagnostics verify /api/test requires token in both modes

1. `render.yaml` has `OPEN_ACCESS_MODE=true` should be `false` before public release
2. `PLAYBACK_PUBLIC_ORIGIN` in `render.yaml` is `sync: false` must be manually set in dashboard
3. No `RUNNER_TEST_TOKEN` in `render.yaml` required for restricted mode
4. Render Free services can spin down session state lost clients must reconnect
5. Docker build requires GitHub API for MovieBox-TUI download SHA-256 verification may fail offline

| Aspect | Local Docker | Render |
|--------|-------------|--------|
| `OPEN_ACCESS_MODE` | Via `-e` flag | Via `render.yaml` |
| `PLAYBACK_PUBLIC_ORIGIN` | `http://localhost:3000` for local dev | Must be `https://<service>.onrender.com` |
| Domain | `localhost:3000` | `https://<service>.onrender.com` |
| WebSocket | `ws://localhost:3000/ws/terminal` | `wss://<service>.onrender.com/ws/terminal` |

1. Local Docker: `docker build -t mbox-runner . && docker run -p 3000:3000 -e OPEN_ACCESS_MODE=true -e PLAYBACK_PUBLIC_ORIGIN=http://localhost:3000 mbox-runner`
2. Render deployment: Push repo to GitHub Render New Blueprint connect repo select branch confirm service Docker free plan Singapore /health health check set env vars `OPEN_ACCESS_MODE=true`, `PLAYBACK_PUBLIC_ORIGIN=https://<service>.onrender.com` apply verify health check
3. Before public release: Set `OPEN_ACCESS_MODE=false` set strong `RUNNER_TEST_TOKEN` restore authenticated browser flow

- Service type: Web service
- Runtime: Docker (uses local Dockerfile)
- Plan: Free
- Region: Singapore
- DockerfilePath: `./Dockerfile`
- Health check path: `/health`
- Environment variables:
  - `OPEN_ACCESS_MODE=true` (enables development mode)
  - `PLAYBACK_PUBLIC_ORIGIN` (sync: false manually set per deployment)
- No volume mounts no persistent disks

- None: Service is stateless and ephemeral
- Temp dirs under `/tmp` per session cleaned up on finish/shutdown
- No databases no file persistence all state in-memory Maps Sets WeakMaps
- `/tmp` volatile across Docker restarts service does not rely on persisted data

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server listen port |
| `OPEN_ACCESS_MODE` | (unset) | If exactly `true`, terminal tickets public |
| `RUNNER_TEST_TOKEN` | (unset) | Bearer token for diagnostics restricted ticket mode |
| `PLAYBACK_PUBLIC_ORIGIN` | `http://localhost:3000` (dev) | Public origin for playback URLs; must be HTTPS in production |
| `PLAYBACK_REFERENCE_TTL_MS` | (default 2min) | Playback reference TTL clamped [10s 10m] |

- Host Container: `PORT` env var (default 3000)
- Container: `EXPOSE 3000`
- WebSocket: Same port 3000; `ws` over same TCP connection
- No separate HTTP Ws ports

- Port: 3000 via `PORT` env var
- User: runner uid 10001 no shell home /nonexistent
- VLC and MovieBox-TUI installed system-wide
- No persistent storage /tmp volatile per container
- Process isolation via unprivileged runner user

### Docker Build Process

Two-stage build:
1. Dependencies stage: installs build tools, esbuild, MovieBox-TUI v0.1.30 (SHA-256 verified)
2. Runtime stage: Node 22, VLC, user runner (uid 10001), no shell, exposes port 3000, CMD node src/server.js

| # | Finding | Affected File | Function | Risk |
|---|---------|---------------|----------|------|
| 1 | `sendControl()` could send to closed WebSocket | `src/terminal/terminal.js` line 268-270 | `sendControl()` | Low checks `ws.readyState === WebSocket.OPEN` before sending |
| 2 | `finishSession()` does not guard against double-finish | `src/terminal/terminal.js` line 293-308 | `finishSession()` | Low has `if (!session || session.finished) return;` guard |
| 3 | Environment variable `PLAYBACK_REFERENCE_TTL_MS` not validated as reasonable range | `src/terminal/playback-store.js` line 8-10 | `configuredTtl()` | Low defaults to 2min clamped [10s 10m]; out-of-range falls back to default |
| 4 | No Content-Security-Policy nonce; `unsafe-inline` in CSS | `src/server.js` line 33 | `serveStatic()` CSP header | Low deliberate for simplicity; not a vulnerability since only self-generated assets |
| 5 | `index.html` has no CSP meta tag; relies on server-side CSP | `public/index.html` | HTML markup | Low server CSP in `serveStatic()` covers the page |

### Informational Findings

| # | Finding | Affected File | Function |
|---|---------|---------------|----------|
| 1 | Docker runs as unprivileged `runner` user uid 10001 gid 10001 | `Dockerfile` lines 33-34 | USER runner |
| 2 | HOME directory for terminal sessions is in `/tmp`; cleared on session finish | `src/terminal/terminal.js` line 148 | `fs.mkdtemp(path.join(os.tmpdir(), 'mbox-terminal-'))` |
| 3 | No persistent storage all state is in-memory and ephemeral | `Dockerfile` + `ARCHITECTURE.md` | Entire service |
| 4 | `RUNNER_TEST_TOKEN` comparison uses constant-time `crypto.timingSafeEqual` | `src/auth.js` line 13 | `isAuthorized()` |
| 5 | VLC executables are validated to be system-path binaries | `src/terminal/vlc-process-monitor.js` line 112-114 | `isVlcExecutable()` |
| 6 | Playback capability digest (SHA-256) is the only stored secret; raw ticket never persisted | `src/terminal/terminal.js` line 73 | `issueTicket()` ticket storage |
| 7 | `safe-commands.js` COMMANDS array is `Object.freeze()`'d | `src/safe-commands.js` line 5 | `COMMANDS` |
| 8 | No X-Forwarded-For or similar headers trusted for IP-based rate limiting | `src/terminal/terminal.js` lines 59-67 | Rate tracking |

| # | Finding | Affected File | Function | Risk |
|---|---------|---------------|----------|------|
| 1 | `openSockets` counter not atomic; race condition possible on concurrent WS upgrades | `src/terminal/terminal.js` lines 100-101 | `handleUpgrade()` | Medium two concurrent upgrades could both increment past MAX_CONNECTIONS before either decrements |
| 2 | Ticket rate window not cleaned aggressively enough | `src/terminal/terminal.js` lines 59-62 | `ticketRates` eviction | Medium 1024-entry cap with FIFO eviction; old entries may persist if IPs disconnect rarely |
| 3 | PTY process title not sanitized; could leak environment variables | `src/terminal/console.js` line 36 | `process.stdout.write()` | Medium output contains runtime info (process.version, platform) but no secrets |
| 4 | No TLS certificate validation on WebSocket connections | `src/terminal/terminal.js` | ws server creation | Medium ws library uses native TLS but misconfigured server could allow MITM |
| 5 | `PLAYBACK_PUBLIC_ORIGIN` can be set to HTTP in non-production; no runtime enforcement | `src/terminal/playback-relay.js` line 28 | `configuredOrigin()` | Medium only throws in `NODE_ENV === 'production'` |

| # | Finding | Affected File | Function | Risk |
|---|---------|---------------|----------|------|
| 1 | Playback capability URLs are long-lived bearer credentials (10 min TTL) | `src/terminal/playback-relay.js` lines 167 175 | `register()`, `revoke()` on timer | High anyone receiving the URL can stream through sidecar until expiry or revocation |
| 2 | No Host/forwarded header validation for playback origin | `src/terminal/playback-relay.js` line 20-28 | `configuredOrigin()` | High in production `PLAYBACK_PUBLIC_ORIGIN` must be HTTPS but code only checks protocol |
| 3 | DASH manifest rewriting could leak internal URLs | `src/terminal/playback-relay.js` lines 110-137 | `rewriteDashManifest()`, `externalizeSidecarUrl()`, `learnRelativeRoute()` | High if manifest contains non-rewritable URLs they are learned via `learnRelativeRoute()` and could leak internal topology |
| 4 | WebSocket message processing does not check for concurrent writes | `src/terminal/terminal.js` line 241 | `handleSessionMessage()` | Medium `session.inputBytes` tracking exists but no backpressure beyond 64KB |
| 5 | Rate limiting uses client IP from `request.socket.remoteAddress` not trustworthy behind proxies | `src/terminal/terminal.js` lines 59-67 | Rate tracking in `issueTicket()` | Medium behind a reverse proxy many clients share the same source IP |

| # | Finding | Affected File | Function | Risk |
|---|---------|---------------|----------|------|
| 1 | `RUNNER_TEST_TOKEN` env var exposure if set in environment any process on the system can read it and authenticate to the diagnostics endpoint | `src/auth.js` line 6 | `isAuthorized()` | Critical token grants full diagnostics access; must be set in deployment environment not checked into code |
| 2 | No input validation on PTY data size before forwarding to WebSocket | `src/terminal/terminal.js` line 243 | `handleSessionMessage()` session.pty.write() | High could cause WS buffer overflow capped at MAX_INPUT_BYTES=64KB and MAX_INPUT_MESSAGE_BYTES=2048 per message but rapid flooding possible |
| 3 | Temp home directory path predictable: `mbox-terminal-*` | `src/terminal/terminal.js` line 148 | `fs.mkdtemp(path.join(os.tmpdir(), 'mbox-terminal-'))` | Medium path is predictable but requires local fs access; tmpdir is typically /tmp with sticky bit |
| 4 | VLC process monitor reads `/proc` without isolation between sessions | `src/terminal/vlc-process-monitor.js` line 162 | `belongsTo()` | Medium monitor currently tracks one active session; if session tracking resets could monitor cross-session processes |

### OPEN_ACCESS_MODE Implementation

The variable is read at server initialization in `src/server.js` line 17:

```js
const OPEN_ACCESS_MODE = process.env.OPEN_ACCESS_MODE === 'true';
```

- Absent or unrecognized value (including `false`, `undefined`, any string other than exactly `"true"`): Restricted mode. Terminal ticket endpoint requires valid `RUNNER_TEST_TOKEN` bearer authentication.
- `OPEN_ACCESS_MODE = false`: Restricted mode. Same as absent — requires `RUNNER_TEST_TOKEN`.
- `OPEN_ACCESS_MODE = true`: Open-access mode. Terminal ticket endpoint is public — no authentication required.

### How Unauthenticated Ticket Issuance Works (Open-Access Mode)

When `OPEN_ACCESS_MODE=true` and a POST request hits `POST /api/terminal/ticket`:

1. No authorization check — the condition at line 112 short-circuits:
   ```js
   if ((!isTicketRequest || !openAccessMode) && !isAuthorized(request)) {
     // skip — proceed to issue ticket
   }
   ```
2. `terminal.issueTicket(request.socket.remoteAddress)` is called with just the client IP
3. Ticket is issued with rate limiting based on client IP
4. No `RUNNER_TEST_TOKEN` is required or checked
5. Ticket is valid for 30 seconds, single-use

### What Happens When OPEN_ACCESS_MODE is Unset

- `process.env.OPEN_ACCESS_MODE === 'true'` evaluates to `false`
- Server operates in restricted mode
- `POST /api/terminal/ticket` requires `Authorization: Bearer <RUNNER_TEST_TOKEN>`
- `isAuthorized()` reads `RUNNER_TEST_TOKEN` env var; if unset or empty → always returns `false`
- All other endpoints behave normally

### What Happens When OPEN_ACCESS_MODE is false

- Same as unset — restricted mode
- `RUNNER_TEST_TOKEN` must be set and provided in `Authorization: Bearer` header
- Without token, ticket requests get 401

### Is RUNNER_TEST_TOKEN Still Required?

- When `OPEN_ACCESS_MODE=true`: `RUNNER_TEST_TOKEN` is not required for ticket issuance. The token is still used for `/api/test` endpoint diagnostics, but terminal tickets are open.
- When `OPEN_ACCESS_MODE=false` or unset: `RUNNER_TEST_TOKEN` is required for `POST /api/terminal/ticket`. If the env var is absent/empty, `isAuthorized()` always returns `false`, and all ticket requests get 401.

### How Single-Use Tickets Work

- Ticket is a 32-byte random base64url string
- SHA-256 digest is the Map key
- `redeemTicket()` deletes the ticket from the Map after first successful redeem
- Second redeem attempt returns `false` (ticket no longer in Map)
- WebSocket auth sends ticket in first JSON message `{type: 'auth', ticket: '<value>'}`
- Ticket is consumed in WebSocket authentication, not in the URL

### Ticket Expiration

- Each ticket has `expiresAt: now + TICKET_TTL_MS` where `TICKET_TTL_MS = 30_000` (30 seconds)
- `issueTicket()` cleans expired tickets before issuing new ones
- `redeemTicket()` checks `record.expiresAt > Date.now()` — expired tickets return `false`
- WebSocket auth has 5-second timeout (`AUTH_TIMEOUT_MS = 5_000`); if no message within 5s, ws closes with 4401

### Rate Limiting

- Per-IP per-minute: max 10 ticket requests per IP window (`MAX_TICKETS_PER_IP_PER_MINUTE = 10`)
- Outstanding tickets: max 32 total (`MAX_TICKETS = 32`)
- WebSocket connections: max 4 total (`MAX_CONNECTIONS = 4`)
- Per-IP rate tracking: uses `ticketRates` Map with clientKey = `request.socket.remoteAddress`, windows of 60s, with FIFO oldest eviction when size > 1024
- Ticket count cleanup: expired tickets purged on each `issueTicket()` call

### WebSocket Authentication

- First message MUST be `{type: 'auth', ticket: '<base64url>'}`
- Ticket is redeemed via `redeemTicket()` — single-use, deleted after use
- 5-second auth timeout (`AUTH_TIMEOUT_MS`)
- Invalid ticket → ws.close(4401, 'Invalid or expired ticket')
- Missing auth → ws.close(4401, 'Ticket required')
- After successful auth, session starts; no further ticket checks needed

### Protected Diagnostics

- Diagnostics (the 5 allowlisted commands) are always protected by the PTY session, regardless of `OPEN_ACCESS_MODE`
- The `moviebox` command in console.js launches MovieBox-TUI, which is also protected
- The `/api/test` endpoint always requires `RUNNER_TEST_TOKEN` bearer auth regardless of `OPEN_ACCESS_MODE`
- The terminal PTY session itself is protected by the WebSocket ticket authentication

### Potential Security Vulnerabilities (Open-Access Mode)

1. Resource exhaustion: Open access exposes bounded CPU, memory, and bandwidth resources to anyone who can reach the public URL. Rate limits (10/min/IP, 32 tickets, 4 connections) mitigate but do not eliminate risk.
2. Ticket prediction: Tickets are 32 random bytes (base64url ≈ 43 chars); probability of guess is negligible (2^-256).
3. Session fixation: Ticket is consumed on first WebSocket auth; new ticket needed for each new session. No fixation possible since ticket is one-time use.
4. PTY escape: The console has fixed allowlisted commands only; no shell is spawned, so command injection is impossible. The `moviebox` command launches the absolute binary `/usr/local/bin/moviebox-tui`.
5. Playback URL exposure: Playback capability URLs are temporary bearer credentials (10 min TTL). Anyone receiving the URL can access the stream through the sidecar. URLs are redacted in logs (capability path only, full URL hidden).
6. No user authentication: Open access is IP-rate-limited only; there is no per-user identification. All clients share the same resource buckets.

- First message MUST be `{type: 'auth', ticket: '<base64url>'}`
- Ticket must be valid (redeemable, not expired)
- After successful auth, session starts; no further ticket checks needed
- Single-use: ticket is deleted after first redeem
- Auth timeout: 5 seconds (`AUTH_TIMEOUT_MS = 5_000`) → ws.close(4401, 'Ticket required') if no message
- Invalid ticket → ws.close(4401, 'Invalid or expired ticket')

### Playback Functionality

1. MovieBox-TUI launches VLC with sidecar on ephemeral 127.0.0.1 port
2. `VlcProcessMonitor` polls `/proc`, identifies VLC processes whose ancestry includes the session's MovieBox-TUI PID and reaches the session's PTY PID/start time
3. For each VLC process, extract stream URL from `--http-referrer`, `--sub-file`, or standalone `--<url>` arguments
4. Validate URL is public HTTP(S), not private/loopback (except sidecar local URLs)
5. `PlaybackRelay.register(session, sidecarUrl, metadata)`:
   - Parses sidecar URL: loopback `127.0.0.1:<port>/https/<host>/<path>`
   - Generates 256-bit random capability (base64url)
   - Stores record keyed by SHA-256(capability) digest
   - Public URL: `${PLAYBACK_PUBLIC_ORIGIN}/playback/${capability}${sidecar.route}`
   - Returns {event_id, url, format, expires_at}
6. Playback relay handle(request, response):
   - Extracts capability from URL path `/playback/<43-char-capability>/<path>`
   - Looks up record by digest
   - Validates record not revoked, not expired, session active
   - Forwards GET/HEAD to loopback sidecar port
   - Rewrites DASH manifests: replaces absolute segment/init URLs with public capability URLs
   - Limits: MAX_CAPABILITIES=8, MAX_CONCURRENT_PER_CAPABILITY=24, MAX_CONCURRENT_TOTAL=64
   - Capability expires after ttlMs (default 10 minutes)
   - Revoked on session cleanup or sidecar connection failure

### Session Cleanup

- On WebSocket disconnect → `finishSession(session, 'disconnect')`
- On PTY exit → `finishSession(session, 'process_exit', {exitCode, signal})`
- On server shutdown → `terminal.shutdown()` → clears all tickets, finishes active session, closes all WS connections
- On idle (2m no activity) → `finishSession(session, 'idle_timeout')`
- On session timeout (10m absolute) → `finishSession(session, 'session_timeout')`
- Cleanup removes: temp home dir, clears VlcMonitor timers, revokes playback records, clears activeSession

### Request Execution Flow

```
┌─────────────────────────────────────────────────────────────────┐
│                         HTTP Server (src/server.js)             │
│  GET /          → serve static /index.html                     │
│  GET /assets/*  → serve static assets                          │
│  GET /health    → health() → {status, timestamp, ...}          │
│  POST /api/ticket → OPEN_ACCESS_MODE check → isAuthorized()   │
│                   → terminal.issueTicket() → {ticket, ...}    │
│  GET/POST /api/test → isAuthorized(request) → diagnostics()    │
│  GET/POST /api/info → system info (python3 --version)          │
│  GET /playback/ → terminal.handlePlaybackRequest()            │
│  WS upgrade     → terminal.handleUpgrade() → authenticateSocket │
└─────────────────────────────────────────────────────────────────┘
```

### WebSocket Lifecycle

```
1. Browser fetch /api/terminal/ticket → gets ticket (201) with websocketPath: /ws/terminal
2. Browser WS upgrade to /ws/terminal? (no query params allowed)
3. Server upgrade → handleUpgrade() → authenticateSocket(ws)
4. authenticateSocket():
   - Sets AUTH_TIMEOUT_MS (5s) timeout → ws.close(4401, 'Ticket required') on timeout
   - On message: parses JSON, expects {type: 'auth', ticket: <base64url>}
   - Calls redeemTicket(ticket): checks length 32-128, SHA-256 digest lookup in tickets Map
   - If redeem succeeds && no active session → startSession(ws)
   - If active session exists → ws.close(4409, 'A terminal session is already active')
   - If redeem fails → ws.close(4401, 'Invalid or expired ticket')
5. startSession(ws):
   - Creates temp home dir via fs.mkdtemp (mbox-terminal-*)
   - Sets env: PATH, HOME=temp_home, TERM=xterm-256color, COLORTERM=truecolor, LANG=C.UTF-8
   - Spawns pty: pty.spawn(process.execPath, [path.join(__dirname, '../terminal/console.js')], {cols:80, rows:24, cwd:home, env})
   - Sets session timers: session_timeout (10m), idle_timeout (2m)
   - PTY onData → forwards output to WebSocket as {type: 'output', data}
   - PTY onExit → finishSession(session, 'process_exit')
   - VlcMonitor.start({session, rootPid: pty.pid, emit: sendPlaybackEvent})
   - WebSocket on message → handleSessionMessage (input, resize, terminate)
   - WebSocket on close → finishSession(session, 'disconnect')
6. sendPlaybackEvent(session, event):
   - Only sends to owning session (this.activeSession === check)
   - playback_ready / playback_unavailable / playback_revoked
   - For candidates: registers with PlaybackRelay, sends {type: 'playback_ready', url: <public-capability>, ...}
7. finishSession(session, reason, exit=null):
   - Clears all timers
   - Stops VlcMonitor session
   - Revokes playback relay session
   - Kills PTY if exists
   - Clears activeSession
   - Removes temp home dir
   - Sends {type: 'terminated', reason} to WS if open
```

### PTY Creation and Management

- Fixed executable: `process.execPath` (node) with entrypoint `src/terminal/console.js`
- No shell: `node-pty.spawn()` called without shell; no client-selected command
- Isolated HOME: Fresh `fs.mkdtemp(os.tmpdir(), 'mbox-terminal-')` per session
- Environment: Minimal — PATH, HOME, TERM, COLORTERM, LANG only
- Dimensions: Fixed 80×24 cols/rows, resizable within [20,200]×[5,80] via `resize` messages
- Input: JSON messages `{type: 'input', data: '<string>'}` → `session.pty.write(message.data)`
- Output: PTY `onData` → `jsonMessage({type: 'output', data})` → `ws.send(frame)`
- Limits: MAX_INPUT_BYTES=64KB, MAX_OUTPUT_BYTES=1MB, MAX_INPUT_MESSAGE_BYTES=2048, MAX_WS_BUFFERED_BYTES=64KB
- Idle timeout: 2 minutes of no activity → finishSession
- Session timeout: 10 minutes absolute → finishSession
- Max connections: 4 WebSocket connections, max 32 outstanding tickets

### Ticket Generation and Validation

```
issueTicket(clientKey):
  1. Check shuttingDown → 503 if true
  2. Clean expired tickets (TTL 30s)
  3. Check ticket count → 429 if >= 32
  4. Check per-IP rate limit → 429 if >= 10 per minute per IP
  5. Generate random 32-byte base64url ticket
  6. Store {expiresAt: now + 30000} keyed by SHA-256(digest)
  7. Track rate per clientKey (Map), max 1024 entries with FIFO oldest eviction
  8. Return {status: 201, body: {ticket, expiresAt, websocketPath: /ws/terminal}}

redeemTicket(ticket):
  1. Validate: string, length 32-128
  2. Compute digest = SHA-256(ticket)
  3. Look up in tickets Map
  4. If found → delete ticket record, return record.expiresAt > Date.now()
  5. If not found → return false
```

```
mbox-runner/
├── .dockerignore         # Docker build context exclusions
├── .env.example          # Environment variable examples
├── .gitignore            # Git ignore rules
├── Dockerfile            # Multi-stage Docker build (dependencies + runtime)
├── README.md             # Project overview
├── render.yaml           # Render Blueprint configuration
├── package.json          # Dependencies, scripts, Node >=22 engines
├── package-lock.json     # Pinned dependencies
├── src/                  # Server source code
│   ├── server.js         # Main HTTP + WebSocket server
│   ├── auth.js           # Bearer token authentication (RUNNER_TEST_TOKEN)
│   ├── routes/           # Route handlers
│   │   ├── health.js     # Public /health endpoint
│   │   └── test.js       # Diagnostics endpoint
│   ├── services/         # Business logic services
│   │   ├── safe-commands.js  # Allowlisted diagnostic commands
│   │   └── terminal.js     # TerminalService: tickets, PTY, WebSocket, playback
│   └── terminal/         # Terminal subsystem modules
│       ├── console.js    # Fixed command console (help, status, uname, node, python, disk, size, moviebox, exit)
│       ├── moviebox-launcher.js  # Launches MovieBox-TUI with sanitized env
│       ├── vlc-process-monitor.js # /proc polling for VLC process discovery
│       ├── playback-store.js   # Playback capability store (TTL, revocation)
│       ├── playback-relay.js   # DASH manifest rewriting, sidecar relay
│       └── playback-response.js # Playback capture normalization
├── frontend/             # Browser frontend (esbuild-bundled to public/assets/)
│   ├── app.js            # Main xterm.js application with WebSocket handling
│   ├── playback.mjs      # Playback URL rendering UI component
│   └── styles.css        # Styling
├── public/               # Static files served directly by server
│   └── index.html        # HTML page with embedded terminal + playback UI
├── scripts/              # Helper scripts
│   ├── capture-vlc.sh
│   ├── intercept_moviebox.js
│   ├── terminal_client.js
│   ├── test_render.py
│   ├── test_local.py
│   └── vlc_shim_capture.js
├── test/                 # 44 Node.js unit/integration tests
│   ├── browser-ui.test.js
│   ├── moviebox-launcher.test.js
│   ├── vlc-process-monitor.test.js
│   ├── terminal.test.js
│   ├── vlc_shim_capture.test.js
│   ├── playback-relay.test.js
│   ├── playback-event.test.js
│   └── playback-capture.integration.test.js
└── docs/                 # Documentation markdown files
    ├── ARCHITECTURE.md
    ├── RENDER_DEPLOYMENT.md
    ├── MOVIEBOX_PLAYBACK_PROTOCOL.md
    ├── MOVIEBOX_TUI_CAPABILITY_AUDIT.md
    ├── MOVIEBOX_TUI_PLAN.md
    ├── MOVIEBOX_WORKFLOW_AUDIT.md
    └── PLAYBACK_CAPTURE_RESPONSE.md
```

| Layer | Technology | Details |
|-------|-----------|---------|
| Runtime | Node.js | `engines.node: ">=22"` from package.json |
| HTTP Server | Custom Node.js HTTP server | `src/server.js`, no Express; handles static serving, API, WebSocket upgrade |
| WebSocket | `ws` v8.23.1 | `src/terminal/terminal.js`, custom authentication and session management |
| PTY | `node-pty` v1.1.0 | Spawns `process.execPath` with fixed `src/terminal/console.js` |
| VLC monitoring | Custom `/proc` polling | `src/terminal/vlc-process-monitor.js`, polls every 750ms |
| MovieBox-TUI | Rust binary v0.1.30 | Installed during Docker build at `/usr/local/bin/moviebox-tui` |
| Frontend | xterm.js + FitAddon | `frontend/app.js` bundled with esbuild; `playback.mjs` for playback UI |
| Docker | Multi-stage build | `node:22-bookworm-slim`, installs VLC, MovieBox-TUI, runs as unprivileged `runner` user |
| Environment vars | .env.example | `OPEN_ACCESS_MODE`, `PORT`, `PLAYBACK_PUBLIC_ORIGIN`, `RUNNER_TEST_TOKEN` |
| Testing | Node.js test runner | 44 tests, all passing (`npm test`) |

The project implements a constrained remote terminal service with the following workflows:

1. Terminal access: Browser requests a terminal ticket redeems ticket over WebSocket gets a PTY session running a fixed console.js entrypoint with allowlisted commands (help status uname node python disk size moviebox exit)
2. Playback capture: MovieBox-TUI launches VLC with a sidecar the monitor discovers VLC processes owned by the session PTY sidecar URLs are converted to temporary host-accessible capability URLs that expire after 10 minutes
3. Diagnostics: Fixed allowlisted commands (uname -a node --version python3 --version id df -h) run under PTY with output limits
4. Open-access development mode When OPEN_ACCESS_MODE=true the terminal ticket endpoint is public (no bearer token required) for development/testing only

Quicktv / mbox-runner is a Node.js-based remote Linux diagnostics and MovieBox-TUI terminal runner. The project serves as a backend service for a MovieBox-TUI playback observation system. It provides an authenticated remote terminal for running constrained diagnostics and launching MovieBox-TUI to capture playback streams from VLC. The system generates short-lived, single-use WebSocket tickets for terminal access and temporary bearer capability URLs for playback streams.

The primary purpose is to provide a remote terminal with MovieBox-TUI and VLC playback capture capabilities. Intended users are developers and testers who need remote access to a Linux terminal. The "open-access" mode is explicitly for temporary development and testing only.

Key technologies: Node.js 22, custom HTTP server, ws WebSocket library, node-pty for PTY management, VLC for media playback, MovieBox-TUI Rust binary, xterm.js for browser terminal, Docker for containerization.