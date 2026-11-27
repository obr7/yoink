const KINDS = [
  ['all', 'All'], ['image', 'Images'], ['video', 'Videos'], ['audio', 'Audio'], ['stream', 'Streams'],
];
// Line icons, drawn with the current text color (see ui.css).
const ICON = {
  image: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="m4 18 5-5 4 4 3-3 4 4"/></svg>',
  video: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/></svg>',
  audio: '<svg viewBox="0 0 24 24"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
  stream: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  cross: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/></svg>',
};
const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif',
  'image/svg+xml': 'svg', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
  'application/vnd.apple.mpegurl': 'm3u8', 'application/x-mpegurl': 'm3u8', 'application/dash+xml': 'mpd',
};
const DEFAULT_EXT = { image: 'jpg', video: 'mp4', audio: 'mp3', stream: 'm3u8' };

const $ = (id) => document.getElementById(id);
let tab, items = [], filter = 'all';
const selected = new Set();
const cards = new Map(); // url -> card element currently in the grid

// ---------- small helpers ----------

function h(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== ''));
  return e;
}

// Only ever given the fixed strings in ICON above.
const icon = (name, className = 'glyph') => h('span', { className, innerHTML: ICON[name] });

// Restart a one-shot CSS animation on an element.
function replay(el, className) {
  el.classList.remove(className);
  void el.offsetWidth;
  el.classList.add(className);
}

function setStatus(text, tone = '') {
  const s = $('status');
  s.textContent = text;
  s.className = tone;
  replay(s, 'swap');
}

// ---------- naming ----------

const clean = (s) => s.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 100);

function fileName(item) {
  if (item.name) return item.name;
  let base = '';
  try { base = decodeURIComponent(new URL(item.url).pathname.split('/').pop() || ''); } catch {}
  base = clean(base.replace(/\//g, '_')) || item.kind;
  if (!/\.[a-z0-9]{2,5}$/i.test(base)) base += '.' + (EXT_BY_MIME[item.mime] || DEFAULT_EXT[item.kind]);
  return base;
}

function folderPath() {
  return $('folder').value.split(/[\\/]+/).map(clean).filter(Boolean).join('/');
}

function formatBytes(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 3);
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

// 1459 -> "24:19", 7306 -> "2:01:46"
function formatDuration(s) {
  if (!s || !isFinite(s)) return '';
  s = Math.round(s);
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

// ---------- what can be done with an item ----------

const canDownload = (it) => !it.unsavable && it.kind !== 'stream';
// Stream manifests the downloader tab can join into a file: HLS (.m3u8) and DASH (.mpd).
const isHls = (it) => it.kind === 'stream' && !it.unsavable &&
  (/\.(m3u8|mpd)(\?|#|$)/i.test(it.url) || /mpegurl|dash\+xml/i.test(it.mime || ''));

function badgeText(it) {
  if (it.kind === 'stream') {
    if (it.unsavable) return 'Stream';
    return /\.mpd(\?|#|$)/i.test(it.url) || /dash/i.test(it.mime || '') ? 'DASH' : 'HLS';
  }
  return fileName(it).split('.').pop().slice(0, 5);
}

// Streams are joined from many pieces, which takes a while, so it runs in its own tab.
function openStreamDownloader(it) {
  const q = new URLSearchParams({ url: it.url, page: it.page || tab.url, title: tab.title || 'video' });
  // What the site's own player sent when it loaded this stream, when Yoink saw it.
  if (it.referer !== undefined) { q.set('ref', it.referer); q.set('origin', it.origin || ''); }
  chrome.tabs.create({ url: chrome.runtime.getURL(`downloader.html?${q}`) });
}

// ---------- scanning ----------

async function scan() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const host = (() => { try { return new URL(tab.url).hostname; } catch { return 'page'; } })();
  const saved = (await chrome.storage.local.get('folderRoot')).folderRoot || 'References';
  $('folder').value = `${saved}/${host}`;

  const byUrl = new Map();

  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['collector.js'] });
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => globalThis.__mediaGrabber?.collect() ?? [],
    });
    for (const r of results) {
      for (const it of r.result || []) if (!byUrl.has(it.url)) byUrl.set(it.url, { ...it, frameId: r.frameId });
    }
  } catch (e) {
    setStatus(`Can't read this page (${e.message}). Browser pages and the Web Store are off limits.`, 'err');
  }

  const net = (await chrome.runtime.sendMessage({ type: 'getNetworkMedia', tabId: tab.id })) || [];
  for (const it of net) {
    const existing = byUrl.get(it.url);
    if (existing) Object.assign(existing, { size: it.size, mime: it.mime, referer: it.referer, origin: it.origin });
    else byUrl.set(it.url, it);
  }

  items = [...byUrl.values()];
  // Once the real playlist is caught, the player's unsaveable blob: entry is just noise.
  if (items.some(isHls)) items = items.filter((it) => !it.unsavable);
  $('host').textContent = `${host} · ${items.length} item${items.length === 1 ? '' : 's'} found`;
  renderGrid();
}

