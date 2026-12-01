# Quicktv / mbox-runner baseline audit

**Scope:** Read-only review of the working tree at `/Users/mz/Documents/Projects/Quicktv/mbox-runner`, including source, configuration, docs and existing tests. I did not modify project files or deploy anything.

## 1. Executive summary

The project has a working design for an authenticated diagnostics service and a constrained PTY. It also contains a MovieBox-TUI launcher and a VLC shim that can write playback metadata to session files.

The main gap is that the capture path deliberately removes URL query parameters and header values before saving them. The event normalizer then publishes that redacted URL. This protects sensitive values, but means the event cannot be used to request the captured stream. DASH sidecar launches also need a separate capture path to recover the original stream details. There is no browser player, media relay, or browser playback evidence.

**Phase status:**

| Phase | Status |
|---|---|
| 1 — Remote runner and diagnostics | **COMPLETE** |
| 2 — PTY and MovieBox-TUI integration | **PARTIALLY COMPLETE** |
| 3 — Playback capture and structured events | **PARTIALLY COMPLETE** |
| 4 — Browser playback compatibility | **NOT STARTED** |
| 5 — Frontend integration | **PARTIALLY COMPLETE** |

**Overall project readiness: 35%**, using a browser-playback-oriented weighting: Phase 1 20%, Phase 2 25%, Phase 3 25%, Phase 4 20%, Phase 5 10%. I scored each phase at 100%, 45%, 20%, 0% and 10% respectively. This weights the unimplemented capture-to-browser path more heavily than a simple average of phase labels.

## 2. Repository state and branch

- Branch: `main`, at `6abdd23`, aligned with `origin/main`.
- The commit message describes the authenticated ticket and fixed diagnostic-console design.
- The working tree is **not clean**. There are 20 staged changed or added paths, including `Dockerfile`, source, tests and documentation. There are no unstaged changes shown. The root repository’s `../.DS_Store` is also staged as modified.
- Recent history contains two commits: `6abdd23` and `efc800c`.
- Inventory includes `src/`, `scripts/`, `test/`, `docs/`, `package.json`, `package-lock.json`, `Dockerfile`, `render.yaml`, `.dockerignore` and `.env.example`. No separate frontend build or browser app is present.

**Evidence:** Git status and history; root directory inventory. **Confidence: HIGH.**

## 3. Verified architecture

The Node server exposes public health and metadata routes, authenticated diagnostics and ticket issuance, and a WebSocket endpoint for a restricted PTY. The PTY launches a fixed Node console, not a shell. That console offers fixed diagnostics and a `moviebox` command, which starts the pinned MovieBox-TUI binary.

Runtime dependencies are `node-pty` and `ws`; the package requires Node 22 or newer. The main commands are `npm start`, `npm run dev` and `npm test`.

The Dockerfile downloads MovieBox-TUI v0.1.30, checks the archive checksum, verifies an x86-64 ELF binary and checks its version. The runtime image runs as the unprivileged `runner` user. `render.yaml` declares a Docker web service in Singapore on the Free plan, with `/health` as its health check and `RUNNER_TEST_TOKEN` configured as a Render secret input. **A successful image build, Render deployment and MovieBox-TUI launch in the deployed environment were not verified.**

**Evidence:** [server.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/server.js:55), [console.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/terminal/console.js:7), [moviebox-launcher.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/terminal/moviebox-launcher.js:7), [Dockerfile](/Users/mz/Documents/Projects/Quicktv/mbox-runner/Dockerfile:10), [render.yaml](/Users/mz/Documents/Projects/Quicktv/mbox-runner/render.yaml:1). **Confidence: HIGH for source configuration; LOW for deployed behavior.**

## 4. Phase-by-phase completion matrix

