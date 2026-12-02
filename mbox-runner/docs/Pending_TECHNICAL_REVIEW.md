I’ve started a read-only technical review of the complete Quicktv repository, excluding Cloudflare Worker deployment as requested. I haven't changed any files, configuration, or production settings.

One important finding already stands out: **your current Render configuration explicitly enables unauthenticated terminal access.** The application is well constrained internally, but anyone who can access its public URL can request a MovieBox terminal session. That's the biggest production-security concern—not a playback defect.

The review also uncovered one failing automated test, while the frontend build succeeds. I'll separate genuine application risks from stale tests and future improvements so we don't unnecessarily disturb working playback.

# **Quicktv — Technical review report**

Playback working

Build passed

No dependency vulnerabilities found

1 automated test failing

**Overall assessment:** Quicktv has a good technical foundation. The architecture is reasonably modular, the media relay has thoughtful safeguards, and the terminal integration is more constrained than a typical browser-based remote terminal.

I would not rewrite it. I would focus on security, lifecycle consistency, resource management, and maintainability.

## **1. Findings by priority**

| Priority | Finding                                         | Assessment                        |
| -------- | ----------------------------------------------- | --------------------------------- |
| Critical | Public unauthenticated terminal access          | Address before wider release      |
| High     | Playback lifecycle conflicts with documentation | Verify and resolve                |
| High     | Single-session architecture                     | Scalability limitation            |
| Medium   | Memory pressure on Render Free                  | Needs real operational monitoring |
| Medium   | Duplicate DASH manifest request                 | Optimization opportunity          |
| Medium   | Limited automated browser coverage              | Testing improvement               |
| Low      | Docker image reproducibility                    | Supply-chain improvement          |
| Low      | Historical and backup files                     | Repository cleanup                |

### **1. Public terminal access — most important**

Your `render.yaml` contains:

```
- key: OPEN_ACCESS_MODE
  value: "true"
```

And the server explicitly allows ticket issuance without authentication when this is enabled.

Your application does have several protections:

- Random 256-bit, single-use WebSocket tickets.
- Ticket expiry after 30 seconds.
- A fixed terminal console rather than an arbitrary shell.
- Input, output and message limits.
- One active PTY session.
- Session timeouts and cleanup.

These are good safeguards, but they don't establish the identity of the person using the application.

**Potential problem:** Someone else could open your public URL, occupy the only terminal session, consume bandwidth or download storage, and interfere with your own use.

My recommendation:

- Keep the current setup if this is strictly a private development experiment.
- Before wider access, add proper user authentication.
- Bind playback and download permissions to authenticated users, not merely whoever obtains a temporary capability.
- Add an exact `Origin` validation policy for the WebSocket upgrade.

Importantly, a temporary WebSocket ticket is not a replacement for user authentication.

### **2. Playback lifecycle consistency**

I found a mismatch worth investigating.

Your architecture documentation says terminal disconnection should not invalidate active playback.

However, the actual implementation has:

```
ws.once('close', () => this.finishSession(session, 'disconnect'));
```

And `finishSession()` calls:

```
this.playbackRelay.revokeSession(session);
```

That means the code currently revokes playback capabilities when the terminal session ends.

The automated session lifecycle tests also expect playback capabilities to be revoked during cleanup.

This is not necessarily a problem during normal playback, but it conflicts with the documented expectation that playback survives terminal disconnection.

**Suggested future improvement:** Decide on one explicit lifecycle contract:

- Playback should stop when the terminal session disconnects; or
- Playback should have an independent lifetime and survive terminal reconnection.

If you want the second behaviour, the playback relay needs a lifecycle independent of the PTY session.

I would test browser refresh, terminal reconnect, terminal disconnect and playback continuation separately before relying on that feature.

### **3. Single-session architecture**

Currently, the terminal service maintains:

```
this.activeSession = null;
```

It also enforces one active PTY session.

This is a sensible choice for a small personal project. It keeps process management, downloads and cleanup simpler.

But it creates a limitation:

- Only one person can use MovieBox at a time.
- Two browser tabs can compete for the session.
- Reconnection can collide with an existing session.
- One user can occupy the session and block another.

**Future recommendation:** Introduce a session registry keyed by authenticated user or session ID.

I would not implement this yet. First establish whether you actually need multiple simultaneous users.

### **4. Render memory and performance**

Needs production measurement

Your Render service runs Node, MovieBox-TUI and VLC together in a 512 MiB environment.

The implementation already includes useful protections:

- Node process memory snapshots.
- `/proc` process monitoring.
- cgroup memory usage.
- WebSocket buffer limits.
- Terminal output queue limits.
- Playback request concurrency limits.
- Download storage limits.
- Periodic memory warnings.

That's a good start.

However, the application has several memory consumers:

| Component        | Potential pressure                          |
| ---------------- | ------------------------------------------- |
| Node.js          | Heap, buffers, WebSocket connections        |
| VLC              | Decoder and process memory                  |
| MovieBox-TUI     | Runtime and child processes                 |
| DASH relay       | Manifest processing and concurrent requests |
| Downloads        | Filesystem and streaming buffers            |
| Browser terminal | Output queues and reconnect handling        |

The existing logical 4.5 GiB streaming test doesn't establish memory usage under actual playback.

My recommendations:

1. Record peak cgroup memory during real playback.
2. Record Node RSS and VLC RSS separately.
3. Test seeking repeatedly in large files.
4. Test multiple segment requests and audio tracks.
5. Test long-running playback, including pause and resume.
6. Keep a safety margin below the 512 MiB ceiling.

Also, Render logs are useful for debugging, but a separate monitoring history would make trends and recurring memory pressure easier to identify.

## **2. Playback and frontend improvements**

Your frontend is one of the areas where I see opportunities for improvement without changing the user experience.

### **A. Avoid duplicate DASH manifest downloads**

In `player.mjs`, you initialize DASH.js and separately call:

```
inspectManifest(url, attempt);
```

That performs another fetch of the same manifest for codec and track diagnostics.

This is not necessarily a functional problem, but it creates unnecessary work.

A better future approach would be to reuse the manifest information already available through DASH.js events, where possible.

Benefits:

- Fewer upstream requests.
- Less unnecessary parsing.
- Reduced bandwidth.
- Fewer opportunities for diagnostic requests to race with playback.

### **B. Separate player generations from playback attempts**

The player uses an `attempt` counter for playback attempts and also uses it to determine whether asynchronous manifest inspection results are still current.

These are different concepts.

A cleaner design would use separate identifiers:

- `sourceGeneration` for movie replacement.
- `playAttempt` for autoplay attempts.
- `renewalGeneration` for capability renewal.

This prevents stale asynchronous work from being mistaken for the current playback session.

### **C. Better playback state restoration**

Your current player restores playback position during Worker renewal.

In a future version, I would also preserve:

- Paused versus playing state.
- Playback speed.
- Volume.
- Muted state.
- Selected audio track, where supported.
- Selected video quality, where supported.

This would make source replacement much less noticeable.

### **D. Add browser compatibility testing**

The existing automated player tests use mocked video and DASH.js objects.

That's useful, but it doesn't fully test browser media decoding.

I recommend eventually introducing Playwright-based browser tests for:

- MP4 playback.
- DASH playback.
- H.264 and HEVC compatibility.
- Seeking.
- Audio switching.
- Autoplay rejection.
- Browser refresh.
- Playback after terminal reconnect.
- Network interruptions.

Keep real-provider tests separate from deterministic local media fixtures.

## **3. Backend and infrastructure recommendations**

### **What is already good**

I found several decisions worth keeping:

**Security and isolation**

- Non-root Docker user.
- Fixed executable and command arguments.
- Sanitized process environment.
- Short-lived terminal tickets.
- Session-scoped download access.
- Timing-safe token comparisons.
- Path validation and safe file handling.

  **Reliability**
- Streamed media responses.
- Range request support.
- Separate upstream timeout policies.
- Bounded queues and concurrency.
- Graceful shutdown handling.
- Playback capability expiry and revocation.

  **Build and deployment**
- Pinned MovieBox-TUI release.
- SHA-256 verification of the downloaded binary.
- Docker multi-stage build.
- Dependency lockfile.
- Explicit health-check endpoint.

### **Further improvements**

| Area          | Suggestion                               | Why                            |
| ------------- | ---------------------------------------- | ------------------------------ |
| Docker        | Pin the base image by digest             | Reproducible builds            |
| Docker        | Generate an SBOM and scan images         | Supply-chain visibility        |
| Health        | Separate liveness from readiness         | Better operational diagnostics |
| Logging       | Add request correlation IDs              | Easier incident investigation  |
| Metrics       | Track playback failures and latency      | Find recurring problems        |
| Rate limiting | Add account-level limits                 | Better abuse protection        |
| Storage       | Monitor temporary disk usage             | Avoid disk exhaustion          |
| Deployment    | Add a staging environment                | Test before production changes |
| Recovery      | Document restart and rollback procedures | Faster recovery                |

