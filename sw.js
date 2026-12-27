/* ToneMi offline service worker. The build replaces these revision markers. */
const RELEASE = '__TONEMI_RELEASE__';
const AUDIO_REV = '__TONEMI_AUDIO_REV__';
const SHELL = 'tonemi-shell-' + RELEASE;
const AUDIO = 'tonemi-audio-' + AUDIO_REV;
const ROOT = new URL(self.registration.scope);
const absolute = path => new URL(path, ROOT).href;
const CORE = ['index.html', 'offline.js', 'manifest.json', 'icon-192.png', 'icon-512.png', 'assets.json'];
let downloadTask = null;
let assetList;

async function fullFetch(url, timeout = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {cache: 'reload', signal: controller.signal});
    if (!response.ok || response.status !== 200) throw new Error('HTTP ' + response.status);
    // Read the entire body before reporting success; a truncated download cannot count.
    const blob = await response.blob();
    if (!blob.size) throw new Error('Empty asset');
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.set('content-length', String(blob.size));
    return new Response(blob, {status: 200, headers});
  } finally {
    clearTimeout(timer);
  }
}
async function ensureCore() {
  const cache = await caches.open(SHELL);
  for (const path of CORE) {
    const url = absolute(path);
    if (!(await cache.match(url))) await cache.put(url, await fullFetch(url));
  }
}
async function assets() {
  if (!assetList) {
    const response = await (await caches.open(SHELL)).match(absolute('assets.json'));
    if (!response) throw new Error('Missing asset inventory');
    const paths = await response.json();
    if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' ||
        !/^audio\/[a-z0-9ü-]+\.(mp3|wav)$/i.test(p))) throw new Error('Invalid asset inventory');
    assetList = [...new Set(paths.map(absolute))];
  }
  return assetList;
}
async function snapshot() {
  const core = await caches.open(SHELL);
  // A browser may evict storage. Inspect the cache itself, not a saved completion flag.
  const coreKeys = new Set((await core.keys()).map(r => r.url));
  const shellReady = CORE.every(path => coreKeys.has(absolute(path)));
  if (!coreKeys.has(absolute('assets.json'))) {
    return {type:'offline-status', done:0, total:0, shellReady:false, ready:false, downloading:!!downloadTask};
  }
  const urls = await assets();
  const audio = await caches.open(AUDIO);
  const saved = new Set((await audio.keys()).map(r => r.url));
  const done = urls.reduce((n, url) => n + Number(saved.has(url)), 0);
  return {type:'offline-status', done, total:urls.length, shellReady,
    ready:shellReady && done === urls.length, downloading:!!downloadTask};
}
async function broadcast(message) {
  const clients = await self.clients.matchAll({type:'window', includeUncontrolled:true});
  for (const client of clients) client.postMessage(message);
}
async function cleanup() {
  // Keep the previous release's pack until the new pack is actually complete.
  if (self.registration.installing || self.registration.waiting) return;
  for (const name of await caches.keys()) {
    if (name !== AUDIO && /^(tonemi-build-|tonemi-audio-)/.test(name)) await caches.delete(name);
  }
}
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    await ensureCore();
    await assets();
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    const state = await snapshot();
    if (state.ready) await cleanup().catch(() => {});
    // Shells are small; retain the previous one and remove older shells on activation.
    const shells = (await caches.keys()).filter(name => name.startsWith('tonemi-shell-') && name !== SHELL);
    if (!self.registration.installing && !self.registration.waiting) {
      for (const old of shells.slice(0,-1)) await caches.delete(old);
    }
  })());
});

