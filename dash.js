// Reads a DASH manifest (.mpd) and lists its video and audio tracks with the
// address of every piece. Protected (DRM / encrypted) manifests are reported,
// not downloaded.

globalThis.parseDash = (() => {
  const PROTECTION_NAMES = {
    'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'Widevine DRM',
    '9a04f079-9840-4286-ab92-e65be0885f95': 'PlayReady DRM',
    '94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'FairPlay DRM',
    '1077efec-c0b2-4d02-ace3-3c1e52e2fb4b': 'ClearKey encryption',
    'e2719d58-a985-b3c9-781a-b030af78d30e': 'ClearKey encryption',
  };

  const kids = (el, name) => [...el.children].filter((c) => c.localName === name);
  const kid = (el, name) => kids(el, name)[0] || null;
  const num = (v, fallback) => (v === null || v === undefined || v === '' ? fallback : Number(v));

  // "PT1H2M3.5S" -> seconds
  function isoDuration(s) {
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(s || '');
    if (!m) return 0;
    return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
  }

  // "$Number%05d$" style placeholders in segment addresses
  function expand(template, vars) {
    return template.replace(/\$(RepresentationID|Number|Time|Bandwidth)?(%0(\d+)d)?\$/g, (_, name, _f, width) => {
      if (!name) return '$';
      const v = String(vars[name]);
      return width ? v.padStart(+width, '0') : v;
    });
  }

  function byteRange(s) {
    if (!s) return null;
    const [a, b] = s.split('-').map(Number);
    return { offset: a, length: b - a + 1 };
  }

  function baseOf(el, base) {
    const b = kid(el, 'BaseURL');
    return b ? new URL(b.textContent.trim(), base).href : base;
  }

  function protectionOf(...els) {
    const names = new Set();
    for (const el of els) {
      for (const cp of kids(el, 'ContentProtection')) {
        const scheme = (cp.getAttribute('schemeIdUri') || '').toLowerCase();
        const uuid = scheme.replace('urn:uuid:', '');
        if (PROTECTION_NAMES[uuid]) names.add(PROTECTION_NAMES[uuid]);
        else if (scheme.includes('mp4protection')) names.add('encryption');
        else names.add('content protection');
      }
    }
    // Prefer the specific name ("Widevine DRM") over the generic marker.
    const specific = [...names].filter((n) => n !== 'encryption' && n !== 'content protection');
    return specific.length ? specific.join(' + ') : [...names][0] || null;
  }

  function buildPieces(rep, set, period, base, periodSeconds) {
    const id = rep.getAttribute('id') || '';
    const bandwidth = rep.getAttribute('bandwidth') || '';
    const vars = { RepresentationID: id, Bandwidth: bandwidth };
    const at = (u) => new URL(u, base).href;

    // The nearest definition wins: Representation, then AdaptationSet, then Period.
    const find = (name) => kid(rep, name) || kid(set, name) || kid(period, name);
    const tpl = find('SegmentTemplate');
    const list = find('SegmentList');
    const segBase = find('SegmentBase');

    if (tpl) {
      const get = (a) => tpl.getAttribute(a) ?? kid(set, 'SegmentTemplate')?.getAttribute(a) ?? kid(period, 'SegmentTemplate')?.getAttribute(a);
      const media = get('media');
      const initTpl = get('initialization');
      const timescale = num(get('timescale'), 1);
      let number = num(get('startNumber'), 1);
      const init = initTpl ? { url: at(expand(initTpl, vars)), range: null } : null;
      const segments = [];
      const timeline = kid(tpl, 'SegmentTimeline') || kid(kid(set, 'SegmentTemplate') || tpl, 'SegmentTimeline');

      if (timeline) {
        let time = 0;
        const entries = kids(timeline, 'S');
        entries.forEach((s, i) => {
          if (s.hasAttribute('t')) time = Number(s.getAttribute('t'));
          const d = Number(s.getAttribute('d'));
          let repeat = num(s.getAttribute('r'), 0);
          if (repeat < 0) {
            // "repeat until the next entry, or the end"
            const next = entries[i + 1];
            const end = next?.hasAttribute('t') ? Number(next.getAttribute('t')) : periodSeconds * timescale;
            repeat = Math.max(0, Math.ceil((end - time) / d) - 1);
          }
          for (let k = 0; k <= repeat; k++) {
            segments.push({ url: at(expand(media, { ...vars, Number: number, Time: time })), range: null });
            time += d;
            number++;
          }
        });
      } else {
        const d = num(get('duration'), 0);
        if (!d || !periodSeconds) throw new Error('This DASH manifest does not say how many pieces it has (probably a live stream).');
        const count = Math.ceil((periodSeconds * timescale) / d);
        for (let i = 0; i < count; i++) {
          segments.push({ url: at(expand(media, { ...vars, Number: number + i, Time: i * d })), range: null });
        }
      }
      return { init, segments };
    }

    if (list) {
      const i = kid(list, 'Initialization');
      const init = i ? { url: at(i.getAttribute('sourceURL') || ''), range: byteRange(i.getAttribute('range')) } : null;
      const segments = kids(list, 'SegmentURL').map((s) => ({
        url: at(s.getAttribute('media') || ''), range: byteRange(s.getAttribute('mediaRange')),
      }));
      return { init, segments };
    }

    // SegmentBase, or nothing at all: the whole track is one file at BaseURL.
    if (segBase || kid(rep, 'BaseURL')) return { init: null, segments: [{ url: base, range: null }], singleFile: true };
    throw new Error('This DASH manifest describes its pieces in a way that is not supported.');
  }

  return function parseDash(xmlText, manifestUrl) {
    const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
    const mpd = doc.documentElement;
    if (!mpd || mpd.localName !== 'MPD') throw new Error('This link is not a DASH manifest.');

    const live = mpd.getAttribute('type') === 'dynamic';
    const total = isoDuration(mpd.getAttribute('mediaPresentationDuration'));
    const periods = kids(mpd, 'Period');
    if (!periods.length) throw new Error('The DASH manifest is empty.');

    const out = { video: [], audio: [], duration: total, live, protection: null, periods: periods.length };
    const mpdBase = baseOf(mpd, manifestUrl);

    // Tracks are matched across periods by id, and their pieces joined in order.
    const tracks = new Map();
    for (const period of periods) {
      const periodBase = baseOf(period, mpdBase);
      const periodSeconds = isoDuration(period.getAttribute('duration')) ||
        (periods.length === 1 ? total - isoDuration(period.getAttribute('start')) : 0);

      for (const set of kids(period, 'AdaptationSet')) {
        const setBase = baseOf(set, periodBase);
        for (const rep of kids(set, 'Representation')) {
          const mime = rep.getAttribute('mimeType') || set.getAttribute('mimeType') || '';
          const type = (set.getAttribute('contentType') || mime.split('/')[0] || '').toLowerCase();
          if (type !== 'video' && type !== 'audio') continue; // subtitles, thumbnails

          const protection = protectionOf(set, rep);
          if (protection) { out.protection = out.protection || protection; continue; }

          const pieces = buildPieces(rep, set, period, baseOf(rep, setBase), periodSeconds);
          const key = `${type}:${rep.getAttribute('id')}`;
          const existing = tracks.get(key);
          if (existing) {
            existing.segments.push(...pieces.segments); // later period, same track
            continue;
          }
          tracks.set(key, {
            type,
            id: rep.getAttribute('id') || '',
            bandwidth: num(rep.getAttribute('bandwidth'), 0),
            width: num(rep.getAttribute('width') ?? set.getAttribute('width'), 0),
            height: num(rep.getAttribute('height') ?? set.getAttribute('height'), 0),
            codecs: rep.getAttribute('codecs') || set.getAttribute('codecs') || '',
            lang: set.getAttribute('lang') || '',
            ext: /webm/i.test(mime) ? 'webm' : type === 'audio' ? 'm4a' : 'mp4',
            ...pieces,
          });
        }
      }
    }

    for (const t of tracks.values()) out[t.type].push(t);
    out.video.sort((a, b) => b.bandwidth - a.bandwidth);
    out.audio.sort((a, b) => b.bandwidth - a.bandwidth);
    return out;
  };
})();