| Phase | Status | Verified findings |
|---|---|---|
| **1 — Remote runner and diagnostics** | **COMPLETE** | HTTP health and diagnostics routes exist. Bearer authentication uses constant-time comparison. Diagnostics use fixed executable and argument arrays with `shell: false`, five-second timeouts and output caps. Request and server timeouts are configured. The API does not offer arbitrary command execution. |
| **2 — PTY and MovieBox-TUI integration** | **PARTIALLY COMPLETE** | WebSocket tickets are 256-bit random values, stored by digest, single-use and valid for 30 seconds. Authentication must be the first WebSocket message. The PTY uses a fixed entry point, private temporary `HOME` and sanitized environment. Sessions have connection, input/output, dimension, idle and lifetime bounds. The binary is pinned in the Docker build. **Actual TUI launch in the intended Render Linux environment remains unverified.** |
| **3 — Playback capture and structured events** | **PARTIALLY COMPLETE** | A VLC argument shim writes JSON atomically with restrictive file modes; the runner watches a per-session capture directory and emits `playback_ready`. The response includes a stream URL, a format label, quality, redacted header names and a subtitle-present marker. The emitted URL is redacted and cannot serve as a playback URL. Several requested fields are unavailable, and the sidecar path is not captured. |
| **4 — Browser playback compatibility** | **NOT STARTED** | No browser playback API, `<video>` integration, HLS/DASH/MP4 playback implementation, media relay, browser authorization flow or actual browser playback test was found. |
| **5 — Frontend integration** | **PARTIALLY COMPLETE** | `scripts/terminal_client.js` is a local command-line WebSocket terminal client. There is no browser terminal UI, playback event UI, player, media controls, subtitle/audio/quality selection UI or browser session lifecycle handling. |

**Phase 1 evidence:** [auth.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/auth.js:5), [safe-commands.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/safe-commands.js:5), [server.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/server.js:123).  
**Phase 2 evidence:** [terminal.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/terminal.js:12), [moviebox-launcher.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/terminal/moviebox-launcher.js:10).  
**Phase 3 evidence:** [vlc_shim_capture.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/scripts/vlc_shim_capture.js:87), [playback-response.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/terminal/playback-response.js:12), [terminal.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/terminal.js:280). **Confidence: HIGH for code presence and behavior; LOW for successful deployment execution.**

## 5. Playback capture pipeline audit

The runner creates a capture directory under the session `HOME`, mode `0700`, and watches it with `fs.watch`. The shim writes a temporary JSON file with mode `0600`, then renames it to its final name. The event handler reads matching files, normalizes them, sends `playback_ready`, and removes the file. This permits multiple files to be processed during a session, but there is no persistent capture history or browser acknowledgment/retry mechanism.

The important functional limitation is the URL contract:

- **Direct playback URL:** The shim detects an argument URL but stores `redactedUrl`, which has query parameters and fragments removed. The normalizer publishes that same value as `stream.url`. The original signed URL is not saved. The result is unsuitable for playback when the query parameters authorize the request.
- **DASH sidecar original URL:** The shim can note `--proxy-for-vlc`, but does not capture the sidecar’s target URL, headers, subtitle URL or other state. A VLC argument capture can therefore see only the local sidecar URL for that path.
- **HTTP headers:** The shim parses Referer and User-Agent, but persists only redacted header entries. The normalizer replaces each value with `[REDACTED]`. No usable request headers reach the client.
- **Subtitle:** The shim records that a subtitle path was passed, then cleans up the file named by that argument. The event contains only `{selected: true}`; it does not contain the subtitle URL or selected subtitle details.
- **Audio language:** Not captured by the shim or normalizer.
- **Quality/resolution:** `--adaptive-maxheight` is parsed and represented as a `p`-suffixed value. It is a requested cap, not proof of the resolution actually played.
- **Start position:** The shim parses `--start-time`, but the event normalizer omits it.
- **Expiration:** No expiration value is captured; the event sets `expires_at` to `null`.
- **Duplicate detection and errors:** There is no explicit event ID, deduplication record or client acknowledgment. Invalid or partial captures are deleted. Watcher errors are swallowed and disable the watcher; no polling fallback is shown.

The capture schema and event are therefore a **partial, metadata-only contract**, not a usable browser playback handoff.

**Evidence:** [vlc_shim_capture.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/scripts/vlc_shim_capture.js:15), [playback-response.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/terminal/playback-response.js:12), [terminal.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/terminal.js:280). **Confidence: HIGH.**

## 6. Local Mac VLC capture experiment findings

The supplied Mac experiment is useful evidence that MovieBox can launch VLC by absolute path and that process inspection can reveal arguments missed by a PATH wrapper. It is explicitly **not evidence** that the method works in the Linux container or Render.