// ---------- tabs ----------

function buildTabs() {
  $('tabs').append(h('span', { className: 'ind' }), ...KINDS.map(([key, label]) => {
    const b = h('button', { type: 'button' }, label, h('span', { className: 'n', textContent: '0' }));
    b.dataset.key = key;
    b.onclick = () => { if (filter !== key) { filter = key; renderGrid(); } };
    return b;
  }));
}

function updateTabs() {
  const counts = { all: items.length };
  for (const it of items) counts[it.kind] = (counts[it.kind] || 0) + 1;
  for (const b of $('tabs').querySelectorAll('button')) {
    const n = counts[b.dataset.key] || 0;
    b.querySelector('.n').textContent = n;
    b.classList.toggle('on', b.dataset.key === filter);
    b.classList.toggle('zero', n === 0);
  }
  // Slide the pill under the active tab.
  const on = $('tabs').querySelector('button.on');
  const ind = $('tabs').querySelector('.ind');
  ind.style.transform = `translateX(${on.offsetLeft}px)`;
  ind.style.width = `${on.offsetWidth}px`;
}

// ---------- cards ----------

function visible() {
  return items.filter((it) => {
    if (filter !== 'all' && it.kind !== filter) return false;
    if ($('hideSmall').checked && it.kind === 'image' && it.width && it.height && (it.width < 100 || it.height < 100)) return false;
    return true;
  });
}

function thumb(it) {
  const media = h('div', { className: 'media' });
  if (it.kind === 'image' || it.poster) {
    const img = h('img', { loading: 'lazy', src: it.kind === 'image' ? it.url : it.poster });
    img.onerror = () => img.replaceWith(icon(it.kind));
    media.append(img);
  } else if (it.kind === 'video' && !it.viaPage) {
    media.append(h('video', { src: it.url, muted: true, preload: 'metadata' }));
  } else {
    media.append(icon(it.kind));
  }

  const dims = it.width && it.height ? `${it.width}×${it.height}` : '';
  const chipText = formatDuration(it.duration) || (it.kind === 'image' ? dims : '');
  const check = h('button', { type: 'button', className: 'check', title: 'Select', innerHTML: ICON.check });
  check.setAttribute('aria-pressed', selected.has(it.url));

  const box = h('div', { className: 'thumb', title: it.url.startsWith('data:') ? '(image copied from page)' : it.url },
    media,
    h('span', { className: `badge ${it.kind}`, textContent: badgeText(it) }),
    chipText ? h('span', { className: 'chip', textContent: chipText }) : null,
    check);
  box.onclick = () => toggle(it);
  return box;
}

function card(it, i) {
  const dims = it.width && it.height ? `${it.width}×${it.height}` : '';
  const info = [it.source, it.kind === 'image' ? '' : dims, formatBytes(it.size)].filter(Boolean).join(' · ');

  let note = '';
  if (it.unsavable) note = 'Streamed in pieces. Reload the page, play it, then reopen this popup.';
  else if (it.kind === 'stream' && !isHls(it)) note = 'This stream type is not supported.';

  const actions = h('div', { className: 'actions' });
  if (isHls(it)) {
    actions.append(h('button', { type: 'button', className: 'btn primary small', textContent: 'Download video', onclick: () => openStreamDownloader(it) }));
  } else if (canDownload(it)) {
    actions.append(h('button', { type: 'button', className: 'btn small', textContent: 'Save', onclick: () => downloadMany([it]) }));
  }
  if (!it.url.startsWith('blob:') && !it.url.startsWith('data:')) {
    // Next to the wider "Download video" button there is only room for a short label.
    const label = isHls(it) ? 'Copy' : 'Copy link';
    const cp = h('button', { type: 'button', className: 'btn small', textContent: label, title: 'Copy link' });
    cp.onclick = async () => {
      await navigator.clipboard.writeText(it.url);
      cp.textContent = isHls(it) ? '✓' : 'Copied ✓';
      setTimeout(() => { cp.textContent = label; }, 1400);
    };
    actions.append(cp);
  }

  const el = h('div', { className: 'card' + (selected.has(it.url) ? ' sel' : '') + (canDownload(it) ? '' : ' locked') },
    thumb(it),
    h('div', { className: 'meta' },
      h('div', { className: 'name', textContent: fileName(it), title: fileName(it) }),
      h('div', { className: 'info', textContent: info }),
      note ? h('div', { className: 'note', textContent: note }) : null),
    actions);
  el.style.setProperty('--i', Math.min(i, 15)); // stagger the entrance, but never wait long
  return el;
}

