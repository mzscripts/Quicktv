# Manual Render deployment

This project is prepared for a single Render Web Service using Docker. No deployment or cloud resource creation has been performed.

## Temporary development/testing mode

The Blueprint enables `OPEN_ACCESS_MODE=true`. This allows anyone with the public service URL to open a terminal and use its bounded CPU, memory, and bandwidth resources. It is for development/testing only and must be disabled before public release. The WebSocket ticket remains short-lived and single-use, but it is a connection-control mechanism, not user authentication.

For an existing Render service, set `OPEN_ACCESS_MODE=true`, remove `RUNNER_TEST_TOKEN`, and keep `PLAYBACK_PUBLIC_ORIGIN` set to the service's trusted public HTTPS origin. The service does not trust request `Host` or forwarded headers. The `render.yaml` Blueprint keeps `PLAYBACK_PUBLIC_ORIGIN` as a manually supplied value.

## Before you start

- Push the `mbox-runner` directory to a Git repository yourself.
- Choose the service's public HTTPS origin for `PLAYBACK_PUBLIC_ORIGIN`.

## Create the service

1. Sign in to Render and choose **New > Blueprint**.
2. Connect the repository containing the project and select the branch to deploy.
3. Confirm Render detects `render.yaml` and lists exactly one web service named `mbox-runner`.
4. Confirm the service uses Docker, the Free plan, Singapore region, and `/health` as its health check path.
5. Set `PLAYBACK_PUBLIC_ORIGIN` to the service's public HTTPS origin, for example `https://mbox-runner.onrender.com`. Confirm `OPEN_ACCESS_MODE=true`; no `RUNNER_TEST_TOKEN` is needed in this temporary mode.
6. Apply the Blueprint. Wait for the first deploy and verify Render marks the health check successful.

## Check the deployment

The app listens on `PORT` and supports WebSockets on the same public web-service port. Open the public service URL in a browser; the terminal connects automatically. The internal StreamRelay port is not exposed.

To restore restricted mode before public release, set `OPEN_ACCESS_MODE=false` (or remove it) and configure a strong `RUNNER_TEST_TOKEN`. Restore the browser's authenticated flow before asking users to connect; the temporary browser has no token UI.

The command-line diagnostics and terminal clients require the runner token when restricted mode is active:

```sh
export RUNNER_URL="https://YOUR-SERVICE.onrender.com"
read -s RUNNER_TEST_TOKEN
export RUNNER_TEST_TOKEN
python3 scripts/test_render.py
```

The client uses a 120-second timeout to allow for a cold start. Restricted diagnostics require a matching `RUNNER_TEST_TOKEN`; open-access browser sessions do not.

For an interactive session, keep the same `RUNNER_URL` and `RUNNER_TEST_TOKEN` variables and run:

```sh
node scripts/terminal_client.js
```

The client requests a short-lived ticket over HTTPS, then uses `wss:` and sends the ticket in the first WebSocket message. The ticket is never placed in the URL.

## Operational notes

Render free services can spin down and have ephemeral filesystems. This service stores no persistent data. `/health` is public by design; `OPEN_ACCESS_MODE=true` also makes terminal ticket issuance public, while diagnostic endpoints continue to require a token.

Render supports WebSocket connections on the same public web-service port and may close them when an instance is replaced. A disconnected PTY session is terminated and cannot be resumed; request a new ticket to reconnect. This service allows one PTY session at a time. Its `moviebox` command launches the pinned TUI executable from the image; it does not provide a general shell or an external video player. To apply a local code change, push the project through your own Git workflow and manually trigger or approve the Render deploy. No cloud changes are made by these instructions.

The temporary local-VLC URL uses `PLAYBACK_PUBLIC_ORIGIN` as its public base. The app never trusts request Host or forwarded headers to build this URL. Keep the capability URL private; it expires after ten minutes and is revoked when its terminal session ends.
