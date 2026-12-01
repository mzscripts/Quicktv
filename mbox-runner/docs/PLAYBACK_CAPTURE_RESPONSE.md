# Playback capture and response

The runner launches MovieBox-TUI normally with its pinned executable, no arguments, and the session's standard sanitized environment. The Dockerfile installs Debian Bookworm's `vlc-bin`, `vlc-plugin-base`, and `vlc-plugin-video-output`; there is no VLC shim or capture-file channel. MovieBox's private HOME receives VLC settings for dummy interface/audio/video outputs in the headless container. These settings and VLC startup have not yet been verified in a built image because no Docker daemon was available in the development environment; there is no visible or audible output inside the container by design.

`VlcProcessMonitor` polls Linux `/proc` while the PTY session is alive. It reads null-separated `cmdline`, executable path and process ancestry, associates VLC only with descendants of the actual MovieBox-TUI process and that session's PTY PID/start time, and deduplicates by PID plus process start time. The monitor preserves a valid public HTTP(S) argument byte-for-byte, including its signed query and fragment. Literal private/loopback addresses are rejected; hostnames are resolved and rejected if any answer is private or resolution fails. Local sidecar URLs produce an unavailable notification with no local address or URL.

Valid captures are sent only through that terminal session's WebSocket:

```json
{
  "type": "playback_ready",
  "event_id": "unique-event-id",
  "source": "vlc_process",
  "url": "https://example.com/video.mp4?signature=placeholder",
  "format": "mp4",
  "captured_at": "2026-12-01T12:00:00.000Z"
}
```

The event and URL remain in memory; neither is logged or persisted. `public/index.html` connects through the current bearer-token and single-use ticket flow, displays multiple captured links, and provides Open URL and Copy URL actions. This is URL display only. The browser does not play media in a `<video>` element and the runner does not proxy or relay streams. A MovieBox local sidecar argument does not reveal its original public URL.

The historical shim, capture store/response modules, and macOS experiment remain disconnected from the active capture path. The existing terminal service permits one active PTY session at a time; ownership checks still use that session's process ancestry and are designed to reject ambiguous processes.