function emptyState() {
  const nothingAtAll = items.length === 0;
  return h('div', { className: 'empty' },
    icon('search'),
    h('b', { textContent: nothingAtAll ? 'No media found on this page' : 'Nothing in this view' }),
    h('span', { textContent: nothingAtAll
      ? 'Scroll the page so images load, or play a video, then reopen this popup.'
      : 'Try another tab, or turn off "Hide tiny images".' }));
}

// Rebuilds the grid (new scan or filter change). Selecting never calls this, so
// cards don't re-animate when you tick them.
function renderGrid() {
  updateTabs();
  cards.clear();
  const list = visible();
  const nodes = list.map((it, i) => {
    const c = card(it, i);
    cards.set(it.url, c);
    return c;
  });
  $('grid').replaceChildren(...(nodes.length ? nodes : [emptyState()]));
  $('grid').scrollTop = 0;
  updateFooter();
}

function updateFooter() {
  const n = selected.size;
  $('download').disabled = n === 0;
  if ($('dlCount').textContent !== String(n || '')) {
    $('dlCount').textContent = n || '';
    if (n) replay($('dlCount'), 'bump');
  }
  const list = visible().filter(canDownload);
  $('selectAll').disabled = list.length === 0;
  $('selectAll').textContent = list.length && list.every((it) => selected.has(it.url)) ? 'Clear' : 'Select all';
}

function setSelected(it, on) {
  on ? selected.add(it.url) : selected.delete(it.url);
  const c = cards.get(it.url);
  if (!c) return;
  c.classList.toggle('sel', on);
  c.querySelector('.check').setAttribute('aria-pressed', on);
}

function toggle(it) {
  if (!canDownload(it)) return;
  setSelected(it, !selected.has(it.url));
  updateFooter();
}

// Brief tick (or cross) over a card when its download starts.
function flash(it, ok) {
  const t = cards.get(it.url)?.querySelector('.thumb');
  if (!t) return;
  const f = h('div', { className: 'flash' + (ok ? '' : ' bad'), innerHTML: ok ? ICON.check : ICON.cross });
  f.onanimationend = (e) => { if (e.target === f) f.remove(); };
  t.append(f);
}

// ---------- downloading ----------

async function downloadMany(list) {
  const folder = folderPath();
  const root = folder.split('/')[0];
  if (root) chrome.storage.local.set({ folderRoot: root });

  const used = new Set();
  let ok = 0, failed = 0;
  for (const it of list) {
    // Avoid two files in one batch getting the same name.
    let name = fileName(it), n = 1;
    while (used.has(name)) name = fileName(it).replace(/(\.[^.]+)?$/, `-${++n}$1`);
    used.add(name);

    let started = true;
    try {
      if (it.viaPage) {
        // blob: links only work inside the page that made them; goes to the default Downloads folder.
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [it.frameId ?? 0] },
          func: (url, fn) => globalThis.__mediaGrabber.downloadBlob(url, fn),
          args: [it.url, name],
        });
      } else {
        await chrome.downloads.download({
          url: it.url,
          filename: folder ? `${folder}/${name}` : name,
          conflictAction: 'uniquify',
        });
      }
      ok++;
    } catch {
      failed++;
      started = false;
    }
    flash(it, started);
    if (list.length > 1) setStatus(`Started ${ok} of ${list.length}${failed ? `, ${failed} failed` : ''}…`);
  }
  setStatus(`Started ${ok} download${ok === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}. Check your Downloads folder.`,
    failed && !ok ? 'err' : 'ok');
}

$('download').onclick = () => downloadMany(items.filter((it) => selected.has(it.url)));
$('selectAll').onclick = () => {
  const list = visible().filter(canDownload);
  const allOn = list.every((it) => selected.has(it.url));
  for (const it of list) setSelected(it, !allOn);
  updateFooter();
};
$('hideSmall').onchange = renderGrid;

buildTabs();
updateTabs();
scan();
