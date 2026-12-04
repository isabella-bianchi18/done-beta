/* Done! - service worker (SYNC-PLAN-0.1.9 R3; REM-8, REM-9, TECH-DESIGN 2.7, old bug B11).
 * Its scope is this app's own folder, so it never touches the old app beside it on the same github.io address.
 * Offline start: the app's own files, network first, from a cache named dbeta-cache-<version>. It only ever deletes
 * caches whose name starts with dbeta-cache- (the old app's caches survive), and never caches anything from another
 * address (api.github.com included). Push: shows the reminder; a tap opens or focuses the app.
 * Registered by ui.js only on https (not from a file). */
'use strict';
importScripts('core.js'); // VERSION and the cache prefix; a new core.js (new version) also updates this worker
const C = self.DoneCore, PREFIX = C.STORAGE.cachePrefix, CACHE = PREFIX + C.VERSION;
const FILES = ['./', 'index.html', 'core.js', 'sync.js', 'ui.js', 'styles.css', 'manifest.json', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
const scopeUrl = () => new URL('./', self.location.href).href;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).catch(() => { /* offline at install: the next visit fills it */ }).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.indexOf(PREFIX) === 0 && k !== CACHE).map(k => caches.delete(k)))) // only our own old caches (B11)
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || req.url.indexOf(scopeUrl()) !== 0) return; // another address or another app: not ours
  e.respondWith(fetch(req).then(res => {
    if (res && res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {}); }
    return res;
  }).catch(() => caches.open(CACHE).then(c => c.match(req, { ignoreSearch: true })).then(m => m || (req.mode === 'navigate' ? caches.open(CACHE).then(c => c.match('index.html')) : undefined))
    .then(m => m || Response.error())));
});
self.addEventListener('push', e => { // REM-9: title = the task name; each task's notification separate (tag) and it rings again (renotify)
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: e.data ? e.data.text() : '' }; }
  const title = String(d.title || 'Done!').slice(0, 120);
  e.waitUntil(self.registration.showNotification(title, { body: String(d.body || 'Reminder from your task list.').slice(0, 200), tag: String(d.tag || d.taskId || 'done'), renotify: true, icon: 'icon-192.png', data: { url: scopeUrl() } }));
});
self.addEventListener('notificationclick', e => { // REM-9: a tap opens the app (or brings it forward)
  e.notification.close();
  const target = scopeUrl();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const open = list.find(w => w.url.indexOf(target) === 0);
    return open ? open.focus() : self.clients.openWindow(target);
  }));
});