One particularly useful addition would be a lightweight playback diagnostic summary:

- Playback started.
- Manifest loaded.
- First video segment loaded.
- First audio segment loaded.
- First decoded frame.
- Playback stalled.
- Playback recovered.
- Playback ended.

This would make it much easier to distinguish network failures from browser codec problems.

## **4. Repository and maintainability**

I noticed a few cleanup opportunities.

**Tracked backup files**

The repository contains:

- `src/terminal/vlc-process-monitor.js.fixed`
- `src/terminal/vlc-process-monitor.js.orig`

They are not used by the application, but the Dockerfile copies the whole `src` directory into the image.

They should eventually be removed after confirming they're no longer needed.

**Documentation duplication**

There are several overlapping documents:

- `PROJECT_HANDOFF.md`
- `ARCHITECTURE.md`
- `MOVIEBOX_WORKFLOW_AUDIT.md`
- `MOVIEBOX_TUI_CAPABILITY_AUDIT.md`
- `PLAYBACK_RELIABILITY_IMPLEMENTATION.md`
- `AuditP1234.md`

Some describe historical states of the application. In particular, `AuditP1234.md` describes an earlier stage before the current browser playback implementation.

I recommend maintaining three authoritative documents:

1. `README.md` — setup and usage.
2. `ARCHITECTURE.md` — current system architecture and lifecycle.
3. `OPERATIONS.md` — deployment, monitoring, troubleshooting and rollback.

Keep historical audits in an archive rather than treating them as current specifications.

## **5. Automated validation results**

These are results from the current workspace, not claims about a fresh production deployment.

**Frontend build**

Passed

esbuild successfully generated the frontend bundle.

**Runner test suite**

# **82**

# **1**

Passed

Failed

83 total tests. The failing test is `Worker source renewal preserves active playback position` in `browser-player.test.js`.

**Production dependency audit**

0 vulnerabilities

npm audit reported zero known vulnerabilities across the runner dependency tree at the time of this check.

**Workspace diagnostics**

No errors

Only minor editor hints, including unused variables and CommonJS suggestions.

**Git working tree**

Clean

Branch: `browserPlayBack`. No modified, staged, untracked or deleted files.

The failing test is specifically a stale Worker test fixture: its synthetic URL doesn't satisfy the current capability URL format. It is not evidence that the working legacy playback path is broken. Since we're putting Worker aside, this should be cleaned up separately.

## **6. My recommended roadmap**

I would approach improvements in this order, without introducing unnecessary architectural changes.

1. **Phase 1 — Security and lifecycle**

   Highest priority
   - Plan proper authentication before public release.
   - Resolve the playback-versus-terminal lifecycle mismatch.
   - Validate WebSocket origins.
   - Review capability exposure and session isolation.
2. **Phase 2 — Reliability**
   - Fix the stale automated test.
   - Separate asynchronous player generations.
   - Reduce duplicate manifest requests.
   - Test refresh, reconnect, pause and resume.
3. **Phase 3 — Performance**
   - Measure actual Render memory.
   - Test large-file seeking and long sessions.
   - Monitor temporary disk consumption.
   - Tune concurrency based on measurements.
4. **Phase 4 — Maintainability**
   - Consolidate documentation.
   - Remove obsolete backup artifacts.
   - Improve logging and diagnostics.
   - Pin Docker base images and add image scanning.
5. **Phase 5 — Future expansion**
   - Multiple independent user sessions, if needed.
   - Playback history and resume.
   - Better audio and subtitle selection.
   - Quality selection and codec-aware recommendations.
   - A more complete browser testing suite.

## **Final verdict**

I like the current architecture. You avoided a common mistake: trying to make the browser directly handle every upstream source and every authentication detail. Keeping MovieBox responsible for discovery, the backend responsible for controlled capture and relay, and the browser responsible for playback is a sensible separation.

I would **not** migrate frameworks, rewrite the relay, add a database, or introduce microservices right now.

The two things I'd prioritize are securing the public terminal and resolving the playback-session lifecycle contract. Everything else can be improved incrementally.

**No code has been changed as part of this review.**

My suggested next step is to turn this report into a `TECHNICAL_REVIEW.md` with evidence, severity, affected files and a non-breaking remediation checklist, so it becomes the ongoing engineering roadmap for Quicktv.