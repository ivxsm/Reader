/* Offline shell cache: the app (html/js/css/vendor) works with no network.
   Books, progress and highlights live in IndexedDB, never here. */
const CACHE = "reader-shell-v29";
const SHELL = [
  "./index.html?v=29",
  "./app.js?v=29",
  "./style.css?v=29",
  "./vendor/jszip.min.js",
  "./vendor/epub.min.js",
  "./vendor/pdf.min.js",
  "./vendor/pdf.worker.min.js",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: false }).then((hit) => {
      const net = fetch(e.request).then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(e.request, res.clone()));
        return res;
      }).catch(() => hit || caches.match("./index.html?v=29"));
      return hit || net;
    })
  );
});
