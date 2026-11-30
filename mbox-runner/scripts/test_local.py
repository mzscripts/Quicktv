#!/usr/bin/env python3
"""Exercise the local mbox-runner HTTP API with only the Python standard library."""
import json
import os
import sys
import urllib.error
import urllib.request


def request(base_url, path, token=None, method="GET", payload=None, timeout=20):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode()
    req = urllib.request.Request(base_url.rstrip("/") + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.status, json.loads(response.read().decode())


def main():
    base_url = os.environ.get("RUNNER_URL", "http://127.0.0.1:3000")
    token = os.environ.get("RUNNER_TEST_TOKEN")
    if not token:
        print("Set RUNNER_TEST_TOKEN before running this script.", file=sys.stderr)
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
