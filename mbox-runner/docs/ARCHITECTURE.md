# Architecture

## Milestone 1: remote diagnostics

The Node server uses only built-in modules. `GET /health` is intentionally public for Render health checks. Root returns static service metadata. `/api/test` and `/api/info` require a bearer token, fail closed without a configured secret, and never log request headers. Diagnostics are a fixed list of executable names and argument arrays; no request value influences process selection or arguments. Child processes have a five-second timeout and each output stream is capped at 16 KiB. The server returns JSON with status, exit code, stdout and stderr.

The container uses Debian slim for broad native compatibility, installs Python 3 and CA certificates, and runs Node as an unprivileged user. There is no persistent disk or stateful service. Render provides HTTPS termination.

## Phase 1: constrained interactive PTY (implemented)

`POST /api/terminal/ticket` requires the existing bearer token and issues a random 256-bit ticket. Only its SHA-256 digest is kept in memory. A ticket is valid for 30 seconds, is single-use, and is redeemed in the first JSON text message after connecting to `WS /ws/terminal`. Bearer tokens and tickets are not accepted in query strings. The ticket endpoint is rate limited and the service bounds outstanding tickets and unauthenticated sockets.

The service uses `node-pty` and `ws`. It launches only `process.execPath` with the fixed `src/terminal/console.js` entrypoint, a sanitized environment, and a fresh temporary home directory. The console accepts only `help`, `status`, `uname`, `node`, `python`, `disk`, `size`, and `exit`. It does not launch a shell, and client messages cannot choose a command or executable. Existing diagnostics keep their own fixed `spawn` argument arrays.

The server permits one PTY session and four total WebSocket connections, enforces a five-second authentication deadline, 10-minute session limit, two-minute idle timeout, 64 KiB cumulative input, 1 MiB cumulative output, bounded WebSocket buffering, limited terminal dimensions, and a five-second timeout/16 KiB output cap for each diagnostic command. It sends ping frames every 30 seconds, ends sessions on disconnect, kills the PTY on termination or shutdown, and removes the temporary home directory. Docker retains the existing unprivileged `runner` account. CPU/memory isolation is provided only by the host's service/container limits; Render Free does not provide per-session process limits through this application.

Run the integration suite with `npm test`. A local interactive client is available as `node scripts/terminal_client.js` after starting the server and setting `RUNNER_TEST_TOKEN`. Render supports WebSockets over the same web-service port, but connections end when an instance is replaced. The client must create a new ticket and session after reconnecting; terminal state is not persisted.

## Later MovieBox-TUI work

MovieBox-TUI is not installed or allowlisted in this phase. Before any later integration, separately verify its current Linux release target, TTY behavior, player configuration, and applicable usage rights. Do not add a general shell as a shortcut to the app. If the app is added, revise the executable allowlist, environment isolation, per-session resource budget, and player strategy first.

Render's single free web service can restart or sleep, so it is not a durable interactive-terminal host. In particular, do not treat its ephemeral filesystem or process lifetime as session persistence.
