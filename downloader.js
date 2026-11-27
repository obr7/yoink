// Downloads an HLS stream (.m3u8): reads the playlist, fetches every chunk
// in order and writes them into one file. Encrypted or DRM streams are refused.

const params = new URLSearchParams(location.search);
const SRC = params.get('url');
const PAGE = params.get('page') || '';
const TITLE = params.get('title') || 'video';
const MAX_PARALLEL = 6;  // pieces fetched at once, until a server asks for less
const RETRIES = 3;       // tries for an ordinary failure
const SLOW_RETRIES = 8;  // extra patience when the server says "slow down" (HTTP 429 / 503)
const BLOCK_RETRIES = 2; // a 403 after good pieces is usually a deliberate gate — probe briefly, don't grind

const $ = (id) => document.getElementById(id);
let cancelled = false;
let master = null; // HLS quality list, when the link is one
let dash = null;   // parsed DASH manifest, when the link is one

// ---------- playlist parsing ----------

function attrs(s) {
  const o = {};
  for (const m of s.matchAll(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g)) o[m[1]] = m[3] ?? m[2];
  return o;
}

function parseRange(s, fallbackOffset) {
  const [len, off] = s.split('@');
  return { length: +len, offset: off !== undefined ? +off : fallbackOffset };
}

function parse(text, base) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines[0]?.startsWith('#EXTM3U')) throw new Error('This link is not an HLS playlist.');
  const pl = { variants: [], audio: [], segments: [], map: null, encryptionMethod: null, ended: false, duration: 0 };
  let streamInf = null, range = null, nextOffset = 0, segDuration = 0, currentKey = null, mediaSequence = 0, segIndex = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) streamInf = attrs(line.slice(18));
    else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = attrs(line.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) pl.audio.push({ ...a, url: new URL(a.URI, base).href });
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = attrs(line.slice(11));
      pl.map = { url: new URL(a.URI, base).href, range: a.BYTERANGE ? parseRange(a.BYTERANGE, 0) : null, key: currentKey };
    } else if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const a = attrs(line.slice(line.indexOf(':') + 1));
      if (!a.METHOD || a.METHOD === 'NONE') currentKey = null;
      else {
        // The playlist tells us where to get the key and (sometimes) the IV.
        currentKey = { method: a.METHOD, uri: a.URI ? new URL(a.URI, base).href : null, iv: a.IV };
        if (!pl.encryptionMethod) pl.encryptionMethod = a.METHOD;
      }
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice(22)) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) range = line.slice(17);
    else if (line.startsWith('#EXTINF:')) segDuration = parseFloat(line.slice(8)) || 0;
    else if (line === '#EXT-X-ENDLIST') pl.ended = true;
    else if (!line.startsWith('#')) {
      const url = new URL(line, base).href;
      if (streamInf) {
        pl.variants.push({ ...streamInf, url });
        streamInf = null;
      } else {
        let r = null;
        if (range) { r = parseRange(range, nextOffset); nextOffset = r.offset + r.length; range = null; }
        // Each piece keeps the key in force here; its sequence number is the default IV.
        pl.segments.push({ url, range: r, key: currentKey, seq: mediaSequence + segIndex++ });
        pl.duration += segDuration;
      }
    }
  }
  return pl;
}

// ---------- network ----------

// Rate limiting. When a server answers "too many requests", every request pauses
// for as long as the server asks, and fewer pieces are fetched at once from then on.
let parallel = MAX_PARALLEL;
let pauseUntil = 0;
let slowNote = '';
let succeeded = 0; // pieces fetched OK so far — tells a real block apart from a throttle

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// How long to wait after a "slow down" answer. The server's Retry-After header wins
// (seconds, or a date); otherwise wait 2s, 4s, 8s... Always between 1s and 60s.
function retryAfterMs(header, attempt, now = Date.now()) {
  let ms = NaN;
  if (header && /^\s*\d+(\.\d+)?\s*$/.test(header)) ms = parseFloat(header) * 1000;
  else if (header) ms = Date.parse(header) - now;
  if (!isFinite(ms) || ms <= 0) ms = 2000 * 2 ** (attempt - 1);
  return Math.min(60000, Math.max(1000, ms));
}

function slowDown(ms) {
  pauseUntil = Math.max(pauseUntil, Date.now() + ms);
  parallel = Math.max(1, Math.floor(parallel / 2));
  slowNote = `slowed to ${parallel} at a time at the server's request`;
  const stage = $('stage');
  if (stage) stage.textContent = `The server asked Yoink to slow down. Waiting ${Math.ceil(ms / 1000)}s…`;
}

