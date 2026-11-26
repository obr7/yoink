// Injected into the page (and its frames) when the popup opens.
// Finds every image, video and audio the page shows or links to.

globalThis.__mediaGrabber = (() => {
  const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg|tiff?)(\?|#|$)/i;
  const VIDEO_EXT = /\.(mp4|webm|mov|m4v|mkv|ogv)(\?|#|$)/i;
  const AUDIO_EXT = /\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)(\?|#|$)/i;
  const STREAM_EXT = /\.(m3u8|mpd)(\?|#|$)/i;

  function abs(url) {
    try { return new URL(url, location.href).href; } catch { return null; }
  }

  // Pick the widest candidate from a srcset like "a.jpg 400w, b.jpg 1200w".
  function largestFromSrcset(srcset) {
    let best = null, bestScore = -1;
    for (const part of (srcset || '').split(/,\s+/)) {
      const [url, desc = '1x'] = part.trim().split(/\s+/);
      if (!url) continue;
      const score = parseFloat(desc) * (desc.endsWith('x') ? 1000 : 1);
      if (score > bestScore) { best = url; bestScore = score; }
    }
    return best && abs(best);
  }

  // blob: images only exist inside this page, so copy their pixels out.
  function blobImageToDataUrl(img) {
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return c.toDataURL('image/png');
    } catch { return null; }
  }

  // A blob: video backed by a real file can be saved. One fed by a streaming
  // player (MediaSource) cannot be fetched, so it is reported as a stream.
  async function blobIsFile(url) {
    try {
      const r = await fetch(url);
      r.body?.cancel();
      return r.ok;
    } catch { return false; }
  }

  async function collect() {
    const found = new Map();
    const add = (item) => {
      if (!item.url || found.has(item.url)) return;
      if (/^data:/.test(item.url) && item.url.length < 200) return; // tracking pixels and spacers
      found.set(item.url, { page: location.href, ...item });
    };

    // <img> and <picture>
    for (const img of document.images) {
      const picture = img.closest('picture');
      const sourceSet = picture && [...picture.querySelectorAll('source')].map((s) => s.srcset).join(', ');
      const url = largestFromSrcset([img.srcset, sourceSet].filter(Boolean).join(', ')) || abs(img.currentSrc || img.src);
      if (!url) continue;
      const w = img.naturalWidth, h = img.naturalHeight;
      if (url.startsWith('blob:')) {
        const data = img.complete && w ? blobImageToDataUrl(img) : null;
        if (data) add({ url: data, kind: 'image', width: w, height: h, source: 'img (blob)', name: 'image.png' });
        else add({ url, kind: 'image', width: w, height: h, source: 'img (blob)', viaPage: true });
      } else {
        add({ url, kind: 'image', width: w, height: h, source: 'img', alt: img.alt });
      }
    }

    // <video> and <audio>, including their <source> children and posters
    for (const el of document.querySelectorAll('video, audio')) {
      const kind = el.tagName === 'VIDEO' ? 'video' : 'audio';
      const urls = new Set([el.currentSrc, el.src, ...[...el.querySelectorAll('source')].map((s) => s.src)]);
      for (const raw of urls) {
        const url = raw && abs(raw);
        if (!url) continue;
        const extra = { width: el.videoWidth, height: el.videoHeight, duration: el.duration, poster: el.poster };
        if (url.startsWith('blob:')) {
          if (await blobIsFile(url)) add({ url, kind, source: `${kind} (blob)`, viaPage: true, ...extra });
          else add({ url, kind: 'stream', source: `${kind} (streamed by player)`, unsavable: true, ...extra });
        } else {
          add({ url, kind: STREAM_EXT.test(url) ? 'stream' : kind, source: kind, ...extra });
        }
      }
      if (el.poster) add({ url: abs(el.poster), kind: 'image', source: 'video poster' });
    }

    // CSS background images (capped so huge pages stay fast)
    const all = document.querySelectorAll('body *');
    for (let i = 0; i < all.length && i < 8000; i++) {
      const bg = getComputedStyle(all[i]).backgroundImage;
      if (!bg || bg === 'none') continue;
      for (const m of bg.matchAll(/url\(["']?(.*?)["']?\)/g)) {
        const r = all[i].getBoundingClientRect();
        add({ url: abs(m[1]), kind: 'image', source: 'background', width: Math.round(r.width), height: Math.round(r.height) });
      }
    }

    // Links to media files (galleries often link the full-size original)
    for (const a of document.querySelectorAll('a[href]')) {
      const url = abs(a.getAttribute('href'));
      if (!url) continue;
      if (IMAGE_EXT.test(url)) add({ url, kind: 'image', source: 'link' });
      else if (VIDEO_EXT.test(url)) add({ url, kind: 'video', source: 'link' });
      else if (AUDIO_EXT.test(url)) add({ url, kind: 'audio', source: 'link' });
    }

    // Social-preview tags
    for (const m of document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]')) {
      const prop = m.getAttribute('property') || m.getAttribute('name');
      const url = abs(m.content);
      if (!url || !/^https?:/.test(url)) continue;
      if (/:image(:url|:secure_url)?$/.test(prop)) add({ url, kind: 'image', source: 'meta' });
      else if (/:video(:url|:secure_url)?$/.test(prop) || /player:stream$/.test(prop)) add({ url, kind: 'video', source: 'meta' });
    }

    return [...found.values()];
  }

  // Save a blob: URL from inside the page, where it is still valid.
  function downloadBlob(url, filename) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  return { collect, downloadBlob };
})();
