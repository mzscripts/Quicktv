# Architecture

## Milestone 1: remote diagnostics

The Node server uses only built-in modules. `GET /health` is intentionally public for Render health checks. Root returns static service metadata. `/api/test` and `/api/info` require a bearer token, fail closed without a configured secret, and never log request headers. Diagnostics are a fixed list of executable names and argument arrays; no request value influences process selection or arguments. Child processes have a five-second timeout and each output stream is capped at 16 KiB. The server returns JSON with status, exit code, stdout and stderr.

The container uses Debian slim for broad native compatibility, installs Python 3 and CA certificates, and runs Node as an unprivileged user. There is no persistent disk or stateful service. Render provides HTTPS termination.

## Milestone 2: constrained interactive PTY

If interactive MovieBox-TUI is later required, the likely shape is a Node service using `node-pty` and an authenticated WebSocket endpoint, with a local Python WebSocket client. A session-create request would return a short-lived opaque session ID; the client then connects to that session's output stream, sends terminal input and resize events, and requests termination. The server would stream PTY output as binary/text frames and enforce one owner per session.

Before implementation, add all of these controls:

- Authenticate both session creation and every WebSocket upgrade; reject unauthenticated upgrades before allocating a PTY.
- Spawn only an explicitly allowlisted executable with fixed arguments. Never offer a shell or arbitrary command field.
- Run each session with isolated temporary home/data directories and no application secrets in its environment.
- Enforce per-user and global session counts, CPU/memory/process limits, bounded input and output buffers, and a hard session lifetime.
- Expire idle sessions, terminate the process group on disconnect or timeout, and clean temporary data.
- Validate terminal dimensions and resize events; cap frame size and apply backpressure.
- Keep the service non-root and restrict filesystem/network access as much as the chosen host allows.

Render's single free web service can restart or sleep, so it is not a durable interactive-terminal host. In particular, do not treat its ephemeral filesystem or process lifetime as session persistence.
