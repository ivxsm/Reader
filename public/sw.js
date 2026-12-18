/* Offline shell cache: the app (html/js/css/fonts/vendor) works with no network.
   Books, progress and highlights live in IndexedDB, never here.

   The asset version is derived from the ?v= on this script's own URL
   (index.html registers sw.js?v=<VERSION>), so the cache name and every
   precached URL stay in sync with the page by construction.

   Install is deliberately non-atomic: the core shell is precached, vendor
   libraries are best-effort (each logged on failure), and the worker
   activates regardless. Previously one 404 in the atomic addAll() list
   discarded the entire install, silently leaving the app with no
   offline support at all. */
const V = new URL(self.location.href).searchParams.get("v") || "43";
const CACHE = "reader-shell-v" + V;
const INDEX = `./index.html?v=${V}`;
const CORE = [INDEX, `./app.js?v=${V}`, `./style.css?v=${V}`, `./fonts/fonts.css?v=${V}`];
// fonts.css uses these same unversioned relative URLs in every document.
// The versioned cache name still rotates the complete set on an app update.
const FONT_FILES = [
  "./fonts/google/amiri-regular.ttf",
  "./fonts/google/amiri-bold.ttf",
  "./fonts/google/amiri-italic.ttf",
  "./fonts/google/noto-naskh-arabic-regular.ttf",
  "./fonts/google/noto-naskh-arabic-medium.ttf",
  "./fonts/google/noto-naskh-arabic-bold.ttf",
  "./fonts/google/reem-kufi-regular.ttf",
  "./fonts/google/reem-kufi-bold.ttf",
  "./fonts/google/tajawal-regular.ttf",
  "./fonts/google/tajawal-medium.ttf",
  "./fonts/google/tajawal-bold.ttf",
  "./fonts/thmanyah/thmanyahserifdisplay-Light.otf",
  "./fonts/thmanyah/thmanyahserifdisplay-Regular.otf",
  "./fonts/thmanyah/thmanyahserifdisplay-Medium.otf",
  "./fonts/thmanyah/thmanyahserifdisplay-Bold.otf",
  "./fonts/thmanyah/thmanyahserifdisplay-Black.otf",
];
const VENDOR = [
  `./manifest.json?v=${V}`,
  `./icons/icon.svg?v=${V}`,
  `./icons/icon-192.png?v=${V}`,
  `./icons/icon-512.png?v=${V}`,
  `./icons/icon-maskable-512.png?v=${V}`,
  `./icons/apple-touch-icon.png?v=${V}`,
  `./vendor/jszip.min.js?v=${V}`,
  `./vendor/epub.min.js?v=${V}`,
  `./vendor/pdf.min.mjs?v=${V}`,
  `./vendor/pdf.worker.min.mjs?v=${V}`,
  `./vendor/wasm/jbig2.wasm?v=${V}`,
  `./vendor/wasm/openjpeg.wasm?v=${V}`,
  ...FONT_FILES,
];

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(CORE).catch((err) => console.warn("[sw] core precache failed", err));
    const results = await Promise.allSettled(VENDOR.map((u) => c.add(u)));
    results.forEach((r, i) => {
      if (r.status === "rejected") console.warn("[sw] precache skipped", VENDOR[i], r.reason);
    });
    await self.skipWaiting();
  })());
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
      }).catch(() => hit || caches.match(INDEX));
      return hit || net;
    })
  );
});
