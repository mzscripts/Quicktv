# MovieBox Remote Runner

MovieBox Remote Runner provides the actual MovieBox-TUI through a constrained browser PTY and plays supported VLC-captured media through a same-origin Quicktv relay. MovieBox remains responsible for discovery and selection; upstream media URLs and credentials stay server-side.

## Temporary open-access development mode

**Development/testing only. Do not expose this service publicly for general use.** With `OPEN_ACCESS_MODE=true`, anyone who can reach the public URL can request a terminal session and consume the service's terminal, CPU, memory, bandwidth, and playback relay resources. Disable this mode and restore authentication before public release.

The short-lived, random, single-use WebSocket ticket is a connection-control mechanism. It proves possession of a freshly issued ticket for one WebSocket upgrade; it does not identify or authenticate a user. Tickets expire after 30 seconds and are redeemed in the first WebSocket message.

The application explicitly enables this mode only when `OPEN_ACCESS_MODE` is exactly `true`. If the variable is absent or has another value, terminal ticket issuance and the diagnostics endpoints require `RUNNER_TEST_TOKEN`. The Render Blueprint sets `OPEN_ACCESS_MODE=true` for this temporary phase. Do not configure a runner token for that mode.

## Local Docker

```sh
docker build -t mbox-runner .
docker run --rm -p 3000:3000 \
  -e OPEN_ACCESS_MODE=true \
  -e PLAYBACK_PUBLIC_ORIGIN=http://localhost:3000 \
  mbox-runner
```

Open `http://localhost:3000/`. xterm.js connects and MovieBox-TUI starts automatically. If it cannot launch, the terminal shows the launch error and the page offers a retry. The page reconnects with a fresh ticket after a dropped connection without clearing an active browser playback session. Set `PORT` to override the default port 3000.

For a local Node run, set `OPEN_ACCESS_MODE=true` in the environment before `npm start`. The host run does not install the Linux MovieBox-TUI executable; use Docker to test it.

## Render Docker Web Service

The supplied `render.yaml` sets `OPEN_ACCESS_MODE` to `true` and preserves `PLAYBACK_PUBLIC_ORIGIN` as a manually configured value. For an existing Render service, set `OPEN_ACCESS_MODE=true`, remove `RUNNER_TEST_TOKEN`, and retain `PLAYBACK_PUBLIC_ORIGIN=https://<your-service>.onrender.com`. No deploy is performed by this project setup. Anyone who can reach that URL can open a terminal; the same resource and bandwidth risks apply.

Before public release, set `OPEN_ACCESS_MODE=false` or remove the variable, configure a strong `RUNNER_TEST_TOKEN`, and restore a suitable authenticated browser flow. The browser in this temporary mode has no token UI, so restricted mode requires that UI/authentication be restored before release.

## Protections and architecture

The fixed console starts `/usr/local/bin/moviebox-tui` automatically and retains a dedicated `moviebox` recovery command; there is no arbitrary command endpoint or general-purpose shell. Sessions use a private temporary `HOME`, sanitized environment, one active PTY, bounded connections and tickets, per-IP ticket issuance limits, 30-second ticket expiry, input/output and WebSocket message limits, terminal dimension validation, idle/session timeouts, and disconnect/shutdown cleanup. Terminal output is sent in bounded frames with a bounded pending queue instead of a cumulative session byte limit. The container runs as the non-root `runner` user. Rate limiting uses the direct TCP peer address (`request.socket.remoteAddress`); the service does not trust `Host` or forwarded headers. Behind a hosting proxy, requests may share the proxy's peer address and rate limit bucket.

Playback sessions are independent of terminal WebSocket lifetime. Their random bearer capabilities renew through a same-origin endpoint while playback is active, expire after a bounded lease (8 hours maximum), and are explicitly revoked on stop or replacement. Terminal disconnect does not revoke a playable session. A new MovieBox capture revokes the previous browser playback before registering its replacement. The relay accepts only restricted requests to the exact observed loopback StreamRelay and validated destination/path, streams byte ranges, and does not expose the internal StreamRelay port or upstream signed URL. `PLAYBACK_PUBLIC_ORIGIN` is used to construct public links; request `Host` and forwarding headers are not trusted.

## Local development and controls

Requires Node.js 22 or newer and npm. For a host Node run, install dependencies and enable open access explicitly:

```sh
npm install
OPEN_ACCESS_MODE=true npm start
```

The host run does not install the Linux MovieBox-TUI binary; use Docker for the full launcher flow. Set `PORT` to change the listen port. Press **q** or **Ctrl-C** in MovieBox-TUI to return to the runner prompt. **Ctrl-]** terminates the whole terminal session. Sessions end after 10 minutes total or 2 minutes idle. A disconnect starts a fresh session when the browser reconnects.

`PLAYBACK_CAPABILITY_TTL_MS` optionally sets the renewable playback capability interval from 30 seconds to 10 minutes (default 3 minutes); the total lease is capped at 8 hours. `PLAYBACK_DEBUG=1` enables sanitized relay diagnostics. `RUNNER_DIAGNOSTICS=1` enables periodic memory and resource-count snapshots. Both flags are disabled by default and do not log signed URLs, query strings, cookies, or authorization values.

`GET /health` is public. `POST /api/terminal/ticket` is public only when `OPEN_ACCESS_MODE=true`; otherwise it requires `RUNNER_TEST_TOKEN`. `POST /api/test` and `GET /api/info` remain token-protected in both modes. The optional command-line client and Python diagnostics scripts require `RUNNER_TEST_TOKEN`.

## Tests

```sh
npm test
```

The optional command-line terminal client and diagnostics scripts are for restricted mode and require `RUNNER_TEST_TOKEN`. The browser terminal is the supported open-access development flow.

Detailed implementation and deployment notes are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/MOVIEBOX_PLAYBACK_PROTOCOL.md](docs/MOVIEBOX_PLAYBACK_PROTOCOL.md), and [docs/RENDER_DEPLOYMENT.md](docs/RENDER_DEPLOYMENT.md).
