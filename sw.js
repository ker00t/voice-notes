const CACHE_NAME = "word-vomit-v5";

const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./fonts/SLIME-Personal-Use.ttf",
  "./fonts/SharpGrotesk-Medium15.otf",
  "./assets/account-icon.svg",
  "./assets/arrow-left-icon.svg",
  "./assets/blob-ellipse1.svg",
  "./assets/blob-ellipse2.svg",
  "./assets/blob-ellipse3.svg",
  "./assets/empty-state-arrow.svg",
  "./assets/gear-icon.svg",
  "./assets/login-button-bg.svg",
  "./assets/login-email-bg.svg",
  "./assets/login-password-bg.svg",
  "./assets/menu-icon.svg",
  "./assets/mic-icon.svg",
  "./assets/power-icon.svg",
  "./assets/record-splat.svg",
  "./assets/restart-icon.svg",
  "./assets/splash-hand-bg-ellipse.svg",
  "./assets/splash-hand-bg-union.svg",
  "./assets/splash-mic-hand.png",
  "./assets/splat.png",
  "./assets/stop-square-icon.svg",
  "./assets/trash-icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network-first for our own app shell: always try to fetch the current version
// when online (so deploys actually reach installed/returning visitors instead of
// being stuck behind whatever was cached the first time), falling back to the
// cached copy only when the network request fails — that's what keeps offline
// support working. Cross-origin requests — the Whisper model from the Hugging
// Face CDN — pass straight through; transformers.js manages its own caching there.
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
