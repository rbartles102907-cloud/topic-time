/* Nellie B - FlipChatPlay Service Worker */
const CACHE_VERSION = "flipchatplay-v12";
const SHELL_CACHE = CACHE_VERSION + "-shell";
const RUNTIME_CACHE = CACHE_VERSION + "-runtime";

const PRECACHE_URLS = [
  "/",
  "/index.html",
  "/manifest.json",
  "/pwa-192x192.png",
  "/pwa-512x512.png",
  "/pwa-maskable-512x512.png",
  "/apple-touch-icon.png",
  "/data/langomizer-words.json",
  "/data/puzzlaroo-images.json"
];

const RUNTIME_ASSET_HOSTS = [
  "cdn.tailwindcss.com",
  "cdnjs.cloudflare.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "raw.githubusercontent.com",
  "images.unsplash.com",
  "upload.wikimedia.org",
  "commons.wikimedia.org"
];

const IGNORED_HOSTS = [
  "www.googletagmanager.com",
  "www.google-analytics.com",
  "analytics.google.com",
  "pagead2.googlesyndication.com",
  "googleads.g.doubleclick.net"
];

function stripQueryForData(urlObj) {
  return urlObj.origin + urlObj.pathname;
}

self.addEventListener("install", function(event) {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(function(cache) {
      return Promise.all(
        PRECACHE_URLS.map(function(url) {
          return fetch(new Request(url, { cache: "reload" }))
            .then(function(res) {
              if (res && res.ok) {
                return cache.put(url, res);
              }
            })
            .catch(function() {});
        })
      );
    }).then(function() {
      return self.skipWaiting();
    })
  );
});

self.addEventListener("activate", function(event) {
  event.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(
        keys.map(function(key) {
          if (key !== SHELL_CACHE && key !== RUNTIME_CACHE) {
            return caches.delete(key);
          }
        })
      );
    }).then(function() {
      return self.clients.claim();
    })
  );
});

self.addEventListener("message", function(event) {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", function(event) {
  const req = event.request;
  if (!req || req.method !== "GET") return;
  if (req.headers && req.headers.get("range")) return;

  let urlObj;
  try {
    urlObj = new URL(req.url);
  } catch (e) {
    return;
  }

  if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") return;
  if (IGNORED_HOSTS.indexOf(urlObj.hostname) !== -1) return;
  if (/\.(mp4|webm|mov|m4v|ogv)$/i.test(urlObj.pathname)) return;

  const isSameOrigin = urlObj.origin === self.location.origin;
  if (isSameOrigin && (urlObj.pathname.startsWith("/@") || urlObj.pathname.startsWith("/__"))) return;

  // Navigation, HTML shell & Firebase helper script: Network-first with cached fallback
  if (req.mode === "navigate" || (isSameOrigin && (urlObj.pathname === "/" || urlObj.pathname === "/index.html" || urlObj.pathname === "/firebase.js"))) {
    const cacheTarget = (urlObj.pathname === "/firebase.js") ? "/firebase.js" : "/index.html";
    event.respondWith(
      fetch(req)
        .then(function(networkRes) {
          if (networkRes && networkRes.ok) {
            const copy = networkRes.clone();
            caches.open(SHELL_CACHE).then(function(cache) {
              cache.put(cacheTarget, copy.clone());
              if (cacheTarget === "/index.html") cache.put("/", copy);
            }).catch(function() {});
          }
          return networkRes;
        })
        .catch(function() {
          return caches.match(cacheTarget, { ignoreSearch: true }).then(function(cached) {
            return cached || (cacheTarget === "/index.html" ? caches.match("/", { ignoreSearch: true }) : undefined);
          });
        })
    );
    return;
  }

  // Same-origin data JSON, icons, and static assets: Cache-first / Stale-While-Revalidate ignoring cache-bust params
  if (isSameOrigin) {
    const cleanKey = urlObj.pathname.startsWith("/data/") ? stripQueryForData(urlObj) : req;
    event.respondWith(
      caches.match(cleanKey, { ignoreSearch: true }).then(function(cached) {
        const networkFetch = fetch(req)
          .then(function(networkRes) {
            if (networkRes && networkRes.ok) {
              const copy = networkRes.clone();
              caches.open(SHELL_CACHE).then(function(cache) {
                cache.put(cleanKey, copy);
              }).catch(function() {});
            }
            return networkRes;
          })
          .catch(function() {
            return cached;
          });
        return cached || networkFetch;
      })
    );
    return;
  }

  // Known external CDN styles, scripts, fonts, and game imagery: Stale-While-Revalidate
  if (RUNTIME_ASSET_HOSTS.indexOf(urlObj.hostname) !== -1) {
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(function(cache) {
        return cache.match(req).then(function(cached) {
          const networkFetch = fetch(req)
            .then(function(networkRes) {
              if (networkRes && (networkRes.ok || networkRes.type === "opaque")) {
                cache.put(req, networkRes.clone()).catch(function() {});
              }
              return networkRes;
            })
            .catch(function() {
              return cached;
            });
          return cached || networkFetch;
        });
      })
    );
  }
});