async function waitForPause() {
  let waited = false;
  while (Date.now() < pauseUntil) {
    if (cancelled) throw new Error('cancelled');
    waited = true;
    await sleep(Math.min(250, pauseUntil - Date.now()));
  }
  // Don't let every waiting request fire in the same instant.
  if (waited) await sleep(Math.random() * 600);
}

async function fetchWithRetry(url, range, as) {
  let lastErr, failures = 0, slowDowns = 0, blocks = 0;
  while (failures < RETRIES && slowDowns < SLOW_RETRIES && blocks < BLOCK_RETRIES) {
    await waitForPause();
    if (cancelled) throw new Error('cancelled');
    try {
      const headers = range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {};
      const r = await fetch(url, { headers, credentials: 'include' });
      // 429/503 is an outright "too many requests": be patient, pause as long as asked.
      if (r.status === 429 || r.status === 503) {
        slowDowns++;
        lastErr = new Error(`HTTP ${r.status}`);
        slowDown(retryAfterMs(r.headers.get('retry-after'), slowDowns));
        continue;
      }
      // A 403/401/410 *after* pieces were already flowing can be a brief throttle, but is
      // usually a deliberate block that waiting never clears (a site that only releases the
      // video as far as it has really played). Probe a couple of times with a short pause,
      // then give up fast with an honest message instead of grinding through long back-offs.
      if ((r.status === 403 || r.status === 401 || r.status === 410) && succeeded > 0) {
        blocks++;
        lastErr = new Error(`HTTP ${r.status}`);
        const stage = $('stage');
        if (stage) stage.textContent = 'The server blocked the next piece — checking whether it clears…';
        await sleep(1500 * blocks);
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      succeeded++;
      return as === 'text' ? await r.text() : new Uint8Array(await r.arrayBuffer());
    } catch (e) {
      lastErr = e;
      failures++;
      await sleep(800 * failures);
    }
  }
  const forbidden = /HTTP (401|403|410)/.test(lastErr.message);
  let hint = '';
  if (forbidden && succeeded > 0)
    // Let us fetch a while, then blocked at a fixed point that waiting doesn't clear:
    // the server only hands out video as far as it has actually been played.
    hint = ' The server let Yoink take the first pieces, then blocked the rest at the same point every time. This site only releases the video as far as it has really been watched, so a download that runs ahead of playback is stopped on purpose — waiting and retrying will not move past it.';
  else if (forbidden)
    hint = ' The server refused. Video links often expire after a few minutes: reload the video page, play the video, then open Yoink and try again straight away.';
  else if (slowDowns >= SLOW_RETRIES)
    hint = ' The server kept asking Yoink to slow down. Wait a few minutes, then try again.';
  throw new Error(`${lastErr.message} while fetching ${url}.${hint}`);
}

// Many video hosts refuse requests that don't look like they come from their own page.
// While this tab downloads, requests it makes carry the original page as Referer/Origin.
async function spoofPageHeaders(on) {
  if (!chrome.declarativeNetRequest) return;
  const RULE_ID = 4711;
  const addRules = [];
  const requestHeaders = [];
  if (on && params.has('ref')) {
    // Yoink saw the player's own request: say exactly what it said, no more.
    const ref = params.get('ref'), origin = params.get('origin');
    if (ref) requestHeaders.push({ header: 'referer', operation: 'set', value: ref });
    requestHeaders.push(origin ? { header: 'origin', operation: 'set', value: origin } : { header: 'origin', operation: 'remove' });
  } else if (on && PAGE) {
    // Otherwise the best guess is the page the video was found on.
    requestHeaders.push({ header: 'referer', operation: 'set', value: PAGE });
    try { requestHeaders.push({ header: 'origin', operation: 'set', value: new URL(PAGE).origin }); } catch {}
  }
  if (requestHeaders.length) {
    addRules.push({
      id: RULE_ID, priority: 1,
      action: { type: 'modifyHeaders', requestHeaders },
      condition: { initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest'] },
    });
  }
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RULE_ID], addRules });
}

// ---------- decryption ----------
// Standard HLS AES-128: the playlist hands out a key URL; each piece is AES-128-CBC.
// This is not DRM — ffmpeg and yt-dlp do exactly this. SAMPLE-AES is not supported.

const keyCache = new Map();

function getKey(uri) {
  if (!keyCache.has(uri)) {
    keyCache.set(uri, (async () => {
      const raw = await fetchWithRetry(uri, null);
      if (raw.length !== 16) throw new Error(`The key file is ${raw.length} bytes, not the expected 16.`);
      return crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']);
    })());
  }
  return keyCache.get(uri);
}

