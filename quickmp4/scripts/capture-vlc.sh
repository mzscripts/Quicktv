#!/bin/bash
set -eu

CAPTURE_DIR="$HOME/vlc-captures"
mkdir -p "$CAPTURE_DIR"
chmod 700 "$CAPTURE_DIR"

exec python3 - "$CAPTURE_DIR" <<'PYTHON'
import subprocess
import time
import os
import sys
import json
import re
from datetime import datetime, timezone

directory = sys.argv[1]
seen = set()

print("====================================")
print(" VLC PLAYBACK LINK MONITOR")
print("====================================")
print("Watching for VLC processes...")
print("Capture folder:", directory)
print("Leave this terminal open.")
print("Press Ctrl+C to stop.\n")

try:
    while True:
        result = subprocess.run(
            ["ps", "-axo", "pid=,command="],
            capture_output=True,
            text=True
        )

        for line in result.stdout.splitlines():
            parts = line.strip().split(None, 1)
            if len(parts) != 2:
                continue

            pid, command = parts

            if "/VLC.app/Contents/MacOS/VLC" not in command:
                continue

            key = (pid, command)
            if key in seen:
                continue

            seen.add(key)

            urls = re.findall(r'https?://[^\s"\'<>]+', command)
            urls = [u.rstrip("]),};") for u in urls]

            record = {
                "captured_at": datetime.now(timezone.utc).isoformat(),
                "pid": pid,
                "urls": urls,
                "command_line": command
            }

            filename = f"vlc-{pid}-{int(time.time())}.json"
            path = os.path.join(directory, filename)

            with open(path + ".tmp", "w") as f:
                json.dump(record, f, indent=2)
            os.chmod(path + ".tmp", 0o600)
            os.replace(path + ".tmp", path)

            print("\n[ VLC PROCESS CAPTURED ]")
            print("PID:", pid)
            print("Saved:", path)

            if urls:
                for url in urls:
                    print("\nSTREAM URL:")
                    print(url)
            else:
                print("No HTTP URL found. Full command saved.")

        time.sleep(0.5)

except KeyboardInterrupt:
    print("\nVLC monitoring stopped.")
PYTHON
