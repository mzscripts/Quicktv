# MovieBox Remote Runner

A small authenticated Linux diagnostics service intended as a Render Free Web Service test environment. It exposes health checks and a fixed set of operating-system diagnostics. It does not expose a shell, media APIs, or MovieBox-TUI yet.

## Architecture

The Mac Python scripts make HTTPS requests to Render. A Node.js HTTP server validates a bearer token and runs only five hard-coded diagnostic commands using `spawn` with argument arrays and no shell. The Docker container includes Node.js 22 and Python 3, runs as a non-root user, and exposes port 3000. WebSocket and PTY support are documented as a later milestone.

## Prerequisites

- Node.js 22 or newer and npm
- Python 3 for the test scripts
- Docker only if you want to build and run the container locally

## Run directly with Node

```sh
cd mbox-runner
npm install
export RUNNER_TEST_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
npm start
```

In another terminal, from this directory:

```sh
export RUNNER_TEST_TOKEN='the-same-token'
python3 scripts/test_local.py
```

`npm run dev` starts Node's watch mode. The server defaults to `0.0.0.0:3000`; set `PORT` to override it. No runtime npm dependencies are required.

## Run with Docker

```sh
docker build -t mbox-runner .
docker run --rm -p 3000:3000 -e RUNNER_TEST_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')" mbox-runner
```

Copy the same token into another terminal's `RUNNER_TEST_TOKEN` and run `python3 scripts/test_local.py`.

## API

- `GET /`: service name, version and endpoint list
- `GET /health`: unauthenticated platform health check
- `POST /api/test`: bearer-authenticated fixed diagnostics; JSON body may be `{}`
- `GET /api/info`: bearer-authenticated runtime information

Protected endpoints fail closed if `RUNNER_TEST_TOKEN` is absent. Generate a unique, strong random token for any public deployment. Never reuse a checked-in or example token.

## Manual Render deployment

1. Put this project in a Git repository you control and push it yourself.
2. In Render, create a new Blueprint and select that repository. Render reads `render.yaml`.
3. Review the single `mbox-runner` service: Docker runtime, Free plan, Singapore region, `/health` health check.
4. Enter a strong random value for the prompted `RUNNER_TEST_TOKEN` secret, then create the service.
5. After Render reports the service healthy, set `RUNNER_URL` to its HTTPS URL and `RUNNER_TEST_TOKEN` to the same secret in your local shell.
6. Run `python3 scripts/test_render.py`.

Render may cold-start or suspend a free service. The remote Python client allows up to 120 seconds for a request. Deployment has not been performed by this project setup.

Detailed steps and troubleshooting are in [docs/RENDER_DEPLOYMENT.md](docs/RENDER_DEPLOYMENT.md).

## Limitations and next milestone

This is a diagnostics runner, not a public terminal. It has no arbitrary process launch, filesystem API, streaming proxy, or persistent storage. The current container does not install MovieBox-TUI or a graphical player. See [docs/MOVIEBOX_TUI_PLAN.md](docs/MOVIEBOX_TUI_PLAN.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before designing an interactive integration.