function hexToBytes(hex) {
  hex = hex.replace(/^0x/i, '').padStart(32, '0');
  const b = new Uint8Array(16);
  for (let i = 0; i < 16; i++) b[i] = parseInt(hex.substr(i * 2, 2), 16);
  return b;
}

// When the playlist gives no IV, the piece's sequence number is used as a 128-bit IV.
function seqIv(seq) {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, seq >>> 0);
  return iv;
}

async function decrypt(data, item) {
  const k = item.key;
  if (!k) return data;
  if (k.method !== 'AES-128') throw new Error(`This stream uses ${k.method}, which can't be saved.`);
  if (!k.uri) throw new Error('The stream is encrypted but names no key, so it can\'t be saved.');
  const key = await getKey(k.uri);
  const iv = k.iv ? hexToBytes(k.iv) : seqIv(item.seq);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data));
  } catch {
    throw new Error('A piece would not decrypt — the key may have expired. Reopen the video and try again.');
  }
}

// ---------- output ----------

const clean = (s) => s.replace(/[<>:"\\/|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || 'video';

async function uniqueName(dir, name) {
  const [, stem, ext] = name.match(/^(.*?)(\.[^.]*)?$/);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${stem} (${n})${ext || ''}`;
    try { await dir.getFileHandle(candidate); } catch { return candidate; }
  }
}

// Writes straight to disk when the browser allows it, otherwise collects in memory
// and hands the result to the Downloads folder at the end.
async function openOutput(dir, name) {
  if (dir) {
    const finalName = await uniqueName(dir, name);
    const handle = await dir.getFileHandle(finalName, { create: true });
    const w = await handle.createWritable();
    return { name: finalName, write: (b) => w.write(b), close: () => w.close(), abort: () => w.abort() };
  }
  const parts = [];
  return {
    name,
    write: async (b) => { parts.push(b); },
    close: async () => {
      // Without a type Chrome treats the data as text and renames the file to .txt.
      const ext = name.split('.').pop().toLowerCase();
      const type = { mp4: 'video/mp4', ts: 'video/mp2t', aac: 'audio/aac', m4a: 'audio/mp4', webm: 'video/webm' }[ext] || 'application/octet-stream';
      const url = URL.createObjectURL(new Blob(parts, { type }));
      await chrome.downloads.download({ url, filename: `References/${name}`, conflictAction: 'uniquify' });
    },
    abort: async () => { parts.length = 0; },
  };
}

// ---------- download ----------

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.max(0, Math.min(Math.floor(Math.log(n || 1) / Math.log(1024)), 3));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

function setProgress(fraction) {
  $('bar').value = fraction;
  $('pct').textContent = `${Math.floor(fraction * 100)}%`;
}

function showStats(done, total, bytes, started) {
  const elapsed = (Date.now() - started) / 1000;
  const eta = (elapsed / done) * (total - done);
  setProgress(done / total);
  $('stats').textContent = `${done} / ${total} pieces · ${fmtBytes(bytes)} · ${fmtBytes(bytes / elapsed)}/s` +
    (eta > 1 ? ` · about ${fmtTime(eta)} left` : '') + (slowNote ? ` · ${slowNote}` : '');
}

function fmtTime(s) {
  if (!isFinite(s) || s <= 0) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.round(s % 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${sec}s` : `${sec}s`;
}

async function downloadPlaylist(url, dir, baseName, label) {
  $('stage').textContent = `Reading ${label} playlist…`;
  const pl = parse(await fetchWithRetry(url, null, 'text'), url);
  if (pl.encryptionMethod && pl.encryptionMethod !== 'AES-128')
    throw new Error(`This stream uses ${pl.encryptionMethod} encryption, which can't be saved.`);
  if (!pl.segments.length) throw new Error('The playlist has no video pieces in it.');

  // fMP4 streams start with an init piece and join into a normal .mp4; older ones are MPEG-TS.
  const segExt = (pl.segments[0].url.match(/\.([a-z0-9]{2,4})(\?|$)/i) || [])[1]?.toLowerCase();
  const ext = pl.map ? 'mp4' : segExt === 'aac' ? 'aac' : 'ts';
  const out = await openOutput(dir, `${baseName}.${ext}`);

  const total = pl.segments.length;
  const started = Date.now();
  let bytes = 0;
  try {
    if (pl.map) {
      const init = await decrypt(await fetchWithRetry(pl.map.url, pl.map.range), pl.map);
      await out.write(init);
      bytes += init.length;
    }
    for (let done = 0; done < total;) {
      const batch = pl.segments.slice(done, done + parallel); // batch size shrinks if the server asks
      const chunks = await Promise.all(batch.map(async (s) => decrypt(await fetchWithRetry(s.url, s.range), s)));
      for (const c of chunks) { await out.write(c); bytes += c.length; }
      done += batch.length;

      $('stage').textContent = `Downloading ${label}${pl.ended ? '' : ' (live stream: saving what exists so far)'}`;
      showStats(done, total, bytes, started);
    }
    $('stage').textContent = `Finishing ${label}…`;
    await out.close();
  } catch (e) {
    await out.abort().catch(() => {});
    throw e;
  }
  return { name: out.name, bytes, ext };
}

// DASH: the manifest already lists every piece of a track, so just fetch and join them.
async function downloadTrack(track, dir, fileName, label) {
  const out = await openOutput(dir, fileName);
  const total = track.segments.length;
  const started = Date.now();
  let bytes = 0;
  try {
    if (track.init) {
      const init = await fetchWithRetry(track.init.url, track.init.range);
      await out.write(init);
      bytes += init.length;
    }
    for (let done = 0; done < total;) {
      const batch = track.segments.slice(done, done + parallel); // batch size shrinks if the server asks
      const chunks = await Promise.all(batch.map((s) => fetchWithRetry(s.url, s.range)));
      for (const c of chunks) { await out.write(c); bytes += c.length; }
      done += batch.length;

      $('stage').textContent = `Downloading ${label}`;
      showStats(done, total, bytes, started);
    }
    $('stage').textContent = `Finishing ${label}…`;
    await out.close();
  } catch (e) {
    await out.abort().catch(() => {});
    throw e;
  }
  return { name: out.name, bytes, ext: track.ext };
}

async function start() {
  const baseName = clean($('name').value);
  const picked = document.querySelector('input[name=q]:checked');
  const dashVideo = dash ? dash.video[+picked?.value] || null : null;
  const dashAudio = dash ? dash.audio[0] || null : null;
  const chosen = master ? master.variants[+picked.value] : null;
  const videoUrl = chosen ? chosen.url : SRC;

  // Separate audio track, if this quality has one with its own playlist.
  let audio = null;
  if (chosen?.AUDIO) {
    const group = master.audio.filter((a) => a['GROUP-ID'] === chosen.AUDIO);
    audio = group.find((a) => a.DEFAULT === 'YES') || group[0] || null;
  }

  let dir = null;
  if (window.showDirectoryPicker) {
    try { dir = await window.showDirectoryPicker({ id: 'media-grabber', mode: 'readwrite', startIn: 'downloads' }); }
    catch { return; } // user closed the picker
  }

  $('setup').hidden = true;
  $('progressPanel').hidden = false;
  window.onbeforeunload = () => true;
  await spoofPageHeaders(true);

  const saved = [];
  try {
    if (dash) {
      if (dashVideo) saved.push(await downloadTrack(dashVideo, dir, `${baseName}.${dashVideo.ext}`, 'video'));
      if (dashAudio) saved.push(await downloadTrack(dashAudio, dir, `${baseName} (audio).${dashAudio.ext}`, 'audio'));
    } else {
      saved.push(await downloadPlaylist(videoUrl, dir, baseName, 'video'));
      if (audio) saved.push(await downloadPlaylist(audio.url, dir, `${baseName} (audio)`, 'audio'));
    }
    showResult(saved, dir);
  } catch (e) {
    showError(e.message === 'cancelled' ? 'Download cancelled.' : e.message);
  } finally {
    window.onbeforeunload = null;
    await spoofPageHeaders(false);
  }
}

// ---------- screens ----------

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

// Heading with an animated tick (or a cross). The icon markup is fixed text.
function resultHead(text, ok) {
  const ring = el('span', { className: 'ring', innerHTML: ok
    ? '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>'
    : '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>' });
  return el('div', { className: 'done-head' + (ok ? '' : ' bad') }, ring, text);
}

function showResult(saved, dir) {
  $('progressPanel').hidden = true;
  const r = $('result');
  r.hidden = false;
  r.replaceChildren(resultHead('Saved', true));
  for (const f of saved) r.append(el('div', { className: 'file' }, el('code', { textContent: f.name }), el('span', { className: 'muted', textContent: fmtBytes(f.bytes) })));
  r.append(el('div', { className: 'muted', textContent: dir ? `In the "${dir.name}" folder you picked.` : 'In Downloads/References.' }));

  const v = saved[0];
  if (saved.length > 1) {
    r.append(el('div', { className: 'muted', textContent: 'This site sends sound separately. To join picture and sound into one file, run this in that folder:' }),
      el('code', { textContent: `ffmpeg -i "${v.name}" -i "${saved[1].name}" -c copy "${v.name.replace(/\.[^.]+$/, '')} (merged).mp4"` }));
  } else if (v.ext === 'ts') {
    r.append(el('div', { className: 'muted', textContent: '.ts files play in VLC and most editors. To turn it into an .mp4 instantly, run:' }),
      el('code', { textContent: `ffmpeg -i "${v.name}" -c copy "${v.name.replace(/\.ts$/, '.mp4')}"` }));
  }
}

function showError(msg) {
  $('progressPanel').hidden = true;
  $('setup').hidden = true;
  $('loading').hidden = true;
  const r = $('result');
  r.hidden = false;
  r.replaceChildren(resultHead("Couldn't download", false), el('div', { className: 'err', textContent: msg }),
    el('div', { className: 'muted', textContent: 'Tip: some sites only allow the download while the video page is still open and recently played.' }));
}

function initDash(text) {
  const d = parseDash(text, SRC);
  if (!d.video.length && !d.audio.length) {
    return showError(d.protection
      ? `This video is protected by ${d.protection}, so it can't be saved.`
      : 'No video or audio tracks were found in this DASH manifest.');
  }
  dash = d;
  const q = $('qualities');
  if (d.video.length) {
    q.append(el('div', { className: 'muted', textContent: 'Quality' }));
    d.video.forEach((v, i) => {
      const res = v.width && v.height ? `${v.width}×${v.height}` : 'unknown size';
      const kbps = v.bandwidth ? ` · ${Math.round(v.bandwidth / 1000)} kbps` : '';
      q.append(el('label', { className: 'opt' },
        el('input', { type: 'radio', name: 'q', value: i, checked: i === 0 }), `${res}${kbps} · ${v.segments.length} pieces`));
    });
  }
  const parts = [`DASH stream · ${fmtTime(d.duration) || 'unknown length'}.`];
  if (d.video.length && d.audio.length) parts.push('Sound is saved as a second file.');
  if (d.live) parts.push('Live stream: only what exists right now will be saved.');
  if (d.protection) parts.push(`Some tracks are protected by ${d.protection} and were left out.`);
  $('info').textContent = parts.join(' ');
  $('loading').hidden = true;
  $('setup').hidden = false;
}

async function init() {
  $('src').textContent = SRC || '(no link given)';
  $('name').value = clean(TITLE);
  if (!SRC) return showError('No playlist link was given.');

  try {
    await spoofPageHeaders(true);
    const text = await fetchWithRetry(SRC, null, 'text');
    await spoofPageHeaders(false);
    if (text.trimStart().startsWith('<')) return initDash(text);
    const pl = parse(text, SRC);
    if (pl.encryptionMethod && pl.encryptionMethod !== 'AES-128')
      return showError(`This stream uses ${pl.encryptionMethod} encryption, which can't be saved.`);

    const q = $('qualities');
    if (pl.variants.length) {
      master = pl;
      master.variants.sort((a, b) => (+b.BANDWIDTH || 0) - (+a.BANDWIDTH || 0));
      q.append(el('div', { className: 'muted', textContent: 'Quality' }));
      master.variants.forEach((v, i) => {
        const res = v.RESOLUTION ? v.RESOLUTION.replace('x', '×') : 'unknown size';
        const kbps = v.BANDWIDTH ? ` · ${Math.round(v.BANDWIDTH / 1000)} kbps` : '';
        const sep = v.AUDIO && master.audio.some((a) => a['GROUP-ID'] === v.AUDIO) ? ' · sound saved as a second file' : '';
        q.append(el('label', { className: 'opt' },
          el('input', { type: 'radio', name: 'q', value: i, checked: i === 0 }), `${res}${kbps}${sep}`));
      });
      $('info').textContent = `${master.variants.length} qualities available.`;
    } else {
      const live = pl.ended ? '' : ' Live stream: only what exists right now will be saved.';
      const enc = pl.encryptionMethod === 'AES-128' ? ' Encrypted (AES-128): it will be decrypted as it downloads.' : '';
      $('info').textContent = `${pl.segments.length} pieces · ${fmtTime(pl.duration) || 'unknown length'}.${live}${enc}`;
    }
    $('loading').hidden = true;
    $('setup').hidden = false;
  } catch (e) {
    await spoofPageHeaders(false).catch(() => {});
    showError(`Couldn't read the playlist: ${e.message}`);
  }
}

$('start').onclick = start;
$('cancel').onclick = () => { cancelled = true; };
init();
