const CACHE_VERSION = "1.2.3-b19";
const APP_SCOPE = new URL(self.registration.scope);
const CACHE_PREFIX = `flight-log-cache-scope:${encodeURIComponent(APP_SCOPE.href)}:`;
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css?v=1.2.3-b19",
  "./storage.js?v=1.2.3-b19",
  "./app.js?v=1.2.3-b19",
  "./handwriting.js?v=1.2.3-b19",
  "./manifest.json",
  "./icon.svg",
  "./icon-180.png",
  "./icon-512.png",
];
const SHELL_URLS = new Set(ASSETS.map(asset => new URL(asset, APP_SCOPE).href));
const INDEX_URL = new URL("index.html", APP_SCOPE).href;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      // Legacy unscoped names cannot be assigned safely to one app. Leave them
      // intact; fetches below consult only this worker's scoped cache.
      Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (event.request.mode === "navigate" && url.origin === APP_SCOPE.origin &&
      (url.pathname === APP_SCOPE.pathname || url.pathname === new URL(INDEX_URL).pathname)) {
    event.respondWith(caches.open(CACHE_NAME).then(cache => cache.match(INDEX_URL)).then(cached => cached || fetch(event.request)));
    return;
  }
  // Dynamic GETs (records, license data and other apps' resources) and all
  // writes keep the browser's normal network behavior. Never cache their data.
  if (!SHELL_URLS.has(url.href)) return;
  event.respondWith(
    caches.open(CACHE_NAME).then(cache => cache.match(event.request)).then(cached => cached || fetch(event.request))
  );
});