The checked-in `scripts/capture-vlc.sh` monitors macOS `ps` output and searches specifically for `/VLC.app/Contents/MacOS/VLC`. It writes the full command line and extracted URLs into JSON and prints each URL. It has no redaction step, although it creates the capture directory with mode `0700` and files with mode `0600`. This platform-specific script is a developer experiment, not a suitable Linux backend monitor.

The experiment’s JSON shape (`urls[]`, `command_line`, `pid`) differs from the runner shim shape (`url`, `headers`, `quality`, `sidecar`). An adapter could map common fields, but the local monitor does not associate records with a runner session and cannot recover sidecar-only source data that is absent from the process arguments.

The local signed URL and User-Agent can be represented in a playback contract only as **sensitive values**. The current event redacts them, so a browser cannot use them. Any future contract that transports usable signed URLs or headers needs a deliberate, short-lived authorization and exposure model; they should not appear in logs or ordinary terminal output.

**Evidence:** [capture-vlc.sh](/Users/mz/Documents/Projects/Quicktv/mbox-runner/scripts/capture-vlc.sh:28), [vlc_shim_capture.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/scripts/vlc_shim_capture.js:87), [playback-response.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/terminal/playback-response.js:23). **Confidence: HIGH for the checked-in scripts; MEDIUM for the separately supplied experiment.**

## 7. Browser playback readiness

**Not ready.** No browser player or browser-facing playback API exists. There is no evidence of HLS.js, DASH.js, native HLS, MP4 playback, CORS configuration, subtitle track support, audio or quality selection, signed-URL refresh, authenticated media delivery, backend relay, or sidecar exposure.

No browser playback tests were found. Existing capture tests check parsing, redaction and mocked launcher behavior; they do not establish that a browser can fetch or play a stream. A manifest or URL response code would not establish playback compatibility, and no such playback evidence exists here.

**Evidence:** Inventory, package dependencies, `src/` routes and sources, `test/` suite, and README statement that no media relay is included. **Confidence: HIGH.**

## 8. Frontend readiness

There is a local terminal client in `scripts/terminal_client.js` that obtains a ticket, opens the WebSocket, forwards input and resize events, and displays terminal output. It handles `ready`, `output`, `error` and `terminated`; it does not handle `playback_ready`. There is no browser application, video element, loading/error UI or playback control surface.

**Evidence:** [terminal_client.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/scripts/terminal_client.js:6), [package.json](/Users/mz/Documents/Projects/Quicktv/mbox-runner/package.json:5). **Confidence: HIGH.**

## 9. Security findings

### Medium

- **Playback values are either redacted or potentially sensitive.** The current event avoids publishing usable signed URL/header values, which prevents playback. The Mac capture script, in contrast, writes and prints full URLs and command lines. Its file modes are restrictive, but terminal output may be retained by the shell or logs.  
  **Evidence:** [capture-vlc.sh](/Users/mz/Documents/Projects/Quicktv/mbox-runner/scripts/capture-vlc.sh:52), [vlc_shim_capture.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/scripts/vlc_shim_capture.js:87). **Confidence: HIGH.**

- **No application-level media host or outbound destination restriction is present.** There is no media proxy today, so this is not a demonstrated SSRF endpoint. If a relay is added, it will need explicit destination controls.  
  **Evidence:** routes and service inventory; no relay module found. **Confidence: HIGH.**

### Low

- **Temporary session data relies on process cleanup.** The session `HOME` is recursively removed at teardown, but there is no explicit filesystem quota or container disk limit in the project configuration. A forced process/container termination may prevent cleanup.  
  **Evidence:** [terminal.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/terminal.js:142), [terminal.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/terminal.js:300), [render.yaml](/Users/mz/Documents/Projects/Quicktv/mbox-runner/render.yaml:1). **Confidence: HIGH.**

### Informational

- Bearer tokens are not logged, compared with `timingSafeEqual`, and protected endpoints fail closed when the token is missing.
- Tickets have 256 bits of randomness, a 30-second TTL, single-use redemption, digest-only storage, per-IP issuance limits, and no query-string authentication.
- Command execution uses fixed commands and argument arrays without a shell. The MovieBox launcher also uses `shell: false` and a sanitized environment.
- Docker runs as `runner`, but the project does not configure container memory/CPU limits or a read-only filesystem. **Render-level limits were not independently verified.**

