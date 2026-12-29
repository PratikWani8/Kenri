const CACHE_NAME = "kenri-v2";
const CATALOG_CACHE_NAME = "kenri-catalog-v2";
const CATALOG_CACHE_LIMIT = 20;

const CORE_ASSETS = [
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/kenri.wasm",
  "/kenri-wasm-runtime.js",
  "/locale-bootstrap.js",
  "/checks.json",
];

const OPTIONAL_PRECACHE_ASSETS = [
  "/fonts/fraunces.woff2",
  "/fonts/manrope.woff2",
];

function shellDependencies(html) {
  const dependencies = new Set();
  const pattern = /(?:src|href)\s*=\s*(["'])(.*?)\1/g;

  for (const match of html.matchAll(pattern)) {
    const url = new URL(match[2], self.location.origin);
    if (
      url.origin === self.location.origin &&
      url.pathname.startsWith("/_next/static/") &&
      /\.(?:css|js)$/.test(url.pathname)
    ) {
      dependencies.add(url.pathname);
    }
  }

  return [...dependencies];
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const shell = await fetch("/");
      if (!shell.ok) throw new Error("Unable to precache the app shell.");

      const html = await shell.clone().text();
      await cache.put("/", shell);
      await cache.addAll([...CORE_ASSETS, ...shellDependencies(html)]);
      await Promise.allSettled(
        OPTIONAL_PRECACHE_ASSETS.map((asset) => cache.addAll([asset])),
      );
      try {
        const detail = await fetch("/programs/detail/");
        if (detail.ok) {
          const detailHtml = await detail.clone().text();
          await cache.put("/programs/detail/", detail);
          await Promise.allSettled(
            shellDependencies(detailHtml).map((dep) => cache.addAll([dep])),
          );
        }
      } catch {
        // Optional detail-route precache failure must not block install.
      }
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    void self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([CACHE_NAME, CATALOG_CACHE_NAME]);
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => !keep.has(key)).map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Offline — Kenri</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 1.5rem;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #f6f4ef;
      color: #1c2420;
    }
    main {
      width: min(100%, 28rem);
      padding: 2rem;
      border-radius: 1rem;
      border: 1px solid #d9d4c7;
      background: #ffffff;
      box-shadow: 0 8px 24px rgba(28, 36, 32, 0.08);
    }
    h1 { margin: 0 0 0.75rem; font-size: 1.5rem; line-height: 1.25; }
    p { margin: 0 0 1.5rem; line-height: 1.55; color: #4a5550; }
    .actions { display: flex; flex-wrap: wrap; gap: 0.75rem; }
    button, a {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0.65rem 1.15rem;
      border-radius: 0.6rem;
      font: inherit;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }
    button { border: none; background: #1d4ed8; color: #ffffff; }
    a { border: 1px solid #cfd6d2; color: #1c2420; background: transparent; }
    @media (prefers-color-scheme: dark) {
      body { background: #141917; color: #edf1ef; }
      main { background: #1c2320; border-color: #2f3a35; }
      p { color: #b7c2bc; }
      a { color: #edf1ef; border-color: #3a4741; }
    }
  </style>
</head>
<body>
  <main role="status" aria-live="polite">
    <h1>You are offline</h1>
    <p>Kenri could not reach the network and this page is not saved offline yet. Check your connection and try again.</p>
    <div class="actions">
      <button type="button" onclick="window.location.reload()">Retry</button>
      <a href="/">Go to homepage</a>
    </div>
  </main>
</body>
</html>`;

function offlineResponse(contentType = "application/json") {
  return new Response(
    contentType === "text/html"
      ? OFFLINE_HTML
      : JSON.stringify({ error: "Offline" }),
    {
      status: 503,
      headers: { "Content-Type": `${contentType}; charset=utf-8` },
    },
  );
}

function markCachedResponse(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Kenri-Cache", "hit");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

let catalogCacheQueue = Promise.resolve();

function enqueueCatalogCacheOp(op) {
  const next = catalogCacheQueue.then(op, op);
  catalogCacheQueue = next.catch(() => undefined);
  return next;
}

function touchCacheEntry(cacheName, key, response) {
  if (cacheName !== CATALOG_CACHE_NAME || !key || !response || !response.ok) {
    return Promise.resolve();
  }
  const copy = response.clone();
  return enqueueCatalogCacheOp(async () => {
    const cache = await caches.open(cacheName);
    const existing = await cache.match(key);
    if (!existing) return;
    await cache.delete(key);
    await cache.put(key, copy);
  }).catch(() => undefined);
}

function saveResponse(cacheName, key, response, maxEntries = 0) {
  if (!response.ok) return Promise.resolve();
  const copy = response.clone();
  const write = async () => {
    const cache = await caches.open(cacheName);
    if (maxEntries > 0) {
      await cache.delete(key).catch(() => undefined);
    }
    await cache.put(key, copy);
    if (maxEntries === 0) return;
    const keys = await cache.keys();
    await Promise.all(
      keys
        .slice(0, Math.max(0, keys.length - maxEntries))
        .map((oldKey) => cache.delete(oldKey)),
    );
  };
  const op = cacheName === CATALOG_CACHE_NAME ? enqueueCatalogCacheOp(write) : write();
  return op.catch(() => undefined);
}

function staleWhileRevalidate(event, request, cacheName, keyPromise = Promise.resolve(request)) {
  const resolvedKeyPromise = Promise.resolve(keyPromise).catch(() => null);
  const cachedPromise = Promise.all([
    caches.open(cacheName).catch(() => null),
    resolvedKeyPromise,
  ])
    .then(([cache, key]) => (cache && key ? cache.match(key) : null))
    .catch(() => null);
  const updatePromise = fetch(request)
    .then(async (response) => {
      const cachedResponse = response.ok ? response.clone() : response;
      const key = await resolvedKeyPromise;
      if (key) {
        await saveResponse(
          cacheName,
            key,
            cachedResponse,
            cacheName === CATALOG_CACHE_NAME ? CATALOG_CACHE_LIMIT : 0,
        );
      }
      return response;
    })
    .catch(() => null);

  event.waitUntil(updatePromise.then(() => undefined));
  return cachedPromise.then((cached) => {
    if (cached) {
      const hitResponse = markCachedResponse(cached.clone());
      event.waitUntil(
        resolvedKeyPromise.then((key) => touchCacheEntry(cacheName, key, cached)),
      );
      return hitResponse;
    }
    return updatePromise.then((response) => response ?? offlineResponse());
  });
}

function cacheFirst(event, request, cacheName) {
  const cachedPromise = caches
    .open(cacheName)
    .then((cache) => cache.match(request))
    .catch(() => null);
  const responsePromise = cachedPromise.then((cached) => cached ?? fetch(request));
  const cacheWritePromise = responsePromise.then(async (response) => {
    if (!response.ok) return;
    await saveResponse(cacheName, request, response);
  });

  event.waitUntil(cacheWritePromise.catch(() => undefined));
  return responsePromise.catch(async () => {
    try {
      return (await cachedPromise) ?? offlineResponse();
    } catch {
      return offlineResponse();
    }
  });
}

function networkFirst(event, request, cacheName, keyPromise = Promise.resolve(request)) {
  const resolvedKeyPromise = Promise.resolve(keyPromise).catch(() => null);
  const responsePromise = fetch(request);
  const cacheWritePromise = responsePromise.then(async (response) => {
    if (!response.ok) return;
    const key = await resolvedKeyPromise;
    if (key) await saveResponse(cacheName, key, response);
  });

  event.waitUntil(cacheWritePromise.catch(() => undefined));
  return responsePromise.catch(async () => {
    try {
      const cache = await caches.open(cacheName);
      const key = await resolvedKeyPromise;
      const cached = key ? await cache.match(key) : null;
      return cached ? markCachedResponse(cached) : offlineResponse();
    } catch {
      return offlineResponse();
    }
  });
}

function navigationKey(request) {
  const url = new URL(request.url);
  url.search = "";
  url.hash = "";
  return new Request(url);
}

function navigation(event, request) {
  const key = navigationKey(request);
  const responsePromise = fetch(request);
  const cacheWritePromise = responsePromise.then(async (response) => {
    if (!response.ok) return;
    await saveResponse(CACHE_NAME, key, response);
  });

  event.waitUntil(cacheWritePromise.catch(() => undefined));
  return responsePromise.catch(async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      return (await cache.match(key)) ?? (await cache.match("/")) ?? offlineResponse("text/html");
    } catch {
      return offlineResponse("text/html");
    }
  });
}

async function postCacheKey(request) {
  const body = await request.clone().text();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return new Request(`${self.location.origin}/__kenri_cache__/catalog-search/${hash}`);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (
    request.method === "POST" &&
    url.pathname === "/workspace-api/rest/v1/rpc/search_live_programs"
  ) {
    if (request.headers.get("X-Kenri-Cache-Mode") === "refresh") {
      event.respondWith(
        networkFirst(event, request, CATALOG_CACHE_NAME, postCacheKey(request)),
      );
      return;
    }

    event.respondWith(
      staleWhileRevalidate(event, request, CATALOG_CACHE_NAME, postCacheKey(request)),
    );
    return;
  }

  if (request.method !== "GET") return;

  if (url.pathname.startsWith("/workspace-api/rest/v1/workspace_live_programs")) {
    event.respondWith(staleWhileRevalidate(event, request, CATALOG_CACHE_NAME));
    return;
  }

  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/fonts/")) {
    event.respondWith(cacheFirst(event, request, CACHE_NAME));
    return;
  }

  if (
    url.pathname === "/kenri.wasm" ||
    url.pathname === "/kenri-wasm-runtime.js" ||
    url.pathname === "/locale-bootstrap.js" ||
    url.pathname === "/checks.json" ||
    url.pathname === "/manifest.webmanifest"
  ) {
    event.respondWith(networkFirst(event, request, CACHE_NAME));
    return;
  }

  if (url.pathname === "/programs/detail/" || url.pathname.startsWith("/programs/detail/")) {
    event.respondWith(staleWhileRevalidate(event, request, CACHE_NAME, navigationKey(request)));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(navigation(event, request));
  }
});
