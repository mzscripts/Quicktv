# MovieBox playback observation protocol

MovieBox-TUI v0.1.30 resolves playback internally and launches the selected player as a child process. Its PTY WebSocket protocol carries authentication, terminal input/output, resize and termination messages; MovieBox-TUI does not send playback URLs over WebSocket. The console launches `/usr/local/bin/moviebox-tui` automatically with an empty argument list and `shell: false`; the same fixed command remains available for recovery.

## Runtime and headless mode

The image is based on `node:22-bookworm-slim`. The runtime stage installs Debian's `vlc-bin`, `vlc-plugin-base`, and `vlc-plugin-video-output`, which supply `/usr/bin/vlc` and the needed VLC modules without installing the Qt desktop interface. MovieBox-TUI receives the normal PATH (`/usr/local/bin:/usr/bin:/bin`) and discovers the real VLC binary. No wrapper, shim, argument rewrite, or VLC lifecycle interception is used.

The runner writes a per-session VLC config with dummy interface, video and audio outputs because the container has no display or audio device. VLC can run and process a stream headlessly; it does not render video or audio inside the Render container. The browser player consumes Quicktv relay capabilities for supported sources. The Docker build and real container runtime still need verification in an environment with a running Docker daemon.

## Process discovery and ownership

`src/terminal/vlc-process-monitor.js` polls `/proc` every 750 ms. For each process it reads `/proc/<pid>/stat`, `/proc/<pid>/cmdline` as a NUL-separated buffer, and `/proc/<pid>/exe`. Only allowlisted VLC executable names under system paths are considered. `/proc` entries that disappear or are inaccessible are ignored. New processes are deduplicated by PID and Linux start time.

The monitor begins at the PTY child PID and start time recorded for the terminal session. It follows PPID links through the current process snapshot and accepts a VLC process only if the chain includes the actual `/usr/local/bin/moviebox-tui` executable and reaches that exact PTY PID/start-time pair. Processes with missing, reused, or unrelated ancestry are not published. Monitor state is cleared when the session ends or the service shuts down. The terminal service currently permits one active session; the monitor's ownership checks remain per session and do not use a global latest-session association.

## URL extraction and privacy

VLC arguments are inspected directly without shelling out. The monitor ignores URL-valued Referer/User-Agent and subtitle options, accepts standalone HTTP(S) source arguments, and rejects local files, non-HTTP schemes, private/loopback/link-local IPs and hostnames that resolve to any non-public address. DNS lookup is used only to validate the hostname; the runner never fetches the stream URL. The captured string is delivered unchanged, including signed query parameters and fragments.

