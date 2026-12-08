# MovieBox-TUI compatibility and integration

Research checked 2026-11-30 against the official repository, release page, install script, v0.1.30 Cargo manifest, release workflow, player/configuration guides, controls guide, and upstream source. Recheck upstream before updating the pinned artifact.

## Verified Linux release

- Latest official release at the time of this check: **v0.1.30**, released 2026-11-18.
- The official release contains `MovieBox_Linux_x64.tar.gz`; the release page publishes SHA-256 `7aa63669d7c68fbb1b001649edb674d6f543dc1152b57a16afb158ae2f4c6fdf`.
- Upstream release workflow builds `x86_64-unknown-linux-musl` and smoke-tests `moviebox-tui --version`. This matches the reported Render x86_64 architecture and produces a Linux musl binary suitable for the Debian-based image.
- The Docker build pins v0.1.30, verifies that checksum, checks the extracted ELF reports x86-64, runs the version command, and installs the binary at `/usr/local/bin/moviebox-tui` with mode 0755. The container does not download it on startup.

Sources: [latest release](https://github.com/mesamirh/MovieBox-Tui/releases/latest), [release assets and checksums](https://github.com/mesamirh/MovieBox-Tui/releases/expanded_assets/v0.1.30), [official release workflow](https://github.com/mesamirh/MovieBox-Tui/blob/main/.github/workflows/release.yml), [official installer](https://github.com/mesamirh/MovieBox-Tui/blob/main/install.sh).

## Runtime and TTY behavior

MovieBox-TUI is a Rust terminal application. Its main entry creates a crossterm terminal backend, enables raw mode, and enters an alternate screen. It is an interactive TUI; the reviewed CLI documents only help/version flags and no non-interactive API. It runs inside the existing PTY, which carries keyboard input, ANSI output, and resize events.

The text UI is headless-compatible. Linux playback is delegated to external `mpv` or VLC executables. The runtime image installs VLC binaries and base/video-output plugins; it has no X11/Wayland desktop or audio device. The session config requests dummy VLC interface/audio/video outputs. The runner observes VLC process arguments and displays validated public URLs in the browser; it does not relay or play media in the browser. DASH or extra-header playback can use a local sidecar and its original URL is unavailable through VLC argv. Actual Docker runtime behavior is pending container verification.

Sources: [README prerequisites](https://github.com/mesamirh/MovieBox-Tui/blob/main/README.md#prerequisites), [player guide](https://github.com/mesamirh/MovieBox-Tui/blob/main/docs/players.md), [download guide](https://github.com/mesamirh/MovieBox-Tui/blob/main/docs/downloads.md), [v0.1.30 main entry](https://github.com/mesamirh/MovieBox-Tui/blob/v0.1.30/src/main.rs).

## Launcher and security boundary

The fixed `moviebox` console command launches `/usr/local/bin/moviebox-tui` with an empty argument list, `shell: false`, inherited PTY stdio, and a sanitized environment. It does not accept a path or arguments from a terminal message. The existing PTY session has a private temporary `HOME`; MovieBox-TUI config, cache, and app data stay under that directory and are deleted when the session ends. A session config sets `auto_update` false, and `MOVIEBOX_NO_IMAGE=1` avoids unsupported image-protocol negotiation over the WebSocket terminal client. Color is enabled.

On normal TUI exit, the runner prompt is recreated. On PTY termination, the console forwards SIGTERM to MovieBox-TUI and sends SIGKILL if it does not exit promptly. VLC processes are associated through process ancestry and the Linux process start time, and monitor state is cleaned up at session end. The existing one-session, time, input/output, and WebSocket bounds remain active.

## Controls

Upstream documents `?` for help; arrows or `h/j/k/l` to navigate; Enter to select; Esc to go back; and `q` or Ctrl-C to quit. The local client reserves Ctrl-] to terminate the whole remote session. See the [full controls guide](https://github.com/mesamirh/MovieBox-Tui/blob/main/docs/controls.md).
