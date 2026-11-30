# MovieBox-TUI compatibility research and plan

Research checked 2026-11-30 against the [official repository](https://github.com/mesamirh/MovieBox-Tui), its [README](https://raw.githubusercontent.com/mesamirh/MovieBox-Tui/main/README.md), [Cargo.toml](https://raw.githubusercontent.com/mesamirh/MovieBox-Tui/main/Cargo.toml), and [official install script](https://raw.githubusercontent.com/mesamirh/MovieBox-Tui/main/install.sh). Re-check these upstream files before implementation because the project changes over time.

## Findings

- **Implementation and installation:** It is a Rust terminal application, published as `moviebox-tui`. The official shell installer downloads a release artifact and supports version selection and a custom installation directory. The README also documents `cargo install moviebox-tui --locked` and a source build. The installer is an executable shell script fetched from upstream; this project does not run it or install the program.
- **Linux architecture support:** The README says macOS and Linux but does not enumerate Linux CPU targets. The installer chooses a release asset based on detected OS/architecture. Verify the current release assets or installer mapping against the target Render architecture before selecting an artifact; this research does not certify a particular Linux target.
- **Runtime dependencies:** The application itself is Rust and the released binary is intended to be installed directly. README prerequisites list `mpv`, VLC, or IINA for playback; on Linux the practical player is an installed external executable such as `mpv` or `vlc`. `yt-dlp` and `ffmpeg` are listed only for MovieBox DASH downloads. Poster graphics require a supporting terminal protocol, but the README says text fallback is automatic. Cargo.toml shows networking, terminal, image and player-opening dependencies; it does not imply Node or Python is needed by MovieBox-TUI.
- **Interaction / non-interactive mode:** The documented quick start is `moviebox-tui`, followed by keyboard-driven search and selection. The project describes itself as a TUI and documents keyboard controls. No non-interactive API or supported headless command mode is documented in the reviewed README. Treat it as an interactive program requiring a real TTY.
- **External player:** The README says selected media launches local players (`mpv`, VLC, IINA) and links a hardware-player guide. This is a desktop/local-player workflow; a remote Linux container has no display by default. Do not assume a player can be usefully launched inside a Render service. The linked current player guide and exact configurable executable/flags should be reviewed before implementing a headless or remote-player flow.
- **Configuration:** The repository links configuration documentation, but the checked README does not establish a supported environment variable or setting to substitute a remote player invocation. Confirm exact player configuration from the current upstream config and player docs before relying on it.

## Compatibility decision

Do not install MovieBox-TUI in milestone 1. A TUI needs an allocated PTY for interaction, and playback expects an external player that is not part of this container. Adding these dependencies to a free public web service is unnecessary until the interactive use case and permitted content sources are defined. This project does not extract streams or retrieve media.

## Future work

First verify upstream Linux release targets, player configuration, and the app's TTY behavior directly from the corresponding upstream source/docs. Then prototype a constrained PTY with a fixed executable, per-session isolation and strict resource/expiration limits as described in [ARCHITECTURE.md](ARCHITECTURE.md). Keep authentication on both HTTP and WebSocket entry points. Do not create a general-purpose shell endpoint.