For DASH sources, MovieBox-TUI v0.1.30 starts its existing `StreamRelay` sidecar on an ephemeral `127.0.0.1` port and passes VLC a URL shaped like `http://127.0.0.1:<port>/https/<host>/<path>`. The sidecar validates target and subtitle hosts, applies the original authentication headers, rewrites DASH media references to its own loopback route, and handles segment byte ranges. Its detached process exits after ten minutes with no active connection. These details were checked against the pinned [`v0.1.30 src/proxy.rs`](https://github.com/mesamirh/MovieBox-Tui/blob/v0.1.30/src/proxy.rs) and [`v0.1.30 src/player.rs`](https://github.com/mesamirh/MovieBox-Tui/blob/v0.1.30/src/player.rs), not inferred from current `main`.

The runner accepts only loopback sidecar URLs observed on VLC processes descended from the owning MovieBox PTY. It mints a 256-bit random capability, stores only its SHA-256 digest, and binds the playback record to the observed sidecar port, target host, and media path prefixes learned from the observed URL/MPD. Its terminal session is only the event owner; the capability remains valid after terminal disconnect. The stable public URL uses `PLAYBACK_PUBLIC_ORIGIN`; production requires an explicitly configured HTTPS origin and never trusts arbitrary Host or forwarded headers. Local development uses `http://localhost:<PORT>` by default. The container sidecar port is never exposed directly.

The public runner endpoint accepts `GET` and `HEAD` media requests plus capability-authenticated `POST /playback/<capability>/renew` and `/stop` operations. Media requests validate the capability and route, forward Range and a small allowlist of request headers, and preserve valid upstream 206/416 metadata. MovieBox's sidecar applies the original provider headers. Segment bodies stream through Node without buffering, and aborted browser requests cancel upstream work. Valid media and renewal requests refresh terminal activity only while the terminal is still connected; playback itself has an independent lease. DASH XML is parsed with an XML DOM parser and URL-bearing elements/attributes are rewritten from the exact sidecar origin to the public capability URL. Manifest bodies are capped at 10 MiB; binary media is never rewritten. The sidecar continues to enforce its own target/subtitle-host allowlist.

Capabilities have a renewable three-minute default interval, configurable from 30 seconds to 10 minutes with `PLAYBACK_CAPABILITY_TTL_MS`, and an eight-hour maximum lease. They are revoked on explicit stop, replacement, expiry, maximum lifetime, or relay failure; terminal cleanup does not revoke them. Revocation aborts in-flight requests. Request logs redact capability paths. `PLAYBACK_DEBUG=1` enables bounded diagnostics with source host/extension, status, range metadata, and sanitized failures; it never logs signed query strings, cookies, authorization headers, full paths, or capability values. The URL is a bearer capability: anyone who receives it can request the selected stream until it expires or is revoked. Do not share it publicly. Direct public VLC URLs continue through the existing validated-URL event path.

## WebSocket event

Only the terminal session that owns the process receives a `playback_ready` event. Direct public HTTP(S) VLC URLs are registered server-side after DNS/public-address validation; the browser receives only the Quicktv capability URL. Sidecar URLs are likewise converted to a temporary host URL; the event never contains the container loopback URL or the original sidecar query:

```json
{
  "type": "playback_ready",
  "event_id": "unique-event-id",
  "source": "moviebox_streamrelay",
  "url": "http://localhost:3000/playback/<capability>/https/example.com/video.mpd",
  "format": "dash",
  "captured_at": "2026-12-01T12:00:00.000Z",
  "expires_at": "2026-12-01T12:10:00.000Z"
}
```

Signed direct URLs remain server-side bearer credentials. Capability URLs are sent only to the owning WebSocket; only their digest and playback source metadata are retained in relay state. Neither upstream URL is written to application logs or broadcast. A disconnected or finished terminal does not receive new events, but current browser playback remains active and can renew independently. A new capture revokes the prior capability before playback replacement. `playback_revoked` is session-ID checked so a stale event cannot clear a newer player.

## Browser

`public/index.html` and the locally bundled `/assets/app.js` and `/assets/app.css` provide the browser UI at `/`. The bundle is built from `frontend/app.js` and `frontend/styles.css` with pinned xterm.js, FitAddon, and esbuild dependencies. During temporary development/testing, the browser requests a ticket without a runner token and connects automatically. `OPEN_ACCESS_MODE=true` is explicit and must be disabled before public release. The ticket is a short-lived, single-use connection-control mechanism, not user authentication. The browser sends it in the first WebSocket message and forwards xterm.js input/output and FitAddon resize dimensions through the existing PTY protocol.

The terminal is a real xterm.js terminal, so PTY ANSI escape sequences, cursor positioning, alternate-screen TUIs, keyboard input, scrollback, and resize behavior are handled by xterm.js rather than a text-log renderer. Each capture is safely rendered as a clickable URL and has Open URL and Copy URL actions; StreamRelay cards are labelled for local VLC, expire in the panel, and are removed when revoked. External URLs open in a new tab with `noopener noreferrer`.

The browser plays same-origin Quicktv capabilities in an embedded `<video>` element. DASH uses the bundled dash.js player; MP4 and WebM use native playback, and HLS is enabled only where the browser has native support. The original signed URL and sidecar URL are not exposed to the page. Active playback renews its capability through HTTP, independently of the terminal WebSocket; the same-tab session stores only the Quicktv capability for refresh recovery. Playback diagnostics report actual dash.js request statuses and a small allowlist of response headers; they do not issue extra `HEAD` probes for DASH resources.

## Manual browser verification

Run `docker run -p 3000:3000 -e OPEN_ACCESS_MODE=true -e PLAYBACK_PUBLIC_ORIGIN=http://localhost:3000 ...`, open `http://localhost:3000/`, wait for automatic MovieBox startup, and select a DASH stream. Confirm the embedded player loads the manifest, initialization data, video and audio segments, then test seeking and selecting a second movie. Disconnect the terminal and confirm active browser playback continues; refresh the page and verify the same-tab capability restores. Inspect only sanitized status and content-type diagnostics; never copy capability URLs into logs or reports. This temporary open-access test mode allows anyone who can reach the URL to create a terminal session; disable it before public release. This end-to-end path requires the Docker daemon and an authorized test stream; automated local-source tests do not prove real-provider playback.
