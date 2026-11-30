#!/usr/bin/env python3
"""Check a deployed runner; credentials are read from the environment and never printed."""
import json
import os
import sys
import urllib.error
import urllib.request


def request(base_url, path, token=None, method="GET", payload=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode()
    req = urllib.request.Request(base_url.rstrip("/") + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=120) as response:
        return response.status, json.loads(response.read().decode())


def main():
    base_url = os.environ.get("RUNNER_URL")
    token = os.environ.get("RUNNER_TEST_TOKEN")
    if not base_url or not token:
        print("Set RUNNER_URL and RUNNER_TEST_TOKEN in the environment.", file=sys.stderr)
        return 2
    try:
        _, health = request(base_url, "/health")
        print("Health:")
        print(json.dumps(health, indent=2))
        _, result = request(base_url, "/api/test", token, "POST", {})
        print("\nDiagnostics:")
        print(json.dumps(result, indent=2))
        return 0
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            print("Authentication failed: the configured token was rejected.", file=sys.stderr)
        else:
            print(f"Runner returned HTTP {exc.code}.", file=sys.stderr)
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        print(f"Could not reach runner or parse its response: {exc}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
