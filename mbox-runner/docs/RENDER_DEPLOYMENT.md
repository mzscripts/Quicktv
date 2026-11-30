# Manual Render deployment

This project is prepared for a single Render Web Service using Docker. No deployment or cloud resource creation has been performed.

## Before you start

- Push the `mbox-runner` directory to a Git repository yourself.
- Generate a unique token: `python3 -c 'import secrets; print(secrets.token_urlsafe(32))'`.
- Keep the token in a password manager or local environment; do not put it in Git.

## Create the service

1. Sign in to Render and choose **New > Blueprint**.
2. Connect the repository containing the project and select the branch to deploy.
3. Confirm Render detects `render.yaml` and lists exactly one web service named `mbox-runner`.
4. Confirm the service uses Docker, the Free plan, Singapore region, and `/health` as its health check path.
5. When prompted for `RUNNER_TEST_TOKEN` (declared with `sync: false`), enter the generated token.
6. Apply the Blueprint. Wait for the first deploy and verify Render marks the health check successful.

## Check the deployment

Set environment variables locally without putting the secret in command history if your shell supports hidden input:

```sh
export RUNNER_URL="https://YOUR-SERVICE.onrender.com"
read -s RUNNER_TEST_TOKEN
export RUNNER_TEST_TOKEN
python3 scripts/test_render.py
```

The client uses a 120-second timeout to allow for a cold start. It does not print the token. A `401` means the secret supplied to the service and client differs or is missing. Check the service's environment settings and redeploy/restart after correcting it.

For an interactive session, keep the same `RUNNER_URL` and `RUNNER_TEST_TOKEN` variables and run:

```sh
node scripts/terminal_client.js
```

The client requests a short-lived ticket over authenticated HTTPS, then uses `wss:` and sends the ticket in the first WebSocket message. The ticket is never placed in the URL.

## Operational notes

Render free services can spin down and have ephemeral filesystems. This service stores no data, so that is acceptable for diagnostics. The `/health` endpoint is public by design; all diagnostic endpoints require the token. Rotate the token through Render's environment settings and update the local client environment.

Render supports WebSocket connections on the same public web-service port and may close them when an instance is replaced. A disconnected PTY session is terminated and cannot be resumed; request a new ticket to reconnect. This service allows one PTY session at a time and runs a fixed diagnostic console only. It does not install MovieBox-TUI or provide a shell.
