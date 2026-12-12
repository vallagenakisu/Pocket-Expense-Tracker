// Pocket's service worker, generated at build time.
//
// The version changes with every build, so phones notice a new deploy, install
// it in the background and offer "Reload" when it is ready. Each version keeps
// the whole app (page, scripts, styles, fonts, icon) in its own cache, so the
// app opens instantly and fully offline. Supabase requests are never cached:
// data is handled by the app's own offline database and sync engine.

export const dynamic = 'force-static';

const VERSION = (process.env.VERCEL_GIT_COMMIT_SHA ?? '').slice(0, 12) || Date.now().toString(36);

const worker = `
const VERSION = ${JSON.stringify(VERSION)};
const CACHE = 'pocket-' + VERSION;
const EXTRA = ['/manifest.webmanifest', '/icon.svg'];

function assetsIn(text) {
  const found = new Set();
  for (const match of text.matchAll(/\\/_next\\/static\\/[^"'\\s)\\\\<>]+/g)) found.add(match[0]);
  for (const match of text.matchAll(/["'(]static\\/(?:chunks|css|media)\\/[^"'\\s)\\\\<>]+/g)) found.add('/_next/' + match[0].slice(1));
  return [...found];
}

async function cacheAll(cache, urls) {
  await Promise.all(urls.map(async (url) => {
    if (await cache.match(url)) return;
    try {
      const response = await fetch(url, { cache: 'no-cache' });
      if (response.ok) await cache.put(url, response);
    } catch (_) { /* best effort */ }
  }));
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const page = await fetch('/', { cache: 'reload' });
    if (!page.ok) throw new Error('Could not download the app');
    const html = await page.clone().text();
    await cache.put('/', page);
    const assets = assetsIn(html);
    await cacheAll(cache, [...EXTRA, ...assets]);
    // Fonts are referenced from the stylesheets.
    for (const css of assets.filter((url) => url.endsWith('.css'))) {
      const response = await cache.match(css);
      if (response) await cacheAll(cache, assetsIn(await response.text()));
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE && (key.startsWith('pocket-'))).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data?.type === 'CACHE_URLS' && Array.isArray(event.data.urls)) {
    const urls = event.data.urls.map((url) => new URL(url, location.origin)).filter((url) => url.origin === location.origin && url.pathname.startsWith('/_next/static/')).map((url) => url.pathname);
    event.waitUntil(caches.open(CACHE).then((cache) => cacheAll(cache, urls)));
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return; // Supabase and other services go straight to the network

  if (request.mode === 'navigate') {
    // App shell first: instant start and identical behaviour offline.
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match('/');
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response.ok && url.pathname === '/') await cache.put('/', response.clone());
        return response;
      } catch (_) {
        return new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>Pocket</title><body style="font:16px system-ui;background:#0b1018;color:#e8f2fc;display:grid;place-items:center;height:100vh;margin:0"><p>Pocket needs one online visit before it works offline.</p></body>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/_next/static/')) {
    // Build files never change once published.
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(url.pathname);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(url.pathname, response.clone());
      return response;
    })());
    return;
  }

  // Everything else on this site (icon, manifest): cached copy now, refresh in the background.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request);
    const fresh = fetch(request).then((response) => {
      if (response.ok) void cache.put(request, response.clone());
      return response;
    }).catch(() => cached);
    return cached || fresh;
  })());
});
`;

export function GET() {
  return new Response(worker, {
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Service-Worker-Allowed': '/',
    },
  });
}
