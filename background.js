// Watches network traffic and remembers media files each tab loads.
// This catches videos and audio that never appear as a plain URL in the page,
// for example files fetched by a JavaScript player.

const MEDIA_TYPES = [
  [/^video\//i, 'video'],
  [/^audio\//i, 'audio'],
  [/mpegurl|dash\+xml/i, 'stream'], // HLS (.m3u8) and DASH (.mpd) playlists
];
const SEGMENT_URL = /\.(ts|m4s|aac|cmfv|cmfa)(\?|$)/i; // tiny stream chunks, not useful alone
const MAX_PER_TAB = 300;

const cache = new Map(); // tabId -> array of items

async function load(tabId) {
  if (cache.has(tabId)) return cache.get(tabId);
  const key = `net:${tabId}`;
  const stored = (await chrome.storage.session.get(key))[key] || [];
  cache.set(tabId, stored);
  return stored;
}

async function save(tabId, items) {
  cache.set(tabId, items);
  await chrome.storage.session.set({ [`net:${tabId}`]: items });
}

async function clear(tabId) {
  cache.delete(tabId);
  await chrome.storage.session.remove(`net:${tabId}`);
}

function header(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

// Which page each request said it came from. A video inside an embedded player
// comes from the player's own site, not from the page in the address bar, and many
// video hosts answer "403 Forbidden" unless a download says the same thing.
const WATCHED = { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] };
const sent = new Map(); // requestId -> { referer, origin }

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    sent.set(details.requestId, {
      referer: header(details.requestHeaders, 'referer'),
      origin: header(details.requestHeaders, 'origin'),
    });
  },
  WATCHED,
  ['requestHeaders', 'extraHeaders']
);
chrome.webRequest.onCompleted.addListener((d) => sent.delete(d.requestId), WATCHED);
chrome.webRequest.onErrorOccurred.addListener((d) => sent.delete(d.requestId), WATCHED);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const from = sent.get(details.requestId);
    if (details.tabId < 0 || details.statusCode >= 400) return;
    const type = header(details.responseHeaders, 'content-type').split(';')[0].trim();
    const match = MEDIA_TYPES.find(([re]) => re.test(type));
    let kind = match && match[1];
    if (!kind && /\.(m3u8|mpd)(\?|$)/i.test(details.url)) kind = 'stream';
    if (!kind || type === 'video/mp2t' || SEGMENT_URL.test(details.url)) return;

    // A 206 response is one byte range of a larger file; the total is after the slash.
    const range = header(details.responseHeaders, 'content-range');
    const size = Number(range.split('/')[1]) || Number(header(details.responseHeaders, 'content-length')) || 0;

    load(details.tabId).then((items) => {
      if (items.some((i) => i.url === details.url)) return;
      const item = { url: details.url, kind, mime: type, size, source: 'network' };
      if (from) Object.assign(item, { referer: from.referer, origin: from.origin });
      items.push(item);
      if (items.length > MAX_PER_TAB) items.shift();
      return save(details.tabId, items);
    });
  },
  WATCHED,
  ['responseHeaders']
);

// Start fresh when the tab goes to a new page, and forget closed tabs.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) clear(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => clear(tabId));

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.type === 'getNetworkMedia') {
    load(msg.tabId).then(reply);
    return true; // reply asynchronously
  }
});