**Evidence:** [auth.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/auth.js:5), [terminal.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/terminal.js:47), [safe-commands.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/safe-commands.js:23), [Dockerfile](/Users/mz/Documents/Projects/Quicktv/mbox-runner/Dockerfile:29). **Confidence: HIGH.**

No critical or high severity issue was verified in the current code. The most consequential gap is functional: playback events discard the values needed to play, while no browser playback path exists.

## 10. Test results

Ran the existing command: `npm test`.

- **Passed:** 10
- **Failed:** 7
- **Skipped:** 0
- **Cancelled:** 0

The seven failures were all in `test/terminal.test.js`; test setup attempted to listen on `127.0.0.1` and received `EPERM` from the restricted environment. These are **environment-blocked integration tests**, not evidence that the HTTP/WebSocket behavior itself failed. The other ten tests passed, including shim parsing/redaction, launcher mocks and a capture integration test.

Tests cover source-level and mocked behavior. The passing integration test exercises local file-to-event handling, but does not verify real MovieBox-TUI playback, the Render image, a browser’s network requests, or actual video playback.

**Build status:** Not run. A Docker build would download external packages and the MovieBox release; this audit did not attempt that network-dependent operation.  
**Deployment status:** Not run and not verified.

## 11. Known technical limitations

- Captured URLs and headers are redacted before storage, so the event cannot authorize a real playback request.
- DASH sidecar source metadata is not captured.
- Subtitle URL, audio language, start position and expiration are absent from the event.
- `fs.watch` is the only capture trigger shown; a watcher error disables capture delivery for that session.
- The shim writes capture JSON and exits without launching a real player; MovieBox playback itself is not demonstrated.
- The runner provides no browser player, media proxy, CORS policy or browser playback tests.
- Local Mac monitor output contains sensitive values and uses a Mac-specific process path.
- The existing tests could not run the network-listening test group in this environment.
- Documentation is inconsistent: `MOVIEBOX_PLAYBACK_PROTOCOL.md` corrects the playback flow, while `MOVIEBOX_WORKFLOW_AUDIT.md` still says playback sends WebSocket messages.

## 12. Recommended next implementation phase

The next phase should define and implement a **session-bound playback handoff** before building browser playback. It should preserve needed values only in a protected, short-lived path; keep logs redacted; include explicit source, header, subtitle, quality and timing fields where available; and capture the original URL and metadata for sidecar playback. It should also provide reliable capture discovery and delivery semantics, with tests that verify the contract without exposing signed values.

After that contract works in the target Linux runtime, browser playback support can be assessed and implemented with actual browser-level evidence. The Mac process monitor should remain a separate local experiment unless there is a specific requirement to support manual playback capture on macOS.

## 13. Exact files likely to need modification in the next phase

Likely capture-contract and delivery changes:

- [scripts/vlc_shim_capture.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/scripts/vlc_shim_capture.js:33)
- [src/terminal/playback-response.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/terminal/playback-response.js:12)
- [src/services/terminal.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/services/terminal.js:280)
- [src/terminal/moviebox-launcher.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/src/terminal/moviebox-launcher.js:10)
- [test/vlc_shim_capture.test.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/test/vlc_shim_capture.test.js:1)
- [test/playback-capture.integration.test.js](/Users/mz/Documents/Projects/Quicktv/mbox-runner/test/playback-capture.integration.test.js:1)
- [docs/MOVIEBOX_PLAYBACK_PROTOCOL.md](/Users/mz/Documents/Projects/Quicktv/mbox-runner/docs/MOVIEBOX_PLAYBACK_PROTOCOL.md:100)
- [docs/PLAYBACK_CAPTURE_RESPONSE.md](/Users/mz/Documents/Projects/Quicktv/mbox-runner/docs/PLAYBACK_CAPTURE_RESPONSE.md:1)

If the next phase includes browser playback, it will also require new browser-facing UI/API modules and tests; no existing frontend files currently provide a natural integration point.

**Audit complete. No implementation changes made.**