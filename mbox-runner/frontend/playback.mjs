export function appendPlayback(message, { document, window, clipboard, playbackList, onCount }) {
  const card = document.createElement('li');
  card.className = 'playback-card';
  const meta = document.createElement('div');
  meta.className = 'playback-meta';
  const timestamp = document.createElement('time');
  timestamp.dateTime = message.captured_at || '';
  const date = new Date(message.captured_at);
  timestamp.textContent = Number.isNaN(date.getTime()) ? 'Capture time unavailable' : date.toLocaleString();
  const format = document.createElement('span');
  format.className = 'format';
  format.textContent = message.format || 'stream';
  meta.append(timestamp, format);
  card.append(meta);

  if (message.source === 'moviebox_streamrelay') {
    const label = document.createElement('p');
    label.className = 'vlc-link-label';
    label.textContent = 'VLC link — paste into your local VLC';
    card.append(label);
  }

  let canOpen = false;
  try {
    const parsed = new URL(message.url);
    canOpen = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {}
  const link = document.createElement(canOpen ? 'a' : 'span');
  link.className = 'playback-link';
  link.textContent = message.url;
  if (canOpen) {
    link.href = message.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }

  const actions = document.createElement('div');
  actions.className = 'playback-actions';
  const open = document.createElement('button');
  open.type = 'button'; open.textContent = 'Open URL'; open.disabled = !canOpen;
  open.addEventListener('click', () => { if (canOpen) window.open(message.url, '_blank', 'noopener,noreferrer'); });
  const copy = document.createElement('button');
  copy.type = 'button'; copy.className = 'secondary'; copy.textContent = 'Copy URL';
  const feedback = document.createElement('span');
  feedback.setAttribute('role', 'status');
  copy.addEventListener('click', async () => {
    try { await clipboard.writeText(message.url); feedback.textContent = 'Copied'; }
    catch { feedback.textContent = 'Copy failed. Select and copy the URL above.'; }
  });
  actions.append(open, copy, feedback);
  card.append(link, actions);
  playbackList.prepend(card);
  onCount();
  return card;
}

export function appendUnavailable(message, { document, playbackList, onCount }) {
  const card = document.createElement('li');
  card.className = 'playback-card playback-unavailable';
  card.textContent = message.reason === 'unsupported_direct_format'
    ? `Quicktv captured a ${message.format || 'unknown'} stream, but cannot safely relay this direct multi-file or unsupported format. The selected source was not changed.`
    : message.reason === 'relay_unavailable'
    ? 'Playback started, but Quicktv could not create a browser-safe playback link. Set PLAYBACK_PUBLIC_ORIGIN to the address you open this page at, then reconnect.'
    : 'Playback URL is unavailable for this stream.';
  const date = new Date(message.captured_at);
  if (!Number.isNaN(date.getTime())) {
    const time = document.createElement('time');
    time.dateTime = message.captured_at;
    time.textContent = ` ${date.toLocaleString()}`;
    card.append(time);
  }
  playbackList.prepend(card);
  onCount();
  return card;
}
