# MovieBox workflow audit

## Implemented flow

1. During temporary development/testing, the browser at `/` requests a single-use ticket without a runner token when `OPEN_ACCESS_MODE=true`.
2. The browser authenticates `/ws/terminal` with that ticket.
3. The runner starts the fixed console process in a private temporary HOME and PTY.
4. Typing `moviebox` launches the pinned MovieBox-TUI executable normally, with no arguments and no shell.
5. The Docker runtime installs Debian Bookworm's `vlc-bin`, `vlc-plugin-base`, and `vlc-plugin-video-output`; the launcher does not create a shim or alter VLC's executable path or arguments.
6. The runner polls Linux `/proc`, reads VLC's argument vector, and confirms that the VLC PID/start-time ancestry reaches the session's PTY PID/start time.
7. A public HTTP(S) stream argument is validated, then delivered unchanged in `playback_ready` only to the WebSocket belonging to its terminal session.
8. The browser displays the URL as a clickable link, preserves multiple captures, and offers Open URL and Copy URL actions.

The process observer requires the ancestry chain to include both the session PTY identity and the actual MovieBox-TUI executable. It ignores unrelated and ambiguous process trees, private/local destinations, subtitle paths, local files and IPC arguments. It handles disappearing/inaccessible `/proc` entries, deduplicates PID reuse using process start time, and clears per-session state at termination. Local MovieBox sidecar URLs result in `playback_unavailable`; VLC's local argument cannot reveal the original public URL.

## Browser access and scope

The browser has no bearer token field or handling in this temporary mode. The ticket is a single-use connection-control mechanism, not user authentication. Static serving is restricted to allowlisted public assets with a restrictive Content Security Policy. PTY limits and cleanup behavior remain intact. Anyone with the public URL can use the service; disable open access and restore browser authentication before public release.

This workflow displays URLs only. It does not add browser video playback, a media proxy, or a relay. VLC is configured per-session with dummy interface/audio/video outputs for the headless container, so it has no visible or audible output there. The resulting stream behavior and package runtime still require Docker verification.

## Verification status

Focused unit tests cover argument parsing, signed URL preservation, private-address rejection including DNS answers, process ancestry, PID reuse, duplicate prevention, multiple sessions, sidecar handling, event scoping, cleanup, and browser/static UI safeguards. The current development environment has no running Docker daemon, so the actual image build and checks of `/usr/bin/vlc`, runner UID permissions, headless startup, MovieBox-TUI runtime dependencies, and `/proc` visibility inside the built image have not been verified. Do not treat this as Render deployment verification.
