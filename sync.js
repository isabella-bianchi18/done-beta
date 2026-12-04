/* Done! - the sync client (SYNC-PLAN-0.1.9 S4, S6). The only code that talks to the network.
 * It reads and writes the private repository (done-beta-data) through GitHub's REST API with the key she pasted.
 * Rules (merge, safety question, shards) are core.js's; this file only moves shards. Loaded by index.html as a classic
 * script (global DoneSync) and by the tests in Node with a fake fetch. It never logs a request, a reply or the key. */
(function (root) {
'use strict';
const API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const FIRST_PUSH_MS = 2000, PUSH_GAP_MS = 3000, PUSH_CEILING_PER_HOUR = 300, SERVER_BACKOFF_MS = 30000, RATE_DEFAULT_MS = 60000;
const TREE_BATCH_BYTES = 900000; // tree requests stay well under GitHub's request size
const KEEPALIVE_MAX = 60000;     // a request sent while the page is being hidden must be under 64 KB to use keepalive
const LOG_KEEP = 10;

const enc = s => new TextEncoder().encode(s);
function b64utf8(s) { // base64 of UTF-8 (sync-prep note 4: never btoa on the raw string)
  if (typeof Buffer !== 'undefined' && typeof window === 'undefined') return Buffer.from(s, 'utf8').toString('base64');
  const u = enc(s); let bin = ''; for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(bin);
}
function unb64utf8(s) {
  s = String(s || '').replace(/\s/g, '');
  if (typeof Buffer !== 'undefined' && typeof window === 'undefined') return Buffer.from(s, 'base64').toString('utf8');
  const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(u);
}
/** The git id of a file's text (sha1 of "blob <bytes>\0<bytes>"), so an unchanged shard is never uploaded. */
async function gitSha(text) {
  const body = enc(text), head = enc('blob ' + body.length + '\0'), all = new Uint8Array(head.length + body.length);
  all.set(head); all.set(body, head.length);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return Array.from(h, b => b.toString(16).padStart(2, '0')).join('');
}
class SyncError extends Error { constructor(kind, status, wait) { super(kind); this.kind = kind; this.status = status || 0; this.wait = wait || 0; } }

/**
 * o.fetch, o.getKey() (ui.js secretGet), o.repo 'owner/name', o.branch ('main'), o.core (DoneCore), o.getDb(),
 * o.now() (ms), o.deviceName(), o.loadState()/o.saveState(st) (this device's dbeta.syncstate),
 * o.hooks: { merged(result), question(q), replace(remoteDb, why) -> Promise, changed(), status(status) }
 */
function makeSync(o) {
  const C = o.core, branch = o.branch || 'main', hooks = o.hooks || {}, now = o.now || (() => Date.now());
  const base = API + '/repos/' + String(o.repo || '').split('/').map(encodeURIComponent).join('/');
  const blank = () => ({ repo: o.repo, epoch: '', head: null, tree: null, etag: null, blobs: {}, metaText: null, log: [] });
  let st = Object.assign(blank(), (o.loadState && o.loadState()) || {});
  if (st.repo !== o.repo) st = blank();
  const status = { kind: 'idle', at: 0, sent: 0, received: 0 };
  let busy = null, pausedKey = false, pausedUntil = 0, firstChange = 0, lastPush = 0, pushTimes = [], pending = null, emptyRemote = false;

  const save = () => { if (o.saveState) o.saveState(st); };
  function setStatus(kind, extra) {
    Object.assign(status, { kind, at: now() }, extra || {});
    if (hooks.status) hooks.status(Object.assign({}, status));
  }
  function logEvent(kind, sent, received) { st.log = [{ at: now(), kind, sent: sent || 0, received: received || 0 }].concat(st.log || []).slice(0, LOG_KEEP); save(); }
  const ready = () => !!o.getKey() && !pausedKey && now() >= pausedUntil && !!o.repo;

  async function req(method, path, body, x) {
    x = x || {};
    const key = o.getKey();
    const headers = { Authorization: 'Bearer ' + key, 'X-GitHub-Api-Version': API_VERSION, Accept: x.accept || 'application/vnd.github+json' };
    if (x.inm) headers['If-None-Match'] = x.inm;
    const init = { method, headers, cache: 'no-store' };
    if (body != null) { init.body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    if (x.keepalive && (!init.body || init.body.length < KEEPALIVE_MAX)) init.keepalive = true;
    let r;
    try { r = await o.fetch(path.indexOf('https://') === 0 ? path : base + path, init); }
    catch (e) { throw new SyncError('offline'); }
    return r;
  }
  function failure(r) { // what a refused request means; never the reply's text (it can echo the request, T2)
    const s = r.status, h = k => (r.headers && r.headers.get ? r.headers.get(k) : null);
    if (s === 401) return new SyncError('key', s);
    if (s === 429 || (s === 403 && (h('x-ratelimit-remaining') === '0' || h('retry-after')))) {
      const ra = +h('retry-after'), reset = +h('x-ratelimit-reset');
      return new SyncError('rate', s, ra > 0 ? ra * 1000 : reset > 0 ? Math.max(1000, reset * 1000 - now()) : RATE_DEFAULT_MS);
    }
    if (s === 403) return new SyncError('key', s); // the key can't reach this storage
    if (s === 404) return new SyncError('repo', s);
    if (s === 409 || s === 422) return new SyncError('conflict', s);
    return new SyncError('server', s);
  }
  async function getJson(path, x) { const r = await req('GET', path, null, x); if (!r.ok) throw failure(r); return r.json(); }
  async function blobText(sha) { const j = await getJson('/git/blobs/' + sha); return j.encoding === 'base64' ? unb64utf8(j.content) : String(j.content || ''); }

  /** One operation at a time; a second call while one runs waits for it and does nothing more. */
  function run(fn) {
    if (busy) return busy;
    busy = (async () => {
      try { await fn(); if (!pending && status.kind !== 'ok') setStatus('ok'); else if (!pending) status.at = now(); }
      catch (e) {
        if (!(e instanceof SyncError)) { setStatus('server'); logEvent('server'); return; }
        if (e.kind === 'key') pausedKey = true;               // no request every 3 s with a refused key (X11)
        if (e.kind === 'rate') pausedUntil = now() + e.wait;  // wait for retry-after / the reset time; nothing is dropped
        if (e.kind === 'server') pausedUntil = now() + SERVER_BACKOFF_MS;
        if (status.kind !== e.kind) logEvent(e.kind);
        setStatus(e.kind, { code: e.status });
      } finally { busy = null; }
    })();
    return busy;
  }

  // ---------------------------------------------------------------- reading
  async function doCheck() {
    const db = o.getDb();
    if (st.epoch && st.epoch !== db.epoch) { st.head = null; st.tree = null; st.etag = null; st.blobs = {}; st.metaText = null; } // after an import or restore: read everything again
    const r = await req('GET', '/commits/' + encodeURIComponent(branch), null, { accept: 'application/vnd.github.sha', inm: st.head ? st.etag : null });
    if (r.status === 304) return;
    if (r.status === 409) { // an empty repository: nothing stored yet (and nothing this device remembers about it holds)
      emptyRemote = true; st.head = null; st.tree = null; st.blobs = {}; st.etag = null; st.metaText = null;
      return decide({ empty: true }, null);
    }
    if (!r.ok) throw failure(r);
    emptyRemote = false;
    const sha = String(await r.text()).trim();
    st.etag = r.headers.get('etag');
    if (sha === st.head) return;
    return pullAt(sha);
  }
  async function readTree(sha) {
    const t = await getJson('/git/trees/' + sha + '?recursive=1');
    return { sha: t.sha, entries: (t.tree || []).filter(e => e.type === 'blob' && /^data\/[^/]+\.json$/.test(e.path)) };
  }
  async function pullAt(sha) {
    const db = o.getDb(), tree = await readTree(sha), known = st.head ? st.blobs : {};
    const files = {};
    for (const e of tree.entries) if (known[e.path] !== e.sha) files[e.path] = await blobText(e.sha); // only what changed (X10)
    if (!files['data/meta.json'] && st.metaText) files['data/meta.json'] = st.metaText;
    let remote = C.fromShards(files, db.deviceId);
    if (remote.epoch !== db.epoch && Object.keys(files).length < tree.entries.length) { // another dataset: read all of it for the question
      for (const e of tree.entries) if (!(e.path in files)) files[e.path] = await blobText(e.sha);
      remote = C.fromShards(files, db.deviceId);
    }
    return decide(remote, { sha, tree: tree.sha, entries: tree.entries, metaText: files['data/meta.json'] || null });
  }
  function commitView(view) {
    if (!view) return;
    st.head = view.sha; st.tree = view.tree; st.blobs = {}; view.entries.forEach(e => { st.blobs[e.path] = e.sha; });
    if (view.metaText) st.metaText = view.metaText;
    st.epoch = o.getDb().epoch; save();
  }
  async function decide(remote, view) {
    const db = o.getDb(), q = C.syncCheck(db, remote);
    if (!q) {
      const res = C.mergeRecords(db, remote);
      commitView(view);
      status.received += res.applied;
      if (res.applied || res.sharedChanged) { logEvent('ok', 0, res.applied); if (hooks.merged) hooks.merged(res); }
      return;
    }
    if (q.reason === 'empty-remote' && !(q.local.tasks || q.local.liveEntries)) return pushAll(view, false); // nothing here either: just start the storage
    if (q.reason === 'fresh') { // this device has nothing yet: take the other copy without asking (U3.1)
      if (hooks.replace) await hooks.replace(remote, 'fresh');
      commitView(view); logEvent('ok', 0, q.remote.entries);
      return;
    }
    pending = { q, remote, view }; // epoch, loss or empty-remote with data here: everything waits for her answer (SYNC-6)
    setStatus('question');
    if (hooks.question) hooks.question(q);
  }

  // ---------------------------------------------------------------- writing (N7: one commit per push)
  async function commitFiles(changes, deletes, x) {
    let tree = st.tree;
    const batches = []; let cur = [], size = 0;
    changes.forEach(c => { if (cur.length && size + c.content.length > TREE_BATCH_BYTES) { batches.push(cur); cur = []; size = 0; } cur.push(c); size += c.content.length; });
    if (cur.length || deletes.length) batches.push(cur);
    for (let i = 0; i < batches.length; i++) {
      const entries = batches[i].map(c => ({ path: c.path, mode: '100644', type: 'blob', content: c.content }));
      if (i === 0) deletes.forEach(p => entries.push({ path: p, mode: '100644', type: 'blob', sha: null }));
      const r = await req('POST', '/git/trees', { base_tree: tree, tree: entries }, x);
      if (!r.ok) throw failure(r);
      tree = (await r.json()).sha;
    }
    const name = (o.deviceName && o.deviceName()) || 'a device';
    const cr = await req('POST', '/git/commits', { message: 'Done! sync from ' + String(name).slice(0, 40), tree, parents: [st.head] }, x);
    if (!cr.ok) throw failure(cr);
    const commit = (await cr.json()).sha;
    const pr = await req('PATCH', '/git/refs/heads/' + encodeURIComponent(branch), { sha: commit, force: false }, x);
    if (pr.status === 422 || pr.status === 409) return false; // the other device pushed first: re-read, merge, try again
    if (!pr.ok) throw failure(pr);
    st.head = commit; st.tree = tree; st.etag = null;
    changes.forEach(c => { st.blobs[c.path] = c.sha; if (c.path === 'data/meta.json') st.metaText = c.content; });
    deletes.forEach(p => { delete st.blobs[p]; });
    st.epoch = o.getDb().epoch; save();
    return true;
  }
  const revOf = (db, key) => {
    if (key === 'meta:shared') return JSON.stringify(C.sharedOf(db).v);
    const i = key.indexOf(':'), coll = key.slice(0, i), id = key.slice(i + 1), r = coll === 'settings' ? db.settings : db[coll] && db[coll][id];
    return r ? r.rev : null;
  };
  function clearDirty(db, snap) { // only what didn't change again while the upload was on its way
    let n = 0;
    Object.keys(snap).forEach(k => { if (revOf(db, k) === snap[k]) { delete db.meta.dirty[k]; n++; } });
    if (n) { db._unsaved['head:db'] = 1; if (hooks.changed) hooks.changed(); }
  }
  async function changedFiles(files) {
    const out = [];
    for (const p of Object.keys(files)) { const sha = await gitSha(files[p]); if (st.blobs[p] !== sha) out.push({ path: p, content: files[p], sha }); }
    return out;
  }
  async function doPush(x) {
    if (pending) return;
    if (!st.head) { await doCheck(); if (pending || !st.head) return; }
    for (let attempt = 0; attempt < 3; attempt++) {
      const db = o.getDb(), keys = Object.keys(db.meta.dirty);
      if (!keys.length) return;
      const snap = {}; keys.forEach(k => { snap[k] = revOf(db, k); });
      const changes = await changedFiles(C.shardFiles(db, true));
      if (!changes.length) { clearDirty(db, snap); return; }
      if (await commitFiles(changes, [], x)) { clearDirty(db, snap); status.sent += changes.length; logEvent('ok', changes.length, 0); return; }
      await doCheck(); // 422: merge what the other device pushed (U4.5), then send again
      if (pending) return;
    }
    throw new SyncError('conflict');
  }
  /** Upload this device's whole dataset: the first device, or "Keep this device's data" (a new epoch replaces every shard). */
  async function pushAll(view, replace) {
    const db = o.getDb(), snap = {}; Object.keys(db.meta.dirty).forEach(k => { snap[k] = revOf(db, k); });
    const files = C.shardFiles(db, false);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!st.head && !view) { // an empty repository: the first file makes the first commit
        const r = await req('PUT', '/contents/data/meta.json', { message: 'Done! sync: first upload', content: b64utf8(files['data/meta.json']) });
        if (r.status === 409 || r.status === 422) { await refreshHead(); continue; }
        if (!r.ok) throw failure(r);
        const j = await r.json();
        st.head = j.commit.sha; st.tree = j.commit.tree.sha; st.blobs = { 'data/meta.json': j.content.sha }; st.metaText = files['data/meta.json'];
      } else if (view && !st.head) commitView(view);
      if (!replace && st.epoch && st.epoch !== db.epoch) st.blobs = {};
      const changes = await changedFiles(files);
      const deletes = replace ? Object.keys(st.blobs).filter(p => !(p in files)) : [];
      if (!changes.length && !deletes.length) break;
      if (await commitFiles(changes, deletes)) { status.sent += changes.length; break; }
      await refreshHead(); view = null;
      if (attempt === 2) throw new SyncError('conflict');
    }
    Object.keys(snap).forEach(k => { if (revOf(db, k) === snap[k]) delete db.meta.dirty[k]; });
    db._unsaved['head:db'] = 1; st.epoch = db.epoch; emptyRemote = false; save();
    logEvent('ok', Object.keys(files).length, 0);
    if (hooks.changed) hooks.changed();
  }
  async function refreshHead() { // where the branch is now, without merging (used only when replacing everything)
    const r = await req('GET', '/commits/' + encodeURIComponent(branch), null, { accept: 'application/vnd.github.sha' });
    if (r.status === 409) { st.head = null; st.tree = null; st.blobs = {}; return; }
    if (!r.ok) throw failure(r);
    const sha = String(await r.text()).trim(), t = await readTree(sha);
    st.head = sha; st.tree = t.sha; st.blobs = {}; t.entries.forEach(e => { st.blobs[e.path] = e.sha; });
  }

  // ---------------------------------------------------------------- what ui.js calls
  const api = {
    status, PUSH_CEILING_PER_HOUR, uploadCeilingPerHour: PUSH_CEILING_PER_HOUR,
    get pending() { return pending ? pending.q : null; },
    get log() { return (st.log || []).slice(); },
    get paused() { return pausedKey ? 'key' : now() < pausedUntil ? 'wait' : ''; },
    /** Settings → Connect: the key works, the storage exists, is private (N9) and can be written. Nothing is saved here. */
    async connect(key) {
      let r;
      try { r = await o.fetch(base, { method: 'GET', cache: 'no-store', headers: { Authorization: 'Bearer ' + key, 'X-GitHub-Api-Version': API_VERSION, Accept: 'application/vnd.github+json' } }); }
      catch (e) { return { ok: false, reason: 'offline' }; }
      if (!r.ok) { const f = failure(r); return { ok: false, reason: f.kind === 'repo' ? 'repo' : f.kind }; }
      const j = await r.json();
      if (j.private !== true) return { ok: false, reason: 'public' };
      if (!j.permissions || j.permissions.push !== true) return { ok: false, reason: 'readonly' };
      const exp = r.headers.get('github-authentication-token-expiration');
      return { ok: true, expires: exp ? exp.trim() : null };
    },
    /** The 3-second "has anything changed?" check (Q3): one conditional request; only changed shards are downloaded. */
    check() { return pending || !ready() ? Promise.resolve() : run(doCheck); },
    push(x) { return pending || !ready() ? Promise.resolve() : run(() => doPush(x)); },
    syncNow() { pausedKey = false; pausedUntil = 0; return run(async () => { await doCheck(); if (!pending) await doPush(); }); },
    /** A change was made here: the first upload goes about 2 s later, then at most one every 3 s (0.1.11 change 12; was 10 s), never over 300 an hour. */
    changed() { if (!firstChange) firstChange = now(); },
    async tick(x) {
      const db = o.getDb(); if (!db || !Object.keys(db.meta.dirty).length) { firstChange = 0; return; }
      if (!firstChange) firstChange = now();
      const t = now(); pushTimes = pushTimes.filter(p => t - p < 3600000);
      if (pending || !ready() || busy || t - firstChange < FIRST_PUSH_MS || t - lastPush < PUSH_GAP_MS || pushTimes.length >= PUSH_CEILING_PER_HOUR) return;
      lastPush = t; pushTimes.push(t);
      await run(() => doPush(x));
      if (!Object.keys(o.getDb().meta.dirty).length) firstChange = 0;
    },
    /** Push right away, ignoring the 2 s batching: the app being hidden (keepalive) and the day change (DAY-11). */
    pushNow(x) {
      if (pending || !ready() || !Object.keys(o.getDb().meta.dirty).length) return Promise.resolve();
      lastPush = now(); pushTimes.push(lastPush); return run(() => doPush(x));
    },
    /** Her answer to the safety question: 'other' (use the other copy), 'mine' (keep this device's data), 'upload' (empty storage). */
    resolve(choice) {
      const p = pending; if (!p) return Promise.resolve();
      pending = null; setStatus('idle');
      if (choice === 'later') { pending = p; setStatus('question'); return Promise.resolve(); }
      return run(async () => {
        if (choice === 'other') { if (hooks.replace) await hooks.replace(p.remote, 'other'); commitView(p.view); logEvent('ok', 0, p.q.remote ? p.q.remote.entries : 0); return; }
        if (choice === 'mine') C.startEpoch(o.getDb());
        await pushAll(p.view, choice === 'mine' || p.q.reason === 'epoch');
      });
    },
    setKey() { pausedKey = false; pausedUntil = 0; },
    /** "Forget on this device": what this device knew about the storage goes too (the key is ui.js's to forget). */
    forget() { st = blank(); save(); pending = null; pausedKey = false; setStatus('idle'); },
    get emptyRemote() { return emptyRemote; },
    _state: () => st
  };
  return api;
}

const DoneSync = { makeSync, gitSha, b64utf8, unb64utf8, API, API_VERSION };
root.DoneSync = DoneSync;
if (typeof module !== 'undefined' && module.exports) module.exports = DoneSync;
})(typeof window !== 'undefined' ? window : globalThis);