async function fetchAudio(url) {
  const response = await fullFetch(url);
  if (!/^(audio\/|application\/octet-stream)/i.test(response.headers.get('content-type') || '')) {
    throw new Error('Invalid audio response');
  }
  return response;
}
async function download() {
  await ensureCore();
  const urls = await assets();
  const cache = await caches.open(AUDIO);
  const existing = new Set((await cache.keys()).map(r => r.url));
  const missing = urls.filter(url => !existing.has(url));
  let done = urls.length - missing.length;
  await broadcast({type:'offline-status', done, total:urls.length, shellReady:true, ready:false, downloading:true});
  // Keep successful files even if a download is interrupted. Stop on a failed batch
  // rather than queueing thousands of requests while the device has no connection.
  for (let i = 0; i < missing.length; i += 8) {
    const group = missing.slice(i, i + 8);
    const result = await Promise.allSettled(group.map(async url => {
      if (!(await cache.match(url))) {
        let response;
        try { response = await fetchAudio(url); }
        catch { response = await fetchAudio(url); }
        await cache.put(url, response);
      }
      done++;
    }));
    await broadcast({type:'offline-status', done, total:urls.length, shellReady:true, ready:false, downloading:true});
    if (result.some(x => x.status === 'rejected')) throw new Error('Download interrupted or storage full');
  }
}
function startDownload() {
  if (!downloadTask) {
    downloadTask = (async () => {
      let error = false;
      try { await download(); }
      catch { error = true; }
      finally {
        downloadTask = null;
        try {
          const state = await snapshot();
          if (state.ready) await cleanup().catch(() => {});
          await broadcast({...state, error: error && !state.ready});
        } catch {
          await broadcast({type:'offline-status', done:0,total:0,shellReady:false,ready:false,downloading:false,error:true});
        }
      }
    })();
  }
  return downloadTask;
}
self.addEventListener('message', event => {
  if (event.data?.type === 'OFFLINE_STATUS') {
    event.waitUntil(snapshot().then(state => {
      event.ports[0]?.postMessage(state);
    }).catch(() => event.ports[0]?.postMessage({type:'offline-status',error:true,done:0,total:0,ready:false,shellReady:false,downloading:false})));
  } else if (event.data?.type === 'OFFLINE_DOWNLOAD') {
    event.waitUntil(startDownload());
  }
});

// iOS/Safari (and some Android media requests) require byte ranges for local MP3 playback.
async function applyRange(request, full) {
  const range = request.headers.get('range');
  if (!range) return full;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || (!match[1] && !match[2])) return full;
  const blob = await full.blob();
  const size = blob.size;
  let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  let end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) {
    return new Response(null, {status:416,headers:{'Content-Range':'bytes */'+size}});
  }
  const headers = new Headers(full.headers);
  headers.set('Accept-Ranges','bytes');
  headers.set('Content-Range','bytes '+start+'-'+end+'/'+size);
  headers.set('Content-Length',String(end-start+1));
  headers.delete('content-encoding');
  return new Response(blob.slice(start,end+1), {status:206,headers});
}
async function audioResponse(request) {
  const url = new URL(request.url);
  const key = url.origin + url.pathname;
  const cache = await caches.open(AUDIO);
  const cached = await cache.match(key);
  if (cached) return applyRange(request, cached);
  try {
    const response = await fetchAudio(key);
    // Keep online playback working even when disk quota prevents caching.
    await cache.put(key,response.clone()).catch(() => {});
    return applyRange(request, response);
  } catch { return new Response('Audio not saved. Reconnect to download.', {status:503}); }
}
async function shellResponse(path) {
  const cache = await caches.open(SHELL);
  const url = absolute(path);
  const cached = await cache.match(url);
  if (cached) return cached;
  try {
    const response = await fullFetch(url);
    await cache.put(url,response.clone()).catch(() => {});
    return response;
  } catch { return new Response('Offline app files missing. Reconnect to restore.',{status:503}); }
}
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== ROOT.origin || !url.pathname.startsWith(ROOT.pathname)) return;
  const path = url.pathname.slice(ROOT.pathname.length);
  if (request.mode === 'navigate' && (path === '' || path === 'index.html')) {
    event.respondWith(shellResponse('index.html'));
  } else if (CORE.includes(path)) {
    event.respondWith(shellResponse(path));
  } else if (path.startsWith('audio/')) {
    event.respondWith(audioResponse(request));
  }
});
