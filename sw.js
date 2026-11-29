// Service worker: deixa o app abrir sem internet e atualiza sozinho quando há versão nova.
const V = "pwc-v8";
const CORE = ["./", "index.html", "platform.js", "firebase-config.js", "manifest.webmanifest",
  "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "icons/favicon-32.png"];
const INDEX = new URL("index.html", self.location).href;

self.addEventListener("install", e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET") return;
  if (url.origin === location.origin && url.pathname.includes("/api/")) return;   // IA: sempre online
  const fonts = url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com";
  if (url.origin !== location.origin && !fonts) return;                             // Firebase etc.: direto na rede
  if (req.mode === "navigate") {                                                    // página: rede primeiro, cópia se offline
    e.respondWith(fetch(req).then(r => { const cp = r.clone(); caches.open(V).then(c => c.put(INDEX, cp)); return r; })
      .catch(() => caches.match(INDEX)));
    return;
  }
  e.respondWith(caches.match(req).then(hit => {                                     // arquivos: cópia na hora, atualiza por trás
    const net = fetch(req).then(r => { if (r.ok || r.type === "opaque") { const cp = r.clone(); caches.open(V).then(c => c.put(req, cp)); } return r; }).catch(() => hit);
    return hit || net;
  }));
});
