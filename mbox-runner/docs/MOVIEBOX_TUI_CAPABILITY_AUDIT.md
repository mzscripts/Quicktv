# MovieBox-TUI capability audit

MovieBox-TUI v0.1.30 is an interactive Rust TUI. Its normal keys are arrows or `h/j/k/l`, Enter, Esc, `?`, and `q`/Ctrl-C. Search, available titles, releases, audio tracks, subtitles, and quality depend on provider responses; robust automated selection needs screen-aware behavior rather than fixed delays.

Playback is resolved internally. After the user confirms Play and any subtitle choice, MovieBox-TUI creates a `PlaybackSource` containing the selected stream and playback options, resolves a player, and launches it as a child process. The PTY exposes terminal bytes, not the `PlaybackSource` structure. The runner does not ask MovieBox-TUI to send a WebSocket playback message and does not modify upstream source.

## Runner integration

The fixed `moviebox` command launches `/usr/local/bin/moviebox-tui` with no arguments, `shell: false`, a sanitized environment, and the session's PTY streams. The Docker image installs Debian VLC runtime packages. MovieBox-TUI finds the real VLC through the ordinary PATH; the runner neither wraps nor intercepts it.

The Linux process monitor reads `/proc/<pid>/cmdline` and follows process ancestry to the owning PTY process identity. Direct VLC HTTP(S) stream arguments can be shown to the browser with signed query parameters preserved. The session WebSocket is the only event destination. Local MovieBox sidecar URLs do not contain the original stream URL; those captures are reported unavailable instead of exposing the local address.

The browser display is URL-only. It provides safe links and Copy URL, not in-browser playback or a relay. The current Render image has no display or audio device; VLC's session config requests dummy outputs. Docker startup and stream decoding must be verified in the actual image before claiming runtime playback is operational.

Upstream source references: [playback handler](https://github.com/mesamirh/MovieBox-Tui/blob/v0.1.30/src/tui/app/playback.rs), [player command construction](https://github.com/mesamirh/MovieBox-Tui/blob/v0.1.30/src/player.rs), [playback source models](https://github.com/mesamirh/MovieBox-Tui/blob/v0.1.30/src/providers/models.rs), and [proxy sidecar](https://github.com/mesamirh/MovieBox-Tui/blob/v0.1.30/src/proxy.rs). The runner-side process and event flow is documented in [`MOVIEBOX_PLAYBACK_PROTOCOL.md`](MOVIEBOX_PLAYBACK_PROTOCOL.md).
