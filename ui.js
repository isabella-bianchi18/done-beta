/* Done! Beta - screens and gestures. Every rule lives in core.js (DoneCore); this file draws and listens. */
(function () {
'use strict';
const C = window.DoneCore, esc = C.esc;
const $ = id => document.getElementById(id);

// ---------------------------------------------------------------- device settings (never synced)
function loadDevice() {
  let d = {};
  try { d = JSON.parse(localStorage.getItem(C.STORAGE.lsDevice) || '{}') || {}; } catch (e) { d = {}; }
  d.deviceId = d.deviceId || C.rid('dev');
  d.collapsed = d.collapsed || {};
  d.recurSort = d.recurSort || 'due';
  return d;
}
function storedDevice() { try { return JSON.parse(localStorage.getItem(C.STORAGE.lsDevice) || '{}') || {}; } catch (e) { return {}; } }
// review B1: the running timer in storage is only ever written by timerSave, so a window holding an old copy
// (another window started or stopped it) never overwrites it when it saves its other settings.
function saveDevice() { if (WIPED) return; try { localStorage.setItem(C.STORAGE.lsDevice, JSON.stringify(Object.assign({}, S.device, { timer: storedDevice().timer || null }))); } catch (e) { /* tiny; ignore */ } }
// ---------------------------------------------------------------- the sync key (K1): the only code that touches dbeta.secret.
// It is never put in S.db, S.device, the page, a backup, an export or a log; the network layer asks for it through secretGet.
function secretGet() { try { const v = JSON.parse(localStorage.getItem(C.STORAGE.lsSecret) || 'null'); return v && typeof v.key === 'string' ? v.key : ''; } catch (e) { return ''; } }
function secretSet(key) { try { localStorage.setItem(C.STORAGE.lsSecret, JSON.stringify({ key: String(key) })); return true; } catch (e) { return false; } }
function secretForget() { try { localStorage.removeItem(C.STORAGE.lsSecret); } catch (e) { /* nothing stored */ } }
// M1 (N2): the last category used is this device's; the old synced value is read once, until this device picks one
const lastCat = () => S.device.lastCategory || (S.db && S.db.settings.lastCategory) || 'growth';
const KEY_REFUSED = 'That looks like a sync key. It wasn\'t saved.'; // T3
const failMsg = e => (e && e.code === 'looks-like-key' ? KEY_REFUSED : 'Something went wrong, nothing was changed');

const S = {
  db: null, device: loadDevice(), tab: 'plan', pcat: 'all', ptab: 'today', more: 'menu', // PLAN-1: the app opens on Plan
  F: { cats: [], types: [], archived: false }, q: '', viewDay: '', expanded: {},
  saveError: '', detail: null, importPreview: null, openSteps: {}, backups: [], backupNote: '', restorePreview: null
};
let WIPED = false, syncAbort = null; // 0.1.16 change 1: once a reset starts nothing is saved or synced from this tab again (it reloads)
const resetHour = () => S.db.settings.resetHour;
const today = () => C.dayFor(new Date(), resetHour());

// ---------------------------------------------------------------- storage: IndexedDB, one row per record
const Store = {
  mode: 'memory', idb: null,
  open() {
    return new Promise(res => {
      if (!window.indexedDB || location.hash === '#smoke') { this.mode = 'ls'; return res(); } // the headless smoke check runs on fallback storage
      let req;
      try { req = indexedDB.open(C.STORAGE.idbName, 1); } catch (e) { this.mode = 'ls'; return res(); }
      req.onupgradeneeded = () => req.result.createObjectStore(C.STORAGE.idbStore, { keyPath: 'key' });
      req.onsuccess = () => { this.idb = req.result; this.mode = 'idb'; res(); };
      req.onerror = () => { this.mode = 'ls'; res(); };
      req.onblocked = () => { this.mode = 'ls'; res(); };
    });
  },
  loadAll() {
    if (this.mode === 'ls') {
      const t = localStorage.getItem(C.STORAGE.lsFallback);
      return Promise.resolve(t ? JSON.parse(t) : []);
    }
    return new Promise((res, rej) => {
      const r = this.idb.transaction(C.STORAGE.idbStore, 'readonly').objectStore(C.STORAGE.idbStore).getAll();
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  },
  write(rows, replaceAll) {
    if (WIPED) return; // 0.1.16 change 1
    if (this.mode === 'ls') {
      try { localStorage.setItem(C.STORAGE.lsFallback, C.serialize(S.db)); saveOk(); } catch (e) { saveFailed(e); }
      return;
    }
    // review should-fix 3: a failed write puts its rows back (or asks for a full write), so the next save retries them
    const failed = e => { C.putBackUnsaved(S.db, rows, replaceAll); saveFailed(e); };
    let tx;
    try { tx = this.idb.transaction(C.STORAGE.idbStore, 'readwrite'); } catch (e) { failed(e); return; }
    const os = tx.objectStore(C.STORAGE.idbStore);
    if (replaceAll) os.clear();
    rows.forEach(r => { if (r.value) os.put({ key: r.key, value: r.value }); else os.delete(r.key); });
    tx.oncomplete = saveOk;
    tx.onabort = tx.onerror = () => failed(tx.error);
  }
};
// ---------------------------------------------------------------- daily backups (BAK-*): a separate database that never syncs
const Backups = {
  idb: null,
  req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
  done(tx) { return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onabort = tx.onerror = () => rej(tx.error || new Error('aborted')); }); },
  open() {
    return new Promise(res => {
      if (Store.mode !== 'idb') return res(false);
      const r = indexedDB.open(C.STORAGE.idbBackups, 1);
      r.onupgradeneeded = () => { r.result.createObjectStore(C.STORAGE.idbBackupMeta, { keyPath: 'id' }); r.result.createObjectStore(C.STORAGE.idbBackupData, { keyPath: 'id' }); };
      r.onsuccess = () => { this.idb = r.result; res(true); };
      r.onerror = r.onblocked = () => res(false);
    });
  },
  list() { return this.req(this.idb.transaction(C.STORAGE.idbBackupMeta).objectStore(C.STORAGE.idbBackupMeta).getAll()); },
  data(id) { return this.req(this.idb.transaction(C.STORAGE.idbBackupData).objectStore(C.STORAGE.idbBackupData).get(id)); },
  put(b) {
    const tx = this.idb.transaction([C.STORAGE.idbBackupMeta, C.STORAGE.idbBackupData], 'readwrite');
    const meta = Object.assign({}, b); delete meta.data;
    tx.objectStore(C.STORAGE.idbBackupMeta).put(meta); tx.objectStore(C.STORAGE.idbBackupData).put({ id: b.id, data: b.data });
    return this.done(tx);
  },
  drop(ids) {
    if (!ids.length) return Promise.resolve();
    const tx = this.idb.transaction([C.STORAGE.idbBackupMeta, C.STORAGE.idbBackupData], 'readwrite');
    ids.forEach(id => { tx.objectStore(C.STORAGE.idbBackupMeta).delete(id); tx.objectStore(C.STORAGE.idbBackupData).delete(id); });
    return this.done(tx);
  }
};
async function maybeBackup() { // BAK-1: once a day, at the first open after the reset
  if (!Backups.idb) return;
  try {
    let list = await Backups.list();
    const day = today();
    if (!C.backupDue(list, day, S.db)) { S.backups = C.pruneBackups(list).keep; return; }
    const b = C.backupOf(S.db, day, new Date());
    try { await Backups.put(b); }
    catch (e) { // BAK-3: if space is short, drop the oldest backup first and say so
      const o = C.backupToDropForSpace(list), oldest = o ? [o] : [];
      if (!oldest.length) throw e;
      await Backups.drop(oldest.map(x => x.id)); list = list.filter(x => x.id !== oldest[0].id);
      await Backups.put(b);
      toast('🗄 Storage is low: removed the oldest backup (' + C.fmtDay(oldest[0].day, day) + ') to keep today\'s');
    }
    list = list.filter(x => x.id !== b.id).concat([Object.assign({}, b, { data: undefined })]);
    const p = C.pruneBackups(list);
    await Backups.drop(p.drop.map(x => x.id));
    S.backups = p.keep;
  } catch (e) {
    S.backupNote = 'Couldn\'t keep today\'s backup: ' + (e && e.name === 'QuotaExceededError' ? 'storage is full.' : 'the browser refused (' + (e && e.name || 'error') + ').');
    toast('⚠️ ' + S.backupNote);
  }
}

function save() {
  if (WIPED) return;
  if (SY && Object.keys(S.db.meta.dirty).length) { syncKick('change'); renderSyncBits(); } // first, so a second tab's "changed" goes out once this write is stored; 0.1.11 change 15: "Syncing..." at once
  if (S.db._needFullSave) return saveAll(); Store.write([C.headerRow(S.db)].concat(C.takeUnsaved(S.db)));
}
function saveAll() { if (WIPED) return; S.db._needFullSave = false; C.takeUnsaved(S.db); Store.write(C.allRows(S.db), true); }
function saveOk() {
  if (S.saveError) { S.saveError = ''; renderBanners(); }
  if (S.syncTellPending) { S.syncTellPending = false; syncPost({ t: S.syncHolder ? 'reload' : 'changed' }); } // N8: the syncing tab sends it; the others show it
}
function saveFailed(err) {
  const full = err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || err)));
  S.saveError = full
    ? '⚠️ Not saved: this device\'s storage is full. Your changes stay while the app is open. Free up some space on the device, then make any change to save again.'
    : '⚠️ Not saved: the browser refused to store your data (' + esc(err && err.name || 'unknown error') + '). Your changes stay while the app is open.';
  renderBanners();
}

// ---------------------------------------------------------------- actions with undo
function act(label, fn, toastMsg, opts) {
  let out;
  try { out = C.transact(S.db, label, fn); } catch (e) { toast(failMsg(e)); if (!e || e.code !== 'looks-like-key') console.error(e); render(); return null; }
  save(); render();
  if (toastMsg) toast(typeof toastMsg === 'function' ? toastMsg(out.result) : toastMsg, Object.assign({ undo: () => doUndo(out.tx) }, opts || {}));
  checkAchievements(); // A5: once per change
  return out;
}
function doUndo(tx) {
  const r = C.undo(S.db, tx);
  if (!r.ok) { toast(r.message || 'Nothing to undo'); return; }
  save(); render(); refreshDetail(); toast('↩️ Undone'); checkAchievements(); // an undone badge is lost again (Q1)
}

// ---------------------------------------------------------------- toasts
let toastTimer = null;
function toast(msg, o) {
  o = o || {};
  const el = $('toasts');
  const btns = (o.undo ? '<button data-toast="undo">Undo</button>' : '') + (o.action ? '<button data-toast="action">' + esc(o.action.label) + '</button>' : '');
  el.innerHTML = '<div class="toast"><span>' + esc(msg) + '</span>' + btns + '</div>';
  el.onclick = e => {
    const b = e.target.closest('[data-toast]'); if (!b) return;
    el.innerHTML = '';
    if (b.dataset.toast === 'undo') o.undo(); else o.action.fn();
  };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.innerHTML = ''; }, o.undo || o.action ? 10000 : 4000); // NAV-8
}
// 0.1.7 (Isabella, Dec 2; replaces the toastfree-1253 free-spot and docking rule): every toast shows in one fixed spot,
// bottom-centred just above the tab bar (styles.css #toasts). It may cover what is under it while it shows; it never moves.
function buzz() { if (navigator.vibrate) navigator.vibrate(15); }

// ---------------------------------------------------------------- themes, confetti and sounds (sync-prep T1/T2; THM-1..5, SET-2, SET-8)
// The theme is this device's choice (dbeta.device), never synced (SYNC-8). Confetti and sounds are the old app's own,
// and play the same with "reduce motion" on (Isabella, Q14: as the old app does).
const curTheme = () => C.resolveTheme(S.device.theme || 'default', new Date());
function applyTheme() {
  const name = curTheme(), vars = C.themeVars(name), st = document.documentElement.style, all = C.themeVars('fall');
  Object.keys(all).forEach(k => st.removeProperty(k)); st.colorScheme = '';
  if (vars) { Object.keys(vars).forEach(k => st.setProperty(k, vars[k])); st.colorScheme = 'light'; }
  document.documentElement.classList.toggle('theme-dark', name === 'dark'); // 0.1.18 change 1: the app's dark colours whatever the phone's setting
  let m = document.querySelector('meta[name="theme-color"]'); if (!m) { m = document.createElement('meta'); m.name = 'theme-color'; document.head.appendChild(m); }
  m.content = vars ? vars['--accent'] : (name === 'dark' || matchMedia('(prefers-color-scheme: dark)').matches ? '#111318' : '#f9fafb'); // SET-8: the phone's status bar follows
  // 0.1.21 change 4: this device's Look as it was drawn, for index.html's head script to apply before the first paint (no flash
  // of the default). The phone-follows default stores nothing: the stylesheet already follows the phone.
  const bg = vars ? vars['--bg'] : name === 'dark' ? '#111318' : '';
  st.background = bg;
  try { if (vars || name === 'dark') localStorage.setItem('dbeta.look', JSON.stringify({ vars, dark: name === 'dark', bg, meta: m.content })); else localStorage.removeItem('dbeta.look'); } catch (e) { /* private mode: the page just draws as before */ }
  S.themeShown = name;
}
let AUDIO = null; // THM-5: one audio context for the whole session (a new one per sound stopped working after ~6)
function ac() {
  if (!AUDIO) { const A = window.AudioContext || window.webkitAudioContext; if (!A) throw new Error('no audio'); AUDIO = new A(); S.audioMade = (S.audioMade || 0) + 1; }
  if (AUDIO.state === 'suspended') AUDIO.resume();
  return AUDIO;
}
function osc(c, type, f, t, dur, vol) { const o = c.createOscillator(), g = c.createGain(); o.connect(g); g.connect(c.destination); o.type = type; o.frequency.setValueAtTime(f, t); g.gain.setValueAtTime(vol || 0.3, t); g.gain.exponentialRampToValueAtTime(0.01, t + dur); o.start(t); o.stop(t + dur); }
function noiseBurst(c, dur, ft, ff, vol) {
  const n = Math.floor(c.sampleRate * dur), b = c.createBuffer(1, n, c.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2);
  const s = c.createBufferSource(); s.buffer = b; const fl = c.createBiquadFilter(); fl.type = ft; fl.frequency.value = ff;
  const g = c.createGain(); g.gain.setValueAtTime(vol, c.currentTime); g.gain.exponentialRampToValueAtTime(0.01, c.currentTime + dur);
  s.connect(fl); fl.connect(g); g.connect(c.destination); s.start(); s.stop(c.currentTime + dur);
}
function bellTone(c, t, f, vol) { [1, 2.4, 3.8, 5.4].forEach((k, i) => { const o = c.createOscillator(), g = c.createGain(); o.connect(g); g.connect(c.destination); o.type = 'sine'; o.frequency.setValueAtTime(f * k, t); g.gain.setValueAtTime(vol / (i + 1), t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.4 - i * 0.05); o.start(t); o.stop(t + 0.4); }); }
function wobble(c, f, rate, depth, peak, up, dur) { const o = c.createOscillator(), g = c.createGain(), l = c.createOscillator(), lg = c.createGain(), t = c.currentTime; o.connect(g); g.connect(c.destination); o.type = 'sine'; o.frequency.setValueAtTime(f, t); l.frequency.setValueAtTime(rate, t); l.connect(lg); lg.gain.setValueAtTime(depth, t); lg.connect(o.frequency); g.gain.setValueAtTime(0.001, t); g.gain.linearRampToValueAtTime(peak, t + up); g.gain.exponentialRampToValueAtTime(0.01, t + dur); l.start(); o.start(); o.stop(t + dur); l.stop(t + dur); }
const SOUNDS = { // the old app's sounds, one per theme
  default: c => [220, 330].forEach(f => osc(c, 'sine', f, c.currentTime, 0.4, 0.15)),
  fall: c => noiseBurst(c, 0.15, 'bandpass', 1200, 0.35),
  winter: c => [2200, 3300].forEach(f => osc(c, 'sine', f, c.currentTime, 0.3, 0.12)),
  spring: c => wobble(c, 2200, 14, 150, 0.22, 0.03, 0.25),
  summer: c => [1800, 2400, 3000, 3600].forEach((f, i) => osc(c, 'sine', f, c.currentTime + i * 0.03, 0.15, 0.12)),
  christmas: c => { for (let i = 0; i < 10; i++) bellTone(c, c.currentTime + Math.random() * 0.35, 1800 + Math.random() * 1400, 0.12); },
  halloween: c => wobble(c, 1200, 6, 40, 0.2, 0.1, 0.5),
  birthday: c => [523, 523, 784].forEach((f, i) => osc(c, 'square', f, c.currentTime + i * 0.12, i === 2 ? 0.3 : 0.1, 0.12))
};
function playThemeSound(name) { try { (SOUNDS[name] || SOUNDS.default)(ac()); } catch (e) { /* no audio here */ } }
const rnd = (a, b) => a + Math.random() * (b - a), pick = a => a[Math.floor(Math.random() * a.length)];
const PIECES = { // the old app's confetti per theme: [count, make(cv), draw(cx, p), step(p)] ; birthday balloons rise, the rest fall
  default: [50, cv => ({ x: rnd(0, cv.width), y: -10, vx: rnd(-3.5, 3.5), vy: rnd(2, 5), c: pick(['#a78bfa', '#7dd3fc', '#86efac', '#fcd34d', '#fca5a5', '#f9a8d4']), s: rnd(3, 10), r: rnd(0, 360), rv: rnd(-5, 5), g: 0.12 }),
    (cx, p) => cx.fillRect(-p.s / 2, -p.s / 3, p.s, p.s / 2)],
  fall: [28, cv => ({ x: rnd(0, cv.width), y: rnd(-220, -20), vy: rnd(1.6, 3.6), ds: rnd(0.01, 0.03), dp: rnd(0, 6.3), da: 1.5, c: pick(['#dc2626', '#ea580c', '#d97706', '#b45309', '#92400e', '#facc15']), s: rnd(8, 18), r: rnd(0, 360), rv: rnd(-1.5, 1.5) }),
    (cx, p) => { cx.beginPath(); cx.moveTo(0, -p.s / 2); cx.quadraticCurveTo(p.s / 2, 0, 0, p.s / 2); cx.quadraticCurveTo(-p.s / 2, 0, 0, -p.s / 2); cx.fill(); cx.strokeStyle = 'rgba(0,0,0,0.15)'; cx.lineWidth = 0.5; cx.beginPath(); cx.moveTo(0, -p.s / 2); cx.lineTo(0, p.s / 2); cx.stroke(); }],
  winter: [38, cv => ({ x: rnd(0, cv.width), y: rnd(-160, -20), vy: rnd(1.2, 2.8), ds: rnd(0.01, 0.04), dp: rnd(0, 6.3), da: 0.8, s: rnd(4, 12), a: rnd(0.5, 1), k: Math.floor(Math.random() * 3) }),
    (cx, p) => { cx.globalAlpha = p.a; if (p.k === 0) { cx.fillStyle = '#fff'; cx.beginPath(); cx.arc(0, 0, p.s / 3, 0, Math.PI * 2); cx.fill(); cx.strokeStyle = '#bfdbfe'; cx.lineWidth = 1; cx.stroke(); return; }
      cx.strokeStyle = p.k === 1 ? '#93c5fd' : '#60a5fa'; cx.lineWidth = p.k === 1 ? 1.5 : 1; for (let i = 0; i < 6; i++) { const a = i * Math.PI / 3; cx.beginPath(); cx.moveTo(0, 0); cx.lineTo(Math.cos(a) * p.s / 2, Math.sin(a) * p.s / 2); cx.stroke(); } }],
  spring: [32, cv => ({ x: rnd(0, cv.width), y: rnd(-220, -20), vx: rnd(-0.25, 0.25), vy: rnd(1.2, 3.2), ds: rnd(0.01, 0.035), dp: rnd(0, 6.3), da: 1.2, c: pick(['#f9a8d4', '#fbcfe8', '#fce7f3', '#f472b6', '#c084fc', '#86efac']), s: rnd(5, 13), r: rnd(0, 360), rv: rnd(-1, 1), sq: rnd(0.3, 0.7) }),
    (cx, p) => { cx.scale(1, p.sq); cx.beginPath(); cx.moveTo(0, -p.s / 2); cx.quadraticCurveTo(p.s / 2, -p.s / 4, p.s * 0.3, p.s / 3); cx.quadraticCurveTo(0, p.s / 2, 0, p.s / 2); cx.quadraticCurveTo(0, p.s / 2, -p.s * 0.3, p.s / 3); cx.quadraticCurveTo(-p.s / 2, -p.s / 4, 0, -p.s / 2); cx.fill(); }],
  summer: [26, cv => ({ x: rnd(0, cv.width), y: rnd(-180, -20), vy: rnd(1.7, 3.8), ds: rnd(0.01, 0.035), dp: rnd(0, 6.3), da: rnd(0.5, 1.8), c: pick(['rgba(56,189,248,0.45)', 'rgba(34,211,238,0.45)', 'rgba(45,212,191,0.45)', 'rgba(125,211,252,0.4)', 'rgba(255,255,255,0.55)']), s: rnd(6, 15) }),
    (cx, p) => { cx.beginPath(); cx.arc(0, 0, p.s, 0, Math.PI * 2); cx.fill(); cx.strokeStyle = 'rgba(255,255,255,0.7)'; cx.lineWidth = 1; cx.stroke(); cx.fillStyle = 'rgba(255,255,255,0.8)'; cx.beginPath(); cx.arc(-p.s * 0.3, -p.s * 0.3, p.s * 0.25, 0, Math.PI * 2); cx.fill(); }],
  christmas: [30, cv => ({ x: rnd(0, cv.width), y: rnd(-220, -20), vx: rnd(-0.75, 0.75), vy: rnd(2.2, 4.8), ds: rnd(0.01, 0.03), dp: rnd(0, 6.3), da: 1, g: 0.12, star: Math.random() < 0.25, c: pick(['#dc2626', '#16a34a', '#b91c1c', '#15803d', '#ef4444']), s: rnd(7, 15), r: rnd(0, 360), rv: rnd(-1.5, 1.5) }),
    (cx, p) => { if (p.star) { cx.fillStyle = '#fbbf24'; cx.beginPath(); for (let i = 0; i < 5; i++) { const a = i * 4 * Math.PI / 5 - Math.PI / 2; cx[i ? 'lineTo' : 'moveTo'](Math.cos(a) * p.s / 2, Math.sin(a) * p.s / 2); } cx.closePath(); cx.fill(); return; }
      cx.beginPath(); cx.arc(0, 0, p.s / 2, 0, Math.PI * 2); cx.fill(); cx.fillStyle = 'rgba(255,255,255,0.35)'; cx.beginPath(); cx.arc(-p.s * 0.15, -p.s * 0.15, p.s * 0.15, 0, Math.PI * 2); cx.fill(); cx.fillStyle = '#fbbf24'; cx.fillRect(-p.s * 0.12, -p.s / 2 - p.s * 0.18, p.s * 0.24, p.s * 0.18); }],
  halloween: [16, cv => ({ x: rnd(0, cv.width), y: rnd(-220, -20), vy: rnd(1, 2.4), ds: rnd(0.015, 0.045), dp: rnd(0, 6.3), da: rnd(1.5, 3.5), fl: rnd(0, 6.3), fs: rnd(0.15, 0.4), s: rnd(10, 20) }),
    (cx, p) => { p.fl += p.fs; const w = Math.sin(p.fl); cx.fillStyle = 'rgba(30,20,40,0.85)'; cx.beginPath(); cx.ellipse(0, 0, p.s * 0.12, p.s * 0.18, 0, 0, Math.PI * 2); cx.fill();
      [-1, 1].forEach(sd => { cx.beginPath(); cx.moveTo(0, 0); cx.quadraticCurveTo(sd * p.s * 0.4, -p.s * 0.3 * w - p.s * 0.1, sd * p.s * 0.55, p.s * 0.1 * w); cx.quadraticCurveTo(sd * p.s * 0.3, p.s * 0.15, 0, p.s * 0.05); cx.closePath(); cx.fill(); }); }],
  // WB-16 (Isabella): the old app's Halloween candy corn, which alternates with the bats on each celebration
  halloweenCandy: [28, cv => ({ x: rnd(0, cv.width), y: -10, vx: rnd(-2.5, 2.5), vy: rnd(1.6, 4.4), s: rnd(7, 15), r: rnd(0, 360), rv: rnd(-4, 4), g: 0.12 }),
    (cx, p) => { const s = p.s;
      cx.fillStyle = '#fef9c3'; cx.beginPath(); cx.moveTo(0, -s / 2); cx.lineTo(s / 3, -s / 6); cx.lineTo(-s / 3, -s / 6); cx.closePath(); cx.fill();
      cx.fillStyle = '#f97316'; cx.beginPath(); cx.moveTo(-s / 3, -s / 6); cx.lineTo(s / 3, -s / 6); cx.lineTo(s * 0.4, s / 6); cx.lineTo(-s * 0.4, s / 6); cx.closePath(); cx.fill();
      cx.fillStyle = '#fde047'; cx.beginPath(); cx.moveTo(-s * 0.4, s / 6); cx.lineTo(s * 0.4, s / 6); cx.lineTo(s / 2, s / 2); cx.lineTo(-s / 2, s / 2); cx.closePath(); cx.fill(); }],
  birthday: [16, cv => ({ x: rnd(0, cv.width), y: cv.height + rnd(20, 100), vy: -rnd(2.2, 4), ds: rnd(0.008, 0.028), dp: rnd(0, 6.3), da: rnd(0.6, 2.1), c: pick(['#ec4899', '#a855f7', '#3b82f6', '#fbbf24', '#22c55e']), s: rnd(14, 24), up: true }),
    (cx, p) => { cx.beginPath(); cx.ellipse(0, 0, p.s * 0.55, p.s * 0.7, 0, 0, Math.PI * 2); cx.fill(); cx.fillStyle = 'rgba(255,255,255,0.3)'; cx.beginPath(); cx.ellipse(-p.s * 0.15, -p.s * 0.25, p.s * 0.15, p.s * 0.22, 0, 0, Math.PI * 2); cx.fill();
      cx.strokeStyle = 'rgba(100,100,100,0.5)'; cx.lineWidth = 1; cx.beginPath(); cx.moveTo(0, p.s * 0.78); cx.lineTo(0, p.s * 0.78 + 16); cx.stroke(); }]
};
function confetti(name, small) { // THM-4: a smaller burst (half the pieces) for daily achievements
  let cv = $('confetti'); if (!cv) { cv = document.createElement('canvas'); cv.id = 'confetti'; cv.setAttribute('aria-hidden', 'true'); document.body.appendChild(cv); }
  const cx = cv.getContext && cv.getContext('2d'); if (!cx) return;
  cv.width = innerWidth; cv.height = innerHeight;
  if (name === 'halloween') { S.halloweenTurn = (S.halloweenTurn || 0) + 1; if (S.halloweenTurn % 2 === 0) name = 'halloweenCandy'; } // WB-16: bats, then candy corn, in turn (as the old app did)
  S.confettiKind = name; // read by the page check
  const [n, make, draw] = PIECES[name] || PIECES.default, ps = Array.from({ length: Math.max(6, Math.round(n * (small ? 0.5 : 1))) }, () => make(cv)), run = S.confettiRun = (S.confettiRun || 0) + 1;
  S.confettiPlayed = (S.confettiPlayed || 0) + 1; // read by the page check
  (function frame() {
    if (run !== S.confettiRun) return; // a newer burst replaces this one
    cx.clearRect(0, 0, cv.width, cv.height);
    ps.forEach(p => {
      if (p.dp != null) { p.dp += p.ds; p.x += Math.sin(p.dp) * p.da; }
      p.x += p.vx || 0; p.y += p.vy; if (p.g) p.vy += p.g; if (p.r != null) p.r += p.rv;
      cx.save(); cx.translate(p.x, p.y); if (p.r != null) cx.rotate(p.r * Math.PI / 180); cx.fillStyle = p.c || '#fff'; draw(cx, p); cx.restore();
    });
    if (ps.every(p => (p.up ? p.y < -40 : p.y > cv.height + 20))) cx.clearRect(0, 0, cv.width, cv.height); else requestAnimationFrame(frame);
  })();
}
function celebrate(o) { // THM-4: the theme's confetti and sound (the same with reduce motion on, Q14)
  buzz(); const name = curTheme();
  playThemeSound(name); confetti(name, o && o.small);
}

// ---------------------------------------------------------------- sync (SYNC-PLAN-0.1.9 S5-S7; SYNC-1..8, SYNC-PREP 1.2)
// The client in sync.js does the network; this draws Settings → Sync, the quiet pill on the tab bar (Q2), the one-time
// problem toast, the More-tab dot and the safety question, and keeps the key in dbeta.secret only (K1).
const SYNC_REPO_DEFAULT = 'isabella-bianchi18/done-beta-data';
let SY = null; // the sync client while a key is saved here
const syncSetUp = () => !!(secretGet() && S.device.syncRepo);
function syncLoadState() { try { return JSON.parse(localStorage.getItem(C.STORAGE.lsSyncState) || 'null'); } catch (e) { return null; } }
function syncSaveState(st) { if (WIPED) return; try { localStorage.setItem(C.STORAGE.lsSyncState, JSON.stringify(st)); } catch (e) { /* small; the next sync reads again */ } }
function deviceGuess() { const u = navigator.userAgent || ''; return /iPhone|Android.+Mobile/.test(u) ? 'Phone' : /iPad|Android/.test(u) ? 'Tablet' : 'Laptop'; } // Q10
function myDeviceName() { return (S.db && C.sharedOf(S.db).devices[S.device.deviceId]) || deviceGuess(); }
function syncStart() {
  if (!syncSetUp() || !window.DoneSync) { SY = null; renderSyncBits(); return null; }
  SY = DoneSync.makeSync({
    fetch: (u, i) => { // 0.1.16 change 1: after a reset starts, no request leaves, and one already on its way is cancelled
      if (WIPED) return Promise.reject(new TypeError('reset'));
      if (!syncAbort) syncAbort = new AbortController();
      return window.fetch(u, Object.assign({}, i, { signal: syncAbort.signal }));
    }, getKey: secretGet, repo: S.device.syncRepo, core: C, getDb: () => S.db,
    deviceName: myDeviceName, loadState: syncLoadState, saveState: syncSaveState,
    hooks: { merged: onSyncMerged, question: openSyncQuestion, replace: syncReplace, changed: () => save(), status: onSyncStatus }
  });
  renderSyncBits();
  return SY;
}
function onSyncMerged(res) {
  if (res.entriesFromRemote && C.quietSeen) C.quietSeen(S.db, today(), new Date()); // S6: what the other device earned was celebrated there
  S.syncTellPending = true; save(); // N8: the other tabs reload once it is stored
  if (S.booted && !G && !PG && !inlineLog && $('sheet').style.display !== 'block') render(); else if (S.booted) renderHeader(); // never under her finger or an open form
}
async function syncReplace(remote, why) { // "Use the other copy", a fresh device, epoch adoption: a "Before sync" backup first (S6)
  await backupBeforeReplace('sync');
  S.db = C.adoptRemote(remote, S.device.deviceId);
  if (!C.sharedOf(S.db).devices[S.device.deviceId]) C.setShared(S.db, 'devices', deviceGuess(), new Date(), S.device.deviceId);
  prepareDb(); S.syncTellPending = true; saveAll(); S.viewDay = today(); if (S.booted) { closeSheet(); render(); }
  toast(why === 'fresh' ? '☁️ Your data is here now, from your other device' : '☁️ This device now matches the other copy');
}
const SYNC_TEXT = { // Settings → Sync status line (SYNC-PREP 1.1)
  ok: '✅ Synced', idle: '⏳ Syncing…', conflict: '⏳ Syncing…', offline: '📴 Not synced: offline', key: '⚠️ Sync key not accepted',
  repo: '⚠️ Can\'t reach the storage: check its name, and that the key can reach it', rate: '⏳ Waiting to sync: GitHub asked to slow down',
  server: '⚠️ Not synced: GitHub had a problem. Trying again soon.', question: '⚠️ Waiting for your answer: the two copies are different'
};
const syncLevel = k => (k === 'key' || k === 'repo' ? 'err' : k === 'offline' || k === 'rate' || k === 'server' || k === 'question' ? 'warn' : '');
function syncAgo() {
  if (!S.syncOkAt) return '';
  const m = Math.floor((Date.now() - S.syncOkAt) / 60000);
  return m < 1 ? ' just now' : m < 60 ? ' ' + m + ' min ago' : ' at ' + new Date(S.syncOkAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
/** 0.1.11 change 15: "Synced" only when nothing made here is still waiting to go up (the 2 s / 3 s wait, a push on its way,
 *  the hourly ceiling); until then it reads "Syncing...". Problems (offline, GitHub errors, key, storage) still win. */
function syncKind() {
  const k = SY ? SY.status.kind : 'idle';
  return k === 'ok' && S.db && Object.keys(S.db.meta.dirty || {}).length ? 'idle' : k;
}
function syncStatusText() {
  if (!syncSetUp()) return 'Not set up. Your data is only on this device.';
  const k = syncKind();
  return k === 'ok' ? '✅ Synced' + syncAgo() : SYNC_TEXT[k] || SYNC_TEXT.idle;
}
function renderSyncBits() { // the pill (Q2, P15), the More-tab dot and the status line in Settings
  const nav = $('nav'); if (!nav) return;
  let pill = $('spill');
  if (!pill) { // 0.1.11 change 13: on the header card's top-right corner (it was on the tab bar), away from anything she taps
    pill = document.createElement('span'); pill.id = 'spill'; pill.className = 'spill'; pill.setAttribute('role', 'button'); pill.tabIndex = 0; pill.setAttribute('aria-label', 'Sync status, opens Settings');
    (document.querySelector('#top .titlebar') || nav).appendChild(pill);
  }
  const on = syncSetUp(), k = syncKind(), lv = syncLevel(k);
  pill.hidden = !on; pill.className = 'spill' + (lv ? ' ' + lv : '');
  if (!on) { pill.textContent = ''; } else
  pill.textContent = lv === 'err' ? '⚠ Sync stopped' : lv === 'warn' ? '⚠ Not synced' : k === 'ok' ? '✓ Synced' : '⏳ Syncing';
  const more = nav.querySelector('[data-tab="more"]'); if (more) more.classList.toggle('mdot', on && (lv === 'err' || k === 'question'));
  const line = $('sy_status'); if (line) { line.textContent = syncStatusText(); line.className = 'systat' + (lv ? ' ' + lv : ''); }
}
function onSyncStatus(st) {
  if (st.kind === 'ok') S.syncOkAt = Date.now();
  const lv = syncLevel(st.kind), was = S.syncProblem || '';
  S.syncProblem = lv === 'err' || st.kind === 'question' ? st.kind : '';
  if (S.syncProblem && S.syncProblem !== was && st.kind !== 'question') // a one-time toast when a problem she must fix starts (Q2)
    toast(st.kind === 'key' ? '⚠️ Not synced: your sync key wasn\'t accepted' : '⚠️ Not synced: the storage can\'t be reached', { action: { label: 'Fix', fn: openSyncSettings } });
  renderSyncBits();
}
function openSyncSettings() { S.tab = 'more'; S.more = 'settings'; render(); const c = $('sy_card'); if (c && c.scrollIntoView) c.scrollIntoView({ block: 'start' }); if (SY && SY.pending) openSyncQuestion(SY.pending); }
function syncCard() {
  const on = syncSetUp(), key = on ? secretGet() : '', last4 = key ? key.slice(-4) : '';
  let h = '<div class="fcard" id="sy_card"><b>☁️ Sync</b><div id="sy_status" class="systat">' + esc(syncStatusText()) + '</div>';
  if (!on) return h + '<div class="hint">Keep your phone and laptop in step, through a private storage place on GitHub that only your key can open.</div><div class="btns"><button class="pri" data-sy="setup">Set up sync</button></div></div>';
  const exp = S.device.syncExpires ? Date.parse(String(S.device.syncExpires).replace(' UTC', 'Z').replace(' ', 'T')) : NaN;
  h += '<label>Sync key</label><div class="syrow"><span class="keyshow">•••• ' + esc(last4) + '</span><button class="opt" data-sy="change">Change</button></div>' + // Q4: never shown in full again
    (exp && exp - Date.now() < 7 * 86400000 ? '<div class="banner">🔑 Your sync key ' + (exp < Date.now() ? 'has expired' : 'expires ' + esc(new Date(exp).toLocaleDateString([], { month: 'short', day: 'numeric' }))) + '. Make a new one on GitHub, then tap Change.</div>' : '') +
    '<div class="hint">Storage: ' + esc(S.device.syncRepo) + '</div>' +
    '<div class="syrow"><span>This device: <b>' + esc(myDeviceName()) + '</b></span><button class="opt" data-sy="rename">Rename</button></div>' +
    syncLogHtml() +
    '<div class="btns"><button class="pri" data-sy="now">Sync now</button><button class="sec" data-sy="forget">Forget key on this device</button></div></div>';
  return h;
}
// ---------------------------------------------------------------- reminders (R2, R4; REM-3, 11, 12, 14, SET-5)
const liveTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; } };
const deviceName = id => C.sharedOf(S.db).devices[id] || (id === S.device.deviceId ? myDeviceName() : 'another device');
function reminderProblems() { // REM-12: what stops reminders working, in her words; empty when all is well
  const d = C.reminderDiagnostics(S.db, liveTz()), sh = C.sharedOf(S.db), any = d.rows.length || d.plan, out = [];
  if (!any) return out;
  const bad = d.rows.filter(r => r.bad);
  if (bad.length) out.push(bad.length === 1 ? '"' + bad[0].name + '" has a reminder time that can\'t be read' : bad.length + ' reminders have a time that can\'t be read');
  if (d.plan && d.plan.bad) out.push('the finish-plan reminder has a time that can\'t be read');
  if (sh.reminderDevice && d.noTz) out.push('the reminder device\'s time zone isn\'t saved yet: open the app on ' + deviceName(sh.reminderDevice));
  if (sh.reminderDevice === S.device.deviceId && S.pushProblem) out.push(S.pushProblem);
  return out;
}
function remindersCard() {
  const sh = C.sharedOf(S.db), d = C.reminderDiagnostics(S.db, liveTz()), me = S.device.deviceId, here = sh.reminderDevice === me;
  const rp = S.db.settings.remindPlan || { on: false, time: '20:00' }, [ph, pm] = (C.normTime(rp.time) || '20:00').split(':'), p24 = +ph;
  let h = '<div class="fcard" id="rm_card"><b>🔔 Reminders</b>';
  const probs = reminderProblems();
  if (probs.length) h += '<div class="banner err">⚠️ ' + probs.map(esc).join('<br>⚠️ ') + '</div>';
  h += '<div class="hint">Reminders are set up on this device. They\'ll start arriving once the sender is switched on.</div>' +
    '<div class="syrow"><span>Reminders go to: <b>' + esc(sh.reminderDevice ? deviceName(sh.reminderDevice) + (here ? ' (this device)' : '') : 'not chosen yet') + '</b></span>' +
    (here ? '' : '<button class="opt" data-rm="here">' + (sh.reminderDevice ? 'Send them here instead' : 'Send them here') + '</button>') + '</div>' +
    (here ? pushHtml() : '') +
    '<label class="chk"><input type="checkbox" id="rm_plan"' + (rp.on ? ' checked' : '') + '> Remind me to finish today\'s plan</label>' + // REM-14, Q11: off, 8:00 PM suggested
    (rp.on ? '<div class="inl"><select id="rm_ph">' + [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(x => '<option' + (x === (p24 % 12 || 12) ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>' +
      '<select id="rm_pm">' + minuteOpts(pm) + '</select>' +
      '<select id="rm_pap"><option' + (p24 < 12 ? ' selected' : '') + '>AM</option><option' + (p24 >= 12 ? ' selected' : '') + '>PM</option></select></div><div class="hint">Only if What\'s on today isn\'t done yet. Quiet on Away days.</div>' : '') +
    '<details class="sylog"><summary>Reminder diagnostics (' + d.rows.length + ')</summary>' +
      (d.rows.length ? d.rows.map(r => '<div class="' + (r.bad ? 'rmbad' : '') + '"><span>' + esc(r.name) + '</span><span>' + esc(r.time12) + ' · ' + esc(r.how) + (r.bad ? ' ⚠️' : '') + '</span></div>').join('') : '<div><span>No task has a reminder yet. Set one in a task\'s Advanced tab.</span></div>') +
      '<div><span>Time zone</span><span>' + esc(d.tz || 'not saved yet') + '</span></div>' +
      (d.tz && d.tz !== liveTz() ? '<div class="rmbad"><span>' + (here ? 'This device is in ' + esc(liveTz()) + ' now; it will be saved next time the app opens.' : 'Reminders use ' + esc(deviceName(sh.reminderDevice)) + '\'s time zone.') + '</span></div>' : '') +
    '</details>' +
    '<label for="rm_key">Reminder key (public)</label><div class="syrow"><input id="rm_key" autocapitalize="off" spellcheck="false" placeholder="Paste the public key" value="' + esc(sh.vapidPublic || '') + '"><button class="opt" data-rm="key">Save</button></div>' + // N11: the private key never enters the app
    '<div class="hint">From the reminder key page. Only the public half goes here; it syncs to your other device.</div></div>';
  return h;
}
// R3: the service worker (offline start, reminders). Only on https (and this computer's own test address): a copy opened from a file has none.
const secureHost = () => location.protocol === 'https:' || /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
function swRegister() {
  if (!('serviceWorker' in navigator) || !secureHost()) return Promise.resolve(null);
  return navigator.serviceWorker.register('sw.js', { scope: './', updateViaCache: 'none' }) // 0.1.11: always ask the server for the worker
    .then(r => { S.swReg = r; r.addEventListener('updatefound', () => updateCheck(true)); return r; }).catch(() => null);
}
// 0.1.11 change 1: updates. The version on the server is read from its index.html (its core.js ?v= tag, stamped from VERSION).
// Nothing here touches localStorage, IndexedDB or any data: only this app's own dbeta-cache-* caches and a reload.
async function serverVersion() {
  try {
    const r = await fetch('index.html', { cache: 'reload' }); // past the browser's cache (and refreshes it for the reload)
    if (!r.ok) return null;
    const m = /core\.js\?v=(\d+\.\d+\.\d+)/.exec(await r.text());
    return m ? m[1] : null;
  } catch (e) { return null; }
}
function setUpdNote(t) { S.updNote = t; const el = $('upd_note'); if (el) el.textContent = t; }
function updReadyHtml() { return S.updateReady ? '<div class="hint updready" id="upd_ready">A new version is ready · <button class="link" data-upd="now">Update now</button></div>' : ''; }
async function updateCheck(soon) { // on open, on return to the app (at most every 10 min) and when the worker finds one: the quiet line only
  if (!secureHost() || navigator.onLine === false || S.updating) return;
  if (!soon && S.updCheckedAt && Date.now() - S.updCheckedAt < 600000) return;
  S.updCheckedAt = Date.now();
  const v = await serverVersion();
  const was = S.updateReady;
  S.updateReady = v && v !== C.VERSION ? v : null;
  if (was !== S.updateReady) { const box = $('upd_box'); if (box) box.innerHTML = updReadyHtml(); }
}
async function updateNow() {
  if (S.updating) return;
  if (!('serviceWorker' in navigator) || !secureHost()) { location.reload(); return; } // a copy opened from a file: just reload
  S.updating = true; setUpdNote('Checking...');
  try {
    if (navigator.onLine === false) { setUpdNote('You\'re offline, so it can\'t check now. This is version ' + C.VERSION + '.'); return; }
    const reg = S.swReg || await navigator.serviceWorker.getRegistration().catch(() => null);
    if (reg) await reg.update().catch(() => {});
    const v = await serverVersion();
    if (!v) { setUpdNote('Couldn\'t check for an update just now. This is version ' + C.VERSION + '.'); return; }
    if (v === C.VERSION) { S.updateReady = null; const box = $('upd_box'); if (box) box.innerHTML = ''; setUpdNote('You\'re on the newest version (' + C.VERSION + ')'); return; }
    const w = reg && (reg.installing || reg.waiting); // let the new worker take over first (it skips waiting), at most 3 s
    if (w) await new Promise(res => { const t = setTimeout(res, 3000); w.addEventListener('statechange', () => { if (w.state === 'activated' || w.state === 'redundant') { clearTimeout(t); res(); } }); });
    const keys = await caches.keys().catch(() => []);
    await Promise.all(keys.filter(k => k.indexOf(C.STORAGE.cachePrefix) === 0).map(k => caches.delete(k).catch(() => {}))); // only this app's own caches
    S.reloading = true; location.reload();
  } finally { if (!S.reloading) S.updating = false; }
}
// R4 (REM-3, REM-12, N16): reminders on this device. Permission is asked only from a tap; the subscription is saved to the
// synced values for the sender (never in a backup, export or report). "Send a test notification" needs no server.
const pushReady = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && secureHost();
function b64urlBytes(s) { const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
function pushHtml() {
  const sh = C.sharedOf(S.db), mine = sh.pushSubs[S.device.deviceId];
  if (!pushReady()) return '<div class="hint">To get reminders here, open Done! from its GitHub Pages address' + (/iPhone|iPad/.test(navigator.userAgent) ? ' in the app on your Home Screen (iPhone needs the installed app)' : '') + '.</div>';
  if (!sh.vapidPublic) return '<div class="hint">Add the reminder key below first, then Enable reminders appears here.</div>';
  if (mine && !S.pushProblem) return '<div class="syrow"><span>✅ Reminders are on for this device</span><button class="opt" data-rm="pushoff">Turn off</button></div><div class="btns"><button class="sec" data-rm="test">Send a test notification</button></div>';
  return '<div class="btns"><button class="pri" data-rm="enable">🔔 Enable reminders</button></div>' + (S.pushMsg ? '<div class="banner err">' + esc(S.pushMsg) + '</div>' : '');
}
async function pushAction(k) {
  const reg = S.swReg || (navigator.serviceWorker && await navigator.serviceWorker.ready.catch(() => null));
  if (k === 'test') {
    if (!reg) return toast('⚠️ Reminders aren\'t ready on this device yet');
    try { await reg.showNotification('Done!', { body: 'This is a test reminder. Real ones start once the sender is switched on.', tag: 'test', renotify: true, icon: 'icon-192.png' }); toast('🔔 Test notification sent'); }
    catch (e) { toast('⚠️ The test notification couldn\'t be shown (' + (e && e.name || 'error') + ')'); }
    return;
  }
  if (k === 'pushoff') {
    try { const s = reg && await reg.pushManager.getSubscription(); if (s) await s.unsubscribe(); } catch (e) { /* gone already */ }
    C.setShared(S.db, 'pushSubs', null, new Date(), S.device.deviceId); save(); render(); return toast('🔕 Reminders turned off on this device');
  }
  if (k !== 'enable') return;
  S.pushMsg = '';
  let perm = Notification.permission;
  if (perm !== 'granted') perm = await Notification.requestPermission(); // asked from her tap (N16)
  if (perm !== 'granted') { S.pushMsg = 'Notifications are blocked for Done!. Allow them in this device\'s settings, then try again.'; return render(); }
  try {
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlBytes(C.sharedOf(S.db).vapidPublic) });
    C.setShared(S.db, 'pushSubs', JSON.parse(JSON.stringify(sub)), new Date(), S.device.deviceId);
    S.pushProblem = ''; save(); render(); toast('🔔 Reminders are on for this device');
  } catch (e) { S.pushMsg = 'Reminders couldn\'t be turned on (' + (e && e.name || 'error') + '). Check the reminder key.'; render(); }
}
async function pushCheck() { // REM-12: on the reminder device, a subscription that expired or changed is noticed when the app opens
  const sh = C.sharedOf(S.db), me = S.device.deviceId, saved = sh.pushSubs[me];
  if (!saved || sh.reminderDevice !== me || !pushReady()) return;
  try {
    const reg = S.swReg || await navigator.serviceWorker.ready, cur = await reg.pushManager.getSubscription();
    if (!cur || Notification.permission !== 'granted') { S.pushProblem = 'Reminders stopped: this device\'s subscription expired. Tap to turn them back on.'; render(); return; }
    const j = JSON.parse(JSON.stringify(cur)); if (j.endpoint !== saved.endpoint) { C.setShared(S.db, 'pushSubs', j, new Date(), me); save(); }
  } catch (e) { /* checked again next open */ }
}
function remindersHere(confirmed) { // REM-3: never moves without asking
  const r = C.reminderMove(S.db, S.device.deviceId, { confirmed }, new Date());
  if (r.needsConfirm) {
    openSheet('<h3>🔔 Send reminders here?</h3><p class="tsum">Reminders go to ' + esc(deviceName(r.current)) + ' now. Send them to this device (' + esc(myDeviceName()) + ') instead? ' + esc(deviceName(r.current)) + ' stops getting them.</p>' +
      '<div class="btns"><button class="sec" data-rmc="keep">Keep them on ' + esc(deviceName(r.current)) + '</button><button class="pri" data-rmc="move">Send them here</button></div>');
    $('sheet').onclick = e => { const b = e.target.closest('[data-rmc]'); if (!b) return; closeSheet(); if (b.dataset.rmc === 'move') remindersHere(true); };
    return;
  }
  if (liveTz()) C.setShared(S.db, 'tz', liveTz(), new Date()); // REM-11
  save(); render(); toast('🔔 Reminders go to ' + myDeviceName() + ' now');
}
function saveReminderTz() { // REM-11: the reminder device saves its time zone each time the app opens
  const sh = C.sharedOf(S.db), z = liveTz();
  if (sh.reminderDevice === S.device.deviceId && z && sh.tz !== z && C.validTz(z)) { C.setShared(S.db, 'tz', z, new Date()); save(); }
}
function syncLogHtml() { // S7 (Isabella, Q4): the last 10 syncs on this device, counts only, never a name
  const log = SY ? SY.log : [];
  if (!log.length) return '';
  const tm = a => new Date(a).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const word = { ok: '✓', offline: 'offline', key: 'key refused', repo: 'storage not found', rate: 'waiting', server: 'GitHub problem', conflict: 'retrying' };
  const ok = log.find(e => e.kind === 'ok');
  return '<details class="sylog"><summary>' + (ok ? 'Last sync ' + esc(tm(ok.at)) + ' · sent ' + ok.sent + ' · received ' + ok.received : 'Recent syncs') + '</summary>' +
    log.map(e => '<div><span>' + esc(tm(e.at)) + '</span><span>' + esc(word[e.kind] || e.kind) + (e.kind === 'ok' ? ' · sent ' + e.sent + ' · received ' + e.received : '') + '</span></div>').join('') + '</details>';
}
// 0.1.16 change 2 (Isabella: "a person can just read that popup and know how to do it"): one action per step, GitHub's own
// page and button names, the app's own labels (Sync key, Storage, Connect, the "✓ Synced" pill). Links open GitHub in a new tab.
const ghLink = (href, name) => '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + name + '</a>';
function syncGuideTop() {
  return '<p class="tsum">Sync keeps this app the same on your phone and laptop. Your data is kept in a private place on GitHub that only you can open. It takes about 10 minutes, once.</p>' +
    '<h4 class="sgh">1. A GitHub account</h4><ol class="steps"><li>If you don\'t have one, open ' + ghLink('https://github.com/signup', 'GitHub Sign up') + ' and make a free account.</li></ol>' +
    '<h4 class="sgh">2. A private place for your data</h4><ol class="steps" start="2">' +
      '<li>Open ' + ghLink('https://github.com/new', 'Create a new repository') + '.</li>' +
      '<li>In <b>Repository name</b>, type a name, for example <b>done-data</b>.</li>' +
      '<li>Choose <b>Private</b>. This matters: a public one could be read by anyone, and the app refuses it.</li>' +
      '<li>Leave the rest as it is and tap <b>Create repository</b>.</li></ol>' +
    '<h4 class="sgh">3. A sync key for that place only</h4><ol class="steps" start="6">' +
      '<li>Open ' + ghLink('https://github.com/settings/personal-access-tokens/new', 'New fine-grained personal access token') + '. (Or: your picture → Settings → Developer settings → Personal access tokens → Fine-grained tokens → <b>Generate new token</b>.)</li>' +
      '<li>In <b>Token name</b>, type something like <b>Done sync</b>.</li>' +
      '<li>In <b>Expiration</b>, pick how long it works, for example 90 days. When it runs out, sync stops and this app shows "⚠ Sync stopped" with <b>Fix</b>: make a new key the same way, then Settings → Sync → <b>Change</b>. The app reminds you a week before.</li>' +
      '<li>Under <b>Repository access</b>, choose <b>Only select repositories</b> and pick your data repository (only that one).</li>' +
      '<li>Under <b>Permissions</b>, find <b>Contents</b> in the repository permissions (tap <b>Add permissions</b> if you see it) and set it to <b>Read and write</b>. GitHub adds Metadata: Read-only by itself. Give it nothing else.</li>' +
      '<li>Tap <b>Generate token</b> at the bottom.</li></ol>' +
    '<h4 class="sgh">4. Copy the key</h4><ol class="steps" start="12">' +
      '<li>Copy the key GitHub shows (it starts with github_pat_). GitHub shows it only once. If you lose it, make a new one.</li></ol>' +
    '<h4 class="sgh">5. Here in the app</h4><ol class="steps" start="13">' +
      '<li>Tap <b>Close</b> below to go back to Set up sync, and paste the key into <b>Sync key</b>.</li>' + // 0.1.17 change 2: the guide is its own popup now
      '<li>In <b>Storage</b>, type your GitHub name, a slash, and the repository name, for example <b>jane/done-data</b>. Change it if it already shows another name.</li>' +
      '<li>Tap <b>Connect</b>. You\'ll see "✅ Connected", then a small "✓ Synced" at the top right of the screen. If this device has data and the storage is new, the app asks to upload it: tap <b>Upload</b>.</li></ol>';
}
function syncGuideEnd() {
  return '<h4 class="sgh">6. Your other device</h4><ol class="steps" start="16">' +
      '<li>Open the app on it from the same web address, then Settings → Sync → <b>Set up sync</b>.</li>' +
      '<li>Paste the same key (or a second key made the same way, for the same repository), type the same <b>Storage</b>, and tap <b>Connect</b>. Your data comes over by itself.</li></ol>' +
    '<h4 class="sgh">7. Keep it safe</h4><ul class="steps">' +
      '<li>The key works like a password for your data. Never share it or post it anywhere.</li>' +
      '<li>It can only reach that one repository, nothing else on your GitHub account.</li>' +
      '<li>It\'s saved only on this device, never in backups or exports. Settings → Sync → <b>Forget key on this device</b> removes it here.</li>' +
      '<li>To switch a key off everywhere, open ' + ghLink('https://github.com/settings/personal-access-tokens', 'Fine-grained tokens') + ' on GitHub, open the key and tap <b>Delete</b>.</li></ul>';
}
function openSyncSetup(change, keep) { // SYNC-PREP 1.2, Q1: three steps; the second device only needs step 3. 0.1.17 change 2: as in 0.1.15, plus ⓘ
  const repo = S.device.syncRepo || SYNC_REPO_DEFAULT;
  openSheet('<h3>☁️ ' + (change ? 'Change the sync key' : 'Set up sync') + (change ? '' : ' <button type="button" class="infob" data-syc="guide" aria-label="How to set up sync, step by step">\u24D8</button>') + '</h3>' +
    (change ? '' : '<ol class="steps"><li>Make a private storage place for your data on GitHub (one time only). <a href="https://github.com/new" target="_blank" rel="noopener noreferrer">Open GitHub ↗</a></li>' +
      '<li>Make a sync key that can only reach it: a fine-grained key for that one storage, with Contents: Read and write. <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Open GitHub ↗</a></li>' +
      '<li>Paste the key here. On your other device, you only do this step.</li></ol>') +
    '<label for="sy_key">Sync key</label><input id="sy_key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste your key">' +
    '<div class="hint">Saved only on this device. Never in backups or exports.</div>' +
    '<label for="sy_repo">Storage</label><input id="sy_repo" autocapitalize="off" spellcheck="false" value="' + esc(repo) + '">' +
    '<div id="sy_msg"></div><div class="btns"><button class="sec" data-syc="cancel">Cancel</button><button class="pri" data-syc="go">Connect</button></div>');
  if (keep) { $('sy_key').value = keep.key || ''; $('sy_repo').value = keep.repo != null ? keep.repo : $('sy_repo').value; }
  $('sheet').onclick = e => { const b = e.target.closest('[data-syc]'); if (!b) return; if (b.dataset.syc === 'cancel') return closeSheet(); if (b.dataset.syc === 'guide') return openSyncGuide(change, { key: $('sy_key').value, repo: $('sy_repo').value }); syncConnect(); };
}
function openSyncGuide(change, keep) { // 0.1.17 change 2: the full how-to from 0.1.16 (all 7 sections), on its own; Close returns to the sync popup
  openSheet('<h3>How to set up sync</h3>' + syncGuideTop() + syncGuideEnd() + '<div class="btns"><button class="pri" data-syg="close">Close</button></div>', () => openSyncSetup(change, keep));
  $('sheet').onclick = e => { if (e.target.closest('[data-syg]')) { S.onSheetClose = null; openSyncSetup(change, keep); } };
}
const CONNECT_FAIL = {
  key: '⚠️ That key didn\'t work: it may have expired or have the wrong access.', repo: '⚠️ Couldn\'t find that storage. Check its name, and that the key can reach it.',
  public: '⚠️ That storage is public: anyone could read it. Make it private on GitHub first.', readonly: '⚠️ That key can only read. Give it Contents: Read and write.',
  offline: '📴 You\'re offline. Try again when you\'re connected.', rate: '⚠️ GitHub asked to slow down. Try again in a minute.', server: '⚠️ GitHub didn\'t answer properly. Try again in a minute.', conflict: '⚠️ GitHub didn\'t answer properly. Try again in a minute.'
};
async function syncConnect() {
  const box = $('sy_msg'), btn = document.querySelector('[data-syc="go"]');
  const key = ($('sy_key').value || '').trim(), repo = ($('sy_repo').value || '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
  const say = (m, err) => { box.innerHTML = '<div class="banner' + (err ? ' err' : '') + '">' + esc(C.redact(m, key)) + '</div>'; };
  if (!key) return say('Paste your key first.', true);
  if (!C.looksLikeKey(key)) return say('That doesn\'t look like a GitHub key. It starts with github_pat_.', true);
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) return say('Type the storage as your-name/storage-name.', true);
  say('⏳ Checking the key…'); if (btn) btn.disabled = true;
  const probe = DoneSync.makeSync({ fetch: (u, i) => window.fetch(u, i), getKey: () => key, repo, core: C, getDb: () => S.db });
  const r = await probe.connect(key);
  if (btn) btn.disabled = false;
  if (!r.ok) return say(CONNECT_FAIL[r.reason] || CONNECT_FAIL.server, true);
  const changedRepo = S.device.syncRepo && S.device.syncRepo !== repo;
  if (!secretSet(key)) return say('⚠️ This browser wouldn\'t store the key.', true);
  if (changedRepo) syncSaveState(null);
  S.device.syncRepo = repo; S.device.syncExpires = r.expires || ''; saveDevice();
  if (!C.sharedOf(S.db).devices[S.device.deviceId]) { C.setShared(S.db, 'devices', deviceGuess(), new Date(), S.device.deviceId); save(); }
  $('sy_key').value = '';
  closeSheet(); toast('✅ Connected');
  syncStart(); if (S.tab === 'more' && S.more === 'settings') render();
  if (S.syncHolder === undefined) await syncLock();
  syncKick('now'); syncLoop();
}
function openSyncForget() {
  openSheet('<h3>Forget the sync key?</h3><p class="tsum">This device stops syncing. Your data stays here, and your other device keeps its copy.</p><div class="btns"><button class="sec" data-syf="cancel">Cancel</button><button class="pri" data-syf="go">Forget</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-syf]'); if (!b) return; closeSheet(); if (b.dataset.syf !== 'go') return;
    secretForget(); if (SY) SY.forget(); SY = null; clearTimeout(S.syncT); syncSaveState(null); S.syncProblem = ''; renderSyncBits(); render(); toast('🔑 Sync key forgotten on this device');
  };
}
function openSyncRename() {
  openSheet('<h3>Name this device</h3><input id="sy_dn" maxlength="30" value="' + esc(myDeviceName()) + '"><div class="hint">Shown on your other device, and used for "Reminders go to".</div><div class="btns"><button class="sec" data-syn="cancel">Cancel</button><button class="pri" data-syn="go">Save</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-syn]'); if (!b) return;
    const n = ($('sy_dn').value || '').trim().slice(0, 30); closeSheet(); if (b.dataset.syn !== 'go' || !n || n === myDeviceName()) return;
    if (C.looksLikeKey(n)) return toast(KEY_REFUSED);
    C.setShared(S.db, 'devices', n, new Date(), S.device.deviceId); save(); render(); syncKick('change');
  };
}
function openSyncQuestion(q) { // SYNC-6: nothing changes on either side until she answers; closing it keeps everything waiting
  if (!q) return;
  const lc = q.local || {}, rc = q.remote || {}, num = n => (n || 0).toLocaleString();
  const used = c => (c.lastUsed ? C.relDay(C.dayFor(new Date(c.lastUsed), 0), C.dayFor(new Date(), 0)) : 'never');
  const box = (t, c) => '<div><b>' + t + '</b>' + plural(c.tasks || 0, 'task') + '<br>' + num(c.entries) + ((c.entries || 0) === 1 ? ' entry' : ' entries') + '<br>last change ' + esc(used(c)) + '</div>';
  if (q.reason === 'empty-remote') {
    openSheet('<h3>☁️ Your storage is empty</h3><p class="tsum">Upload this device\'s data? (' + plural(lc.tasks || 0, 'task') + ', ' + num(lc.entries) + ((lc.entries || 0) === 1 ? ' entry' : ' entries') + ')</p>' +
      '<div class="btns"><button class="sec" data-syq="later">Not now</button><button class="pri" data-syq="upload">Upload</button></div>');
  } else {
    const mineNewer = (lc.lastUsed || '') >= (rc.lastUsed || ''); // Q1 (Isabella): keep the copy used most recently
    openSheet('<h3>' + (q.reason === 'loss' ? '⚠️ The other copy looks incomplete' : '⚠️ These two copies are different') + '</h3>' +
      '<p class="tsum">' + (q.reason === 'loss' ? 'Syncing would remove a large part of your data here. That usually means an old copy was opened somewhere.' : 'This device and the other copy started from different imports, so they can\'t be combined. Choose the one to keep.') +
      ' Nothing has been changed on either side yet. If this device is replaced, a "Before sync" backup is kept here first.</p>' +
      '<div class="sycmp">' + box('📱 This device', lc) + box('☁️ Other copy', rc) + '</div>' +
      '<div class="hint">' + (mineNewer ? 'This device was used most recently.' : 'The other copy was used most recently.') + '</div>' +
      '<div class="btns"><button class="' + (mineNewer ? 'pri' : 'sec') + '" data-syq="mine">Keep this device\'s data</button><button class="' + (mineNewer ? 'sec' : 'pri') + '" data-syq="other">Use the other copy' + (q.reason === 'loss' ? ' anyway' : '') + '</button></div>');
  }
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-syq]'); if (!b || !SY) return;
    const c = b.dataset.syq; closeSheet();
    if (c === 'later') return;
    SY.resolve(c).then(() => { render(); if (c !== 'other') toast('☁️ Synced: this device\'s data is now the shared copy'); });
  };
}
// S6 (Q3, N8): a check every 3 s while the app is on screen, a push about 2 s after a change (then at most every 3 s, 0.1.11 change 12),
// one right away when the app is hidden (keepalive) and after the day change. Only one tab per device syncs: the one
// holding the 'dbeta-sync' lock. The others reload what it merged from storage when it tells them, and tell it when they
// saved a change, so a stale tab never pushes old copies.
function syncKick(why) {
  if (WIPED) return;
  if (why === 'change' && SY) syncTellHolder(); // the other tabs hear of it once this write is stored
  if (!SY || !S.syncHolder) return;
  if (why === 'now') SY.syncNow().then(renderSyncBits);
  else if (why === 'change') { SY.changed(); syncPump(2100); }
  else if (why === 'hide') { clearTimeout(S.syncT); SY.pushNow({ keepalive: true }).then(syncHandOff, syncHandOff); }
  else if (why === 'day') SY.pushNow().then(renderSyncBits); // DAY-11: weekend auto-skip and the day's records go up at once
}
function syncLoop() {
  clearTimeout(S.syncT);
  if (WIPED || !SY || !S.syncHolder || document.hidden) return;
  S.syncT = setTimeout(async () => {
    try { if (SY) { await SY.check(); await SY.tick(); } } catch (e) { /* the client reports its own status */ }
    renderSyncBits(); syncLoop();
  }, 3000);
}
// The tabs talk through a small localStorage entry: its 'storage' event reaches the other tabs on GitHub Pages and on
// file:// alike (a BroadcastChannel doesn't connect file:// tabs, whose origins are opaque).
function syncPost(m) { if (WIPED && m.t !== 'wiped') return; try { localStorage.setItem(C.STORAGE.lsSyncPing, JSON.stringify(Object.assign({ at: Date.now(), r: Math.random() }, m))); } catch (e) { /* no other tab hears it */ } }
const syncChan = { postMessage: syncPost };
function syncTell(what) { if (S.syncHolder) syncPost({ t: 'reload', what }); }
function syncTellHolder() { S.syncTellPending = true; } // sent once this tab's write has reached storage (saveOk)
function reloadFromStore() { // another tab of this device changed the stored data: take it, keeping this tab's own unsent changes
  return new Promise(done => {
    const go = async () => {
      if (!S.db || Object.keys(S.db._unsaved).length) { setTimeout(go, 300); return; } // this tab's own write first
      let rows = []; try { rows = await Store.loadAll(); } catch (e) { return done(); }
      if (rows.length) {
        const db = C.fromRows(rows, S.device.deviceId);
        db.meta.dirty = Object.assign({}, db.meta.dirty, S.db.meta.dirty);
        db.meta.clock = Math.max(db.meta.clock, S.db.meta.clock);
        S.db = db;
        if (!G && !PG && !inlineLog && $('sheet').style.display !== 'block') render(); else renderHeader();
      }
      done();
    };
    go();
  });
}
window.addEventListener('storage', e => {
  if (e.key !== C.STORAGE.lsSyncPing || !e.newValue || !S.db) return;
  let m = {}; try { m = JSON.parse(e.newValue) || {}; } catch (x) { return; }
  if (m.t === 'reload' && !S.syncHolder) reloadFromStore();
  if (m.t === 'changed' && S.syncHolder) reloadFromStore().then(() => syncKick('change'));
});
// The syncing tab is the one on screen: a tab that is hidden hands the lock on (a waiting tab takes it) and queues again.
function syncWant(opts, first) {
  return navigator.locks.request('dbeta-sync', opts, lock => {
    if (!lock) { S.syncHolder = false; if (first) first(); syncWant({}); return null; } // someone else syncs; wait in line
    S.syncHolder = true;
    return new Promise(release => {
      S.syncRelease = release;
      if (first) first(); else reloadFromStore().then(() => { if (SY && S.syncHolder) { syncKick('now'); syncLoop(); } });
    });
  });
}
function syncLock() { // resolves once we know whether this tab syncs
  return new Promise(res => {
    if (!navigator.locks || !navigator.locks.request) { S.syncHolder = true; return res(); }
    syncWant({ ifAvailable: true }, res).catch(() => { S.syncHolder = true; res(); });
  });
}
function syncHandOff() {
  if (!S.syncRelease || !navigator.locks) return;
  const r = S.syncRelease; S.syncRelease = null; S.syncHolder = false; clearTimeout(S.syncT);
  r(); syncWant({}).catch(() => {});
}
function syncPump(delay) { // uploads keep going until nothing waits (also in a tab that is hidden, as long as it holds the lock)
  clearTimeout(S.syncPushT);
  S.syncPushT = setTimeout(async () => {
    if (!SY || !S.syncHolder) return;
    try { await SY.tick(); } catch (e) { /* status shows it */ }
    renderSyncBits();
    if (SY && S.syncHolder && !SY.pending && !SY.paused && Object.keys(S.db.meta.dirty).length) syncPump(3000);
  }, delay);
}

// ---------------------------------------------------------------- sheets and menus
function openSheet(html, onClose) {
  const sh = $('sheet'); sh.onclick = sh.oninput = sh.onchange = null; sh.className = 'sheet'; // a popup's own layout class (MR-54 picker) never carries over
  document.body.classList.add('sheet-open'); // the timer bar goes under the backdrop (toasts stay in their bottom spot, over popups: 0.1.7)
  sh.innerHTML = html; sh.style.display = 'block'; $('sheet-bg').style.display = 'block';
  $('sheet').scrollTop = 0; S.onSheetClose = onClose || null;
}
function closeSheetReal() { closeSheet(); }
function closeSheet() {
  $('sheet').style.display = 'none'; $('sheet-bg').style.display = 'none'; $('sheet').innerHTML = ''; $('sheet').className = 'sheet';
  document.body.classList.remove('sheet-open');
  S.detail = null; if (S.onSheetClose) { const f = S.onSheetClose; S.onSheetClose = null; f(); }
  if (S.popQ && S.popQ.length) setTimeout(drainPopups, 250); // a waiting badge or Level Up popup shows once this one closes
}
function hideCtx() { $('ctx').style.display = 'none'; }

// ---------------------------------------------------------------- header, banners, day picker, nav
function renderHeader() {
  const lp = C.lifetimePoints(S.db), lv = C.levelOf(lp); // PTS-4, Q14: "Lv.12" and a thin bar under the title
  $('pts').textContent = '✨ ' + lp;
  let lb = $('lvbar'); if (!lb) { lb = document.createElement('div'); lb.id = 'lvbar'; lb.className = 'lvbar'; $('pts').parentNode.after(lb); }
  lb.innerHTML = '<span>Lv.' + lv.level + '</span><i><b style="width:' + lv.pct + '%"></b></i><small>' + lv.into + '/' + lv.need + '</small>';
  const t = today(), d = S.viewDay;
  // WB-2 (Isabella): the day picker shows only where the day changes something: Plan, Tasks and Metrics. Elsewhere it is hidden
  // (History picks its day on the calendar; timers always work on today), and the chosen day is kept for when she comes back.
  // 0.1.14 change 2: Achievements too (its day's achievements follow the picked day)
  $('daypicker').hidden = !(S.tab === 'plan' || S.tab === 'tasks' || (S.tab === 'more' && (S.more === 'metrics' || S.more === 'achievements')));
  // Dec 2 (Isabella): on a past day "↩ Today" sits in this row in place of the "Today ·" prefix; the row is the same height either way,
  // so nothing above or below it moves and nothing is covered (there is no separate past-day banner any more)
  $('daypicker').innerHTML = '<button data-day="-1" aria-label="Previous day">◀</button><span class="dlab">' +
    // I (Dec 2): tapping the date opens a small calendar to jump to any past day, with a month / year grid
    (d === t ? '<button type="button" class="djump" data-jump aria-label="Pick a day">' + esc(C.pickerLabel(d, t)) + '</button>' : '<button type="button" class="dtoday dwas" data-iwas>' + (C.awayOn(S.db, d) ? 'I wasn\'t away' : 'I was away') + '</button><span class="dsep">·</span><button type="button" class="dday djump" data-jump aria-label="Pick a day">' + esc(C.pickerLabel(d, t).replace(/^(Yesterday|Today) · /, '')) + '</button>' + '<span class="dsep">·</span><button type="button" class="dtoday" data-back-today aria-label="Back to today">↩ Today</button>') +
    '</span><button data-day="1" aria-label="Next day" ' + (d >= t ? 'disabled' : '') + '>▶</button>';
}
function renderBanners() {
  let h = '';
  if (S.saveError) h += '<div class="banner err">' + S.saveError + '</div>';
  if (S.tab === 'plan') { const rp = reminderProblems(); if (rp.length) h += '<div class="banner rmline" data-rmfix role="button">⚠️ ' + esc(/Tap to/.test(rp[0]) ? rp[0] : 'Reminders: ' + rp[0] + '. Tap to fix') + '</div>'; } // REM-12: stays until fixed
  const aw = C.activeAway(S.db, today()); // AWAY-12, Q-23: on every main screen, above the past-day banner
  if (aw) h += '<div class="banner away"><button class="lnkb" data-awayopen>🏖 Away until ' + esc(shortDay(aw.to)) + '</button> · <button class="lnkb" data-awayend>End now</button></div>';
  $('banners').innerHTML = h;

}
/** I (Dec 2, Isabella): jump to a date far back without many taps. 'day' (the day picker): a month calendar, its title opens
 *  a month / year grid. 'month' (History's month title): the month / year grid, picking a month shows it. Future days and
 *  months are greyed out, as the day picker can't go forward. */
/** The jump calendar itself, shared by "Go to a day" and the task form's date fields (Change 10): a month grid (always 6 week
 *  rows, so it never changes size) whose title opens a month / year grid. o: {base: the day whose month it opens on, sel: the
 *  highlighted day, min / max: the first and last day that can be picked ('' = no limit), months: start on the month grid,
 *  onDay(k), onMonth(y, m) (only with months: picking a month ends it)}. Returns a click handler for buttons inside `box`. */
function jumpCal(box, o) {
  const td = today(), ws = C.calStart(S.db), p2 = n => String(n).padStart(2, '0'), min = o.min || '', max = o.max || '';
  const by = +o.base.slice(0, 4), bm = +o.base.slice(5, 7), J = { y: by, m: bm, view: o.months ? 'months' : 'days' };
  const mi = (y, m) => y * 12 + m, last = (y, m) => y + '-' + p2(m) + '-' + p2(new Date(y, m, 0).getDate()), firstOf = (y, m) => y + '-' + p2(m) + '-01';
  const monthOff = (y, m) => (max && firstOf(y, m) > max) || (min && last(y, m) < min); // nothing in that month can be picked
  const draw = () => {
    let h;
    if (J.view === 'months') {
      h = '<div class="mhead jhead"><button type="button" class="opt" data-jy="-1" aria-label="Previous year"' + (min && J.y <= +min.slice(0, 4) ? ' disabled' : '') + '>◀</button><b>' + J.y + '</b><button type="button" class="opt" data-jy="1" aria-label="Next year"' + (max && J.y >= +max.slice(0, 4) ? ' disabled' : '') + '>▶</button></div>' +
        '<div class="jmonths">' + C.MONTH_LONG.map((n, i) => '<button type="button" class="opt jm' + (J.y === by && i + 1 === bm ? ' on' : '') + '" data-jm="' + (i + 1) + '"' + (monthOff(J.y, i + 1) ? ' disabled' : '') + '>' + n.slice(0, 3) + '</button>').join('') + '</div>';
    } else {
      const first = firstOf(J.y, J.m), lead = ws === 'sun' ? C.weekday(first) : (C.weekday(first) + 6) % 7, dim = new Date(J.y, J.m, 0).getDate();
      const heads = (ws === 'sun' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0]).map(i => '<span class="jwd">' + WDS[i].slice(0, 2) + '</span>').join('');
      let cells = ''; for (let i = 0; i < lead; i++) cells += '<span></span>';
      for (let n = 1; n <= dim; n++) { const k = J.y + '-' + p2(J.m) + '-' + p2(n); cells += '<button type="button" class="jd' + (k === o.sel ? ' on' : '') + (k === td ? ' now' : '') + '" data-jd="' + k + '"' + ((max && k > max) || (min && k < min) ? ' disabled' : '') + '>' + n + '</button>'; }
      for (let i = lead + dim; i < 42; i++) cells += '<span class="jblank"></span>'; // Dec 2 (Isabella): always 6 week rows, so the popup never changes size and the arrows stay put
      const prevOff = min && mi(J.y, J.m) <= mi(+min.slice(0, 4), +min.slice(5, 7)), nextOff = max && mi(J.y, J.m) >= mi(+max.slice(0, 4), +max.slice(5, 7));
      h = '<div class="mhead jhead"><button type="button" class="opt" data-jmo="-1" aria-label="Previous month"' + (prevOff ? ' disabled' : '') + '>◀</button><button type="button" class="jtitle" data-jview aria-label="Pick a month and year"><b>' + C.MONTH_LONG[J.m - 1] + ' ' + J.y + '</b> ▾</button>' +
        '<button type="button" class="opt" data-jmo="1" aria-label="Next month"' + (nextOff ? ' disabled' : '') + '>▶</button></div><div class="jgrid">' + heads + cells + '</div>';
    }
    box.innerHTML = h;
  };
  { const v = J.view; J.view = 'days'; draw(); box.style.height = box.offsetHeight + 'px'; J.view = v; } // the month / year grid takes the same space
  draw();
  return b => { // true when the button was the calendar's own
    if (b.dataset.jy) { J.y += +b.dataset.jy; draw(); return true; }
    if (b.dataset.jmo) { const k = J.y * 12 + J.m - 1 + +b.dataset.jmo; J.y = Math.floor(k / 12); J.m = k % 12 + 1; draw(); return true; }
    if ('jview' in b.dataset) { J.view = 'months'; draw(); return true; }
    if (b.dataset.jm) { J.m = +b.dataset.jm; if (o.months && o.onMonth) { o.onMonth(J.y, J.m); return true; } J.view = 'days'; draw(); return true; }
    if (b.dataset.jd) { o.onDay(b.dataset.jd); return true; }
    return false;
  };
}
function openJump(mode) {
  const p2 = n => String(n).padStart(2, '0');
  openSheet('<h3>' + (mode === 'month' ? 'Go to a month' : 'Go to a day') + '</h3><div id="jbox"></div><div class="btns"><button type="button" class="sec" data-jclose>Close</button>' +
    (mode === 'day' ? '<button type="button" class="sec" data-jtoday>Today</button>' : '') + '</div>');
  $('sheet').classList.add('jsheet');
  // P-BUG-7: History's month title opens on History's own day; future days and months greyed (I)
  const cal = jumpCal($('jbox'), { base: mode === 'month' ? S.hmonth || S.hDay || today() : S.viewDay, sel: S.viewDay, max: today(), months: mode === 'month',
    onDay: k => { closeSheet(); setViewDay(k); },
    onMonth: (y, m) => { closeSheet(); S.hmonth = y + '-' + p2(m) + '-01'; S.hSel = false; renderHistory(); } }); // HIST-1: a new month clears the selection
  $('sheet').onclick = e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (cal(b)) return;
    if ('jtoday' in b.dataset) { closeSheet(); return setViewDay(today()); }
    if ('jclose' in b.dataset) closeSheet();
  };
}
/** Change 10 (Isabella, 0.1.7): the task form's Due date and Sleep until open the same calendar, as a second popup over the
 *  form (so the form keeps what she typed). Future days can be picked; the input's min / max set the allowed range. */
function calTitle(inp) { // the field's own name: data-cal, else the label around it or just before it
  if (inp.dataset.cal) return inp.dataset.cal;
  const own = inp.closest('label'), txt = el => [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').replace(/\(optional\)/i, '').trim();
  if (own && txt(own)) return txt(own);
  let el = (inp.closest('.inl') || inp.parentElement.querySelector('.dayf') || inp).previousElementSibling;
  while (el && el.tagName !== 'LABEL') el = el.previousElementSibling;
  return el && txt(el) ? txt(el) : 'Pick a day';
}
function openDatePick(inp, title) {
  const bg = $('sheet2-bg') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'sheet2-bg', className: 'sheet-bg sheet2-bg' }));
  const sh = $('sheet2') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'sheet2', className: 'sheet jsheet sheet2' }));
  sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-modal', 'true');
  linkMin(inp);
  const td = today(), v = inp.value, close = () => { sh.style.display = bg.style.display = 'none'; sh.innerHTML = ''; };
  const set = k => { inp.value = k; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); dayFieldSync(inp); };
  sh.innerHTML = '<h3>' + esc(title) + '</h3><div id="jbox2"></div><div class="btns"><button type="button" class="sec" data-jclose>Close</button>' +
    (!(inp.min && td < inp.min) && !(inp.max && td > inp.max) ? '<button type="button" class="sec" data-jtoday>Today</button>' : '') + '</div>';
  sh.style.display = bg.style.display = 'block';
  const cal = jumpCal($('jbox2'), { base: v || (inp.min && inp.min > td ? inp.min : td), sel: v, min: inp.min, max: inp.max, onDay: k => { set(k); close(); } });
  bg.onclick = close;
  sh.onclick = e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (cal(b)) return;
    if ('jtoday' in b.dataset) { set(td); return close(); }
    if ('jclose' in b.dataset) close();
  };
}
function setViewDay(d) {
  const t = today();
  S.viewDay = d > t ? t : d;
  S.device.view = { day: S.viewDay, lastSeen: Date.now() }; saveDevice();
  render();
}
function renderNav() {
  // MR-36: on a timer page the bar lights the tab it was opened from (the one Back returns to), e.g. Plan for a plan timer
  const onTimer = S.tab === 'more' && /^(stopwatch|pomodoro|plantimer)$/.test(S.more) && S.timerFrom, lit = onTimer ? S.timerFrom.tab : S.tab;
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === lit));
  ['plan', 'tasks', 'history', 'more'].forEach(t => { $('pane-' + t).style.display = t === S.tab ? '' : 'none'; });
}
function render() {
  if (!S.db) return;
  C.setLive(S.savingTimer ? [] : C.liveFromTimer(S.db, S.device.timer, Date.now())); // MN-2: the running session counts on cards, goal bars and streaks
  renderHeader(); renderBanners(); renderNav();
  if (S.tab === 'tasks') renderTasks();
  else if (S.tab === 'plan') renderPlan();
  else if (S.tab === 'more') renderMore();
  else if (S.tab === 'history') renderHistory(); // HX-5
  renderTimerBar();
}

// ---------------------------------------------------------------- History tab (HX-5, history-prep H5; HIST-1..9, 17, 18)
function historyStreak() { // worked out once per change of the data (it walks every day since the first entry)
  const k = S.db.meta.clock + '|' + today();
  if (!S.hStreak || S.hStreak.k !== k) S.hStreak = { k, v: C.completeStreak(S.db, today()) };
  return S.hStreak.v;
}
function histAmount(e) { // HIST-8: the amount in words
  const sec = C.entrySeconds(e), parts = [];
  if (sec > 0) parts.push(C.fmtDuration(sec));
  if (e.count) parts.push(e.count + ' ' + (e.unit || ''));
  if (!parts.length) parts.push(e.done > 1 ? e.done + '× completed' : e.kind === 'bonus' ? 'bonus' : e.done ? 'done' : 'worked on it');
  return parts.join(' · ');
}
function histTime(e) { // Q13: an entry added for a past day has no clock time on its row
  const back = !e.originalDay && C.dayFor(new Date(e.at), resetHour()) !== e.day;
  return back ? '' : new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
/** A8 (tester): a plan session's title without the stored timer icon ("⏱️ Plan" from the old app, "Plan: Morning routine"
 *  from Beta): the plan's name, or "Plan session" when an imported one kept none. The screens draw one icon in front. */
function sessTitle(e) {
  const n = String((e && e.name) || '').replace(/^(\u23f1\ufe0f?|\ud83c\udf45)\s*/u, '').replace(/^Plan:\s*/, '').trim();
  return !n || n === 'Plan' ? 'Plan session' : n;
}
function histRow(r, stepsBy) {
  const e = r.entry, pts = r.points ? '<span class="hpts">+' + r.points + '</span>' : '';
  if (r.kind === 'session') {
    const icon = e.pomo ? '🍅' : '⏱️', when = [histTime(e), C.fmtDuration(r.seconds)].filter(Boolean).join(' · ');
    return '<button type="button" class="hrow hsess" data-hsess="' + esc(e.id) + '"><span class="hmain"><b>' + icon + ' ' + esc(sessTitle(e)) + '</b><span>' + esc(when) + '</span></span>' + pts + '</button>' +
      '<div class="hkids">' + r.children.map(k => '<button type="button" class="hkid" data-hentry="' + esc(k.id) + '"><span class="hmain"><b>' + (k.done ? '✅' : '⏱️') + ' ' + esc(k.name) + '</b><span>' + esc(histAmount(k)) + '</span></span>' +
        (k.points ? '<span class="hpts">+' + k.points + '</span>' : '') + '</button>').join('') + '</div>';
  }
  const icon = e.kind === 'timer' ? (e.pomo ? '🍅 ' : '⏱️ ') : e.kind === 'bonus' ? '🎯 ' : '', cat = e.category ? '<span class="dot cat-' + e.category + '"></span>' : '';
  const sub = [histTime(e), e.kind === 'quick' ? 'Quick Log' : '', histAmount(e)].filter(Boolean).join(' · ');
  const st = e.taskId && stepsBy[e.taskId] ? '<span class="hnote">☑ ' + esc(stepsBy[e.taskId]) + '</span>' : ''; // CHK-3
  if (e.taskId) delete stepsBy[e.taskId]; // once per task and day
  return '<button type="button" class="hrow" data-hentry="' + esc(e.id) + '"><span class="hmain"><b>' + cat + icon + esc(e.name || '') + '</b><span>' + esc(sub) + '</span>' +
    (e.note ? '<span class="hnote">📝 ' + esc(e.note) + '</span>' : '') + st + '</span>' + pts + '</button>';
}
// 0.1.25 change 1 (Isabella): History search. 🔍 in the header opens the shared search box; a non-empty search lists the
// matching entries (C.historySearch) in place of the calendar and day, 100 at a time; a row opens its day. While the box is
// open only #hbody is redrawn, so the field keeps its focus and the keyboard stays up.
function histStreakHtml() { const sk = historyStreak(); return '🔥 Current: <b>' + sk.current + '</b> · 🏆 Longest: <b>' + sk.longest + '</b>'; }
function histChips(cat) {
  const cats = [['all', 'All', ''], ...C.CATS.map(k => [k, C.CAT_LABEL[k], CAT_ICON[k] + ' '])];
  return '<div class="prow4 hcats">' + cats.map(([k, l, i]) => '<button class="chip' + (cat === k ? ' on' : '') + (k !== 'all' ? ' c-' + k : '') + '" data-hcat="' + k + '"><b>' + i + esc(l) + '</b></button>').join('') + '</div>';
}
function histSearchRow({ entry: e, session }) { // the History row look, with the date first and the plan session's name
  const icon = e.kind === 'timer' ? (e.pomo ? '🍅 ' : '⏱️ ') : e.kind === 'bonus' ? '🎯 ' : '', cat = e.category ? '<span class="dot cat-' + e.category + '"></span>' : '';
  const dt = new Date(e.day + 'T12:00'), date = dt.toLocaleDateString([], Object.assign({ weekday: 'short', month: 'short', day: 'numeric' }, e.day.slice(0, 4) !== today().slice(0, 4) ? { year: 'numeric' } : {}));
  const sub = [date, histTime(e), e.kind === 'quick' ? 'Quick Log' : '', histAmount(e)].filter(Boolean).join(' · ');
  return '<button type="button" class="hrow" data-hgo="' + esc(e.day) + '"><span class="hmain"><b>' + cat + icon + esc(e.name || '') + '</b><span>' + esc(sub) + '</span>' +
    (session ? '<span class="hnote">' + (session.pomo ? '🍅' : '⏱️') + ' ' + esc(sessTitle(session)) + '</span>' : '') +
    (e.note ? '<span class="hnote">📝 ' + esc(e.note) + '</span>' : '') + '</span>' + (e.points ? '<span class="hpts">+' + e.points + '</span>' : '') + '</button>';
}
function histResults(q, cat) {
  const all = C.historySearch(S.db, q, cat), n = S.hLimit || 100, rows = all.slice(0, n);
  return '<section class="fcard hday hres">' + (rows.length ? rows.map(histSearchRow).join('') +
    (all.length > n ? '<button type="button" class="more" data-hmore>Show more</button>' : '') : '<div class="empty">No matches</div>') + '</section>';
}
function histInput(e) {
  S.hq = e.target.value; S.hLimit = 100;
  if (!S.hq && !(e instanceof InputEvent)) S.hClose = true; // the ✕ (searchClear sends a plain Event): close the box once its click is over
  renderHistory();
}
document.addEventListener('click', e => { // after searchClear (registered earlier): the ✕'s own click closes the box, so nothing under it moves before the press ends
  if (!S.hClose) return; S.hClose = false;
  if (e.target.closest && e.target.closest('#pane-history .srch')) { S.hOpen = false; S.hq = ''; renderHistory(); } // the ✕ hides once the field is empty, so its click can land on the field
}, true);
function renderHistory() {
  const p = $('pane-history'), inp = $('hq');
  if (S.hOpen && inp && p.contains(inp)) { $('hstreak').innerHTML = histStreakHtml(); $('hbody').innerHTML = historyBody(); return; }
  p.innerHTML = '<div class="hhead"><div class="hstreak" id="hstreak">' + histStreakHtml() + '</div><button type="button" class="opt hsrch" data-hsearch aria-label="Search History">🔍</button></div>' +
    (S.hOpen ? searchBox('<input class="search" id="hq" type="search" placeholder="Search History" autocomplete="off" aria-label="Search History">') : '') + '<div id="hbody">' + historyBody() + '</div>';
  if (S.hOpen) { const i = $('hq'); i.value = S.hq || ''; i.addEventListener('input', histInput); }
}
function historyBody() {
  const q = S.hOpen ? String(S.hq || '').trim() : '';
  if (q) return histChips(S.hcat || 'all') + histResults(q, S.hcat || 'all');
  // P-BUG-7 (Isabella, 0.1.8): History keeps its own selected day (S.hDay, today when first opened); picking a day here
  // never moves the Plan / Tasks / Metrics day, and their day picker doesn't move History's
  const td = today(), vd = S.hDay = S.hDay && S.hDay <= td ? S.hDay : td, cat = S.hcat || 'all';
  if (!S.hmonth) { S.hmonth = vd.slice(0, 8) + '01'; S.hSel = true; }
  const mp = C.parseDay(S.hmonth), canNext = S.hmonth < td.slice(0, 8) + '01';
  const prevM = mp.m === 1 ? (mp.y - 1) + '-12-01' : C.dayKey(mp.y, mp.m - 1, 1), nextM = mp.m === 12 ? (mp.y + 1) + '-01-01' : C.dayKey(mp.y, mp.m + 1, 1);
  const month = C.historyMonth(S.db, mp.y, mp.m, cat), sel = S.hSel && vd.slice(0, 8) + '01' === S.hmonth ? vd : '';
  let cal = C.weekLetters(S.db).map(w => '<div class="hw">' + w + '</div>').join('');
  for (let i = 0; i < C.monthLead(S.db, mp.y, mp.m); i++) cal += '<div></div>';
  month.forEach(x => {
    const fut = x.day > td;
    cal += '<button type="button" class="hsq lv' + x.level + (x.complete ? ' comp' : '') + (x.day === td ? ' today' : '') + (x.day === sel ? ' sel' : '') + '"' + (fut ? ' disabled' : ' data-hday="' + x.day + '"') + '>' +
      '<b>' + +x.day.slice(8) + '</b>' + (x.points ? '<span>' + x.points + '</span>' : '') + '</button>'; // Q12: points only
  });
  let h = '<div class="mhead hmonth"><button class="opt" data-hmonth="' + prevM + '" aria-label="Previous month">◀</button><button type="button" class="hmtitle" data-hjump aria-label="Pick a month"><b>' + C.MONTH_LONG[mp.m - 1] + ' ' + mp.y + '</b> ▾</button><button class="opt" ' + (canNext ? 'data-hmonth="' + nextM + '"' : 'disabled') + ' aria-label="Next month">▶</button></div>' +
    '<div class="fcard hcal"><div class="hgrid">' + cal + '</div><div class="hkey">' + /* Dec 2 (Isabella): no colour key under the calendar; the row keeps only "Today" */
      '<button type="button" class="opt htoday" data-htoday' + (vd === td && S.hmonth === td.slice(0, 8) + '01' ? ' disabled' : '') + '>Today</button></div></div>' + // WB-3: the quick way back, now that History has no day picker
    histChips(cat);
  if (sel) {
    const d = C.historyDay(S.db, sel, cat), stepsBy = {};
    Object.values(S.db.marks).forEach(m => { if (C.live(m) && m.kind === 'step' && m.day === sel) { const t = S.db.tasks[m.taskId], s = t && (t.steps || []).find(x => x.id === m.stepId); if (s) stepsBy[m.taskId] = (stepsBy[m.taskId] ? stepsBy[m.taskId] + ' · ' : '') + s.text; } });
    const dt = new Date(sel + 'T12:00');
    h += '<section class="fcard hday"><h3>' + esc(dt.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })) + '</h3>' +
      '<div class="hsum">✨ ' + d.summary.points + ' pts · ✅ ' + plural(d.summary.done, 'task') + ' · ⏱ ' + esc(C.fmtSecs(d.summary.seconds)) + ' logged</div>' +
      (d.rows.length ? d.rows.map(r => histRow(r, stepsBy)).join('') : '<div class="empty">No activity.</div>') + '</section>'; // HIST-17
  }
  return h;
}

// ---------------------------------------------------------------- Plan tab (slice 2, step 2.3: read-only view + ticking; PLAN-1..8, PLAN-24, PLAN-39)
// PLAN-SLICE-2.md section 3. Rows come from core.todayView / core.planView; nothing about ticks is stored.
function planLabel(p) { // PLAN-5: what kind of plan it is
  if (!p) return 'Refills at ' + (resetHour() === 0 ? 'midnight' : resetHour() + 'am');
  if (p.kind === 'oneoff') return 'One-off';
  if (C.planWeekly(p)) return 'Repeats weekly · ' + (S.db.settings.weekStart === 'sun' ? 'Sun' : 'Mon'); // 0.1.19 change 2; 0.1.21 change 5: the week's first day
  if (!p.days || !p.days.length) return 'Repeats every day';
  return 'Repeats ' + [1, 2, 3, 4, 5, 6, 0].filter(d => p.days.indexOf(d) >= 0).map(d => WDS[d]).join(', ');
}
function planRowsShown(v) { // PLAN-2: the category filter applies to every plan and to the counts
  const cat = S.pcat || 'all', keep = r => cat === 'all' || (S.db.tasks[r.taskId] || {}).category === cat;
  return { rows: v.rows.filter(keep), also: (v.also || []).filter(keep), sleep: (v.sleep || []).filter(keep) };
}
const PERIOD_WORDS = { hour: 'this hour', day: 'today', week: 'this week', month: 'this month', year: 'this year', total: 'total' }; // the card's goal-bar words, shared with plan rows
/** A7 (tester): the period word for the day being viewed, with its leading space. On a past day "today" is dropped
 *  ("20/20 pages"), and a week, month or year that isn't the current one is "that week" etc. */
const dayWord = d => (d === today() ? 'today' : 'that day'); // W2-A2: "Due today" / "due today" for the day being viewed
function periodWord(p) {
  const vd = S.viewDay, td = today(), ws = S.db.settings.weekStart;
  if (p === 'day' || p === 'hour') return vd !== td ? '' : p === 'day' ? ' today' : ' this hour'; // W2-A2: an hourly goal on a past day too
  if (p === 'week' || p === 'month' || p === 'year') return ' ' + (C.periodStart(p, vd, ws) === C.periodStart(p, td, ws) ? 'this ' : 'that ') + p;
  return ' ' + (PERIOD_WORDS[p] || '');
}
function planRowHtml(r, pid) {
  const t = S.db.tasks[r.taskId], unit = t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times';
  // MR-25 (old app's planGoalLine / goalLine): the plan goal when the row has one, otherwise the task's own goal as on its card; never both
  const g = r.goal ? null : C.goalProgress(S.db, t, S.viewDay, new Date(), S.viewDay);
  const met = '<span class="pmet">\u00a0✓</span>'; // 0.1.11 change 6: the tick is glued to the text, never on a line by itself
  const pill = r.goal ? '<span class="ppill">' + esc((r.current || 0) + '/' + r.goal.target + ' ' + unit) + ((r.current || 0) >= r.goal.target ? met : '') + '</span>'
    : g ? '<span class="ppill own">' + esc(g.current + '/' + g.target + ' ' + unit + periodWord(g.period)) + (g.current >= g.target ? met : '') + '</span>' : ''; // MR-42: the card's period words ("total", not "so far")
  // MR-38: "☑ 2/5 steps" on the row opens the same checklist as the task card, ticked right there (CHK-2: steps never finish the task)
  const ss = C.stepsState(S.db, t, S.viewDay), sk = 'p:' + pid + ':' + t.id, open = !!S.openSteps[sk];
  const steps = ss.length ? '<button class="stepsbtn" data-steps="' + esc(sk) + '">☑ ' + ss.filter(x => x.done).length + '/' + ss.length + ' steps ' + (open ? '▾' : '▸') + '</button>' + (open ? checklistHtml(t, 'plan') : '') : '';
  const ts = C.taskState(S.db, t, S.viewDay);
  const rs = t.type === 'recurring' ? recurringStatus(t, ts) : ts.dueDateIn != null && !ts.finished && !r.done ? dueDateHtml(ts.dueDateIn) : ''; // MR-41: the card's own wording, smaller beside a goal; 0.1.11 change 10: a due date too (DUE-2)
  const due = rs ? '<span class="pdue' + (pill ? ' small' : '') + '">' + rs + '</span>' : '';
  const noTick = pid === 'tomorrow' || pid === 'talso'; // 0.1.22 change 3: What's on tomorrow's rows are full plan rows with no tick
  return '<div class="prow' + (r.done ? ' done' : '') + (noTick ? ' tmr' : '') + '" data-prow="' + esc(t.id) + '" data-plan="' + esc(pid) + '">' +
    (noTick ? '' : '<button class="ck" data-ck="' + esc(t.id) + '" aria-label="' + (r.done ? 'Done' : 'Tick') + '">✓</button>') +
    '<span class="dot cat-' + t.category + '"></span><span class="nm">' + esc(t.name) + '</span>' +
    (pill || due ? '<span class="pside">' + pill + due + '</span>' : '') + steps + '</div>'; // 0.1.7 (Isabella): goal over due, in a column on the right
}
// Change 8 (Isabella, 0.1.7): a Not today task in a list it would normally be in: one dimmed line in the MR-32 look, the name
// and "🚫 not today" on the right edge, no tick. It isn't a .prow, so it never drags or ticks; a tap opens task detail.
function planSleepHtml(id) {
  const t = S.db.tasks[id];
  return '<div class="psleep" data-psleep="' + esc(id) + '" role="button" tabindex="0"><span class="dot cat-' + t.category + '"></span><span class="nm">' + esc(t.name) + '</span><span class="rback">🚫 not today</span></div>';
}
const tmrDay = () => C.addDays(today(), 1); // 0.1.21 change 2: What's on tomorrow is always the day after the real today
function renderPlan() {
  const p = $('pane-plan'), day = S.viewDay, plans = C.plansList(S.db);
  if (S.ptab !== 'today' && S.ptab !== 'tomorrow' && !plans.some(x => x.id === S.ptab)) S.ptab = 'today';
  const viewOf = id => (id === 'today' ? C.todayView(S.db, day) : id === 'tomorrow' ? C.tomorrowView(S.db, tmrDay()) : C.planView(S.db, id, day, today())); // P-BUG-6: a past day crosses off what was done that day; 0.1.21 change 2
  const left = id => planRowsShown(viewOf(id)).rows.filter(r => !r.done).length;
  const cats = [['all', 'All', ''], ...C.CATS.map(k => [k, C.CAT_LABEL[k], CAT_ICON[k] + ' '])];
  let h = '<div class="prow4">' + cats.map(([k, l, i]) => '<button class="chip' + ((S.pcat || 'all') === k ? ' on' : '') + (k !== 'all' ? ' c-' + k : '') + '" data-pcat="' + k + '"><b>' + i + esc(l) + '</b></button>').join('') + '</div>';
  // MR-45: plans that don't run on this day are tucked behind "💤 N more" at the end of the tab row; tapping it shows them there
  const onPlans = plans.filter(x => C.planActiveOn(x, day)), offPlans = plans.filter(x => !C.planActiveOn(x, day));
  const offOpen = offPlans.length > 0 && (!!S.offPlans || offPlans.some(x => x.id === S.ptab));
  const tabBtn = (x, sm, cls) => '<button class="ptab' + (cls || '') + (x.id === S.ptab ? ' on' : '') + '" role="tab" data-ptab="' + esc(x.id) + '">' + esc(x.name) + '<small>' + sm + '</small></button>';
  const onTabs = C.listsOrder(S.db).map(x => (x.id === 'tomorrow' ? { id: 'tomorrow', name: "What's on tomorrow" } : onPlans.find(q => q.id === x.id))).filter(Boolean); // 0.1.21 change 2: tomorrow's tab sits among the plans
  h += '<div class="ptabs" role="tablist">' + [{ id: 'today', name: "What's on today" }].concat(onTabs).map(x => tabBtn(x, left(x.id))).join('') +
    (offPlans.length ? '<button class="ptab pmore" data-poff aria-expanded="' + offOpen + '">' + (offOpen ? '💤 Hide' : '💤 ' + offPlans.length + ' more') + '<small>not today</small></button>' +
      (offOpen ? offPlans.map(x => tabBtn(x, 'next ' + WDS[C.weekday(C.nextActiveDay(x, day))], ' off')).join('') : '') : '') +
    '<button class="ptab pnew" data-pnew aria-label="New plan">＋</button></div>';
  const v = viewOf(S.ptab), shown = planRowsShown(v), plan = S.ptab === 'today' || S.ptab === 'tomorrow' ? null : S.db.plans[S.ptab];
  if (S.ptab === 'tomorrow') { // 0.1.21 change 2: no ticks, no timer, no menu; + Add tasks, remove and reorder only
    h += '<section class="pcard" id="planlist" data-plan="tomorrow"><div class="phead"><h3>What\'s on tomorrow</h3><button class="pmenu" data-pmenu aria-label="Plan menu">⋯</button><div class="pmeta">' + esc(C.fmtDay(tmrDay(), today())) + ' · ' + shown.rows.length + ' task' + (shown.rows.length === 1 ? '' : 's') + '</div></div>' +
      (shown.rows.length ? shown.rows.map(r => planRowHtml(r, 'tomorrow')).join('') : '<div class="empty">Nothing here. Drag a task in.</div>') +
      '<button class="add padd" data-padd>+ Add tasks</button>' +
      (shown.also.length ? '<h4 class="also">Also available</h4>' + shown.also.map(r => planRowHtml(r, 'talso')).join('') : ''); // 0.1.22 change 3: full rows
  } else {
  const n = shown.rows.filter(r => r.done).length, pct = shown.rows.length ? Math.round(n / shown.rows.length * 100) : 0;
  h += '<section class="pcard" id="planlist" data-plan="' + esc(S.ptab) + '"><div class="phead"><h3>' + esc(plan ? plan.name : S.viewDay === today() ? "What's on today" : 'What was on ' + C.fmtDay(S.viewDay, today())) + '</h3>' + // WB-4
    '<button class="pmenu" data-pmenu aria-label="Plan menu">⋯</button>' + (v.rows.some(r => !r.done) ? '<button class="prun" data-prun aria-label="Run this plan in a timer">▶</button>' : '') +
    '<div class="pmeta">' + esc(planLabel(plan)) + ' · ' + n + '/' + shown.rows.length + ' done' +
      (plan && !C.planActiveOn(plan, day) ? '<span class="poffnote"> · next run ' + WDS[C.weekday(C.nextActiveDay(plan, day))] + ', nothing ticked yet</span>' : '') + '</div></div>' + // MR-47
    '<div class="pbar big' + (shown.rows.length && n === shown.rows.length ? ' met' : '') + '"><i style="width:' + pct + '%"></i></div>' +
    (shown.rows.length ? shown.rows.map(r => planRowHtml(r, S.ptab)).join('') : '<div class="empty">Nothing here. Drag a task in.</div>') +
    (S.ptab === 'today' && v.checkin ? '<button type="button" class="mxcheck' + (v.checkin.done ? ' done' : '') + '" data-mxopen><span class="ck">✓</span><span>📊 ' + // PLAN-12/13: part of a complete day (Q-7)
      (v.checkin.done ? 'Metrics rated: ' + v.checkin.total + ' of ' + v.checkin.total : (day === today() ? 'Rate today\'s metrics: ' : 'Rate metrics for ' + esc(C.fmtDay(day, today())) + ': ') + v.checkin.rated + ' of ' + v.checkin.total + ' rated') + '</span></button>' : '') +
    '<button class="add padd" data-padd>+ Add tasks</button>';
  if (shown.also.length) h += '<h4 class="also">Also available</h4>' + shown.also.map(r => planRowHtml(r, 'also')).join(''); // PLAN-39
  h += shown.sleep.map(r => planSleepHtml(r.taskId)).join(''); // Change 8: Not today tasks sleep at the very bottom
  }
  const oldRow = p.querySelector('.ptabs'), keep = oldRow ? oldRow.scrollLeft : 0; // the tab row stays where she scrolled it
  p.innerHTML = h + '</section>';
  const newRow = p.querySelector('.ptabs'); if (newRow) newRow.scrollLeft = keep;
  // MR-49: the row only moves when a different tab gets selected (as far as needed to show it), or to bring the first
  // tucked plan into view right after "💤 N more"; any other redraw leaves it exactly where she scrolled it
  if (S.ptabShown !== S.ptab && newRow && newRow.clientWidth > 0) { S.ptabShown = S.ptab; showPlanTab(); } // a hidden pane has no layout yet: try again when it shows
  if (S.revealOff) { S.revealOff = false; showPlanTab(newRow && newRow.querySelector('.ptab.off')); }
}
function showPlanTab(el) { // a tab (the selected one by default) is brought fully into view in the sideways tab row (only the row scrolls, never the page)
  const row = document.querySelector('#pane-plan .ptabs'), on = el || (row && row.querySelector('.ptab.on'));
  if (!row || !on) return;
  const r = row.getBoundingClientRect(), t = on.getBoundingClientRect();
  if (t.right > r.right) row.scrollLeft += t.right - r.right + 8;
  else if (t.left < r.left) row.scrollLeft -= r.left - t.left + 8;
}

// ---------------------------------------------------------------- Plan tab (slice 2, step 2.4): adding and removing on "What's on today",
// the row popup (PLAN-11, PLAN-41) and "This task is complete." (PLAN-25)
function openTmrRowSheet(taskId, pid) { // 0.1.21 change 2: a row on What's on tomorrow (pid 'tomorrow' or its Also available, 'talso')
  const t = S.db.tasks[taskId]; if (!t) return;
  const also = pid === 'talso', btn = (k, l, cls) => '<button class="' + (cls || 'sec') + ' wide" data-tr="' + k + '">' + l + '</button>';
  openSheet('<h3>' + esc(t.name) + '</h3>' + (also ? btn('add', '➕ Add to tomorrow\'s list', 'pri') : btn('remove', '➖ Remove from tomorrow') + btn('moveto', '↪️ Move to…') + btn('copyto', '📋 Copy to…')) + btn('detail', 'ℹ️ Task details') +
    '<div class="btns"><button class="sec" data-tr="close">Close</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-tr]'); if (!b) return;
    const k = b.dataset.tr; closeSheet();
    if (k === 'add') act('today-add', () => C.todayAdd(S.db, tmrDay(), taskId, new Date()), '➕ Added "' + t.name + '" to tomorrow\'s list');
    if (k === 'remove') act('today-remove', () => C.todayRemove(S.db, tmrDay(), taskId, new Date()), '➖ Removed "' + t.name + '" from tomorrow');
    if (k === 'moveto' || k === 'copyto') openMoveTo(taskId, 'tomorrow', k === 'copyto'); // 0.1.21
    if (k === 'detail') openDetail(taskId);
  };
}
function planRowTap(prw) { const pid = prw.dataset.plan; if (pid === 'tomorrow' || pid === 'talso') return openTmrRowSheet(prw.dataset.prow, pid); return pid === 'today' || pid === 'also' ? openPlanRowSheet(prw.dataset.prow, pid) : openPlanGoalSheet(prw.dataset.prow, pid); }
function openPlanRowSheet(taskId, pid) { // tap a row (not its ✓) or right-click it
  const t = S.db.tasks[taskId]; if (!t) return;
  const also = pid === 'also', today = pid === 'today';
  const btn = (k, l, cls) => '<button class="' + (cls || 'sec') + ' wide" data-pr="' + k + '">' + l + '</button>';
  openSheet('<h3>' + esc(t.name) + '</h3>' +
    (also ? btn('commit', '➕ Add to today\'s list', 'pri') + '<div class="hint">Then it counts toward a complete day.</div>' : '') +
    (today ? (() => { const r = C.todayView(S.db, S.viewDay).rows.find(x => x.taskId === taskId), unit = t.log === 'time' ? 'minutes' : t.log === 'count' ? (t.unit || 'units') : 'times';
      return '<label>Goal for today (optional)</label><div class="inl"><input id="tg_t" type="number" min="1" inputmode="numeric" placeholder="none" value="' + (r && r.goal ? r.goal.target : '') + '"><span>' + esc(unit) + '</span></div>' +
        '<div class="btns"><button class="sec" data-pr="goal-clear">Remove goal</button><button class="pri" data-pr="goal">Save goal</button></div>'; })() + btn('remove', '➖ Remove from today') : '') +
    (also ? btn('moveto', '📋 Add to a plan…') : btn('moveto', '↪️ Move to…') + btn('copyto', '📋 Copy to…')) + btn('detail', 'ℹ️ Task details') + '<div class="btns"><button class="sec" data-pr="close">Close</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pr]'); if (!b) return;
    const k = b.dataset.pr, gv = $('tg_t') ? $('tg_t').value : ''; closeSheet();
    if (k === 'goal') act('today-goal', () => C.setTodayGoal(S.db, S.viewDay, taskId, gv, new Date()), +gv > 0 ? '🎯 Goal for today: ' + (+gv) : 'Goal removed');
    if (k === 'goal-clear') act('today-goal', () => C.setTodayGoal(S.db, S.viewDay, taskId, null, new Date()), 'Goal removed');
    if (k === 'commit') act('today-add', () => C.todayAdd(S.db, S.viewDay, taskId, new Date()), '➕ Added "' + t.name + '" to today\'s list'); // PLAN-41
    if (k === 'remove') act('today-remove', () => C.todayRemove(S.db, S.viewDay, taskId, new Date()), '➖ Removed "' + t.name + '" from today'); // PLAN-11
    if (k === 'moveto') openMoveTo(taskId, pid); // PLAN-27
    if (k === 'copyto') openMoveTo(taskId, pid, true); // 0.1.18 change 6
    if (k === 'detail') openDetail(taskId);
  };
}
function openDoneSheet(taskId, pid) { // PLAN-25: tapping the ✓ of a task that's already done
  const t = S.db.tasks[taskId]; if (!t) return;
  const pv = pid && pid !== 'today' && pid !== 'also' ? C.planView(S.db, pid, S.viewDay, today()) : null, row = pv && pv.rows.find(r => r.taskId === taskId);
  const last = C.lastCompletionIn(S.db, taskId, row ? row.start : S.viewDay, S.viewDay); // review SF1: anywhere in the row's window (PLD-2, PLD-3)
  const when = last && last.day !== S.viewDay ? ' (' + C.fmtDay(last.day, today()) + ')' : '';
  openSheet('<h3>' + esc(t.name) + '</h3><p>This task is complete.</p>' +
    '<button class="pri wide" data-dn="more">Log more</button>' +
    (last ? '<button class="sec wide" data-dn="undo">Undo completion' + esc(when) + '</button>'
      : '<div class="hint" id="dn_why">There\'s no single completion to undo: it was reached by ' + (row && row.goal ? 'its goal for this plan' : 'the time or count logged') + '. You can change those entries in task details.</div>') +
    '<div class="btns"><button class="sec" data-dn="cancel">Cancel</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-dn]'); if (!b) return;
    const k = b.dataset.dn; closeSheet();
    if (k === 'more') { if (t.log === 'done' && C.hasPoints(t)) logIt(t, { finish: true }); else openLogSheet(t); }
    if (k === 'undo' && last) act('undo-completion', () => C.softDelete(S.db, 'entries', last.id, new Date()), '↩️ Completion undone' + when);
  };
}
function addToPlan(t) { // TASK-30, PLAN-28: from the Tasks tab (swipe right or "Add to plan") into "What's on today"
  const r = C.todayList(S.db, today()).main.indexOf(t.id) >= 0 ? { already: true } : null;
  if (r) return toast('📋 Already in plan');
  act('today-add', () => C.todayAdd(S.db, today(), t.id, new Date()), '📋 Added to What\'s on today');
}

// ---------------------------------------------------------------- Plan tab (slice 2, step 2.5): your own plans (PLAN-14..18, PLAN-21),
// the "+" tab, the ⋯ menu, the "+ Add tasks" picker and the plan-goal popup
function planRepeatHtml(st) { // the Repeats choice shared by "New plan" and "Repeat days"
  const o = (v, l) => '<button type="button" class="opt' + (st.rep === v ? ' on' : '') + '" data-prep="' + v + '">' + l + '</button>';
  return '<label>Repeats</label><div class="opts">' + o('every', 'Every day') + o('weekly', 'Weekly') + o('days', 'On these days') + o('oneoff', 'One-off') + '</div>' +
    (st.rep === 'days' ? '<div class="opts wd">' + [1, 2, 3, 4, 5, 6, 0].map(d => '<button type="button" class="opt' + (st.days.indexOf(d) >= 0 ? ' on' : '') + '" data-pday="' + d + '">' + WDS[d] + '</button>').join('') + '</div>' : '') +
    '<div class="hint">' + (st.rep === 'oneoff' ? 'Stays as it is until you clear it.' : 'Refills at the day reset' + (st.rep === 'days' ? ' on the days you pick.' : st.rep === 'weekly' ? (S.db.settings.weekStart === 'sun' ? ' on Sundays.' : ' on Mondays.') : ', every day.')) + '</div>';
}
function openPlanForm(planId) { // "+" tab (new) or ⋯ → Rename / Repeat days (edit)
  const p = planId ? S.db.plans[planId] : null;
  const st = { name: p ? p.name : '', rep: !p ? 'every' : p.kind === 'oneoff' ? 'oneoff' : C.planWeekly(p) ? 'weekly' : p.days.length ? 'days' : 'every', days: p ? p.days.slice() : [1, 2, 3, 4, 5] };
  const draw = () => {
    openSheet('<h3>' + (p ? 'Edit plan' : 'New plan') + '</h3><label>Name</label><input id="pf_name" maxlength="60" placeholder="e.g. Morning routine" value="' + esc(st.name) + '">' +
      '<div id="pf_rep">' + planRepeatHtml(st) + '</div><div class="problems" id="pf_prob"></div>' +
      '<div class="btns"><button class="sec" data-pf="cancel">Cancel</button><button class="pri" data-pf="save">' + (p ? 'Save' : 'Create') + '</button></div>');
    const nm = $('pf_name'); nm.oninput = () => { st.name = nm.value; };
    if (!p) nm.focus();
  };
  draw();
  $('sheet').onclick = e => {
    const r = e.target.closest('[data-prep]'); if (r) { st.rep = r.dataset.prep; $('pf_rep').innerHTML = planRepeatHtml(st); return; }
    const d = e.target.closest('[data-pday]');
    if (d) { const k = +d.dataset.pday, i = st.days.indexOf(k); if (i >= 0) st.days.splice(i, 1); else st.days.push(k); $('pf_rep').innerHTML = planRepeatHtml(st); return; }
    const b = e.target.closest('[data-pf]'); if (!b) return;
    if (b.dataset.pf === 'cancel') return closeSheet();
    const name = String(st.name).trim();
    if (!name) { $('pf_prob').textContent = 'Name is missing'; return; }
    if (st.rep === 'days' && !st.days.length) { $('pf_prob').textContent = 'Pick at least one day'; return; }
    const kind = st.rep === 'oneoff' ? 'oneoff' : st.rep === 'weekly' ? 'weekly' : 'repeat', days = st.rep === 'days' ? st.days : [];
    closeSheet();
    if (p) act('plan-edit', () => { C.renamePlan(S.db, p.id, name, new Date()); C.setPlanRepeat(S.db, p.id, kind, days, new Date(), today()); }, 'Saved');
    else { const out = act('plan-add', () => C.addPlan(S.db, { name, kind, days }, S.viewDay, new Date()), 'Created "' + name + '"'); if (out && out.result) { S.ptab = out.result.id; renderPlan(); } }
  };
}
// MR-52 "Share plan" (renamed in 0.1.15 change 4): one-way, no connection. The plan on screen as plain text with a short starter prompt; the
// phone's share sheet (navigator.share) on a touch screen, else copied to the clipboard, else shown in a box to copy by hand.
function planShareText(pid) {
  const day = S.viewDay, now = new Date(), p = pid === 'today' ? null : S.db.plans[pid];
  const v = pid === 'today' ? C.todayView(S.db, day) : C.planView(S.db, pid, day, today()); if (!v) return '';
  const tag = s => String(s).replace(/<[^>]*>/g, '');
  const lines = v.rows.map((r, i) => {
    const t = S.db.tasks[r.taskId], unit = t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times', bits = [];
    const g = r.goal ? null : C.goalProgress(S.db, t, day, now, day);
    if (r.goal) bits.push('goal ' + (r.current || 0) + '/' + r.goal.target + ' ' + unit + (p ? ' in this plan' : ' today'));
    else if (g) bits.push('goal ' + g.current + '/' + g.target + ' ' + unit + periodWord(g.period));
    const mins = C.contributions(S.db, t.id, day, day).reduce((s, c) => s + (c.minutes || 0), 0);
    if (mins) bits.push(C.fmtMinutes(mins) + ' spent today');
    if (t.type === 'recurring') { const rs = tag(recurringStatus(t, C.taskState(S.db, t, day))); if (rs) bits.push(rs.toLowerCase()); }
    if (t.type === 'one-time' && t.dueDate) { const n = C.daysBetween(day, t.dueDate); bits.push(n < 0 ? -n + 'd overdue' : n === 0 ? 'due today' : 'due ' + C.fmtDay(t.dueDate, day)); }
    const ss = C.stepsState(S.db, t, day); if (ss.length) bits.push(ss.filter(x => x.done).length + '/' + ss.length + ' steps');
    return (i + 1) + '. ' + (r.done ? '[done] ' : '[ ] ') + t.name + (bits.length ? ' (' + bits.join('; ') + ')' : '');
  });
  const time = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return 'Please help me with my plan: suggest a good order for these tasks, make a time-block schedule starting from now, and encourage me as I work through each one.\n\n' +
    (p ? 'Plan: ' + p.name : "Plan: What's on today") + ' · ' + C.fmtDay(day, today()) + (day === today() ? ', it is now ' + time : ' (a past day; it is now ' + time + ' today)') + '\n' +
    v.done + ' of ' + v.total + ' done.\n\n' + (lines.length ? lines.join('\n') : '(no tasks in this plan)');
}
function sharePlan(pid) {
  const text = planShareText(pid), title = 'My plan';
  const box = () => { openSheet('<h3>Share plan</h3><div class="hint">Copy this and paste it into your AI chat.</div><textarea id="sh_txt" rows="10" readonly>' + esc(text) + '</textarea><div class="btns"><button class="pri" data-sh="ok">Done</button></div>'); $('sh_txt').select(); $('sheet').onclick = e => { if (e.target.closest('[data-sh]')) closeSheet(); }; };
  const copy = () => navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(text).then(() => toast('📋 Plan copied: paste it into your AI chat'), box) : box();
  if (navigator.share && matchMedia('(hover: none)').matches) navigator.share({ title, text }).catch(e => { if (!e || e.name !== 'AbortError') copy(); }); // closing the share sheet isn't an error
  else copy();
}
function resetList(pid) { // 0.1.21 change 3 (in the ⋯ menu since 0.1.22 change 1): back to the automatic fill, at once, with Undo; never touches entries or ticks
  const tm = pid === 'tomorrow', d = tm ? tmrDay() : today(), name = tm ? "What's on tomorrow" : "What's on today";
  if (!C.resetDayList(S.db, d, new Date(), true)) return toast('Nothing to reset');
  return act('day-reset', () => C.resetDayList(S.db, d, new Date()), '↺ Reset "' + name + '"');
}
function openPlanMenu(planId) { // PLAN-18 (your plans), PLAN-29 and PLAN-30 (every list)
  if (planId === 'tomorrow') { // 0.1.22 change 1: What's on tomorrow's own ⋯ menu, Reset only
    openSheet('<h3>What\'s on tomorrow</h3><button class="sec wide" data-pm="reset">↺ Reset</button><div class="btns"><button class="sec" data-pm="close">Close</button></div>');
    $('sheet').onclick = e => { const b = e.target.closest('[data-pm]'); if (!b) return; closeSheet(); if (b.dataset.pm === 'reset') resetList('tomorrow'); };
    $('sheet').onchange = null;
    return;
  }
  const p = planId === 'today' ? null : S.db.plans[planId]; if (planId !== 'today' && !p) return;
  openSheet('<h3>' + esc(p ? p.name : "What's on today") + '</h3>' +
    // 0.1.7 Change 7 (Isabella): whether this list must be finished for a complete day; a change applies from today on
    '<label class="chk"><input type="checkbox" id="pm_must"' + (C.listMust(S.db, planId, today()) ? ' checked' : '') + '> Must finish for a complete day</label>' +
    '<button class="sec wide" data-pm="share">🤖 Share plan</button>' + // MR-52; renamed in 0.1.15 change 4
    '<button class="sec wide" data-pm="clear-done">✔️ Clear done</button><button class="sec wide" data-pm="clear-all">🧹 Clear all</button>' +
    '<button class="sec wide" data-pm="cleared">🕘 Recently cleared</button>' +
    '<button class="sec wide" data-pm="add">➕ Add tasks</button>' + // MR-56
    (planId === 'today' && S.viewDay === today() ? '<button class="sec wide" data-pm="reset">↺ Reset</button>' : '') + // 0.1.22 change 1: moved here from beside the title: What's on today has it too, in the same place (hand-added tasks carry over until done, MR-37 / P-BUG-5)
    (p ? '<button class="sec wide" data-pm="edit">✏️ Rename or change repeat</button>' +
      '<button class="sec wide danger" data-pm="delete">🗑 Delete plan</button>' : '') +
    '<div class="btns"><button class="sec" data-pm="close">Close</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pm]'); if (!b) return;
    const k = b.dataset.pm; closeSheet();
    if (k === 'share') sharePlan(planId);
    if (k === 'clear-done') clearList(planId, 'done');
    if (k === 'clear-all') clearList(planId, 'all');
    if (k === 'cleared') openCleared(planId);
    if (k === 'edit') openPlanForm(planId);
    if (k === 'add') openPlanPicker(planId);
    if (k === 'reset') resetList('today');
    if (k === 'delete') { S.ptab = 'today'; act('plan-delete', () => C.deletePlan(S.db, planId, new Date()), 'Deleted "' + p.name + '"'); }
  };
  $('sheet').onchange = e => {
    if (e.target.id !== 'pm_must') return;
    const on = e.target.checked, name = p ? p.name : "What's on today";
    act('plan-must', () => C.setListMust(S.db, planId, on, today(), new Date()), on ? '"' + name + '" must be finished for a complete day' : '"' + name + '" no longer needed for a complete day');
  };
}
function clearList(pid, mode) { // PLAN-29: at once, with a toast and Undo
  const name = pid === 'today' ? "What's on today" : S.db.plans[pid].name;
  const cat = S.pcat || 'all', shown = planRowsShown(pid === 'today' ? C.todayView(S.db, S.viewDay) : C.planView(S.db, pid, S.viewDay, today())).rows; // review SF5: only what's on screen
  const n = shown.filter(r => mode === 'all' || r.done).length;
  if (!n) return toast(mode === 'done' ? 'Nothing done to clear' : 'Nothing to clear');
  act('plan-clear', () => C.clearPlan(S.db, pid, mode, S.viewDay, new Date(), cat), '🧹 Cleared ' + n + (mode === 'done' ? ' done' : '') + (cat !== 'all' ? ' ' + C.CAT_LABEL[cat] : '') + ' from "' + name + '"');
}
function openCleared(pid) { // PLAN-30: Recently cleared, newest first, each with Put back
  const list = C.recentlyCleared(S.db, pid, S.viewDay, new Date());
  openSheet('<h3>Recently cleared</h3>' + (list.length ? list.map(x => {
    const t = S.db.tasks[x.taskId];
    return '<div class="drow"><div><b>' + esc(t.name) + '</b>' + (x.at ? '<span>' + esc(C.fmtDay(C.dayFor(new Date(x.at), resetHour()), today())) + '</span>' : '') + '</div>' +
      '<button class="opt" data-pb="' + esc(t.id) + '">Put back</button></div>';
  }).join('') : '<div class="hint">Nothing cleared in the last 7 days.</div>') + '<div class="btns"><button class="sec" data-pb="">Close</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pb]'); if (!b) return;
    closeSheet(); const t = S.db.tasks[b.dataset.pb]; if (!t) return;
    act('plan-putback', () => C.putBack(S.db, pid, t.id, S.viewDay, new Date()), '↩️ Put back "' + t.name + '"');
  };
}
function planComplete(name, undo) { // 0.1.18 change 3: one toast with the finishing tick's Undo; PLAN-31/32: a short toast (confetti waits for the themes slice); it keeps the Undo of the tick that finished the list
  celebrate();
  S.planToastAt = Date.now(); toast('🎉 ' + name + ' complete!', undo ? { undo } : {}); // 0.1.18 change 3: this one toast only
}
function pickInfo(t) { // MR-54: one short line per picker row, so similar names are easy to tell apart. 0.1.11 change 3: exactly one item (C.pickLine), in the card's words
  const vd = S.viewDay, p = C.pickLine(S.db, t, vd, today(), new Date());
  if (p.kind === 'due') { const n = p.n; return n < 0 ? -n + 'd overdue' : n === 0 ? 'due ' + dayWord(vd) : n === 1 ? (vd === today() ? 'due tomorrow' : 'due the next day') : 'due in ' + n + ' days'; }
  if (p.kind === 'rdue') return recurringStatus(t, p.state).replace(/<[^>]*>/g, '');
  if (p.kind === 'goal') return p.current + '/' + p.target + ' ' + (t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times') + periodWord(p.period); // the card's goal-bar words
  if (p.kind === 'streak') return '🔥 ' + p.n;
  if (p.kind === 'last') return 'Last: ' + (p.n === 0 ? 'today' : p.n === 1 ? 'yesterday' : p.n + ' days ago');
  return C.CAT_LABEL[t.category];
}
function openPlanPicker(pid) { // "+ Add tasks" (MR-54, design-prep mock): tap a row to select or unselect it; applied together on Done (one Undo)
  const lday = pid === 'tomorrow' ? tmrDay() : S.viewDay, dayList = pid === 'today' || pid === 'tomorrow'; // 0.1.21 change 2: tomorrow's list is a day list too
  const inPlan = new Set(dayList ? C.todayList(S.db, lday).main : C.planView(S.db, pid, S.viewDay, today()).rows.map(r => r.taskId));
  const chosen = new Set(inPlan);
  const tasks = Object.values(S.db.tasks).filter(t => C.live(t) && !t.archived && (inPlan.has(t.id) || !(t.type === 'one-time' && C.taskState(S.db, t, S.viewDay).finished))) // finished one-time tasks are left out (one already in the plan stays, so it can be taken out)
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  // 0.1.14 change 4: in the Tasks tab's order (Pinned, then each section's cards and groups as placed there), not A to Z.
  // Tasks the Tasks tab doesn't show (a finished one-time task still in this plan) come at the end of their section.
  const tab = C.tasksTabOrder(S.db, S.viewDay, sortOpts()), rank = {}, gOf = {}, pin = {};
  tab.forEach((e, i) => { rank[e.id] = i; gOf[e.id] = e.group; pin[e.id] = e.pinned; });
  const rk = t => (rank[t.id] != null ? rank[t.id] : 1e9);
  tasks.sort((a, b) => rk(a) - rk(b));
  const info = {}; tasks.forEach(t => { info[t.id] = pickInfo(t); });
  let q = '', cat = '', sec = ''; // 0.1.14 change 3: one category at a time, or all (''); 0.1.18 change 2: one section at a time, or all, combined with it
  const shown = k => tasks.filter(t => (k === 'pinned' ? !!pin[t.id] : t.type === k && !pin[t.id]) && (!cat || t.category === cat) && (!q || t.name.toLowerCase().indexOf(q.toLowerCase()) >= 0));
  const SECS = (tasks.some(t => pin[t.id]) ? ['pinned'] : []).concat(C.TYPES), secName = k => (k === 'pinned' ? '📌 Pinned' : TYPE_ICON[k] + ' ' + C.TYPE_LABEL[k]);
  const rows = r => { let h = '', last = ''; r.forEach(t => { const g = gOf[t.id] || ''; if (g && g !== last) h += '<div class="pkgh">📁 ' + esc(t.group) + '</div>'; last = g; h += row(t); }); return h; }; // a group's tasks together, under its name
  const cats = () => C.CATS.map(k => /* 0.1.16 change 3: Growth, Home, Work, as on every other screen */ '<button type="button" class="chip c-' + k + (cat === k ? ' on' : '') + '" data-pkcat="' + k + '" aria-pressed="' + (cat === k) + '"><b>' + CAT_ICON[k] + ' ' + esc(C.CAT_LABEL[k]) + '</b></button>').join('');
  const row = t => '<button type="button" class="pkrow tint-' + t.category + (chosen.has(t.id) ? ' sel' : '') + '" data-pick="' + esc(t.id) + '" aria-pressed="' + chosen.has(t.id) + '">' +
    '<span class="pkn"><b>' + esc(t.name) + '</b><span>' + esc(info[t.id]) + '</span></span><span class="pkck" aria-hidden="true">' + (chosen.has(t.id) ? '✓' : '') + '</span></button>';
  const chips = () => C.TYPES.map(k => '<button type="button" class="pkchip' + (sec === k ? ' on' : '') + '" data-pksec="' + k + '" aria-pressed="' + (sec === k) + '"><i>' + TYPE_ICON[k] + '</i><b>' + esc(C.TYPE_LABEL[k]) + '</b><span>' + inSec(k).length + '</span></button>').join('');
  const inSec = k => tasks.filter(t => t.type === k && (!cat || t.category === cat) && (!q || t.name.toLowerCase().indexOf(q.toLowerCase()) >= 0)); // 0.1.18 change 2
  const list = () => (sec ? [sec] : SECS).map(k => { const r = sec ? inSec(k) : shown(k); if (k === 'pinned' && !r.length) return ''; return '<div class="pksec" id="pks-' + k + '"><div class="pksh">' + esc(secName(k)) + '<span>' + r.length + '</span></div>' + (r.length ? rows(r) : '<div class="empty small">Nothing here.</div>') + '</div>'; }).join('');
  const foot = () => {
    const add = [...chosen].filter(id => !inPlan.has(id)).length, rem = [...inPlan].filter(id => !chosen.has(id)).length;
    return '<b>' + chosen.size + ' selected</b>' + (add || rem ? ' · ' + [add ? 'adds ' + add : '', rem ? 'removes ' + rem : ''].filter(Boolean).join(', ') : '');
  };
  const pname = pid === 'today' ? "What's on today" : pid === 'tomorrow' ? "What's on tomorrow" : S.db.plans[pid].name;
  // 0.1.15 change 2 (Isabella): search first, then the category row and the section row together
  openSheet('<h3>Add to ' + esc(pname) + '</h3>' + searchBox('<input id="pk_q" type="search" placeholder="Search tasks" autocomplete="off" aria-label="Search tasks">') +
    '<div class="pkcats" id="pk_cats">' + cats() + '</div><div class="pkchips" id="pk_chips">' + chips() + '</div><div id="pk_list" class="pklist">' + list() + '</div>' +
    '<div class="pkfoot"><span class="pkcnt" id="pk_cnt">' + foot() + '</span><button class="sec" data-pk="cancel">Cancel</button><button class="pri" data-pk="done">Done</button></div>');
  const sh = $('sheet'); sh.classList.add('pksheet'); sh.style.display = 'flex'; // MR-54: only the list scrolls; the footer stays on screen
  $('pk_q').oninput = e => { q = e.target.value; $('pk_list').innerHTML = list(); $('pk_chips').innerHTML = chips(); };
  sh.onclick = e => {
    const pr = e.target.closest('[data-pick]');
    if (pr) { const id = pr.dataset.pick; if (chosen.has(id)) chosen.delete(id); else chosen.add(id); pr.outerHTML = row(S.db.tasks[id]); $('pk_cnt').innerHTML = foot(); return; }
    const cb = e.target.closest('[data-pkcat]');
    if (cb) { cat = cat === cb.dataset.pkcat ? '' : cb.dataset.pkcat; $('pk_cats').innerHTML = cats(); $('pk_list').innerHTML = list(); $('pk_chips').innerHTML = chips(); $('pk_list').scrollTop = 0; return; } // 0.1.14 change 3: tap again for all
    const ch = e.target.closest('[data-pksec]');
    if (ch) { sec = sec === ch.dataset.pksec ? '' : ch.dataset.pksec; $('pk_chips').innerHTML = chips(); $('pk_list').innerHTML = list(); $('pk_list').scrollTop = 0; return; } // 0.1.18 change 2: a filter, tap again for all
    const b = e.target.closest('[data-pk]'); if (!b) return;
    closeSheet(); if (b.dataset.pk !== 'done') return;
    const add = [...chosen].filter(id => !inPlan.has(id)), rem = [...inPlan].filter(id => !chosen.has(id));
    if (!add.length && !rem.length) return;
    const now = new Date();
    act('plan-pick', () => {
      add.forEach(id => dayList ? C.todayAdd(S.db, lday, id, now) : C.addToPlan(S.db, pid, id, S.viewDay, now));
      rem.forEach(id => dayList ? C.todayRemove(S.db, lday, id, now) : C.removeFromPlan(S.db, pid, id, now));
    }, (add.length ? 'Added ' + add.length : '') + (add.length && rem.length ? ', ' : '') + (rem.length ? 'removed ' + rem.length : ''));
  };
}
function openPlanGoalSheet(taskId, pid) { // PLAN-21: "Goal for this plan" (own plans), plus remove and details
  const t = S.db.tasks[taskId], row = S.db.planRows[pid + '|' + taskId]; if (!t || !row) return;
  const unit = t.log === 'time' ? 'minutes' : t.log === 'count' ? (t.unit || 'units') : 'times';
  openSheet('<h3>' + esc(t.name) + '</h3><label>Goal for this plan (optional)</label><div class="inl"><input id="pg_t" type="number" min="1" inputmode="numeric" placeholder="none" value="' + (row.planGoal ? row.planGoal.target : '') + '"><span>' + esc(unit) + '</span></div>' +
    '<div class="hint">Finishes the task in this plan only.</div>' +
    '<div class="btns"><button class="sec" data-pg="clear">Remove goal</button><button class="pri" data-pg="save">Save</button></div>' +
    '<button class="sec wide" data-pg="moveto">↪️ Move to…</button><button class="sec wide" data-pg="copyto">📋 Copy to…</button><button class="sec wide" data-pg="remove">➖ Remove from this plan</button><button class="sec wide" data-pg="detail">ℹ️ Task details</button>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pg]'); if (!b) return;
    const k = b.dataset.pg, v = $('pg_t').value; closeSheet();
    if (k === 'save') act('plan-goal', () => C.setPlanGoal(S.db, pid, taskId, v, new Date()), +v > 0 ? '🎯 Goal for this plan: ' + (+v) + ' ' + unit : 'Goal removed');
    if (k === 'clear') act('plan-goal', () => C.setPlanGoal(S.db, pid, taskId, null, new Date()), 'Goal removed');
    if (k === 'moveto') openMoveTo(taskId, pid); // PLAN-27
    if (k === 'copyto') openMoveTo(taskId, pid, true); // 0.1.18 change 6
    if (k === 'remove') act('plan-remove', () => C.removeFromPlan(S.db, pid, taskId, new Date()), '➖ Removed "' + t.name + '" from this plan');
    if (k === 'detail') openDetail(taskId);
  };
}

// ---------------------------------------------------------------- Plan tab (slice 2, step 2.6): drag rows (PLD-1, PLAN-26, PLAN-27, PLAN-41)
// Same feel as task cards (DRG-1): the mouse drags as soon as it moves, a finger after the ~0.4 s hold. A copy follows the
// pointer and a gap shows where the row lands. Dropping on another plan's tab moves it there; an "Also available" row dragged
// up into the main list commits to it. A sideways swipe opens the row popup, which has "Move to…".
let PG = null;
const planRowsIn = pid => [...document.querySelectorAll('#planlist .prow[data-plan="' + pid + '"]')];
function planDown(e, row) {
  const mouse = lastPointerType === 'mouse';
  // review SF3: with a mouse a plan row never swipes (right-click or a tap opens its popup), so a diagonal move toward a tab is a drag
  PG = { g: C.gestureStart(e.clientX, e.clientY, { mouse, noSwipe: mouse }), row, id: row.dataset.prow, from: row.dataset.plan, pid: e.pointerId, x: e.clientX, y: e.clientY };
  if (mouse) { e.preventDefault(); return; } // no text selection; the mouse needs no hold
  const mine = PG;
  PG.timer = setTimeout(() => { if (PG !== mine) return; PG.g = C.gestureHold(PG.g); if (PG.g.mode === 'drag') { planDragStart(); planDragMove(PG.x, PG.y); } }, C.HOLD_MS);
}
function planDragStart() {
  clearSelection(); // MR-34: iOS may have started a selection during the hold
  const row = PG.row, r = row.getBoundingClientRect();
  const cl = row.cloneNode(true); cl.removeAttribute('data-prow'); cl.classList.add('drag-clone', 'pclone');
  Object.assign(cl.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  document.body.appendChild(cl);
  const ph = document.createElement('div'); ph.className = 'drag-placeholder'; ph.style.height = r.height + 'px';
  row.parentNode.insertBefore(ph, row); row.style.display = 'none';
  Object.assign(PG, { clone: cl, ph, offX: PG.g.x0 - r.left, offY: PG.g.y0 - r.top, tab: null, into: PG.from });
  if ((PG.from === 'today' || PG.from === 'tomorrow') && !document.querySelector('#planlist h4.also')) { // WB-21: an empty "Also available" still takes a drop while dragging
    const h = document.createElement('h4'); h.className = 'also tmp'; h.textContent = 'Also available'; $('planlist').appendChild(h);
  }
  buzz(); // feedback that the drag has started
  try { row.setPointerCapture(PG.pid); } catch (err) { /* ignore */ }
}
function planDragMove(x, y) {
  PG.clone.style.left = (x - PG.offX) + 'px'; PG.clone.style.top = (y - PG.offY) + 'px';
  document.querySelectorAll('.ptab.drop').forEach(b => b.classList.remove('drop')); PG.tab = null;
  const el = document.elementFromPoint(x, y), tab = el && el.closest('.ptab[data-ptab]');
  if (tab && tab.dataset.ptab !== S.ptab && tab.dataset.ptab !== 'tomorrow' && S.ptab !== 'tomorrow') { tab.classList.add('drop'); PG.tab = tab.dataset.ptab; PG.ph.style.display = 'none'; return; } // PLAN-27; 0.1.21 change 2: tomorrow's tab takes no row drops
  PG.ph.style.display = '';
  const h4 = document.querySelector('#planlist h4.also');
  const tm = PG.from === 'tomorrow' || PG.from === 'talso'; // 0.1.21 change 2: tomorrow's two lists work like today's
  const list = (PG.from === 'also' || PG.from === 'today' || tm) && h4 && y >= h4.getBoundingClientRect().top ? (tm ? 'talso' : 'also') // WB-20 reorder, WB-21 drag down
    : PG.from === 'also' ? 'today' : PG.from === 'talso' ? 'tomorrow' : PG.from;
  PG.into = list;
  if (list === 'also' || list === 'talso') {
    const rows = planRowsIn(list).filter(c => c !== PG.row);
    const nx = rows.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
    if (nx) { if (PG.ph.nextElementSibling !== nx) nx.before(PG.ph); return; }
    const end = rows[rows.length - 1] || h4; if (end.nextElementSibling !== PG.ph) end.after(PG.ph); return;
  }
  const items = planRowsIn(list).filter(c => c !== PG.row);
  const next = items.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
  if (next) { if (PG.ph.nextElementSibling !== next) next.before(PG.ph); return; }
  const last = items[items.length - 1];
  if (last) { if (last.nextElementSibling !== PG.ph) last.after(PG.ph); } else if (h4 && (list === 'today' || list === 'tomorrow')) h4.before(PG.ph);
}
function planPointerMove(e) {
  PG.x = e.clientX; PG.y = e.clientY;
  PG.g = C.gestureMove(PG.g, e.clientX, e.clientY);
  if (PG.g.mode === 'drag') { if (!PG.clone) planDragStart(); planDragMove(e.clientX, e.clientY); return; }
  if (PG.g.mode !== 'pending') clearTimeout(PG.timer);
}
function planGestureEnd() {
  const cur = PG; PG = null; clearTimeout(cur.timer);
  let drop = null;
  if (cur.clone) {
    if (cur.tab) drop = { tab: cur.tab };
    else if (cur.into && cur.ph.parentNode) {
      let n = cur.ph.nextElementSibling; while (n === cur.row) n = n.nextElementSibling;
      drop = { list: cur.into, before: n && n.matches('.prow[data-plan="' + cur.into + '"]') ? n.dataset.prow : '' };
    }
    cur.clone.remove(); cur.ph.remove(); cur.row.style.display = '';
  }
  document.querySelectorAll('.ptab.drop').forEach(b => b.classList.remove('drop'));
  document.querySelectorAll('#planlist h4.also.tmp').forEach(h => h.remove());
  return { cur, drop };
}
function planPointerUp(e) {
  const action = C.gestureEnd(PG.g), { cur, drop } = planGestureEnd();
  if (action === 'drop') { // 0.1.14 change 8: a drop away from the list (and not on a plan's tab) moves nothing and says so
    dragJustEnded = Date.now();
    if (cur.clone && (!drop || (!drop.tab && outsideList(e, $('planlist'))))) return refused();
    if (drop) planDrop(cur, drop); return;
  }
  if (action === 'swipe-left' || action === 'swipe-right') { dragJustEnded = Date.now(); buzz(); planRowTap(cur.row); } // PLAN-27 on a phone
  // a tap is handled by the click that follows
}
function planDrop(cur, d) {
  const t = S.db.tasks[cur.id]; if (!t) return;
  const now = new Date(), day = S.viewDay;
  if ((cur.from === 'tomorrow' || cur.from === 'talso') && !d.menu) { // 0.1.21 change 2: dragging on What's on tomorrow, for that day only
    const td = tmrDay();
    if (d.tab) return refused();
    if (d.list === 'talso') return cur.from === 'tomorrow' ? act('today-remove', () => C.todayRemove(S.db, td, t.id, now), '➖ Removed "' + t.name + '" from tomorrow') : 'same';
    if (cur.from === 'talso') return act('today-add', () => { C.todayAdd(S.db, td, t.id, now); C.todayMove(S.db, td, t.id, d.before, now); }, '➕ Added "' + t.name + '" to tomorrow\'s list');
    const was = planRowsIn('tomorrow').map(r => r.dataset.prow), want = was.filter(id => id !== t.id);
    want.splice(d.before ? want.indexOf(d.before) : want.length, 0, t.id);
    if (want.join() === was.join()) return 'same';
    return act('today-move', () => C.todayMove(S.db, td, t.id, d.before, now));
  }
  if (d.tab) {
    if (d.tab !== 'today' && d.tab !== 'tomorrow' && !C.live(S.db.plans[d.tab])) return refused(); // 0.1.14 change 8: that plan is gone
    const name = d.tab === 'today' ? "What's on today" : d.tab === 'tomorrow' ? "What's on tomorrow" : (S.db.plans[d.tab] || {}).name;
    if (cur.from === 'also') return act('plan-move', () => C.moveToPlan(S.db, cur.from, d.tab, t.id, day, now), '📋 Added to "' + name + '"');
    // 0.1.18 change 6: "Copy to…" keeps it here (already there: nothing changes); "Move to…" and a drag onto a plan's tab move it.
    // Each toast's Undo reverts exactly what that change did (one transaction).
    if (d.copy) {
      if (C.inList(S.db, d.tab, t.id, day)) return toast('Already in "' + name + '"');
      return act('plan-copy', () => C.copyToPlan(S.db, cur.from, d.tab, t.id, day, now), '📋 Copied "' + t.name + '" to "' + name + '"');
    }
    return act('plan-move', () => C.moveToPlan(S.db, cur.from, d.tab, t.id, day, now), '↪️ Moved "' + t.name + '" to "' + name + '"');
  }
  if (d.list === 'also' && cur.from === 'today') // WB-21: the same as "Remove from today", landing where she dropped it
    return act('today-remove', () => { C.todayRemove(S.db, day, t.id, now); C.alsoMove(S.db, day, t.id, d.before, now); }, '➖ Removed "' + t.name + '" from today');
  if (cur.from === 'also' && d.list !== 'also') return act('today-add', () => { C.todayAdd(S.db, day, t.id, now); C.todayMove(S.db, day, t.id, d.before, now); }, '➕ Added "' + t.name + '" to today\'s list'); // PLAN-41, WB-22
  const was = planRowsIn(d.list).map(r => r.dataset.prow), want = was.filter(id => id !== t.id);
  want.splice(d.before ? want.indexOf(d.before) : want.length, 0, t.id);
  if (want.join() === was.join()) return 'same'; // put back where it was
  if (d.list === 'also') act('also-move', () => C.alsoMove(S.db, day, t.id, d.before, now)); // WB-20
  else if (d.list === 'today') act('today-move', () => C.todayMove(S.db, day, t.id, d.before, now)); // PLAN-26
  else act('plan-move', () => C.movePlanRow(S.db, d.list, t.id, d.before, now));
}
// MR-46: drag a plan's tab sideways to reorder the plans. Same feel as rows: the mouse drags once it moves a few pixels,
// a finger after the ~0.4 s hold (moving the finger earlier just scrolls the tab row). "What's on today" stays first.
let TG = null;
const TAB_MOVE_PX = 6;
function tabDown(e, tab) {
  const mouse = lastPointerType === 'mouse';
  TG = { tab, id: tab.dataset.ptab, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, pid: e.pointerId, mouse, drag: false };
  if (mouse) { e.preventDefault(); return; }
  const mine = TG;
  TG.timer = setTimeout(() => { if (TG === mine) { tabDragStart(); tabDragMove(TG.x); } }, C.HOLD_MS);
}
function tabDragStart() {
  clearSelection();
  const r = TG.tab.getBoundingClientRect(), cl = TG.tab.cloneNode(true);
  cl.removeAttribute('data-ptab'); cl.classList.add('drag-clone', 'tclone');
  Object.assign(cl.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  document.body.appendChild(cl); TG.tab.classList.add('lifted');
  Object.assign(TG, { drag: true, clone: cl, offX: TG.x0 - r.left, before: undefined });
  buzz();
  try { TG.tab.setPointerCapture(TG.pid); } catch (err) { /* ignore */ }
}
function tabDragMove(x) {
  TG.clone.style.left = (x - TG.offX) + 'px';
  const tabs = [...document.querySelectorAll('#pane-plan .ptabs .ptab[data-ptab]')].filter(b => b.dataset.ptab !== 'today' && b !== TG.tab);
  tabs.forEach(b => b.classList.remove('drop-before', 'drop-after'));
  const next = tabs.find(b => { const r = b.getBoundingClientRect(); return x < r.left + r.width / 2; });
  if (next) { next.classList.add('drop-before'); TG.before = next.dataset.ptab; }
  else { if (tabs.length) tabs[tabs.length - 1].classList.add('drop-after'); TG.before = ''; }
  const row = document.querySelector('#pane-plan .ptabs'), rr = row.getBoundingClientRect(); // near an edge, the row scrolls along
  if (x > rr.right - 24) row.scrollLeft += 12; else if (x < rr.left + 24) row.scrollLeft -= 12;
}
function tabPointerMove(e) {
  TG.x = e.clientX; TG.y = e.clientY;
  if (TG.drag) { e.preventDefault(); return tabDragMove(e.clientX); }
  const moved = Math.hypot(e.clientX - TG.x0, e.clientY - TG.y0) > TAB_MOVE_PX;
  if (!moved) return;
  if (TG.mouse) { tabDragStart(); tabDragMove(e.clientX); } else { clearTimeout(TG.timer); TG = null; } // a finger moving before the hold scrolls the row
}
function tabGestureEnd() {
  const cur = TG; TG = null; clearTimeout(cur.timer);
  if (cur.clone) cur.clone.remove();
  cur.tab.classList.remove('lifted');
  document.querySelectorAll('#pane-plan .ptab.drop-before, #pane-plan .ptab.drop-after').forEach(b => b.classList.remove('drop-before', 'drop-after'));
  return cur;
}
function tabPointerUp(e) {
  const cur = tabGestureEnd();
  if (!cur.drag) return; // a tap: the click that follows opens the tab
  dragJustEnded = Date.now();
  if (cur.before === undefined) return;
  const ids = C.listsOrder(S.db).map(p => p.id), want = ids.filter(id => id !== cur.id); // 0.1.21 change 2: tomorrow's tab moves among the plans
  want.splice(cur.before ? want.indexOf(cur.before) : want.length, 0, cur.id);
  if (want.join() === ids.join()) return refuseIfOutside(e, document.querySelector('#pane-plan .ptabs')); // dropped where it was (0.1.14 change 8: say so when released away from the row)
  act('plan-order', () => C.movePlan(S.db, cur.id, cur.before, new Date()), '↔️ Moved "' + (cur.id === 'tomorrow' ? "What's on tomorrow" : S.db.plans[cur.id].name) + '"');
}
function openMoveTo(taskId, from, copy) { // PLAN-27 "Move to…", the way without dragging; 0.1.18 change 6: also "Copy to…" (copy = true)
  const t = S.db.tasks[taskId]; if (!t) return;
  const opts = [{ id: 'today', name: "What's on today" }, { id: 'tomorrow', name: "What's on tomorrow" }].concat(C.plansList(S.db)).filter(p => p.id !== from && !(from === 'also' && p.id === 'today')); // 0.1.21: tomorrow too
  openSheet('<h3>' + (from === 'also' ? 'Add' : copy ? 'Copy' : 'Move') + ' "' + esc(t.name) + '" to</h3>' +
    (opts.length ? opts.map(p => '<button class="sec wide" data-mv="' + esc(p.id) + '">' + esc(p.name) + '</button>').join('') : '<div class="hint">No other plans yet.</div>') +
    '<div class="btns"><button class="sec" data-mv="">Cancel</button></div>');
  $('sheet').onclick = e => { const b = e.target.closest('[data-mv]'); if (!b) return; closeSheet(); if (b.dataset.mv) planDrop({ id: taskId, from }, { tab: b.dataset.mv, copy: !!copy, menu: true }); };
}

// ---------------------------------------------------------------- timers (slice 3, steps 3.2 and 3.3): Stopwatch and Pomodoro (TMR-1..20)
// and the timer bar (TBAR-1..4). The running timer is S.device.timer (this device only), written on every change, so a reload,
// closing the app or a restart carries on with the right time (TBAR-4, MN-13). All timing rules are in core (timer*).
const TYPE_LABEL = { 'one-time': 'One-time', recurring: 'Recurring', daily: 'Daily', evergreen: 'Evergreen' };
const TYPE_ORDER = ['one-time', 'recurring', 'daily', 'evergreen'];
function timerTasks() { // TMR-2: sorted by type, showing type and category
  return Object.values(S.db.tasks).filter(t => C.live(t) && !t.archived && !(t.type === 'one-time' && C.taskState(S.db, t, today()).finished))
    .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.name.localeCompare(b.name));
}
function timerSave(st) { S.device.timer = st || null; if (WIPED) return; try { localStorage.setItem(C.STORAGE.lsDevice, JSON.stringify(S.device)); } catch (e) { /* tiny; ignore */ } }
/** review B1: take the timer as it is in storage (another window may have started, changed or stopped it). True when it differed. */
function syncTimer() {
  const st = storedDevice().timer || null;
  if (JSON.stringify(st) === JSON.stringify(S.device.timer || null)) return false;
  S.device.timer = st; S.phaseAsked = null; return true;
}
function timerChangedElsewhere(starting) { // refuse the action and show the timer as it now is
  const st = S.device.timer;
  render();
  toast(st ? (starting ? '⏱️ A timer is already running in another window' : '⏱️ This timer was changed in another window') : '⏱️ This timer was stopped in another window');
}
function timerName(st) {
  if (st.plan) { const c = st.plan.cur && S.db.tasks[st.plan.cur]; return st.plan.name + (c ? ' · ' + c.name : ''); } // TBAR-2: plan name and current task
  const t = st.taskId && S.db.tasks[st.taskId]; return t ? t.name : st.name || 'Timer';
}
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
// WB-13 (Isabella, Dec 2): ONE fill-from-task rule for every timer setup (Stopwatch and Pomodoro share this screen; the plan timer has
// no setup, its rows follow each task's own rule). A fixed task -> Points with its points; a rate task -> Points rate with its points
// AND its "per N minutes"; no points -> nothing chosen. (Pomodoro used to fill "1": its worth for the planned minutes.)
function taskPointsFill(t) {
  if (!t || !C.hasPoints(t)) return { pmode: null, pts: '', amount: '', per: '' };
  if (t.points.mode === 'fixed') return { pmode: 'pts', pts: +t.points.fixed || 0, amount: '', per: '' };
  if (t.log !== 'time') return { pmode: null, pts: '', amount: '', per: '' }; // a count task's rate is per count: its points come from the count at Stop (TMR-7)
  return { pmode: 'rate', pts: '', amount: String(+t.points.amount || 0), per: String(+t.points.per || '') };
}
const taskOwnPoints = t => { const f = taskPointsFill(t); return f.pmode === 'pts' ? f.pts : f.pmode === 'rate' ? +f.amount : ''; };
function timerHasPoints(st) { const t = st.taskId && S.db.tasks[st.taskId]; return !!(st.rate || st.ptsOverride != null || C.doneBonus(t)); } // Timer points 4: only what this session can earn
function timerPtsText(st) { // TMR-6 / TMR-12; during a Pomodoro overrun also the overtime points (TMR-14)
  const now = Date.now(), n = C.timerPoints(S.db, st, now); // MR-58: the task's own rule, or her number
  const bonus = st.ptsOverride == null && !st.rate ? C.doneBonus(st.taskId && S.db.tasks[st.taskId]) : 0; // W3-A1: fixed points come only with "Yes, done!"; Timer points 3: never on top of a rate
  if (bonus && !n && !st.rate) return plural(bonus, 'point') + ' when done';
  if (st.ptsOverride != null && st.taskId) return plural(st.ptsOverride, 'point') + ' when done'; // Timer points 5: a Points number is never "so far"
  const more = bonus ? ' · +' + bonus + ' when done' : '';
  if (!st.pomo) return plural(n, 'point') + ' so far' + more;
  return plural(n, 'point') + ' this session' + more; // Timer points 4: one total, overtime included (no separate "+N overtime")
}
function timerClock(st) { // Stopwatch: time worked. Pomodoro: the countdown, then "+mm:ss" once the phase is over (TMR-12, TMR-14)
  const now = Date.now();
  if (!st.pomo) return C.fmtClock(C.timerTotals(st, now).workSec);
  const ph = C.timerPhase(st, now);
  return ph.ended ? '+' + C.fmtClock(ph.over) : C.fmtClock(ph.left);
}
function pomoTotalsText(st) { // MR-12: running totals of the whole session, live
  const t = C.timerTotals(st, Date.now());
  return 'So far: 🍅 ' + C.fmtClock(t.workSec) + ' work · ☕ ' + C.fmtClock(t.breakSec) + ' break';
}
const timerScreen = st => (st.plan ? 'plantimer' : st.mode === 'pomo' ? 'pomodoro' : 'stopwatch');
// MR-55 (design-prep\mock-timers.html): one hero card per timer, a mode chip, a dark clock, a progress bar for Pomodoro phases,
// points in a pill, Stop as a red outlined button. Class hooks and ids are unchanged so every rule and check still applies.
// MR-55 / MR-57 (Isabella): a soft pill "− value +" stepper; the value can still be typed. min 1 for minutes, 0 for points.
function lenStepper(id, label, v, min, unit, ph, typeOnly) { // typeOnly (Isabella, Dec 2): a timer's points box is typed only, no − / +
  const mn = min == null ? 1 : min, u = unit || 'minutes';
  const btn = (d, w, s) => typeOnly ? '' : '<button type="button" data-tstep="' + id + '" data-dir="' + d + '" data-min="' + mn + '" aria-label="' + label + ' one ' + w + '">' + s + '</button>';
  return '<div><p class="step-l">' + label + '</p><div class="tstep' + (typeOnly ? ' tonly' : '') + '">' + btn(-1, 'less', '−') +
    '<input id="' + id + '" type="number" min="' + mn + '" inputmode="numeric" value="' + esc(v) + '"' + (ph ? ' placeholder="' + esc(ph) + '"' : '') + ' aria-label="' + label + ' ' + u + '">' + btn(1, 'more', '+') + '</div></div>';
}
function bindSteppers(box, set) {
  box.querySelectorAll('[data-tstep]').forEach(b => { b.onclick = e => { e.stopPropagation(); const el = $(b.dataset.tstep), v = Math.max(+b.dataset.min || 0, Math.round(+el.value || 0) + +b.dataset.dir); el.value = v; if (set && set[el.id]) set[el.id](String(v)); }; });
}
// MR-57 (Isabella): "Choose a task" is a tappable row that opens this sheet: the "+ Add tasks" picker's look, one choice
function openTaskChooser(tasks, curId, onPick) {
  let q = '';
  const shown = k => tasks.filter(t => t.type === k && (!q || t.name.toLowerCase().indexOf(q.toLowerCase()) >= 0));
  const row = t => '<button type="button" class="pkrow tint-' + t.category + (t.id === curId ? ' sel' : '') + '" data-tchoose="' + esc(t.id) + '" aria-pressed="' + (t.id === curId) + '">' +
    '<span class="pkn"><b>' + esc(t.name) + '</b><span>' + esc(pickInfo(t, false)) + '</span></span><span class="pkck" aria-hidden="true">' + (t.id === curId ? '✓' : '') + '</span></button>';
  const chips = () => C.TYPES.map(k => '<button type="button" class="pkchip" data-pksec="' + k + '"><i>' + TYPE_ICON[k] + '</i><b>' + esc(C.TYPE_LABEL[k]) + '</b><span>' + shown(k).length + '</span></button>').join('');
  const list = () => C.TYPES.map(k => { const r = shown(k); return '<div class="pksec" id="pks-' + k + '"><div class="pksh">' + TYPE_ICON[k] + ' ' + esc(C.TYPE_LABEL[k]) + '<span>' + r.length + '</span></div>' + (r.length ? r.map(row).join('') : '<div class="empty small">Nothing here.</div>') + '</div>'; }).join('');
  openSheet('<h3>Choose a task</h3>' + searchBox('<input id="pk_q" type="search" placeholder="Search tasks" autocomplete="off" aria-label="Search tasks">') +
    '<div class="pkchips" id="pk_chips">' + chips() + '</div><div id="pk_list" class="pklist">' + list() + '</div>' +
    '<div class="pkfoot"><span class="pkcnt">Tap a task to pick it</span><button class="sec" data-tc="cancel">Cancel</button></div>');
  const sh = $('sheet'); sh.classList.add('pksheet'); sh.style.display = 'flex';
  $('pk_q').oninput = e => { q = e.target.value; $('pk_list').innerHTML = list(); $('pk_chips').innerHTML = chips(); };
  sh.onclick = e => {
    const r = e.target.closest('[data-tchoose]'); if (r) { const id = r.dataset.tchoose; closeSheet(); onPick(id); return; }
    const ch = e.target.closest('[data-pksec]');
    if (ch) { const L = $('pk_list'), sec = $('pks-' + ch.dataset.pksec); L.scrollTop = sec.offsetTop - L.offsetTop; sh.querySelectorAll('.pkchip').forEach(c => c.classList.toggle('on', c === ch)); return; }
    if (e.target.closest('[data-tc]')) closeSheet();
  };
}
function timerModeChip(st) { // fixed height, so a changing word never moves the buttons (MR-10)
  if (!st.pomo) return '<span class="tmode">' + (st.paused ? '⏸ Paused' : '● Running') + '</span>';
  const ph = C.timerPhase(st, Date.now()), work = ph.phase === 'work';
  return '<span class="tmode tphase' + (work ? '' : ' brk') + '" id="t_mode">' + (work ? '🍅 Work' : '☕ Break') + (ph.ended ? ' · overtime' : '') + '</span>';
}
function timerSub(st) { // the short line under the clock
  if (!st.pomo) return 'Started ' + new Date(st.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const ph = C.timerPhase(st, Date.now());
  return (ph.ended ? 'over ' : 'left of ') + C.fmtClock(ph.lenSec);
}
function timerProg(st) { // Pomodoro phase progress, from the same elapsed seconds as the clock; full and amber in overtime
  const ph = C.timerPhase(st, Date.now());
  return { w: ph.ended ? 100 : Math.min(100, ph.sec / Math.max(1, ph.lenSec) * 100), over: ph.ended };
}
function renderTimerScreen(p, mode) {
  const st = S.device.timer, pomo = mode === 'pomo';
  const head = '<button class="back" data-tback="1">← Back</button><div class="thead"><h3>' + (pomo ? '🍅 Pomodoro' : '⏱️ Stopwatch') + '</h3>' + (st && !st.plan && st.mode === mode ? timerModeChip(st) : '') + '</div>'; // MR-19: Back returns where the timer screen was opened from
  const smode = st ? (st.plan ? 'plan' : st.mode) : null;
  if (mode === 'plan') { if (st && st.plan) return renderPlanTimer(p, st, '<button class="back" data-tback="1">← Back</button>'); S.more = 'menu'; S.tab = 'plan'; return render(); } // MR-23: a plan timer that ended some other way (another window) also lands on the Plan tab // MR-19: no "Plan timer" heading
  if (st && smode !== mode) { p.innerHTML = head + '<div class="fcard"><p>Stop timer first.</p><button class="pri wide" data-more="' + timerScreen(st) + '">Open the running timer</button></div>'; return; } // TMR-1
  if (st) { // TMR-6 / TMR-12: the running display (MR-55 hero card)
    const ph = st.pomo ? C.timerPhase(st, Date.now()) : null, work = !ph || ph.phase === 'work', t = st.taskId && S.db.tasks[st.taskId], pg = ph ? timerProg(st) : null;
    p.innerHTML = '<div class="tscreen">' + head + '<div class="fcard trun thero">' +
      '<div class="twork">' + (t ? '<span class="dot cat-' + t.category + '"></span>' : '') + '<span>Working on: <b>' + esc(timerName(st)) + '</b></span></div>' +
      '<div class="tclock" id="t_clock">' + timerClock(st) + '</div><div class="tsub" id="t_sub">' + esc(timerSub(st)) + '</div>' +
      (pg ? '<div class="tprog' + (pg.over ? ' over' : '') + '"><i id="t_prog" style="width:' + pg.w.toFixed(1) + '%"></i></div>' : '') +
      (ph ? '<div class="hint ttot" id="t_tot">' + pomoTotalsText(st) + '</div>' : '') +
      (ph && ph.ended ? '<button class="pri wide" data-sw="next">' + (work ? '☕ Break time! Tap to start' : '🍅 Back to work! Tap to start') + '</button>' : '') +
      '<div class="hint tpaused"' + (st.paused ? '' : ' style="visibility:hidden"') + '>Paused</div>' +
      // Isabella (Dec 2): no − / + on the points while running (a number is typed on the setup screen)
      (timerHasPoints(st) && work ? '<div class="tptsrow"><span class="tpts" id="t_pts">' + timerPtsText(st) + '</span></div>' : '') +
      '<div class="btns tctl"><button class="sec" data-sw="' + (st.paused ? 'resume">▶ Resume' : 'pause">⏸ Pause') + '</button>' +
      (ph && !ph.ended ? '<button class="sec" data-sw="skip">' + (work ? '⏭ Skip to Break' : '⏭ Skip Break') + '</button>' : '') + // TMR-13
      '<button class="tstop" data-sw="stop">⏹ Stop</button></div></div></div>';
    S.timerEnded = !!(ph && ph.ended);
    return;
  }
  const lens = S.device.pomoLens || { work: 25, brk: 5 }; // TMR-11: defaults 25 and 5, then the last ones used
  const d = S.tdraft = S.tdraft && S.tdraft.mode === mode ? S.tdraft : { mode, taskId: '', text: '', amount: '', per: '', work: String(lens.work), brk: String(lens.brk) };
  const opts = timerTasks().map(t => '<option value="' + esc(t.id) + '"' + (d.taskId === t.id ? ' selected' : '') + '>' + esc(t.name + ' (' + TYPE_LABEL[t.type] + ', ' + C.CAT_LABEL[t.category] + ')') + '</option>').join('');
  // MR-55 start screen: Work / Break with − and + (still typed), a Pick a task / Type it switch, the task's info line, points folded into one line
  p.innerHTML = '<div class="tscreen">' + head + '<div class="fcard tsetup">' +
    (pomo ? '<div class="tlens">' + lenStepper('pm_w', 'Work', d.work) + lenStepper('pm_b', 'Break', d.brk) + '</div><div class="hint tlenhint">Minutes</div>' : '') +
    '<div class="tseg" role="tablist"><button type="button" role="tab" data-tsrc="pick">Pick a task</button><button type="button" role="tab" data-tsrc="type">Type it</button></div>' +
    // MR-57 (Isabella): the task is a tappable row opening the "+ Add tasks"-style chooser (the hidden select keeps the old hooks)
    '<div id="sw_pick"><label>Task</label><button type="button" class="tpick" id="sw_taskbtn"></button><select id="sw_task" hidden><option value="">Choose a task…</option>' + opts + '</select><div class="hint" id="sw_info"></div></div>' +
    '<div id="sw_free"><label>Or type what you\'re working on</label><input id="sw_text" class="tfield" maxlength="80" autocomplete="off" placeholder="e.g. Tidy the garage" value="' + esc(d.text) + '"><div id="sw_sug" class="sugs"></div></div>' +
    // MR-58 (Isabella): points follow the task's own rule; a typed number wins until "↺ auto"
    // WB-13 (Isabella, Dec 2): Points OR Points rate, never both; a task with points starts on Points, filled in and editable
    '<label>Points</label><div class="tseg" id="sw_pmode" role="tablist"><button type="button" role="tab" data-pmode="pts">Points</button><button type="button" role="tab" data-pmode="rate">Points rate</button></div>' +
    '<div class="hint" id="sw_pnone">No points yet: choose Points or Points rate to add some.</div>' +
    '<div class="tptsset" id="sw_ptsone">' + lenStepper('sw_pts', 'Points', d.pts == null ? '' : d.pts, 0, 'points', '0', true) + '<button type="button" class="link tauto" id="sw_auto" data-tauto="1">↺ auto</button></div>' +
    '<div id="sw_ptsbox"><div class="tlens">' + lenStepper('sw_amt', 'Points', d.amount, 0, 'points', 'pts', true) + lenStepper('sw_per', 'per minutes', d.per, 1, 'minutes', 'min', true) + '</div></div>' +
    '<div class="hint" id="sw_ptsum"></div>' +
    '<div class="problems" id="sw_prob"></div><button class="pri wide" data-sw="start">▶ Start</button><div class="hint" id="sw_need">Select a task or describe activity</div></div></div>';
  if (!d.src) d.src = d.text.trim() ? 'type' : 'pick';
  const sync = () => { // TMR-2: choosing one hides the other; TMR-5: Start waits for one of them
    $('sw_pick').style.display = d.text.trim() || d.src === 'type' ? 'none' : '';
    $('sw_free').style.display = d.taskId || d.src === 'pick' && !d.text.trim() ? 'none' : '';
    p.querySelectorAll('[data-tsrc]').forEach(b => b.classList.toggle('on', b.dataset.tsrc === (d.text.trim() ? 'type' : d.src)));
    const t = d.taskId && S.db.tasks[d.taskId];
    // Timer points 1 (Isabella, Dec 2): a task that earns points per time offers Points rate only, filled in from the task
    const rateOnly = !!t && C.hasPoints(t) && t.points.mode === 'rate' && t.log === 'time';
    $('sw_pmode').style.display = rateOnly ? 'none' : '';
    if (rateOnly && d.pmode !== 'rate') { const f = taskPointsFill(t); d.pmode = 'rate'; d.amount = f.amount; d.per = f.per; $('sw_amt').value = f.amount; $('sw_per').value = f.per; }
    $('sw_info').textContent = t ? [TYPE_LABEL[t.type], C.CAT_LABEL[t.category], pointsText(t)].filter(Boolean).join(' · ') : '';
    $('sw_taskbtn').innerHTML = t ? '<span class="dot cat-' + t.category + '"></span><span class="tpn">Task: <b>' + esc(t.name) + '</b></span><span class="chev">▸</span>' : '<span class="tpn">Choose a task</span><span class="chev">▸</span>';
    p.querySelectorAll('[data-pmode]').forEach(b => b.classList.toggle('on', b.dataset.pmode === d.pmode));
    $('sw_pnone').style.display = d.pmode ? 'none' : '';
    $('sw_ptsone').style.display = d.pmode === 'pts' ? '' : 'none';
    $('sw_ptsbox').style.display = d.pmode === 'rate' ? '' : 'none';
    if (d.pmode === 'pts' && !d.ptsManual) { d.pts = taskOwnPoints(t); $('sw_pts').value = d.pts; } // WB-13: the task's own points (the same on every timer)
    $('sw_auto').hidden = !(d.pmode === 'pts' && d.ptsManual && t && C.hasPoints(t));
    $('sw_ptsum').textContent = d.pmode === 'pts' && t && C.hasPoints(t) && !d.ptsManual ? 'From the task: ' + pointsText(t) + (t.points.mode === 'fixed' ? ' when done' : '')
      : d.pmode === 'rate' && +d.amount > 0 && +d.per > 0 ? d.amount + ' pts per ' + d.per + ' min' : '';
    const ready = !!(d.taskId || d.text.trim());
    p.querySelector('[data-sw="start"]').disabled = !ready; $('sw_need').style.display = ready ? 'none' : '';
    const q = d.text.trim().toLowerCase(); // TMR-3: up to 5 matching tasks
    $('sw_sug').innerHTML = q ? timerTasks().filter(t => t.name.toLowerCase().indexOf(q) >= 0).slice(0, 5).map(t => '<button type="button" class="sug" data-swsug="' + esc(t.id) + '">' + esc(t.name) + '</button>').join('') : '';
  };
  const pick = id => { // TMR-4: a time task's own rate fills the rate
    d.taskId = id; d.text = ''; d.src = 'pick'; d.ptsManual = false; $('sw_text').value = ''; // MR-58: another task recalculates
    const t = S.db.tasks[id];
    const f = taskPointsFill(t); // WB-13: the one fill-from-task rule
    d.pmode = f.pmode; d.amount = f.amount; d.per = f.per; $('sw_amt').value = f.amount; $('sw_per').value = f.per;
    $('sw_task').value = id; sync();
  };
  $('sw_task').onchange = e => pick(e.target.value);
  $('sw_text').oninput = e => { d.text = e.target.value; if (d.text.trim()) d.src = 'type'; sync(); };
  $('sw_amt').oninput = e => { d.amount = e.target.value; sync(); };
  $('sw_per').oninput = e => { d.per = e.target.value; sync(); };
  p.querySelectorAll('[data-tsrc]').forEach(b => { b.onclick = () => { d.src = b.dataset.tsrc; if (d.src === 'type') { d.taskId = ''; $('sw_task').value = ''; } else { d.text = ''; $('sw_text').value = ''; } sync(); }; });
  p.querySelectorAll('[data-pmode]').forEach(b => { b.onclick = () => { // WB-13: one or the other, never both
    const t = d.taskId && S.db.tasks[d.taskId];
    d.pmode = b.dataset.pmode;
    if (d.pmode === 'rate') { // the task's own rate when it has one; otherwise its points, with "per N minutes" left for her
      const f = taskPointsFill(t); d.ptsManual = false; d.pts = '';
      d.amount = f.pmode === 'rate' ? f.amount : t && C.hasPoints(t) ? String(taskOwnPoints(t)) : ''; d.per = f.pmode === 'rate' ? f.per : '';
      $('sw_amt').value = d.amount; $('sw_per').value = d.per; }
    else { d.amount = ''; d.per = ''; $('sw_amt').value = ''; $('sw_per').value = ''; d.ptsManual = !(t && C.hasPoints(t)); if (d.ptsManual) { d.pts = ''; $('sw_pts').value = ''; } }
    sync();
  }; });
  $('sw_taskbtn').onclick = () => openTaskChooser(timerTasks(), d.taskId, id => { pick(id); }); // MR-57
  $('sw_pts').oninput = e => { d.pts = e.target.value; d.ptsManual = true; sync(); }; // MR-58: her own number
  $('sw_auto').onclick = () => { d.ptsManual = false; sync(); };
  const setters = { sw_pts: v => { d.pts = v; d.ptsManual = true; sync(); }, sw_amt: v => { d.amount = v; sync(); }, sw_per: v => { d.per = v; sync(); } };
  if (pomo) { $('pm_w').oninput = e => { d.work = e.target.value; sync(); }; $('pm_b').oninput = e => { d.brk = e.target.value; }; Object.assign(setters, { pm_w: v => { d.work = v; sync(); }, pm_b: v => { d.brk = v; } }); }
  bindSteppers(p, setters);
  $('sw_sug').onclick = e => { const b = e.target.closest('[data-swsug]'); if (b) pick(b.dataset.swsug); };
  sync();
}
function renderStopwatch(p) { return renderTimerScreen(p, 'stopwatch'); }
function pomoAuto() { return !!S.db.settings.pomoAutoExtend; } // SET-9
function nextPhase(len) { // Start break / Let's go! / Skip: the next phase, at the length chosen (TMR-13..16)
  if (syncTimer()) return timerChangedElsewhere();
  const st = S.device.timer; if (!st || !st.pomo) return;
  timerSave(C.timerSwitch(st, Date.now(), len)); S.phaseAsked = null; render();
}
function p0FlagNeed(id) { // Timer points 3: outline the empty points box and put the cursor in it
  const el = $(id); if (!el) return;
  const box = el.closest('.tstep'); if (box) box.classList.add('need');
  el.addEventListener('input', () => { if (box) box.classList.remove('need'); const pr = $('sw_prob'); if (pr) pr.textContent = ''; }, { once: true });
  try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
}
function timerAction(k) {
  if (syncTimer()) return timerChangedElsewhere(k === 'start');
  const st = S.device.timer, now = Date.now();
  if (k === 'start') {
    if (st) return toast('Stop timer first'); // TMR-1
    const d = S.tdraft || {}, a = String(d.amount || '').trim(), per = String(d.per || '').trim(), pomo = d.mode === 'pomo';
    if (!d.taskId && !String(d.text || '').trim()) return;
    if ((a !== '') !== (per !== '') || (a !== '' && !(+a > 0 && +per > 0))) { // TMR-4; Timer points 3 (Isabella, Dec 2): say which box is missing, right there
      const miss = a !== '' && !(+per > 0) ? 'sw_per' : 'sw_amt';
      $('sw_prob').textContent = miss === 'sw_per' ? 'How many minutes earn ' + plural(+a || 0, 'point') + '? Fill in "per minutes" to start.' : 'How many points per ' + per + ' min? Fill in "Points" to start.';
      p0FlagNeed(miss); return;
    }
    if (pomo && !(+d.work >= 1 && +d.brk >= 1)) { $('sw_prob').textContent = 'Work and break need at least 1 minute'; return; }
    if (pomo) S.device.pomoLens = { work: Math.round(+d.work), brk: Math.round(+d.brk) };
    timerSave(C.timerStart({ mode: pomo ? 'pomo' : 'stopwatch', taskId: d.taskId || null, name: d.taskId ? (S.db.tasks[d.taskId] || {}).name || '' : d.text, rate: d.pmode === 'rate' && a !== '' ? { amount: +a, per: +per } : null, work: d.work, brk: d.brk, ptsOverride: d.pmode === 'pts' && d.ptsManual && String(d.pts) !== '' ? d.pts : null }, now)); // WB-13
    S.tdraft = null; S.phaseAsked = null; return render();
  }
  if (!st) return;
  if (k === 'pause') { timerSave(C.timerPause(st, now)); return render(); }
  if (k === 'resume') { timerSave(C.timerResume(st, now)); return render(); }
  if (k === 'skip') { // TMR-13 + Isabella's rule: skipping early shortens the next phase in proportion (asked, or automatic with the setting)
    const o = C.shortenOffer(st, now);
    if (!o) return nextPhase(null);
    if (pomoAuto()) return nextPhase(o.minutes);
    timerSave(C.timerPause(st, now)); render(); // the clock waits while she chooses
    const nx = st.pomo.phase === 'work' ? 'break' : 'work time', cap = nx === 'break' ? 'break' : 'work';
    openSheet('<h3>Skip to the ' + nx + '?</h3><p class="tsum">You did ' + C.fmtLong(C.timerPhase(st, now).sec) + ' of ' + C.fmtLong(Math.round(st.pomo.len * 60)) + '.</p>' +
      '<button class="pri wide" data-sk="short">Shorter ' + cap + ' (' + C.fmtClock(o.sec) + ')</button><button class="sec wide" data-sk="full">Full ' + cap + ' (' + C.fmtClock(o.normal * 60) + ')</button>' +
      '<div class="btns"><button class="sec" data-sk="cancel">Cancel</button></div>');
    $('sheet').onclick = e => {
      const b = e.target.closest('[data-sk]'); if (!b) return;
      closeSheet(); const c = b.dataset.sk;
      if (c === 'cancel') { if (syncTimer()) return timerChangedElsewhere(); timerSave(C.timerResume(S.device.timer, Date.now())); return render(); }
      nextPhase(c === 'short' ? o.minutes : null);
    };
    return;
  }
  if (k === 'next') { const o = offerOf(st, now); if (o && !pomoAuto()) return openPhaseSheet(); return nextPhase(o ? o.minutes : null); } // "Tap to start" offers the longer phase too
  if (k === 'stop') { timerSave(C.timerPause(st, now)); render(); return st.plan ? finishTimer({}) : openStopQuestions(); } // a plan session's tasks were finished with Done
}
// WB-12 (Isabella): the longer next phase is offered only after running over by 1 minute or more; with "always adjust" on it still
// adjusts by the second (TMR-15/16 in core are unchanged)
function offerOf(st, now) { const o = C.overrunOffer(st, now); return o && (pomoAuto() || C.timerPhase(st, now).over >= 60) ? o : null; }
function openPhaseSheet() { // TMR-14 / TMR-15 / TMR-16: the end of a phase, with the overtime counter and the overrun offer
  const st = S.device.timer; if (!st || !st.pomo) return;
  S.phaseAsked = st.pomo.phaseStart;
  const work = st.pomo.phase === 'work';
  if (work) celebrate();
  openSheet('<div class="tbig"><div class="e">' + (work ? '☕' : '🍅') + '</div><h3>' + (work ? 'Time for a break! ' + C.fmtLong(Math.round(st.pomo.len * 60)) + ' of work done.' : 'Break\'s over! Ready to get back to work?') + '</h3>' + // MR-55
    '<div class="tover" id="ph_over"></div><div class="hint">over the planned time</div>' + (work && st.rate ? '<div class="tpts" id="ph_pts"></div>' : '') + '</div><div id="ph_offer"></div>' +
    '<div class="btns"><button class="pri" data-ph="go">' + (work ? 'Start break' : 'Let\'s go!') + '</button></div>');
  phaseSheetTick();
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-ph]'); if (!b) return;
    const o = offerOf(S.device.timer, Date.now()); closeSheet();
    nextPhase(b.dataset.ph === 'long' || (b.dataset.ph === 'go' && pomoAuto()) ? (o ? o.minutes : null) : null);
  };
}
function phaseSheetTick() { // the overtime counter keeps counting until she starts the next phase
  const st = S.device.timer, ov = $('ph_over'); if (!st || !st.pomo || !ov) return;
  const now = Date.now(), ph = C.timerPhase(st, now), work = ph.phase === 'work', o = offerOf(st, now);
  ov.textContent = '+' + C.fmtClock(ph.over);
  const pp = $('ph_pts'); if (pp) { const n = C.timerPoints(S.db, st, now); pp.textContent = n ? plural(n, 'point') + ' this session' : ''; pp.style.display = n ? '' : 'none'; } // Timer points 4: the one session total, overtime included; W2-A4: no blank pill
  const key = o ? o.sec + '|' + pomoAuto() : '', box = $('ph_offer');
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.innerHTML = !o ? '' : pomoAuto() ? '<div class="hint">The next ' + (work ? 'break' : 'work time') + ' is ' + C.fmtLong(o.sec) + ' (adjusted automatically).</div>'
    : '<button class="sec wide" data-ph="long">Make the ' + (work ? 'break' : 'work time') + ' ' + C.fmtLong(o.sec) + ' (instead of ' + C.fmtLong(o.normal * 60) + ')</button>';
}
// A6 (tester): a count question offers the same quick amounts as the inline log (LOG-5: her latest distinct amounts);
// a tap fills the box and lights the chip, and she still confirms with the popup's own button
function countChips(t) { const v = C.recentValues(S.db, t); return v.length ? '<div class="opts qf">' + v.map(n => '<button type="button" class="opt" data-qfill="' + n + '">' + esc(n + ' ' + (t.unit || '')) + '</button>').join('') + '</div>' : ''; }
function fillCount(e, id) {
  const q = e.target.closest('[data-qfill]'); if (!q) return false;
  const box = $(id); if (box) { box.value = q.dataset.qfill; box.dispatchEvent(new Event('input', { bubbles: true })); }
  q.parentNode.querySelectorAll('.opt').forEach(o => o.classList.toggle('on', o === q)); return true;
}
function openStopQuestions() { // TMR-7, TMR-8, TMR-17: a count, and "Mark … as complete?" (never for evergreen tasks)
  const st = S.device.timer, t = st.taskId && C.live(S.db.tasks[st.taskId]) ? S.db.tasks[st.taskId] : null;
  const count = !!t && t.log === 'count', ask = C.timerAsksDone(t, st); // Timer points 6: an evergreen task is asked when its points come "when done"
  if (!count && !ask) return finishTimer({});
  const q = count ? 'How many ' + esc(t.unit || 'units') + ' did you complete on ' + esc(t.name) + '?' : '';
  const box = count ? countChips(t) + '<input id="tq_n" class="tfield" type="number" min="1" inputmode="numeric" placeholder="' + esc(t.unit || 'units') + '">' : ''; // A6: the inline log's quick amounts too
  const worked = '<p class="hint tq-time">' + C.fmtLong(C.timerTotals(st, Date.now()).workSec) + ' this session.</p>'; // MR-55
  openSheet(ask ? '<h3>Mark ' + esc(t.name) + ' as complete?</h3>' + worked + (count ? '<label>' + q + '</label>' + box : '') + '<div class="problems" id="tq_prob"></div>' +
      '<div class="btns"><button class="sec" data-tq="no">Not yet</button><button class="pri" data-tq="yes">Yes, done!</button></div>'
    : '<h3>' + q + '</h3>' + box + '<div class="problems" id="tq_prob"></div><div class="btns"><button class="sec" data-tq="none">None</button><button class="pri" data-tq="save">Save</button></div>');
  const yGate = () => { // 0.1.16 change 4: a One-time task's "Yes, done!" needs its total (so far + this session, or the count entered) to reach the goal
    const yb = document.querySelector('#sheet [data-tq="yes"]'); if (!yb) return;
    const day = C.dayFor(new Date(st.startedAt), resetHour()), add = count ? Math.floor(+$('tq_n').value || 0) : Math.floor(C.timerTotals(st, Date.now()).workSec / 60);
    const need = C.finishNeeds(S.db, t, day, add); yb.disabled = !!need;
    let h = $('tq_finh'); if (!h) { h = document.createElement('div'); h.id = 'tq_finh'; h.className = 'hint finhint'; h.setAttribute('role', 'status'); yb.parentNode.parentNode.insertBefore(h, yb.parentNode); }
    h.textContent = need ? finHint(need) : ''; h.hidden = !need;
  };
  if (ask) { $('sheet').oninput = yGate; yGate(); }
  $('sheet').onclick = e => {
    if (fillCount(e, 'tq_n')) { if (ask) yGate(); return; }
    const b = e.target.closest('[data-tq]'); if (!b || b.disabled) return;
    const k = b.dataset.tq, n = count ? Math.floor(+$('tq_n').value || 0) : 0;
    if (k === 'save' && !(n >= 1)) { $('tq_prob').textContent = 'Enter how many, or tap None'; return; }
    closeSheet(); finishTimer({ done: k === 'yes', count: k === 'none' ? 0 : n });
  };
}
function finishTimer(o) { // TMR-10, TMR-17, TMR-19: save first, then clear the timer, then the summary
  if (syncTimer()) return timerChangedElsewhere();
  const st = S.device.timer; if (!st) return;
  if (st.plan) return finishPlanTimer(st);
  const name = timerName(st);
  S.savingTimer = true; C.setLive([]); // while it is saved, its live minutes must not count twice
  const out = act('timer-finish', () => C.timerFinish(S.db, st, o, new Date()), null);
  S.savingTimer = false;
  if (!out) return; // review SF2: the save failed, so the timer is kept (act has said nothing was changed)
  const r = out.result;
  timerSave(null); S.phaseAsked = null; render();
  if (r.ok) {
    toast('⏱️ Session saved', { undo: () => doUndo(out.tx) });
    celebrate();
    const tk = st.taskId && S.db.tasks[st.taskId], todaySec = tk ? C.contributions(S.db, tk.id, today(), today()).reduce((s, c) => s + (c.minutes || 0) * 60 + (c.seconds || 0), 0) : 0; // W4-A1: with seconds
    openSheet('<div class="tbig"><div class="e">🎉</div><h3>Great work!</h3><p class="tsum">You worked on ' + esc(name) + ' for ' + C.fmtLong(r.workSec) + (r.points ? ', earning ' + plural(r.points, 'point') : '') + '.</p></div>' + // MR-55: three boxes under the sentence
      '<div class="tstats"><div><b>' + C.fmtClock(r.workSec) + '</b><span>worked</span></div><div><b>+' + (r.points || 0) + '</b><span>points</span></div>' +
      (st.pomo ? '<div><b>' + C.fmtClock(r.breakSec) + '</b><span>resting</span></div>' : '<div><b>' + (tk ? C.fmtSecs(todaySec) : '—') + '</b><span>today on it</span></div>') + '</div>' +
      (st.pomo ? '<p class="tsum">🍅 ' + C.fmtSecs(r.workSec) + ' working · ☕ ' + C.fmtSecs(r.breakSec) + ' resting</p>' : '') +
      '<div class="btns"><button class="pri" data-ts="ok">Done</button></div>');
  } else { /* MR-48 */ toast('Not saved: no time on the clock'); openSheet('<h3>Nothing to save</h3><p class="tsum">The timer stopped before a second had passed.</p><div class="btns"><button class="pri" data-ts="ok">OK</button></div>'); } // review SF3: nothing was saved, so there is nothing to undo
  $('sheet').onclick = e => { if (e.target.closest('[data-ts]')) closeSheet(); };
}
function renderTimerBar() { // TBAR-1..3: on every screen while a timer runs
  const st = S.device.timer;
  const own = !!st && S.tab === 'more' && S.more === timerScreen(st); // MR-11: not on the timer's own page, which has the same buttons
  document.body.classList.toggle('has-timer', !!st && !own);
  let bar = $('tbar');
  if (!st) { if (bar) bar.remove(); return; }
  if (!bar) { bar = document.createElement('div'); bar.id = 'tbar'; document.body.appendChild(bar); }
  bar.hidden = own;
  const icon = st.plan && (!st.pomo || st.pomo.phase === 'work') ? '📋' : !st.pomo ? '⏱️' : st.pomo.phase === 'work' ? '🍅' : '☕';
  bar.innerHTML = '<span class="tb-name">' + icon + ' ' + esc(timerName(st)) + (st.paused ? ' · paused' : '') + '</span><span class="tb-time" id="tb_time">' + timerClock(st) + '</span>' +
    '<button data-sw="' + (st.paused ? 'resume" aria-label="Resume">▶' : 'pause" aria-label="Pause">⏸') + '</button><button data-sw="stop" aria-label="Finish">⏹</button>';
}
function timerTickUI() { // once a second: only the numbers change, unless a Pomodoro phase has just ended
  const st = S.device.timer; if (!st) return;
  if (!S.savingTimer) C.setLive(C.liveFromTimer(S.db, st, Date.now())); // MN-2: the live minutes stay current
  if (st.pomo) {
    const ph = C.timerPhase(st, Date.now());
    if (ph.ended && !st.paused && S.phaseAsked !== st.pomo.phaseStart && $('sheet').style.display !== 'block') { render(); return openPhaseSheet(); } // TMR-14 / TMR-15
    if (S.tab === 'more' && S.more === timerScreen(st) && ph.ended !== !!S.timerEnded) render();
    phaseSheetTick();
  }
  if (st.plan) { // the current task's own clock and its goal line; Done appears once a time goal is reached (PTMR-4)
    const pc = $('ptm_cur'), now = Date.now(); if (pc) pc.textContent = C.fmtClock(C.planItem(st, st.plan.cur, now).sec);
    const pm = $('ptm_meta'); if (pm) pm.textContent = planCurMeta(st, now);
    ptFinSync(st, now); // 0.1.16 change 4
  }
  const txt = timerClock(st);
  ['t_clock', 'tb_time'].forEach(id => { const el = $(id); if (el && el.textContent !== txt) el.textContent = txt; });
  const pt = $('t_pts'); if (pt) pt.textContent = timerPtsText(st);
  const tt = $('t_tot'); if (tt) { const s = pomoTotalsText(st); if (tt.textContent !== s) tt.textContent = s; }
  if (st.pomo) { // MR-55: the progress bar and the sub line follow the same seconds as the clock
    const pr = $('t_prog'); if (pr) { const g = timerProg(st), w = g.w.toFixed(1) + '%'; if (pr.style.width !== w) pr.style.width = w; pr.parentNode.classList.toggle('over', g.over); }
    const sb = $('t_sub'); if (sb) { const s = timerSub(st); if (sb.textContent !== s) sb.textContent = s; }
  }
}

// ---------------------------------------------------------------- timers (slice 3, step 3.4): the plan timer screen (PTMR-1..11)
const fmtShort = sec => { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60); return h ? h + 'h ' + m + 'm' : m ? m + 'm' : sec + 's'; };
function startPlanTimer(listId) { // PTMR-1 / MR-16: ▶ asks "Stopwatch or Pomodoro?" every time; nothing is remembered
  if (syncTimer()) return timerChangedElsewhere(true);
  if (S.device.timer) return toast('Stop timer first'); // TMR-1
  const ll = S.device.pomoLens || { work: 25, brk: 5 };
  openSheet('<h3>Stopwatch or Pomodoro?</h3>' + // MR-55: two big choice cards
    '<button class="tchoice" data-pq="stopwatch"><span class="e">⏱️</span><span><b>Stopwatch</b><span>Count up, work through the tasks</span></span></button>' +
    '<button class="tchoice" data-pq="pomo"><span class="e">🍅</span><span><b>Pomodoro</b><span>Work and break rounds (' + ll.work + ' / ' + ll.brk + ' last time)</span></span></button>' +
    '<div class="btns"><button class="sec" data-pq="">Cancel</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pq]'); if (!b) return;
    closeSheet(); const k = b.dataset.pq; if (!k) return;
    if (k === 'pomo') return openPlanPomoLens(listId);
    beginPlanTimer(listId, k);
  };
}
function openPlanPomoLens(listId) { // MR-22: the work / break lengths every time, filled in with the last ones used (same boxes as the Pomodoro screen)
  const lens = S.device.pomoLens || { work: 25, brk: 5 };
  openSheet('<h3>🍅 Pomodoro</h3><div class="tlens">' + lenStepper('pq_w', 'Work', lens.work) + lenStepper('pq_b', 'Break', lens.brk) + '</div><div class="hint tlenhint">Minutes</div>' + // MR-55: the same − / + boxes
    '<div class="problems" id="pq_prob"></div><div class="btns"><button class="sec" data-pl="cancel">Cancel</button><button class="pri" data-pl="start">▶ Start</button></div>');
  bindSteppers($('sheet'));
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pl]'); if (!b) return;
    if (b.dataset.pl === 'cancel') return closeSheet();
    const w = +$('pq_w').value, br = +$('pq_b').value;
    if (!(w >= 1 && br >= 1)) { $('pq_prob').textContent = 'Work and break need at least 1 minute'; return; }
    S.device.pomoLens = { work: Math.round(w), brk: Math.round(br) }; saveDevice();
    closeSheet(); beginPlanTimer(listId, 'pomo');
  };
}
function backToPlan(st) { // MR-23: when a plan timer ends (last Done, Stop), back to the Plan tab on the same plan, scrolled where it was
  const lid = st.plan.listId, y = S.planScroll && S.planScroll[lid] || 0;
  S.tab = 'plan'; S.ptab = lid === 'today' || C.live(S.db.plans[lid]) ? lid : 'today'; S.more = 'menu'; S.timerFrom = null;
  render(); window.scrollTo(0, y);
}
function beginPlanTimer(listId, mode) {
  if (syncTimer() || S.device.timer) return timerChangedElsewhere(true);
  const lens = S.device.pomoLens || { work: 25, brk: 5 };
  if (S.viewDay !== today()) { S.viewDay = today(); S.device.view = { day: S.viewDay, lastSeen: Date.now() }; saveDevice(); } // review SF6: switch to today first
  const st = C.planTimerStart(S.db, listId, today(), { mode, work: lens.work, brk: lens.brk }, Date.now());
  if (!st) return toast('Nothing left to do in this plan');
  S.timerFrom = { tab: S.tab, more: S.more }; // MR-19: normally the Plan tab
  S.planScroll = Object.assign({}, S.planScroll, { [listId]: window.scrollY }); // MR-23
  timerSave(st); S.phaseAsked = null; S.tab = 'more'; S.more = 'plantimer'; render();
}
function planCurMeta(st, now) { // PTMR-3: points so far and the goal, e.g. "🎯 12/30 min today ✓"
  const t = S.db.tasks[st.plan.cur]; if (!t) return '';
  const it = C.planItem(st, t.id, now), parts = [], p = t.points || {};
  if (it.ptsOverride != null) parts.push('+' + it.ptsOverride + ' pts (set by you)'); // MR-58
  else if (p.mode === 'rate') parts.push('+' + C.planItemPoints(t, it) + ' pts');
  else if (p.mode === 'fixed' && p.fixed > 0) parts.push('+' + p.fixed + ' pts when done');
  const unit = t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times', pr = planGoalRow(st, t.id, now);
  if (pr) parts.push('🎯 ' + pr.current + '/' + pr.goal.target + ' ' + unit + ' in this plan' + (pr.current >= pr.goal.target ? ' ✓' : '')); // MR-20: the plan goal wins
  else {
    const g = C.goalProgress(S.db, t, today(), new Date(), today());
    if (g) parts.push('🎯 ' + g.current + '/' + g.target + ' ' + unit + periodWord(g.period) + (g.current >= g.target ? ' ✓' : ''));
  }
  return parts.join(' · ');
}
function planGoalRow(st, taskId, now) { // MR-20: the plan row (or today's row) with its own goal, its progress counting this session live
  C.setLive(C.liveFromTimer(S.db, st, now));
  const v = st.plan.listId === 'today' ? C.todayView(S.db, today()) : C.planView(S.db, st.plan.listId, today());
  const r = v && v.rows.concat(v.also || []).find(x => x.taskId === taskId);
  return r && r.goal ? r : null;
}
function planDoneShown(st) { // MR-18: always there. 0.1.16 change 4: "Log" on Daily/Recurring/Evergreen rows; a One-time row's Done waits for its goal
  return !!S.db.tasks[st.plan.cur];
}
function ptFinNeed(st, t, now, addCount) { // 0.1.16 change 4: a One-time row: this session's work (or the count entered) plus the task's total so far
  if (!t || t.type !== 'one-time' || (t.log !== 'time' && t.log !== 'count')) return null;
  const it = C.planItem(st, t.id, now), day = C.dayFor(new Date(st.startedAt), resetHour());
  return C.finishNeeds(S.db, t, day, t.log === 'time' ? Math.floor(it.sec / 60) : (it.count || 0) + (addCount || 0));
}
function ptFinSync(st, now) { // the One-time row's Done and its hint, kept current as the session's minutes grow
  const t = S.db.tasks[st.plan.cur], b = document.querySelector('#pane-more [data-pt="done"]'), h = $('ptm_finh'); if (!b || !t || t.type !== 'one-time' || t.log !== 'time') return;
  if (!C.goalFor(t, C.dayFor(new Date(st.startedAt), resetHour()))) return; // no goal: the row keeps its Done
  const need = ptFinNeed(st, t, now), lbl = need ? 'Log' : 'Finished! \u{1F389}'; // 0.1.17 change 1: the label turns at the goal
  if (b.textContent !== lbl) b.textContent = lbl;
  if (h) { const s = need ? finHint(need) : ''; if (h.textContent !== s) h.textContent = s; h.hidden = !need; }
}
function planItemLine(t, it) { // PTMR-6: time, count, points and ✓ for a row of the on-deck list
  const parts = [];
  if (it.sec >= 60) parts.push(Math.floor(it.sec / 60) + 'm'); else if (it.sec > 0) parts.push(it.sec + 's');
  if (it.count) parts.push(it.count + ' ' + (t.unit || 'units'));
  const pts = C.planItemPoints(t, it); if (pts) parts.push('+' + pts + ' pts');
  return parts.join(' · ');
}
function renderPlanTimer(p, st, head) {
  const now = Date.now(), P = st.plan, cur = P.cur && S.db.tasks[P.cur], ph = st.pomo ? C.timerPhase(st, now) : null, work = !ph || ph.phase === 'work';
  const doneN = P.order.filter(id => P.items[id] && P.items[id].done).length, pg = ph ? timerProg(st) : null;
  // MR-55: the plan's name as the heading with the mode chip, then the session card (clock, Pause / Stop), then the current task
  let h = '<div class="tscreen">' + head + '<div class="thead"><h3 class="twork">📋 <b>' + esc(P.name) + '</b></h3>' + (ph ? timerModeChip(st) : '<span class="tmode">⏱️ Stopwatch</span>') + '</div>' +
    '<div class="fcard trun thero tsess">' +
    '<div class="tclock small" id="t_clock">' + timerClock(st) + '</div><div class="tsub" id="t_sub">' + esc(ph ? timerSub(st) : 'session · ' + doneN + ' of ' + P.order.length + ' done') + '</div>' +
    (pg ? '<div class="tprog' + (pg.over ? ' over' : '') + '"><i id="t_prog" style="width:' + pg.w.toFixed(1) + '%"></i></div>' : '') +
    (ph ? '<div class="hint ttot" id="t_tot">' + pomoTotalsText(st) + '</div>' : '') + // MR-12 on the plan timer too
    (ph && ph.ended ? '<button class="pri wide" data-sw="next">' + (work ? '☕ Break time! Tap to start' : '🍅 Back to work! Tap to start') + '</button>' : '') +
    '<div class="hint tpaused"' + (st.paused ? '' : ' style="visibility:hidden"') + '>Paused</div>' +
    // MR-15: Pause / Stop right under the clock, as in the old app, so Stop is never below a long On deck list
    '<div class="btns tctl ptctl"><button class="sec" data-sw="' + (st.paused ? 'resume">▶ Resume' : 'pause">⏸ Pause') + '</button>' +
    (ph && !ph.ended ? '<button class="sec" data-sw="skip">' + (work ? '⏭ Skip to Break' : '⏭ Skip Break') + '</button>' : '') +
    '<button class="tstop" data-sw="stop">⏹ Stop</button></div></div>';
  if (cur) {
    const it = C.planItem(st, cur.id, now), done = planDoneShown(st, now), logBtn = C.logOnly(cur) || (cur.type === 'evergreen' && cur.log !== 'done'), fin = cur.log === 'time' ? ptFinNeed(st, cur, now) : null, // 0.1.16 change 4 (a count row is checked in its "How many?" popup)
      oneG = cur.type === 'one-time' && (cur.log === 'time' || cur.log === 'count') && !!C.goalFor(cur, C.dayFor(new Date(st.startedAt), resetHour())); // 0.1.17 change 1: one button, Log below the goal, Finished! from it
    h += '<div class="ptcur"><div class="pt-name"><span class="dot cat-' + cur.category + '"></span>' + esc(cur.name) + '</div>' +
      '<div class="pt-clock" id="ptm_cur">' + C.fmtClock(it.sec) + '</div><div class="pt-meta" id="ptm_meta">' + esc(planCurMeta(st, now)) + '</div>' +
      /* Isabella (Dec 2): no − / + on a plan session's points; the number is in the line above */
      '<div class="hint finhint" id="ptm_finh" role="status"' + (fin ? '>' + esc(finHint(fin)) : ' hidden>') + '</div><div class="btns">' + (done && (logBtn || oneG) ? '<button class="pri" data-pt="done">' + (oneG && cur.log === 'time' && !fin ? 'Finished! \u{1F389}' : 'Log') + '</button>' : '') + (done && !logBtn && !oneG ? '<button class="pri" data-pt="done"' + '>✅ Done</button>' : '') + (P.queue.length > 1 ? '<button class="sec" data-pt="skip">⏭ Skip</button>' : '') + '</div></div>';
    S.ptDone = done;
  }
  const deck = P.queue.slice(1), fin = P.order.filter(id => P.items[id] && P.items[id].done && !P.queue.includes(id)); // MR-20: a task back On deck is not listed as finished
  if (deck.length || fin.length) {
    h += '<h4 class="also">On deck</h4>' + deck.map((id, i) => {
      const t = S.db.tasks[id]; if (!t || !C.live(t)) return ''; // MN-12: a deleted task drops out; the others keep their own numbers
      return '<div class="drow pdeck"><span class="shandle" data-pdrag="' + esc(id) + '" aria-label="Drag to reorder">⋮⋮</span><div class="pdname"><b>' + esc(t.name) + '</b><span>' + esc(planItemLine(t, C.planItem(st, id, now))) + '</span></div>' +
        '<button class="opt" data-pt="up" data-id="' + esc(id) + '" aria-label="Move ' + esc(t.name) + ' up">↑' + (i === 0 ? ' Now' : '') + '</button></div>';
    }).join('') + fin.map(id => {
      const t = S.db.tasks[id]; if (!t || !C.live(t)) return '';
      return '<div class="drow ptfin"><div><b>✓ ' + esc(t.name) + '</b><span>' + esc(planItemLine(t, P.items[id])) + '</span></div></div>';
    }).join('');
  }
  h += '</div>';
  p.innerHTML = h;
  S.timerEnded = !!(ph && ph.ended);
}
function planTimerAction(k, id) {
  if (syncTimer()) return timerChangedElsewhere();
  const st = S.device.timer, now = Date.now(); if (!st || !st.plan) return;
  if (k === 'skip') { timerSave(C.planTimerSkip(st, now)); return render(); } // PTMR-7
  if (k === 'up') { timerSave(C.planTimerUp(st, id, now)); return render(); } // PTMR-6
  if (k !== 'done') return;
  const t = S.db.tasks[st.plan.cur];
  const doneWith = n => { // PTMR-8; MR-20: a "times" plan goal not met yet (1/3) counts this one and keeps it the current task (MR-24)
    if (syncTimer()) return timerChangedElsewhere();
    const st2 = S.device.timer, now2 = Date.now(), pr = t && t.log === 'done' ? planGoalRow(st2, t.id, now2) : null;
    const g = t && t.log === 'done' && !pr ? C.goalProgress(S.db, t, today(), new Date(now2), today()) : null; // MR-21: else the task's own goal (3 times a day)
    const again = pr ? pr.current + 1 < pr.goal.target : !!g && g.current + 1 < g.target;
    const s2 = C.planTimerDone(st2, now2, n, again); celebrate(); timerSave(s2); if (!s2.plan.cur) return finishTimer({}); render();
  };
  if (!t || t.log !== 'count') return doneWith(0);
  const lgOnly = C.logOnly(t) || t.type === 'evergreen' || (t.type === 'one-time' && !!C.goalFor(t, C.dayFor(new Date(st.startedAt), resetHour()))); // 0.1.17 change 1: a One-time goal row starts as "Log"
  openSheet('<h3>How many ' + esc(t.unit || 'units') + ' did you complete on ' + esc(t.name) + '?</h3>' + countChips(t) + '<input id="ptm_n" type="number" min="1" inputmode="numeric">' + // PTMR-5: a number is required; A6: quick amounts
    '<div class="problems" id="ptm_prob"></div><div class="hint finhint" id="ptm_cfinh" role="status" hidden></div><div class="btns"><button class="sec" data-pn="cancel">Cancel</button><button class="pri" data-pn="save">' + (lgOnly ? 'Log' : 'Done') + '</button></div>');
  const cGate = () => { // 0.1.16 change 4: a One-time row's Done needs the task's total (so far + this session + what she enters) to reach the goal
    const need = ptFinNeed(S.device.timer || st, t, Date.now(), Math.floor(+$('ptm_n').value || 0)), sb = document.querySelector('#sheet [data-pn="save"]'), h = $('ptm_cfinh');
    if (sb && t.type === 'one-time' && C.goalFor(t, C.dayFor(new Date(st.startedAt), resetHour()))) sb.textContent = need ? 'Log' : 'Finished! \u{1F389}'; // 0.1.17 change 1: the label turns at the goal
    if (h) { h.textContent = need ? finHint(need) : ''; h.hidden = !need; }
  };
  $('sheet').oninput = cGate; cGate();
  // 0.1.18 change 4: the "How many?" box is not focused on opening (no keyboard until she taps it)
  $('sheet').onclick = e => {
    if (fillCount(e, 'ptm_n')) return cGate();
    const b = e.target.closest('[data-pn]'); if (!b || b.disabled) return;
    if (b.dataset.pn === 'cancel') return closeSheet();
    const n = Math.floor(+$('ptm_n').value || 0);
    if (!(n >= 1)) { $('ptm_prob').textContent = 'Enter how many'; return; }
    closeSheet(); doneWith(n);
  };
}
function finishPlanTimer(st) { // PTMR-9, PTMR-10: one History entry with the tasks inside it (saved before the timer is cleared), then the summary
  S.savingTimer = true; C.setLive([]);
  const out = act('plan-timer', () => C.planTimerFinish(S.db, st, new Date()), null);
  S.savingTimer = false;
  if (!out) return; // review SF2: the save failed, so the timer is kept
  const r = out.result;
  timerSave(null); S.phaseAsked = null; backToPlan(st);
  if (!r.ok) { /* MR-48 */ toast('Not saved: no time on the clock'); openSheet('<h3>Nothing to save</h3><p class="tsum">The timer stopped before a second had passed.</p><div class="btns"><button class="pri" data-ts="ok">OK</button></div>'); }
  else {
    toast('📋 Session saved', { undo: () => doUndo(out.tx) });
    celebrate();
    openSheet('<h3>🎉 Session complete!</h3><p class="tsum">' + fmtShort(r.workSec) + ' total · ' + plural(r.done, 'task') + ' done · ' + plural(r.points, 'point') + '</p>' +
      (st.pomo ? '<p class="tsum">🍅 ' + C.fmtSecs(r.workSec) + ' working · ☕ ' + C.fmtSecs(r.breakSec) + ' resting</p>' : '') +
      r.rows.map(x => { const t = S.db.tasks[x.taskId]; return '<div class="drow"><div><b>' + (x.done ? '✓ ' : '') + esc(x.name) + '</b><span>' + esc(t ? planItemLine(t, x) : '') + '</span></div></div>'; }).join('') +
      '<div class="btns"><button class="pri" data-ts="ok">Done</button></div>');
  }
  $('sheet').onclick = e => { if (e.target.closest('[data-ts]')) closeSheet(); };
}

// Isabella (Dec 2): every search box has a ✕ that clears the search and closes the keyboard in one tap (shown only with text in it)
const searchBox = inputHtml => '<div class="srch">' + inputHtml + '<button type="button" class="sx" data-sclear aria-label="Clear search">✕</button></div>';
// Dec 2 (Isabella: it took several presses): act on pointerdown and prevent its default, so the field never blurs (and nothing
// re-draws or moves the ✕) before the press lands; click stays for the keyboard (Enter / Space). Capture: no sheet handler sees it.
const searchClear = e => {
  const b = e.target.closest && e.target.closest('[data-sclear]'); if (!b) return;
  e.stopPropagation(); e.preventDefault();
  const inp = b.parentNode.querySelector('input'); if (!inp) return;
  if (inp.value !== '') { inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); }
  inp.blur();
};
document.addEventListener('pointerdown', searchClear, true);
document.addEventListener('click', searchClear, true);

// ---------------------------------------------------------------- Tasks tab
function ensureTasksShell() {
  const p = $('pane-tasks');
  if (p.dataset.ready) return;
  p.innerHTML = '<div id="chips"></div>' +
    searchBox('<input class="search" id="search" type="search" placeholder="Search tasks" autocomplete="off" aria-label="Search tasks">') + '<div id="tasklist"></div>';
  p.dataset.ready = '1';
  $('search').addEventListener('input', e => { S.q = e.target.value; renderTasksBody(); });
}
function renderTasks() { ensureTasksShell(); renderTasksBody(); }
// CLR-1, CLR-2: icons for categories and types (one place, used by chips, headings and cards)
const CAT_ICON = { growth: '🌱', home: '🏠', work: '💼' }, ARCH_ICON = '📦';
const TYPE_ICON = { 'one-time': '🎯', recurring: '🔄', daily: '📅', evergreen: '♾️' };
function chip(row, key, label, count, on, extra) {
  return '<button class="chip ' + (on ? 'on ' : '') + (extra || '') + '" data-row="' + row + '" data-key="' + key + '"><b>' + label + '</b><span>' + (count == null ? '&nbsp;' : count) + '</span></button>';
}
function renderTasksBody() {
  const F = S.F, v = C.buildTasksView(S.db, F, S.q, S.viewDay, sortOpts());
  $('chips').innerHTML =
    '<div class="row">' + C.CATS.map(k => chip('cats', k, CAT_ICON[k] + ' ' + C.CAT_LABEL[k], v.counts.cats[k], F.cats.indexOf(k) >= 0, 'c-' + k)).join('') + chip('archived', 'archived', ARCH_ICON + ' Archived', v.counts.archived, F.archived, 'arch') + '</div>' +
    '<div class="row">' + C.TYPES.map(k => chip('types', k, TYPE_ICON[k] + ' ' + C.TYPE_LABEL[k], v.counts.types[k], F.types.indexOf(k) >= 0)).join('') + '</div>';
  let h = '';
  if (!F.archived) h += '<div class="topbtns"><button class="add" data-act="add">+ Add task</button><button class="quick" data-act="quick">⚡ Quick Log</button></div>';
  if (v.empty) { $('tasklist').innerHTML = h + '<div class="empty">No tasks match these filters.</div>'; return; }
  if (F.archived) { $('tasklist').innerHTML = h + '<div class="archlist">' + v.list.map(x => card(x.task, x.state, { noSwipe: true })).join('') + '</div>'; return; } // 0.1.7: the gap under the search bar the normal list gets from its buttons
  if (v.pinned.length) h += '<h4>📌 Pinned</h4><div class="bucket" data-bucket="pinned">' + v.pinned.map(x => card(x.task, x.state, { pinned: true })).join('') + '</div>';
  v.sections.forEach(sec => {
    if (v.showHeads) h += '<h4>' + TYPE_ICON[sec.type] + ' ' + esc(sec.label) + (sortKey(sec.type) ? ' ' + sortBtn(sec.type) : '') + '</h4>';
    else if (sortKey(sec.type)) h += '<div class="sortline">' + sortBtn(sec.type) + '</div>';
    h += '<div class="bucket" data-bucket="' + sec.type + '">';
    if (!sec.items.length) h += '<div class="empty small">Nothing here ✨</div>';
    sec.items.forEach(it => { h += it.kind === 'task' ? card(it.task, it.state) : groupHtml(it); });
    h += '</div>';
    if (sec.resting && sec.resting.total) h += restingHtml(sec.resting, sec.type);
  });
  if (v.notToday) h += restingHtml(v.notToday, 'nottoday');
  $('tasklist').innerHTML = h;
}
function groupHtml(g) {
  const open = !S.device.collapsed[g.key];
  return '<div class="group" data-grp="' + esc(g.key) + '" data-gname="' + esc(g.name) + '" data-type="' + g.type + '" style="--gcol:var(--grp-' + g.colorIndex + ')">' +
    '<div class="gh" data-gh="' + esc(g.key) + '"><span class="gname"><span class="ar">' + (open ? '▼' : '▶') + '</span>📁 ' + esc(g.name) + '</span><span class="cnt">' + g.left + ' left</span></div>' +
    (open ? g.members.map(x => card(x.task, x.state)).join('') : '') +
    (open ? '<div class="gbar gbtns">' + '<button data-gskip="' + esc(g.key) + '" title="Skip today for every task">' + (g.allSkipped ? '↩️ Skip' : '⏭️ Skip') + '</button><button data-ghide="' + esc(g.key) + '" title="Not today for every task">' + (g.allHidden ? '↩️ Not today' : '🚫 Not today') + '</button>' + '</div>' : '') + '</div>'; // the group buttons sit under its tasks, as in the old app
}
function restingHtml(r, key) {
  const open = !!S.expanded[key] || !!S.q.trim();
  const items = open ? r.items : r.items.slice(0, 3);
  let h = '<h4 class="rest">' + esc(r.label) + '</h4><div class="restlist">' + items.map(x => restCard(x.task, x.state)).join('');
  if (r.items.length > 3) h += '<button class="more" data-expand="' + key + '">' + (open ? '▲ Show fewer' : '▶ ' + (r.items.length - 3) + ' more (' + r.skipped + ' skipped)') + '</button>';
  return h + '</div>';
}
function restWhy(t, s) {
  if (s.skipped) return '⏭️ skipped';
  if (s.hidden) return '🚫 not today';
  if (s.sleeping) return '💤 until ' + C.fmtMonthDay(wakeDay(t));
  if (t.type === 'recurring') return '↻ ' + s.dueIn + 'd';
  if (t.type === 'daily') return '↻ 1d';
  return '💤 resting';
}
function restBack(t, s) { // MR-32: the old app's right-hand marker: "⏭️ skipped", "🚫 not today", else "↻ 3d" ("↻ 1d" for tomorrow)
  if (s.skipped) return '⏭️ skipped';
  if (s.hidden) return '🚫 not today';
  const hg = C.currentGoal(t);
  if (t.type === 'daily' && hg && hg.period === 'hour' && S.viewDay === today()) { const n = new Date(); n.setHours(n.getHours() + 1, 0, 0, 0); return '↻ ' + n.toLocaleTimeString([], { hour: 'numeric' }); } // MR-44: back at the next hour, e.g. "↻ 3 PM"
  const dayN = d => Math.round((new Date(d + 'T12:00') - new Date(S.viewDay + 'T12:00')) / 864e5);
  const n = s.sleeping ? dayN(wakeDay(t)) : t.type === 'daily' ? 1 : t.type === 'recurring' ? s.dueIn : null;
  return n == null || !(n > 0) ? restWhy(t, s) : '↻ ' + n + 'd';
}
function restCard(t, s) { // MR-32: one line like the old app: name (cut with …) and 🔥N on the left, the ↻ marker on the right, never cut
  const st = C.taskStreak(S.db, t, S.viewDay);
  return '<div class="sw rest" data-id="' + esc(t.id) + '" data-resting="1"><div class="card resting one tint-' + t.category + '"><span class="dot cat-' + t.category + '"></span>' +
    '<div class="body rline"><span class="nm rnm">' + esc(t.name) + (t.pinned ? ' 📌' : '') + '</span>' + (st ? '<span class="rstreak">🔥' + st + '</span>' : '') + '<span class="rback">' + esc(restBack(t, s)) + '</span></div></div></div>';
}
function pointsText(t) {
  const p = t.points || {};
  if (p.mode === 'fixed' && p.fixed > 0) return '+' + p.fixed;
  if (p.mode === 'rate' && p.amount > 0 && p.per > 0) return p.amount + ' pts / ' + (t.log === 'time' ? p.per + ' min' : p.per + ' ' + (t.unit || ''));
  return '';
}
function recurringStatus(t, s) { // the card's recurring status, also used on plan rows (MR-41)
  const vd = S.viewDay;
  if (s.sleeping) return ''; // 0.1.11 change 8: the card says "Sleeping until ..." instead
  if (s.paused) return '<span class="rest">⏸ Paused while away</span>'; // AWAY-3
  if (s.never) return '<span class="over">never completed</span>'; // LOOK-2: red, as the old app's --danger-dark
  if (!s.resting && (s.dueIn === 0 || (t.dueEarlyDay === vd && s.dueIn > 0))) return '<span class="due">Due ' + dayWord(vd) + '</span>'; // MORNING-TEST: "Due early" said "Due in 3 days"; W2-A2: "Due that day" on a past day
  if (!s.resting && s.dueIn < 0) return '<span class="over">' + -s.dueIn + 'd overdue</span>';
  if (s.dueIn > 0) return 'Due in ' + s.dueIn + ' day' + (s.dueIn === 1 ? '' : 's');
  return '';
}
/** 0.1.11 change 14: the day a sleeping task wakes; a one-time task's due date wins over a later Sleep until. */
function wakeDay(t) { const cap = C.sleepCap(t); return cap && t.sleepUntil > cap ? cap : t.sleepUntil; }
/** DUE-2: a due date's words, as on the task card; 0.1.11 change 10: plan rows use the same. */
function dueDateHtml(n) {
  return n > 0 ? 'due in ' + n + ' day' + (n === 1 ? '' : 's') : n === 0 ? '<span class="due">due ' + dayWord(S.viewDay) + '</span>' : '<span class="over">overdue ' + -n + ' day' + (n === -1 ? '' : 's') + '</span>';
}
function infoLine(t, s, hasBar) {
  const out = [], td = today(), vd = S.viewDay;
  if (t.type === 'recurring') { const rs = recurringStatus(t, s); if (rs) out.push(rs); }
  if (s.dueDateIn != null && !s.finished) out.push(dueDateHtml(s.dueDateIn)); // DUE-2
  if (s.sleeping) out.push('💤 Sleeping until ' + esc(C.fmtMonthDay(wakeDay(t))));
  if (t.type === 'recurring') out.push(t.repeat === 'weekdays' ? 'On ' + [1, 2, 3, 4, 5, 6, 0].filter(d => t.weekdays.indexOf(d) >= 0).map(d => WDS[d]).join(', ') : 'Every ' + t.cadenceDays + ' day' + (t.cadenceDays === 1 ? '' : 's'));
  const g = C.currentGoal(t);
  if (g && !hasBar) out.push('🎯 ' + esc(C.goalText(t))); // with a goal bar, the goal is in the bar's label
  const st = C.taskStreak(S.db, t, vd);
  if (t.type === 'one-time' && !(g && g.period === 'total')) {
    const n = C.daysBetween(String(t.createdAt).slice(0, 10), td);
    out.push(n <= 0 ? 'added today' : 'added ' + n + 'd ago');
  } else {
    const li = C.lastInfo(S.db, t, vd);
    out.push((st ? '🔥 ' + st + ' · ' : '') + 'last: ' + (li.day ? C.relDay(li.day, td) : 'never'));
  }
  if (t.log === 'time') { const m = C.investedMinutes(S.db, t, vd); if (m) out.push('⏱ ' + C.fmtMinutes(m) + ' invested'); }
  if (s.skipped) out.push('⏭️ skipped'); else if (s.hidden) out.push('🚫 not today'); else if (s.resting) out.push('💤 resting');
  return out.join('<span>·</span>');
}
function card(t, s, o) {
  o = o || {};
  const gp = C.goalProgress(S.db, t, S.viewDay, new Date(), today());
  const stk = gp ? C.taskStreak(S.db, t, S.viewDay) : 0;
  const gunit = t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times';
  const bar = gp ? '<div class="gbar"><div class="glbl"><span>' + gp.current + '/' + gp.target + ' ' + esc(gunit) + periodWord(gp.period) + (stk ? ' · 🔥' + stk : '') + '</span><span>' + gp.pct + '%</span></div>' +
    '<div class="pbar' + (gp.met ? ' met' : '') + '"><i style="width:' + gp.pct + '%"></i></div></div>' : '';
  const resting = !s.active && !t.archived;
  let steps = '';
  const ss = t.archived ? [] : C.stepsState(S.db, t, S.viewDay);
  if (ss.length) { // CHK-2, CHK-4: "☑ 2/3 steps" opens the checklist in place; a task with no steps shows nothing (first step: detail or the form)
    const open = !!S.openSteps[t.id];
    steps = '<button class="stepsbtn" data-steps="' + esc(t.id) + '">☑ ' + ss.filter(x => x.done).length + '/' + ss.length + ' steps ' + (open ? '▾' : '▸') + '</button>';
    if (open) steps += checklistHtml(t, 'card');
  }
  return '<div class="sw" data-id="' + esc(t.id) + '"' + (o.noSwipe ? ' data-noswipe="1"' : '') + (o.pinned ? ' data-pinned="1"' : '') + '>' +
    '<div class="lay plan">📋 Plan</div><div class="lay pin">📌 ' + (t.pinned ? 'Unpin' : 'Pin') + '</div>' +
    '<div class="card tint-' + t.category + (resting ? ' resting' : '') + '">' +
    (t.archived || resting ? '<span class="ck ck-none"></span>' : '<button class="ck" data-ck="' + esc(t.id) + '" aria-label="Done">✓</button>') +
    '<div class="body"><div class="nm">' + esc(t.name) + (t.pinned ? '<span>📌</span>' : '') + '</div>' +
    '<div class="sub">' + infoLine(t, s, !!gp) + '</div>' + steps + '</div>' + (pointsText(t) ? '<span class="cpts">' + esc(pointsText(t)) + '</span>' : '') + bar + '</div></div>';
}
// CHK-4..6: the editable checklist, shared by the card and task detail. Tick the box, tap the text to
// rename, ✕ removes (with Undo), ⋮⋮ reorders; the last line adds a step on Enter and keeps the focus.
function checklistHtml(t, where) {
  const ss = C.stepsState(S.db, t, S.viewDay);
  return '<div class="steplist" data-steplist="' + esc(t.id) + '">' + ss.map(x => stepRow(t, x)).join('') +
    '<input class="addstep" data-addstep="' + esc(t.id) + '" data-where="' + where + '" placeholder="+ Add step" maxlength="120" enterkeyhint="enter" aria-label="Add a step"></div>';
}
function stepRow(t, x) {
  const key = esc(t.id) + '|' + esc(x.id), editing = S.renaming === t.id + '|' + x.id;
  return '<div class="srow' + (x.done ? ' on' : '') + '" data-srow="' + key + '"><span class="shandle" data-sdrag="' + key + '" aria-label="Drag to reorder">⋮⋮</span>' +
    '<button class="stbox" data-step="' + key + '" aria-label="' + (x.done ? 'Untick' : 'Tick') + ' step">' + (x.done ? '✓' : '') + '</button>' +
    (editing ? '<input class="srename" data-srenamein="' + key + '" value="' + esc(x.text) + '" maxlength="120" aria-label="Rename step">'
      : '<button class="stext" data-srename="' + key + '" title="Tap to rename">' + esc(x.text) + '</button>') +
    '<button class="sdel" data-sremove="' + key + '" aria-label="Remove step">✕</button></div>';
}
function rerenderSteps() {
  if (S.tab === 'tasks') renderTasksBody();
  if (S.tab === 'plan') renderPlan(); // MR-38
  refreshDetail();
  if (S.focusAdd) { // keep typing: focus the same "+ Add step" box again
    const f = S.focusAdd; S.focusAdd = null;
    const el = document.querySelector((f.where === 'detail' ? '#sheet' : f.where === 'plan' ? '#planlist' : '#tasklist') + ' [data-addstep="' + CSS.escape(f.tid) + '"]');
    if (el) el.focus();
  }
  const r = document.querySelector('[data-srenamein]'); if (r && document.activeElement !== r) { r.focus(); r.select(); }
}
function stepAct(label, fn, msg) {
  let out; try { out = C.transact(S.db, label, fn); } catch (e) { toast(failMsg(e)); rerenderSteps(); return null; } // T3: a key-shaped step is refused
  save(); renderHeader();
  if (msg) toast(msg, { undo: () => { doUndo(out.tx); rerenderSteps(); } });
  rerenderSteps();
  return out.result;
}
function onStepKey(e) {
  const add = e.target.closest && e.target.closest('[data-addstep]');
  if (add && e.key === 'Enter') {
    e.preventDefault();
    const txt = add.value; if (!txt.trim()) return;
    S.focusAdd = { tid: add.dataset.addstep, where: add.dataset.where };
    stepAct('step-add', () => C.addStep(S.db, add.dataset.addstep, txt, new Date()), null);
    return;
  }
  const rn = e.target.closest && e.target.closest('[data-srenamein]');
  if (rn && e.key === 'Enter') { e.preventDefault(); finishRename(rn); }
  if (rn && e.key === 'Escape') { S.renaming = null; rerenderSteps(); }
}
function finishRename(rn) {
  if (S.renaming !== rn.dataset.srenamein) return;
  const [tid, sid] = rn.dataset.srenamein.split('|');
  S.renaming = null;
  const old = (S.db.tasks[tid].steps.find(s => s.id === sid) || {}).text;
  if (rn.value.trim() && rn.value.trim() !== old) stepAct('step-rename', () => C.renameStep(S.db, tid, sid, rn.value, new Date()), 'Step renamed');
  else rerenderSteps();
}
// ⋮⋮ reorder inside a checklist
let SD = null;
function stepDragStart(e, key, deck) { // deck: an On deck row of the running plan timer (MR-17), same ⋮⋮ handle
  e.preventDefault();
  const sel = deck ? '.pdeck' : '.srow', row = e.target.closest(sel), list = row.parentNode;
  SD = { key, row, list, sel, deck: !!deck };
  row.classList.add('lifted');
  try { row.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
}
function stepDragMove(e) {
  if (!SD) return;
  [...SD.list.querySelectorAll(SD.sel)].forEach(r => {
    const b = r.getBoundingClientRect();
    r.classList.toggle('drop-before', r !== SD.row && e.clientY >= b.top && e.clientY < b.top + b.height / 2);
    r.classList.toggle('drop-after', r !== SD.row && e.clientY >= b.top + b.height / 2 && e.clientY < b.bottom);
  });
}
function stepDragEnd(e) {
  if (!SD) return;
  const cur = SD; SD = null;
  const others = [...cur.list.querySelectorAll(cur.sel)].filter(r => r !== cur.row);
  const to = others.filter(r => { const b = r.getBoundingClientRect(); return b.top + b.height / 2 < e.clientY; }).length;
  if (outsideList(e, cur.list)) { cur.list.querySelectorAll('.drop-before,.drop-after').forEach(r => r.classList.remove('drop-before', 'drop-after')); cur.row.classList.remove('lifted'); return refused(); } // 0.1.14 change 8
  if (cur.deck) { // the current task keeps timing; only the order of what's next changes
    if (syncTimer()) return timerChangedElsewhere();
    const st = S.device.timer; if (st && st.plan) timerSave(C.planTimerMove(st, cur.key, to + 1)); return render();
  }
  const [tid, sid] = cur.key.split('|');
  const from = S.db.tasks[tid].steps.findIndex(s => s.id === sid);
  if (to !== from) stepAct('step-move', () => C.moveStep(S.db, tid, sid, to, new Date()), null);
  else rerenderSteps();
}

// ---------------------------------------------------------------- completing (LOG-1..9)
function tick(id) {
  const t = S.db.tasks[id];
  if (inlineLog && !inlineLog.isConnected) { inlineLog = null; S.inlineLogId = null; } // B2: a redraw removed the form
  if (S.inlineLogId === id && inlineLog) { closeInlineLog(); return; } // second tap on ✓ closes the form
  if (t.log === 'done' && C.hasPoints(t)) return logIt(t, { finish: true }); // LOG-1
  openLogSheet(t);
}
function planOnScreenDone() { // review SF6: is the plan on screen complete? (null when the Plan tab isn't showing)
  if (S.tab !== 'plan' || !S.db) return null;
  const v = S.ptab === 'today' ? C.todayView(S.db, S.viewDay) : C.planView(S.db, S.ptab, S.viewDay, today());
  return !!v && v.rows.length > 0 && v.rows.every(r => r.done);
}
function logIt(t, o) {
  let res;
  const wasDone = planOnScreenDone();
  const out = act('log', () => (res = C.logTask(S.db, t.id, o, S.viewDay, new Date())), null);
  if (!out || !res.ok) return;
  if (res.done || res.entry.done) celebrate();
  const planDone = wasDone === false && planOnScreenDone(); // PLAN-31, only when her tick finishes it
  if (planDone) { planComplete(S.ptab === 'today' ? "What's on today" : S.db.plans[S.ptab].name, () => doUndo(out.tx)); return; } // 0.1.18 change 3: the plan's toast is the only one
  // NOTE-1: a one-tap completion has no sheet, so its note is reached from "+ note" on the toast
  const g = C.currentGoal(t), totalGoal = t.type === 'one-time' && g && g.period === 'total';
  const finished = totalGoal ? C.taskState(S.db, S.db.tasks[t.id], S.viewDay).finished : res.done;
  toast(finished ? '✅ Done!' : 'Logged', { undo: () => doUndo(out.tx), action: res.entry.note ? null : { label: '+ note', fn: () => openNoteSheet(res.entry.id) } });
  if (res.goalHit) setTimeout(() => toast('🎯 ' + t.name + ' goal hit!', { undo: () => doUndo(out.tx) }), 600); // PTS-11
}
function openNoteSheet(entryId, after) { // NOTE-2: add or edit the note on an entry
  const e = S.db.entries[entryId]; if (!e || !C.live(e)) return;
  openSheet('<h3>Note</h3><div class="hint">' + esc(e.name || '') + ' · ' + esc(C.fmtDay(e.day, today())) + '</div><input id="n_txt" maxlength="200" placeholder="e.g. finished chapter 3" value="' + esc(e.note || '') + '">' +
    '<div class="btns"><button class="sec" data-n="cancel">Cancel</button><button class="pri" data-n="save">Save</button></div>');
  $('n_txt').focus();
  $('n_txt').onkeydown = ev => { if (ev.key === 'Enter') $('sheet').querySelector('[data-n="save"]').click(); };
  $('sheet').onclick = ev => {
    const b = ev.target.closest('[data-n]'); if (!b) return;
    const txt = $('n_txt').value; closeSheet();
    if (b.dataset.n === 'save') act('note', () => C.setEntryNote(S.db, entryId, txt, new Date()), C.cleanNote(txt) ? '📝 Note saved' : 'Note removed');
    if (after) after();
  };
}
// MR-43 / HIST-19, extended by HX-8: the one shared entry popup (History rows and lines, task detail's Recent lines). Details
// (HIST-10), When, How much (time with seconds, or the count), Finished, Points (follow the amount until she types her own, Q4),
// Quick Log name and category (Q8), Note; Save, Delete (at once, Undo, no confirm), Cancel. `after` runs however it closes.
// 0.1.7 (Isabella, Dec 2): a Pomodoro entry's or session's phases, "Work 1 · 2:05 PM · 25:00", "Break · 5:00",
// "(6:00 over)" past its set length, "(stopped)" when Stop cut it short. Entries saved before 0.1.7 have none: no list.
function phasesHtml(e) {
  if (!Array.isArray(e.phases) || !e.phases.length) return '';
  let w = 0;
  return '<h4>Phases</h4><ul class="hphases">' + e.phases.map(x => {
    const sec = Math.max(0, Math.round(+x.sec || 0)), over = sec - Math.max(0, Math.round(+x.len || 0)), work = x.type !== 'break';
    const when = work && x.at && !isNaN(Date.parse(x.at)) ? ' · ' + new Date(x.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    const tag = x.stopped ? ' (stopped)' : over > 0 && x.len > 0 ? ' (' + C.fmtClock(over) + ' over)' : '';
    return '<li>' + esc((work ? 'Work ' + (++w) + when : 'Break') + ' · ' + C.fmtClock(sec) + tag) + '</li>';
  }).join('') + '</ul>';
}
function openEntryEdit(entryId, after) {
  const e = S.db.entries[entryId]; if (!e || !C.live(e)) return;
  const t = e.taskId ? S.db.tasks[e.taskId] : null, td = today(), at = new Date(e.at), p2 = n => String(n).padStart(2, '0'), bonus = e.kind === 'bonus';
  const isTime = !bonus && (C.entrySeconds(e) > 0 || e.kind === 'timer' || !!e.sessionId || (t && t.log === 'time')), isCount = !bonus && (e.count != null || (t && t.log === 'count'));
  const canFin = !bonus && (!!e.sessionId || (e.kind === 'task' && t && t.log !== 'done')) && !(t && t.log !== 'done' && t.type !== 'one-time') && !C.oneGoal(t, e.day); // 0.1.16 change 4: no Log/Finished! choice for Daily, Recurring and Evergreen; 0.1.17 change 1: nor for a One-time task with a goal (its amount decides)
  const ogEntry = !bonus && e.kind !== 'quick' && C.oneGoal(t, e.day); // 0.1.17 change 1
  // W3-A1: a task's fixed points come with a finished entry only (TMR-9); "set by you" only when she typed the points
  const autoOf = (m, c, f) => (!t ? null : t.points && t.points.mode === 'fixed' ? (f ? C.pointsFor(t, {}) : 0) : C.pointsFor(t, { minutes: m, count: c }));
  let typed = !!e.ptsSet, follow = t && !typed && (e.points || 0) === autoOf(e.minutes || 0, e.count || 0, e.done);
  const det = [];
  if (e.category) det.push(['Category', C.CAT_LABEL[e.category] || e.category]);
  if (e.taskType || (t && t.type)) det.push(['Type', C.TYPE_LABEL[e.taskType || t.type] || '']);
  if (e.rate) det.push(['Rate', e.rate.replace('/', ' pts per ') + ' min']);
  if (e.pomo) det.push(['Pomodoro', e.pomo + ' (work/break)']);
  if (e.workSeconds != null) det.push(['Working', C.fmtDuration(e.workSeconds || 0)]);
  if (e.breakSeconds != null) det.push(['Break', C.fmtDuration(e.breakSeconds || 0)]);
  if (t) det.push(['Total time invested', C.fmtSecs(C.contributions(S.db, t.id, td).reduce((s, c) => s + (c.minutes || 0) * 60 + (c.seconds || 0), 0))]); // W4-A1
  if (e.loggedAt || e.originalDay) det.push(['Logged', C.fmtDay(e.originalDay || e.day, td) + ' at ' + new Date(e.loggedAt || e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })], ['Moved to', C.fmtDay(e.day, td)]); // HIST-13
  const tIn = p2(at.getHours()) + ':' + p2(at.getMinutes());
  let h = '<h3>' + esc(e.name || (t && t.name) || 'Entry') + '</h3><div class="hint">' + esc(C.fmtDay(e.day, td)) + ' at ' + esc(at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) + '</div>' +
    (det.length ? '<div class="hdet">' + det.map(([k, v]) => '<div><span>' + esc(k) + '</span><b>' + esc(v) + '</b></div>').join('') + '</div>' : '') + phasesHtml(e);
  if (e.kind === 'quick') h += '<label>Name</label><input id="ee_name" class="tfield" maxlength="80" value="' + esc(e.name || '') + '">' +
    '<div class="opts" data-eecat>' + C.CATS.map(k => '<button type="button" class="opt' + (e.category === k ? ' on' : '') + '" data-v="' + k + '">' + esc(C.CAT_LABEL[k]) + '</button>').join('') + '</div>';
  if (e.sessionId) h += '<div class="hint">Part of a plan session: its date and time stay with the session.</div>';
  else if (!bonus) h += '<label>Date and time</label><div class="inl hwhen"><input id="ee_day" type="date" max="' + td + '" value="' + esc(e.day) + '"><input id="ee_time" type="time" value="' + tIn + '"></div><div class="hint" id="ee_night"></div>';
  if (isTime) h += '<div class="tlens">' + lenStepper('ee_min', 'Minutes', Math.floor(C.entrySeconds(e) / 60), 0, 'minutes') + lenStepper('ee_sec', 'Seconds', C.entrySeconds(e) % 60, 0, 'seconds') + '</div>';
  if (isCount) h += lenStepper('ee_cnt', 'Amount (' + (e.unit || (t && t.unit) || 'count') + ')', e.count || 0, 0, e.unit || 'count');
  if (canFin) h += '<div class="tseg" id="ee_fin"><button type="button" data-eefin="0"' + (e.done ? '' : ' class="on"') + '>Log</button><button type="button" data-eefin="1"' + (e.done ? ' class="on"' : '') + '>Finished! 🎉</button></div><div class="hint finhint" id="ee_finh" role="status" hidden></div>'; // Q6; 0.1.16 change 4: "Log" (was Worked on it) and the hint
  if (ogEntry) h += '<div class="hint ogstate" id="ee_og" role="status"></div>'; // 0.1.17 change 1: "Saves as Log" / "Saves as Finished!", from the amount
  h += '<div class="tptsset ptsnote">' + lenStepper('ee_pts', 'Points', e.points || 0, 0, 'points') + '<span class="hint" id="ee_auto"></span></div>'; // 0.1.11 change 2: the message has its own line, so the box never shrinks
  if (!bonus) h += '<label>Note</label><input id="ee_note" class="tfield" maxlength="200" placeholder="e.g. finished chapter 3" value="' + esc(e.note || '') + '">';
  h += '<div class="problems" id="ee_err"></div><div class="btns"><button class="sec danger" data-ee="del">🗑 Delete</button><button class="sec" data-ee="cancel">Cancel</button><button class="pri" data-ee="save">Save</button></div>';
  openSheet(h, after || null); S.detail = null; // nothing redraws task detail over the popup; `after` brings it back
  const val = id => { const el = $(id); return el ? el.value : undefined; };
  let fin = e.done ? 1 : 0, cat = e.category, finTouched = false, ogFin = e.done ? 1 : 0;
  const refresh = () => { // Q4: points follow the amount until she types her own; Q5: say what an early-morning time means
    const m = (+val('ee_min') || 0) + Math.floor((+val('ee_sec') || 0) / 60), c = +val('ee_cnt') || 0, a = autoOf(m, c, fin);
    if (follow && a != null && $('ee_pts')) $('ee_pts').value = a;
    if ($('ee_auto')) $('ee_auto').textContent = a == null ? '' : follow ? '= ' + a + ' points' : typed ? 'set by you (' + a + ' by the task)' : ''; // W3-A1
    const tm = /^(\d{1,2}):/.exec(val('ee_time') || ''), nb = $('ee_night');
    if (nb) nb.textContent = tm && +tm[1] < resetHour() ? 'Before ' + (resetHour() === 0 ? 'midnight' : resetHour() + ' AM') + ': counts as the night after ' + C.fmtDay(val('ee_day') || e.day, td) : '';
    // 0.1.16 change 4: a One-time entry's Finished! needs the task's total (its other entries plus this one) to reach the goal.
    // An entry already saved as finished keeps that until she changes the toggle herself (no migration).
    const og = $('ee_og'); if (og && t) { // 0.1.17 change 1: an unchanged amount keeps the entry as saved (no migration)
      const changed = (t.log === 'time' ? m !== Math.floor(C.entrySeconds(e) / 60) : c !== (e.count || 0)), need = C.finishNeeds(S.db, t, val('ee_day') || e.day, t.log === 'time' ? m : c, entryId);
      ogFin = changed ? (need ? 0 : 1) : (e.done ? 1 : 0);
      og.textContent = (ogFin ? 'Saves as Finished! \u{1F389}' : 'Saves as Log') + (ogFin || !need ? '' : ' (' + finHint(need) + ')');
    }
    const fb = $('sheet').querySelector('[data-eefin="1"]');
    if (fb && t) {
      const need = C.finishNeeds(S.db, t, val('ee_day') || e.day, t.log === 'time' ? m : c, entryId), keepOld = !!e.done && !finTouched;
      fb.disabled = !!need && !keepOld;
      if (fb.disabled && fin === 1) { fin = 0; $('sheet').querySelectorAll('[data-eefin]').forEach(x => x.classList.toggle('on', x.dataset.eefin === '0')); }
      const fh = $('ee_finh'); if (fh) { fh.textContent = fb.disabled ? finHint(need) : ''; fh.hidden = !fb.disabled; }
    }
  };
  bindSteppers($('sheet'), { ee_min: refresh, ee_sec: refresh, ee_cnt: refresh, ee_pts: () => { follow = false; typed = true; refresh(); } });
  $('sheet').oninput = ev => { if (ev.target.id === 'ee_pts') { follow = false; typed = true; } refresh(); };
  refresh();
  $('sheet').onclick = ev => {
    const fb = ev.target.closest('[data-eefin]'); if (fb) { if (fb.disabled) return; finTouched = true; fin = +fb.dataset.eefin; $('sheet').querySelectorAll('[data-eefin]').forEach(x => x.classList.toggle('on', x === fb)); refresh(); return; } // W3-A1: Finished brings a fixed task's points
    const cb = ev.target.closest('[data-eecat] [data-v]'); if (cb) { cat = cb.dataset.v; $('sheet').querySelectorAll('[data-eecat] [data-v]').forEach(x => x.classList.toggle('on', x === cb)); return; }
    const b = ev.target.closest('[data-ee]'); if (!b) return;
    const k = b.dataset.ee, now = new Date();
    if (k === 'cancel') return closeSheet();
    if (k === 'del') { // HIST-15: at once, Undo on the toast; totals, goals and plan rows are worked out from the entries
      act('entry-delete', () => C.deleteEntry(S.db, entryId, now), '🗑 Entry deleted');
      return closeSheet();
    }
    const f = { minutes: val('ee_min'), seconds: val('ee_sec'), count: val('ee_cnt'), points: val('ee_pts'), note: val('ee_note') };
    if (canFin) f.done = fin;
    else if (ogEntry && ogFin !== (e.done ? 1 : 0)) f.done = ogFin; // 0.1.17 change 1
    f.ptsSet = typed && !follow;
    if (e.kind === 'quick') { f.name = val('ee_name'); f.category = cat; }
    if (val('ee_day') !== undefined && (val('ee_day') !== e.day || val('ee_time') !== tIn)) { f.day = val('ee_day'); f.time = val('ee_time'); } // only a real change is a move
    let out;
    try { out = C.transact(S.db, 'entry-edit', () => C.editEntry(S.db, entryId, f, now)); }
    catch (err) { if (!err || err.code !== 'looks-like-key') console.error(err); toast(failMsg(err)); return; }
    if (!out.result.ok) { $('ee_err').textContent = C.EDIT_REASONS[out.result.reason] || out.result.reason; return; }
    save(); render(); closeSheet();
    toast('✏️ Entry saved', { undo: () => doUndo(out.tx) });
  };
}
// HX-10 (HIST-11, HIST-16): a plan session's popup: its details, When (moves every line with it), its task lines (✏️ opens the
// entry popup and comes back here), Save, Delete session (at once, with Undo), Close.
function openSessionSheet(sid) {
  const e = S.db.entries[sid]; if (!e || !C.live(e)) return render();
  const kids = C.childrenOf(S.db, sid), td = today(), at = new Date(e.at), p2 = n => String(n).padStart(2, '0');
  const sec = kids.reduce((s, k) => s + C.entrySeconds(k), 0), pts = kids.reduce((s, k) => s + (k.points || 0), 0), done = kids.filter(k => k.done).length;
  const det = [['Date', C.fmtDay(e.day, td)], ['Time', at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })], ['Total duration', C.fmtDuration(sec)], ['Total points', String(pts)], ['Tasks', done + '/' + kids.length + ' completed']];
  if (e.pomo) det.push(['Pomodoro', e.pomo + ' (work/break)']);
  if (e.workSeconds != null) det.push(['Working / resting', C.fmtDuration(e.workSeconds || 0) + ' · ' + C.fmtDuration(e.breakSeconds || 0)]);
  openSheet('<h3>' + (e.pomo ? '🍅 ' : '⏱️ ') + esc(sessTitle(e)) + '</h3><div class="hdet">' + det.map(([k, v]) => '<div><span>' + esc(k) + '</span><b>' + esc(v) + '</b></div>').join('') + '</div>' + phasesHtml(e) +
    '<label>Date and time</label><div class="inl hwhen"><input id="ss_day" type="date" max="' + td + '" value="' + esc(e.day) + '"><input id="ss_time" type="time" value="' + p2(at.getHours()) + ':' + p2(at.getMinutes()) + '"></div>' +
    '<h4>Tasks in this session</h4>' + kids.map(k => '<button type="button" class="hkid" data-sskid="' + esc(k.id) + '"><span class="hmain"><b>' + (k.done ? '✅' : '⏱️') + ' ' + esc(k.name) + '</b><span>' + esc(histAmount(k)) + '</span></span>' + (k.points ? '<span class="hpts">+' + k.points + '</span>' : '') + '<span aria-hidden="true">✏️</span></button>').join('') +
    '<div class="problems" id="ss_err"></div><div class="btns"><button class="sec danger" data-ss="del" aria-label="Delete session">🗑 Delete</button><button class="sec" data-ss="close">Close</button><button class="pri" data-ss="save">Save</button></div>', () => render());
  $('sheet').onclick = ev => {
    const kb = ev.target.closest('[data-sskid]'); if (kb) { S.onSheetClose = null; return openEntryEdit(kb.dataset.sskid, () => (S.db.entries[sid] && C.live(S.db.entries[sid]) ? openSessionSheet(sid) : render())); }
    const b = ev.target.closest('[data-ss]'); if (!b) return;
    if (b.dataset.ss === 'close') return closeSheet();
    if (b.dataset.ss === 'del') { act('session-delete', () => C.deleteEntry(S.db, sid, new Date()), '🗑 Deleted "' + sessTitle(e) + '"'); return closeSheet(); }
    let out;
    try { out = C.transact(S.db, 'session-move', () => C.editEntry(S.db, sid, { day: $('ss_day').value, time: $('ss_time').value }, new Date())); } catch (err) { console.error(err); return toast('Something went wrong, nothing was changed'); }
    if (!out.result.ok) { $('ss_err').textContent = C.EDIT_REASONS[out.result.reason] || out.result.reason; return; }
    save(); closeSheet(); toast('✏️ Session updated', { undo: () => doUndo(out.tx) });
  };
}
// 0.1.16 change 4: "Reach 300 pages to finish" (the real goal and unit), under a One-time task's Finished!
const finHint = n => 'Reach ' + (n.unit === 'min' ? (n.target < 60 ? n.target + ' min' : C.fmtMinutes(n.target)) : n.target + ' ' + n.unit) + ' to finish';
function singleAction(t) { return t.type === 'evergreen' || C.logOnly(t); } // 0.1.16 change 4: Daily, Recurring and Evergreen have one "Log" button
// The log form opens inside the task's card (old app style). Tapping the ✓ again closes it.
let inlineLog = null;
function closeInlineLog() {
  if (inlineLog) { inlineLog.remove(); inlineLog = null; S.inlineLogId = null; }
  else if ($('sheet').style.display === 'block') closeSheetReal();
}
function openInlineLog(t, body) {
  closeInlineLog();
  const host = S.tab === 'tasks' ? document.querySelector('#tasklist .sw[data-id="' + CSS.escape(t.id) + '"] .card')
    : S.tab === 'plan' ? document.querySelector('#planlist .prow[data-prow="' + CSS.escape(t.id) + '"]') : null; // PLAN-24: the log form opens in the row
  if (!host) { openSheet('<h3>✓ ' + esc(t.name) + '</h3>' + body); return $('sheet'); }
  const div = document.createElement('div'); div.className = 'inlog'; div.innerHTML = body;
  host.appendChild(div); inlineLog = div; S.inlineLogId = t.id;
  // 0.1.18 change 4 (Isabella): no field is focused when the form opens, so the phone keyboard doesn't pop up; she taps the box she wants
  return div;
}
function openLogSheet(t) {
  const isTime = t.log === 'time', isCount = t.log === 'count', single = singleAction(t);
  const oneGoal = t.type === 'one-time' && (isTime || isCount) && !!C.goalFor(t, S.viewDay); // 0.1.17 change 1: one button that turns into Finished! at the goal
  const chips = (isTime || isCount) ? C.recentValues(S.db, t).map(v => '<button class="opt" data-qf="' + v + '">' + esc(isTime ? C.fmtMinutes(v) : v + ' ' + t.unit) + '</button>').join('') : '';
  let f = '';
  if (chips) f += '<div class="opts qf">' + chips + '</div>';
  if (isCount) f += '<label>How many ' + esc(t.unit || 'units') + '? <span class="req">required</span></label><input id="l_n" type="number" inputmode="numeric" min="1">';
  if (isTime) f += '<label>Time spent (optional)</label><div class="inl"><input id="l_h" type="number" inputmode="numeric" min="0" placeholder="h"><input id="l_m" type="number" inputmode="numeric" min="0" placeholder="min"></div>';
  if (!C.hasPoints(t)) f += '<label>Points (optional)</label><input id="l_p" type="number" inputmode="numeric" min="0" placeholder="Leave blank for none">';
  else if (t.points.mode === 'rate') f += '<div class="hint" id="l_prev"></div>';
  f += '<label>Note (optional)</label><input id="l_note" maxlength="200" placeholder="e.g. finished chapter 3">'; // NOTE-1
  const btns = t.log === 'done' ? '<button class="sec" data-l="cancel">Cancel</button><button class="pri" data-l="done">Done</button>'
    : single ? '<button class="sec" data-l="cancel">Cancel</button><button class="pri" data-l="log">Log</button>' // Daily, Recurring, Evergreen
    : oneGoal ? '<button class="sec" data-l="cancel">Cancel</button><button class="pri" data-l="og">Log</button>' // One-time with a goal: Log below it, Finished! from it
      : '<button class="sec" data-l="work">Log</button><button class="pri" data-l="fin"><span class="nowrap">Finished! 🎉</span></button>'; // One-time: Log never finishes it
  const body = f + '<div class="hint">Will be recorded on: ' + esc(C.fmtDay(S.viewDay, today())) + '</div><div class="hint finhint" id="l_finh" role="status" hidden></div><div class="btns">' + btns + '</div>';
  const sh = openInlineLog(t, body);
  const closeSheet = closeInlineLog; // the handlers below close whichever form is open
  const vals = () => ({ minutes: isTime ? (+($('l_h') && $('l_h').value) || 0) * 60 + (+($('l_m') && $('l_m').value) || 0) : 0, count: isCount ? +$('l_n').value || 0 : 0, points: $('l_p') && $('l_p').value !== '' ? +$('l_p').value : null, note: $('l_note') ? $('l_note').value : '' });
  const refresh = () => {
    const v = vals();
    if ($('l_prev')) $('l_prev').textContent = '= ' + C.pointsFor(t, v) + ' points'; // LOG-7
    sh.querySelectorAll('[data-l="done"],[data-l="log"],[data-l="work"],[data-l="fin"],[data-l="fingoal"],[data-l="og"]').forEach(b => { b.disabled = isCount && !(v.count >= 1); }); // LOG-4
    const w = sh.querySelector('[data-l="work"]'); if (w && isTime && !(v.minutes > 0)) w.disabled = true; // a One-time "Log" needs a time
    const lg = sh.querySelector('[data-l="log"]'), dg = C.goalFor(t, S.viewDay); if (lg && isTime && C.logOnly(t) && dg && dg.period === 'day' && !(v.minutes > 0)) lg.disabled = true; // a day goal counts minutes
    const og = sh.querySelector('[data-l="og"]'), need = og ? C.finishNeeds(S.db, t, S.viewDay, isTime ? v.minutes : v.count) : null; // 0.1.17 change 1
    if (og) { og.textContent = need ? 'Log' : 'Finished! 🎉'; og.dataset.fin = need ? '' : '1'; if (isTime && !(v.minutes > 0)) og.disabled = true; } // live, as she types or taps a quick value
    const fh = sh.querySelector('#l_finh'); if (fh) { fh.textContent = need ? finHint(need) : ''; fh.hidden = !need; }
  };
  sh.oninput = refresh; refresh();
  sh.onclick = e => {
    const q = e.target.closest('[data-qf]');
    if (q) { // LOG-6
      const n = +q.dataset.qf;
      if (single) { const note = $('l_note') ? $('l_note').value : ''; closeSheet(); logIt(t, isTime ? { minutes: n, finish: true, logRule: true, note } : { count: n, finish: true, logRule: true, note }); return; }
      if (isTime) { $('l_h').value = Math.floor(n / 60) || ''; $('l_m').value = n % 60 || ''; } else $('l_n').value = n;
      refresh(); return;
    }
    const b = e.target.closest('[data-l]'); if (!b || b.disabled) return;
    if (b.dataset.l === 'cancel') { closeSheet(); return; }
    const v = vals(); closeSheet();
    const fin = b.dataset.l === 'og' ? !!b.dataset.fin : b.dataset.l !== 'work'; // 0.1.17 change 1: the one button finishes only at the goal
    logIt(t, Object.assign(v, { finish: fin, finishGoal: b.dataset.l === 'fin' || (b.dataset.l === 'og' && fin), logRule: b.dataset.l === 'log' })); // 0.1.16 change 4
  };
}

// ADD-9 points calculator, shared by the Add / Edit form and Quick Log (0.1.26 change 1). min: the minutes box's start value
function calcHtml(min, ann, imp) {
  const sel = cur => i => (i + 1 === (+cur || 3) ? ' selected' : ''), a = sel(ann), b = sel(imp);
  return '<div class="calc"><div class="inl"><input name="c_min" type="number" min="0" placeholder="minutes" value="' + esc(min) + '"> min</div>' +
    // MR-26: the old app's labels and order exactly ("3 – Moderate"), 3 selected by default
    '<label>Annoyance</label><select name="c_ann">' + ['Breeze', 'Mild', 'Moderate', 'Draining', 'Agonizing'].map((l, i) => '<option value="' + (i + 1) + '"' + a(i) + '>' + (i + 1) + ' – ' + l + '</option>').join('') + '</select>' +
    '<label>Importance</label><select name="c_imp">' + ['Nice-to-have', 'Helpful', 'Important', 'Urgent', 'Critical'].map((l, i) => '<option value="' + (i + 1) + '"' + b(i) + '>' + (i + 1) + ' – ' + l + '</option>').join('') + '</select>' +
    '<div class="inl"><span class="hint" data-sugg="1"></span><button type="button" class="opt" data-f="usecalc">Use it</button></div></div>';
}
function calcSugg(box) {
  const sugg = box.querySelector('[data-sugg]'); if (!sugg) return;
  const m = +box.querySelector('[name="c_min"]').value || 0, a = +box.querySelector('[name="c_ann"]').value, i = +box.querySelector('[name="c_imp"]').value;
  sugg.textContent = 'Suggested: ' + Math.round(m / 15 * a + i) + ' pts'; sugg.dataset.val = Math.round(m / 15 * a + i);
}

// ---------------------------------------------------------------- Quick Log (TASK-44..46)
function openQuickLog() {
  const st = { cat: lastCat(), what: 'none', calcOpen: false };
  const draw = () => {
    const keep = id => esc(($(id) || {}).value || '');
    const cv = n => { const el = document.querySelector('#sheet [name="' + n + '"]'); return el ? el.value : ''; }; // the calculator's own values survive a redraw
    const qMin = () => { const h = +(($('q_h') || {}).value || 0), m = +(($('q_m') || {}).value || 0); return st.what === 'time' && h * 60 + m > 0 ? String(h * 60 + m) : ''; };
    const calc = st.calcOpen ? (document.querySelector('#sheet [name="c_min"]') ? calcHtml(cv('c_min'), cv('c_ann'), cv('c_imp')) : calcHtml(qMin())) : '';
    openSheet('<h3>⚡ Quick Log</h3><label>What did you do?</label><input id="q_n" autocapitalize="sentences" value="' + keep('q_n') + '">' +
      '<label>Category</label>' + opts('cat', C.CATS.map(k => [k, C.CAT_LABEL[k]]), st.cat) +
      '<label>Log an amount (optional)</label>' + opts('what', [['none', 'No'], ['time', 'Time'], ['count', 'Count']], st.what) +
      (st.what === 'time' ? '<div class="inl"><input id="q_h" type="number" min="0" placeholder="h" value="' + keep('q_h') + '"><input id="q_m" type="number" min="0" placeholder="min" value="' + keep('q_m') + '"></div>' : '') +
      (st.what === 'count' ? '<div class="inl"><input id="q_c" type="number" min="1" placeholder="how many" value="' + keep('q_c') + '"><input id="q_u" placeholder="unit, e.g. pages" value="' + keep('q_u') + '"></div>' : '') +
      '<label>Points (optional)</label><input id="q_p" type="number" min="0" placeholder="Leave blank for none" value="' + keep('q_p') + '">' +
      '<button type="button" class="link" data-f="calc">💡 ' + (st.calcOpen ? 'Hide calculator' : 'Suggest points') + '</button>' + calc +
      '<label>Note (optional)</label><input id="q_note" maxlength="200" value="' + keep('q_note') + '">' +
      '<div class="hint">Will be recorded on: ' + esc(C.fmtDay(S.viewDay, today())) + '</div>' +
      '<div class="btns"><button class="sec" data-q="cancel">Cancel</button><button class="pri" data-q="go">Log it!</button></div>');
    const sh = $('sheet');
    const valid = () => { $('sheet').querySelector('[data-q="go"]').disabled = !$('q_n').value.trim(); };
    sh.oninput = () => { valid(); calcSugg(sh); }; valid(); calcSugg(sh);
    sh.onclick = e => {
      const cf = e.target.closest('[data-f]'); // 0.1.26 change 1: the Add form's calculator; "Use it" fills Points and closes it
      if (cf && cf.dataset.f === 'calc') { st.calcOpen = !st.calcOpen; draw(); return; }
      if (cf && cf.dataset.f === 'usecalc') { const v = +sh.querySelector('[data-sugg]').dataset.val || 0; st.calcOpen = false; draw(); $('q_p').value = v; return; }
      const o = e.target.closest('.opt');
      if (o) { st[o.parentNode.dataset.key] = o.dataset.v; draw(); return; }
      const b = e.target.closest('[data-q]'); if (!b || b.disabled) return;
      if (b.dataset.q === 'cancel') return closeSheet();
      const f = { name: $('q_n').value.trim(), category: st.cat, points: +($('q_p').value || 0), note: $('q_note').value };
      if (st.what === 'time') f.minutes = (+$('q_h').value || 0) * 60 + (+$('q_m').value || 0);
      if (st.what === 'count') { f.count = +$('q_c').value || 0; f.unit = $('q_u').value.trim(); }
      closeSheet();
      act('quicklog', () => C.quickLog(S.db, f, S.viewDay, new Date()), 'Logged');
      celebrate();
    };
  };
  draw();
}
function opts(key, list, cur) {
  return '<div class="opts" data-key="' + key + '">' + list.map(([v, l]) => '<button type="button" class="opt' + (v === cur ? ' on' : '') + '" data-v="' + esc(v) + '">' + esc(l) + '</button>').join('') + '</div>';
}

// ---------------------------------------------------------------- Add / Edit form (ADD-1..15, DET-20)
const WDS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PERIODS = [['day', 'per day'], ['week', 'per week'], ['month', 'per month'], ['year', 'per year'], ['hour', 'per hour'], ['total', 'total']];
function formState(t) {
  const g = t ? C.currentGoal(t) : null;
  const extra = t ? { repeat: t.repeat || 'interval', weekdays: (t.weekdays || []).slice(), dueDate: t.dueDate || '', steps: (t.steps || []).map(s => ({ id: s.id, text: s.text })), away: t.awayMode || 'keep', tab: 'basics',
    auto: typeof t.autoToday === 'boolean' ? (t.autoToday ? 'on' : 'off') : '' } // H: '' follows the type's own rule
    : { repeat: 'interval', weekdays: [], dueDate: '', steps: [], away: 'keep', tab: 'basics', auto: '' };
  return Object.assign(extra, formState0(t, g));
}
function formState0(t, g) {
  return t ? {
    name: t.name, cat: t.category, type: t.type, every: t.cadenceDays || 3, sleep: t.sleepUntil, group: t.group || '', newGroup: '', log: t.log, unit: t.unit,
    ptsMode: ptsModeFor(t.log, t.points.mode), fixed: t.points.fixed || '', amount: t.points.amount || '', per: t.points.per || '', goalOn: !!g, goalT: g ? g.target : '', goalP: g ? g.period : 'day',
    // 0.1.12 change 4: a saved reminder keeps its frequency ('recurring-due' reads as "On due days", the same rule); a task
    // without one starts with its type's default, which follows a type change until she picks a frequency herself
    rem: t.reminder ? Object.assign(C.clone(t.reminder), { freq: C.remFreq(t, t.reminder) }) : { on: false, time: '21:00', freq: C.remDefaultFreq(t.type), days: [1, 2, 3, 4, 5], weekday: 1, dayOfMonth: 1, date: '' },
    remAuto: !t.reminder, showRem: !!(t.reminder && t.reminder.on), calcOpen: false
  } : {
    name: '', cat: lastCat(), type: 'one-time', every: 3, sleep: '', group: '', newGroup: '', log: 'done', unit: '', ptsMode: 'fixed', fixed: '', amount: '', per: '',
    goalOn: false, goalT: '', goalP: 'day', rem: { on: false, time: '21:00', freq: C.remDefaultFreq('one-time'), days: [1, 2, 3, 4, 5], weekday: 1, dayOfMonth: 1, date: '' }, remAuto: true, showRem: false, calcOpen: false
  };
}
function readForm(st, box) {
  const v = n => { const el = box.querySelector('[name="' + n + '"]'); return el ? el.value : undefined; };
  ['name', 'every', 'sleep', 'dueDate', 'away', 'newGroup', 'unit', 'fixed', 'amount', 'per', 'goalT', 'goalP'].forEach(k => { const x = v(k); if (x !== undefined) st[k] = x; });
  st.steps.forEach((s, i) => { const x = v('step_' + i); if (x !== undefined) s.text = x; });
  const g = v('group'); if (g !== undefined) st.group = g;
  if (v('goalH') !== undefined) { const gh = v('goalH'), gmn = v('goalM'); st.goalT = gh === '' && gmn === '' ? '' : (+gh || 0) * 60 + (+gmn || 0); }
  if (v('r_time_h') !== undefined) {
    let h = +v('r_time_h') % 12; if (v('r_time_ap') === 'PM') h += 12;
    st.rem.time = String(h).padStart(2, '0') + ':' + v('r_time_m');
    if (v('r_freq') !== undefined) { if (v('r_freq') !== st.rem.freq) st.remAuto = false; st.rem.freq = v('r_freq'); } // 0.1.12 change 4: her own pick stays
    if (v('r_weekday') !== undefined) st.rem.weekday = +v('r_weekday');
    if (v('r_dom') !== undefined) st.rem.dayOfMonth = v('r_dom') === 'last' ? 'last' : +v('r_dom');
    if (v('r_date') !== undefined) st.rem.date = v('r_date');
  }
}
function formProblems(st) {
  const p = [];
  if (!String(st.name).trim()) p.push('Name is missing');
  if (st.log === 'count' && !String(st.unit).trim()) p.push('Count unit is missing');
  if (st.ptsMode === 'rate' && (String(st.amount).trim() !== '') !== (String(st.per).trim() !== '')) p.push('Fill in both numbers of the points rate, or leave both empty for no points'); // PTF-1: both empty = no points
  if (st.ptsMode === 'rate' && String(st.per).trim() !== '' && !(+st.per > 0)) p.push('The rate needs a number above 0 after \u0022per\u0022');
  if (st.type === 'recurring' && st.repeat !== 'weekdays' && !(+st.every >= 1)) p.push('Every how many days?');
  if (st.type === 'recurring' && st.repeat === 'weekdays' && !st.weekdays.length) p.push('Pick at least one weekday');
  return p;
}
function formHtml(st, mode) {
  const unit = st.log === 'time' ? 'minutes' : st.log === 'count' ? (st.unit || 'units') : '';
  const groups = C.groupsList(S.db);
  if (st.group && st.group !== '__new' && groups.indexOf(st.group) < 0) groups.push(st.group);
  let h = '<label>Name</label><input name="name" autocapitalize="words" placeholder="e.g. Water plants" value="' + esc(st.name) + '">';
  h += '<label>Category</label>' + opts('cat', C.CATS.map(k => [k, C.CAT_LABEL[k]]), st.cat);
  h += '<label>Type</label>' + opts('type', C.TYPES.map(k => [k, C.TYPE_LABEL[k]]), st.type);
  if (st.type === 'recurring') {
    h += '<label>Repeats</label>' + opts('repeat', [['interval', 'Every N days'], ['weekdays', 'On these weekdays']], st.repeat);
    if (st.repeat === 'weekdays') h += '<div class="opts wd">' + [1, 2, 3, 4, 5, 6, 0].map(d => '<button type="button" class="opt' + (st.weekdays.indexOf(d) >= 0 ? ' on' : '') + '" data-rwd="' + d + '">' + WDS[d] + '</button>').join('') + '</div>'; // WKD-1
    else h += '<div class="inl">Every <input name="every" type="number" min="1" value="' + esc(st.every) + '" class="short"> days</div>';
  }
  // ---- Advanced tab (ADV-3): group, due date, goal, sleep until, away behaviour, reminder, checklist
  // 0.1.12 change 5 (Isabella): Goal, Group, Due date, Sleep until, Reminder, Checklist; then While I'm away and
  // "Add to What's on today automatically" in their old relative order
  let a = '';
  const periods = st.type === 'one-time' ? [['total', 'total']] : PERIODS;
  if (st.type === 'one-time' && st.goalP !== 'total') st.goalP = 'total';
  const gm = +st.goalT || 0;
  a += '<label>Goal (optional)</label><div class="inl">' + (st.log === 'time'
    ? '<input name="goalH" type="number" min="0" placeholder="h" value="' + (gm ? Math.floor(gm / 60) || '' : '') + '"><span>h</span><input name="goalM" type="number" min="0" max="59" placeholder="min" value="' + (gm ? gm % 60 || '' : '') + '"><span>min</span>'
    : '<input name="goalT" type="number" min="0" placeholder="' + (st.log === 'count' ? st.unit || 'amount' : 'times') + '" value="' + esc(st.goalT) + '">') + (periods.length === 1 ? '<span>in total</span>' : '') + '</div>' +
    (periods.length > 1 ? opts('goalP', periods, st.goalP) : '');
  // A4 (tester): Group, the goal period and "While I'm away" are chips, like Category, Type, Log and Points above
  a += '<label>Group (optional)</label>' + opts('group', [['', 'No group']].concat(groups.map(g => [g, g]), [['__new', '＋ New group']]), st.group || '');
  if (st.group === '__new') a += '<input name="newGroup" placeholder="New group name" value="' + esc(st.newGroup) + '">';
  if (st.type === 'one-time') a += '<label>Due date (optional)</label><input name="dueDate" type="date" data-opt="1" data-cal="Due date" value="' + esc(st.dueDate) + '">'; // DUE-1; Change 10: any day, past ones too; 0.1.11 change 14: Sleep until follows it (bindForm)
  const scap = st.type === 'one-time' && st.dueDate ? C.addDays(st.dueDate, -1) : ''; // 0.1.11 change 14: the due date wins over Sleep until
  if (scap && st.sleep && st.sleep > scap) st.sleep = scap > today() ? scap : '';
  if (st.type === 'one-time') a += '<label>Sleep until (optional)</label><input name="sleep" type="date" data-opt="1" data-cal="Sleep until" min="' + C.addDays(today(), 1) + '"' + (scap ? ' max="' + scap + '"' : '') + ' value="' + esc(st.sleep) + '">'; // Change 10: a later day only
  a += reminderHtml(st);
  // MR-43: in task detail the live checklist (tick, rename, ✕, ⋮⋮, + Add step) sits in Advanced; it is the detail's only checklist
  const dt = mode === 'edit' && st.taskId ? S.db.tasks[st.taskId] : null;
  if (dt) { const ss = C.stepsState(S.db, dt, S.viewDay); a += '<h4>Steps' + (ss.length ? ' · ' + ss.filter(x => x.done).length + '/' + ss.length : '') + '</h4>' + checklistHtml(dt, 'detail'); }
  if (mode !== 'edit') a += '<label>Checklist (optional)</label><div class="steps-ed">' + st.steps.map((s, i) => '<div class="steprow" data-si="' + i + '"><span class="shandle" aria-label="Drag to reorder">⋮⋮</span><input name="step_' + i + '" value="' + esc(s.text) + '" placeholder="Step"><button type="button" class="opt" data-sdel="' + i + '" aria-label="Remove step">✕</button></div>').join('') +
    '</div><button type="button" class="link" data-f="addstep">+ Add step</button>'; // CHK-1
  if (st.type === 'recurring') a += '<label>While I\'m away</label>' + opts('away', [['keep', 'Keeps its schedule'], ['pause', 'Pauses while I\'m away']], st.away === 'pause' ? 'pause' : 'keep'); // AWAY-3
  a += '<label>Add to What\'s on today automatically</label>' + // H (Dec 2): defaults to the type's own rule; 0.1.21 change 1: one-time too (No)
    opts('auto', [['on', st.type === 'recurring' ? 'Yes, when due' : 'Yes, every day'], ['off', 'No, I add it myself']], st.auto || (C.autoTodayDefault(st.type) ? 'on' : 'off'));
  h += '<label>What do you log?</label>' + opts('log', [['done', 'Just done'], ['time', 'Time'], ['count', 'Count']], st.log);
  if (st.log === 'count') h += '<label>Count unit</label><input name="unit" placeholder="e.g. pages" value="' + esc(st.unit) + '">';
  st.ptsMode = ptsModeFor(st.log, st.ptsMode);
  h += '<label>Points (optional)</label>' + (st.log === 'done' ? '' : opts('ptsMode', [['fixed', 'Fixed'], ['rate', 'Per ' + (st.log === 'time' ? 'time' : 'count')]], st.ptsMode)); // PTF-1: there is no "None" option; empty boxes mean no points
  // A1 (tester, PTF-1: an empty box means no points, there is no default): no grey sample numbers that look filled in
  if (st.ptsMode === 'fixed') h += '<div class="inl"><input name="fixed" type="number" min="0" inputmode="numeric" aria-label="Points" value="' + esc(st.fixed) + '"> pts</div>';
  if (st.ptsMode === 'rate') h += '<div class="inl"><input name="amount" type="number" min="0" inputmode="numeric" aria-label="Points" value="' + esc(st.amount) + '"> pts per <input name="per" type="number" min="1" inputmode="numeric" aria-label="' + (st.log === 'time' ? 'Minutes' : 'Count') + '" value="' + esc(st.per) + '"> ' + esc(unit) + '</div>';
  {
    h += '<div class="hint" data-prev="1">' + esc(pointsPreview(st)) + '</div>';
    h += '<button type="button" class="link" data-f="calc">💡 ' + (st.calcOpen ? 'Hide calculator' : 'Suggest points') + '</button>';
    if (st.calcOpen) h += calcHtml('30');
  }
  // ADV-1: every pane is always in the page and a tab switch only shows/hides them, so nothing typed is lost.
  // MR-43: task detail adds a third tab, Recent, with the latest entries (tap one to edit or delete it).
  const tab = st.tab === 'adv' || (st.tab === 'recent' && dt) ? st.tab : 'basics';
  const probs = shownProblems(st, mode);
  return '<div class="ftabs" role="tablist"><button type="button" role="tab" data-ftab="basics" class="' + (tab === 'basics' ? 'on' : '') + '">Basics</button>' +
    '<button type="button" role="tab" data-ftab="adv" class="' + (tab === 'adv' ? 'on' : '') + '">Advanced</button>' /* MR-50: no dot on Advanced (ADV-4 removed, Isabella) */ +
    (dt ? '<button type="button" role="tab" data-ftab="recent" class="' + (tab === 'recent' ? 'on' : '') + '">Recent</button>' : '') + '</div>' +
    '<div data-pane="basics"' + (tab === 'basics' ? '' : ' hidden') + '>' + h + '</div><div data-pane="adv"' + (tab === 'adv' ? '' : ' hidden') + '>' + a + '</div>' +
    (dt ? '<div data-pane="recent"' + (tab === 'recent' ? '' : ' hidden') + '>' + recentHtml(dt) + '</div>' : '') +
    '<div class="problems">' + (probs.length ? esc(probs[0]) : '') + '</div>';
}
function recentHtml(t) { // MR-43: each line is a button that opens the shared entry-edit popup (HIST-19)
  const td = today(), recent = C.recentEntries(S.db, t.id, S.viewDay, 5);
  if (!recent.length) return '<div class="empty small">No entries yet.</div>';
  return recent.map(e => {
    const what = [e.minutes ? C.fmtMinutes(e.minutes) : '', e.count ? e.count + ' ' + (e.unit || '') : '', e.done ? '✓ done' : 'worked on it', e.points ? '+' + e.points + ' pts' : ''].filter(Boolean).join(' · ');
    const at = new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return '<button type="button" class="rrow" data-entry="' + esc(e.id) + '"><div><b>' + esc(C.fmtDay(e.day, td)) + ' · ' + esc(at) + '</b><span>' + esc(what) + '</span>' +
      (e.note ? '<span class="note">📝 ' + esc(e.note) + '</span>' : '') + '</div><span class="rgo" aria-hidden="true">✏️</span></button>';
  }).join('');
}
/** 0.1.11 change 4: switching "What do you log?" within one edit. Each log type keeps its own points mode, and the boxes keep their
 *  numbers. Going to "Just done" with an empty points box carries over the number she had for the old type (a rate's points,
 *  "5" of "5 pts per 30 min"), so it can be edited; a number already in the box is never replaced. */
function logSwitch(st, was) {
  st.modeBy = st.modeBy || {};
  if (was) st.modeBy[was] = st.ptsMode;
  if (st.log === 'done') {
    if ((st.fixed === '' || st.fixed == null) && st.modeBy[was] === 'rate' && +st.amount > 0) st.fixed = String(+st.amount);
    st.ptsMode = 'fixed';
  } else st.ptsMode = st.modeBy[st.log] || 'rate'; // PTF-1: time and count default to Per time / Per count
}
// PTF-1: "Just done" tasks only have Fixed; time and count tasks default to Per time / Per count
function ptsModeFor(log, mode) { return log === 'done' ? 'fixed' : mode === 'fixed' ? 'fixed' : 'rate'; }
function pointsPreview(st) { // ADD-10; empty boxes mean no points (PTF-1)
  if (st.ptsMode === 'fixed') return +st.fixed > 0 ? 'So each time = ' + (+st.fixed) + ' pts' : 'No points';
  if (!(+st.amount > 0) && !(+st.per > 0)) return 'No points';
  if (!(+st.per > 0)) return '';
  const r = +st.amount / +st.per;
  return st.log === 'time' ? 'So 1 hour = ' + Math.floor(r * 60) + ' pts' : 'So 20 ' + (st.unit || 'units') + ' = ' + Math.floor(r * 20) + ' pts';
}
/** 0.1.12 change 2: reminder minutes in 5-minute steps (was 15). A saved minute off that grid (old data, e.g. :07) stays a
 *  choice, selected, so opening and saving never moves her time. */
function minuteOpts(cur) {
  const list = []; for (let m = 0; m < 60; m += 5) list.push(String(m).padStart(2, '0'));
  if (cur && /^\d\d$/.test(cur) && list.indexOf(cur) < 0) { list.push(cur); list.sort(); }
  return list.map(x => '<option' + (x === cur ? ' selected' : '') + '>' + x + '</option>').join('');
}
function reminderHtml(st) { // ADD-12: stored now, sent in the reminders slice
  const r = st.rem, [hh, mm] = (r.time || '21:00').split(':'), h24 = +hh, h12 = h24 % 12 || 12;
  let h = '<label class="chk"><input type="checkbox" data-f="remon"' + (r.on ? ' checked' : '') + '> 🔔 Reminder (optional)</label>';
  if (!r.on) return h;
  // 0.1.12 change 4: "On due days" is offered for a recurring task and a one-time task with a due date; a saved one that no
  // longer applies (due date cleared) stays selected, marked, so nothing changes without her
  const dueOk = st.type === 'recurring' || (st.type === 'one-time' && !!st.dueDate);
  if (r.freq === 'once' && !r.date) r.date = st.dueDate && st.dueDate >= today() ? st.dueDate : today(); // a one-time reminder starts on the due date (or today)
  h += '<div class="rem">' + (st.type === 'recurring' && r.freq === 'due-days' ? '<div class="hint">Remind me when this becomes due again, at:</div>' : '') +
    '<div class="inl"><select name="r_time_h">' + [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(x => '<option' + (x === h12 ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>' +
    '<select name="r_time_m">' + minuteOpts(mm) + '</select>' +
    '<select name="r_time_ap"><option' + (h24 < 12 ? ' selected' : '') + '>AM</option><option' + (h24 >= 12 ? ' selected' : '') + '>PM</option></select></div>';
  {
    const fo = [['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['once', 'One-time']];
    if (dueOk || r.freq === 'due-days') fo.unshift(['due-days', dueOk ? 'On due days' : 'On due days (needs a due date)']);
    h += '<select name="r_freq" data-rerender="1" aria-label="How often">' + fo.map(([v, l]) => '<option value="' + v + '"' + (r.freq === v ? ' selected' : '') + (v === 'due-days' && !dueOk ? ' disabled' : '') + '>' + l + '</option>').join('') + '</select>';
    if (r.freq === 'daily') h += '<div class="opts wd">' + ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((l, i) => '<button type="button" class="opt' + (r.days.indexOf(i) >= 0 ? ' on' : '') + '" data-wd="' + i + '">' + l + '</button>').join('') + '</div>';
    if (r.freq === 'weekly') h += '<select name="r_weekday">' + ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((l, i) => '<option value="' + i + '"' + (r.weekday === i ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>';
    if (r.freq === 'monthly') { const o = [['1', 'First day']]; for (let d = 2; d <= 31; d++) o.push([String(d), 'Day ' + d]); o.push(['last', 'Last day']); h += '<select name="r_dom">' + o.map(([v, l]) => '<option value="' + v + '"' + (String(r.dayOfMonth) === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>'; }
    if (r.freq === 'once') h += '<input name="r_date" type="date" data-cal="Reminder date" min="' + today() + '" value="' + esc(r.date) + '">'; // Change 10 ext: today or later
  }
  return h + '</div>';
}
// A2 (tester): a new task's empty name is not a problem to show until Add has been tapped; other problems show as she types
const shownProblems = (st, mode) => formProblems(st).filter(p => mode !== 'add' || st.tried || p !== 'Name is missing');
function bindForm(box, st, mode, onChange) {
  // redraw(false) after a handler has just changed st itself: re-reading the old inputs first would overwrite that change
  const redraw = read => { if (read !== false) readForm(st, box); box.innerHTML = formHtml(st, mode); after(); };
  const after = () => {
    const probs = shownProblems(st, mode);
    if (onChange) onChange(probs);
    const sugg = box.querySelector('[data-sugg]');
    if (sugg) calcSugg(box); // ADD-9
  };
  box.oninput = e => {
    if (e.target.name === 'dueDate') { // 0.1.11 change 14: Sleep until can't go past the day before the due date
      const sl = box.querySelector('[name="sleep"]'), v = e.target.value, cap = v ? C.addDays(v, -1) : '';
      if (sl) { if (cap) sl.max = cap; else sl.removeAttribute('max'); if (cap && sl.value > cap) sl.value = cap > today() ? cap : ''; dayFieldSync(sl); }
      if (box.querySelector('[name="r_freq"]')) { readForm(st, box); redraw(false); return; } // 0.1.12 change 4: "On due days" follows the due date
    }
    readForm(st, box);
    const prev = box.querySelector('[data-prev]'); if (prev) prev.textContent = pointsPreview(st);
    const pr = box.querySelector('.problems'); const probs = shownProblems(st, mode); if (pr) pr.textContent = probs[0] || '';
    after();
    if (e.target.dataset.rerender) redraw();
  };
  box.onchange = e => { if (e.target.dataset.rerender) redraw(); else if (e.target.dataset.f === 'remon') { readForm(st, box); st.rem.on = e.target.checked; redraw(false); } };
  box.onclick = e => {
    const ft = e.target.closest('[data-ftab]');
    if (ft) {
      readForm(st, box); st.tab = ft.dataset.ftab;
      box.querySelectorAll('[data-ftab]').forEach(b => b.classList.toggle('on', b.dataset.ftab === st.tab));
      box.querySelectorAll('[data-pane]').forEach(pn => { pn.hidden = pn.dataset.pane !== st.tab; });
      return;
    }
    const o = e.target.closest('.opts[data-key] .opt');
    if (o) {
      readForm(st, box);
      const k = o.parentNode.dataset.key, was = st[k]; st[k] = o.dataset.v;
      if (k === 'log' && was !== st.log) logSwitch(st, was); // PTF-1 defaults; 0.1.11 change 4: points carry over
      if (k === 'type' && st.remAuto) st.rem.freq = C.remDefaultFreq(st.type); // 0.1.12 change 4: no reminder saved yet, so its default follows the type
      if (k === 'type') st.goalP = st.type === 'one-time' ? 'total' : st.goalP === 'total' ? 'day' : st.goalP; // B1: leaving One-time goes back to "per day"
      redraw(false); return;
    }
    const rw = e.target.closest('[data-rwd]');
    if (rw) { readForm(st, box); const d = +rw.dataset.rwd, i = st.weekdays.indexOf(d); if (i < 0) st.weekdays.push(d); else st.weekdays.splice(i, 1); redraw(false); return; }
    const sd = e.target.closest('[data-sdel]');
    if (sd) { readForm(st, box); st.steps.splice(+sd.dataset.sdel, 1); redraw(false); return; }
    const w = e.target.closest('[data-wd]');
    if (w) { readForm(st, box); const d = +w.dataset.wd, i = st.rem.days.indexOf(d); if (i < 0) st.rem.days.push(d); else st.rem.days.splice(i, 1); redraw(false); return; }
    const f = e.target.closest('[data-f]');
    if (f && f.dataset.f === 'calc') { readForm(st, box); st.calcOpen = !st.calcOpen; redraw(false); }
    if (f && f.dataset.f === 'addstep') { readForm(st, box); st.steps.push({ text: '' }); redraw(false); const ins = box.querySelectorAll('.steprow input'); if (ins.length) ins[ins.length - 1].focus(); }
    if (f && f.dataset.f === 'usecalc') { readForm(st, box); const v = +box.querySelector('[data-sugg]').dataset.val || 0; if (st.ptsMode === 'rate') { st.amount = v; st.per = st.log === 'time' ? (+box.querySelector('[name="c_min"]').value || 15) : (st.per || 10); } else { st.ptsMode = 'fixed'; st.fixed = v; } st.calcOpen = false; redraw(false); }
  };
  // drag a step by ⋮⋮ to reorder it (CHK-1)
  box.onpointerdown = e => {
    const hnd = e.target.closest('.steprow .shandle'); if (!hnd) return; // the Add form's step editor; task detail's live checklist has its own ⋮⋮ drag
    e.preventDefault(); e.stopPropagation();
    readForm(st, box);
    const from = +hnd.closest('.steprow').dataset.si;
    const move = ev => { box.querySelectorAll('.steprow').forEach(r => { const b = r.getBoundingClientRect(); r.classList.toggle('drop-before', ev.clientY >= b.top && ev.clientY < b.top + b.height / 2); r.classList.toggle('drop-after', ev.clientY >= b.top + b.height / 2 && ev.clientY < b.bottom); }); };
    const up = ev => {
      document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up);
      const rows = [...box.querySelectorAll('.steprow')];
      let to = rows.findIndex(r => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
      if (to < 0) to = rows.length;
      if (to > from) to--;
      if (to !== from) { const [s] = st.steps.splice(from, 1); st.steps.splice(to, 0, s); }
      redraw(false);
    };
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
  };
  box.innerHTML = formHtml(st, mode); after();
  return { redraw, read: () => readForm(st, box) };
}
function fieldsFrom(st) {
  const group = st.group === '__new' ? String(st.newGroup).trim() : st.group;
  const goal = +st.goalT > 0 ? { target: +st.goalT, period: st.type === 'one-time' ? 'total' : st.goalP } : null;
  const points = st.ptsMode === 'fixed' && +st.fixed > 0 ? { mode: 'fixed', fixed: +st.fixed, amount: 0, per: 0 } : st.ptsMode === 'rate' && +st.amount > 0 && +st.per > 0 ? { mode: 'rate', fixed: 0, amount: +st.amount, per: +st.per } : { mode: 'none', fixed: 0, amount: 0, per: 0 };
  return {
    repeat: st.type === 'recurring' ? st.repeat : 'interval', weekdays: st.type === 'recurring' && st.repeat === 'weekdays' ? st.weekdays.slice() : [],
    dueDate: st.type === 'one-time' ? st.dueDate || '' : '', steps: st.steps.filter(s => String(s.text).trim()),
    name: String(st.name).trim(), category: st.cat, type: st.type, cadenceDays: st.type === 'recurring' && st.repeat !== 'weekdays' ? Math.max(1, Math.round(+st.every) || 1) : 0,
    sleepUntil: st.type === 'one-time' || st.type === 'recurring' ? st.sleep || '' : '', /* 0.1.11 change 8: saving a recurring task keeps its sleep */ awayMode: st.type === 'recurring' && st.away === 'pause' ? 'pause' : 'keep', group,
    autoToday: !st.auto ? null : st.auto === 'on', /* H: core keeps it only when it differs from the type's rule */
    log: st.log, unit: st.log === 'count' ? String(st.unit).trim() : '', points, goal,
    reminder: st.rem.on ? Object.assign({}, st.rem) /* 0.1.12 change 4: the frequency she sees (recurring tasks get the picker too) */ : (st.rem.on === false && st.hadRem ? Object.assign({}, st.rem, { on: false }) : null)
  };
}
/** 0.1.12 change 3: "Add tasks from a list": paste one task per line ("Water plants, home, 3"), a live preview, then one Add with
 *  one Undo. The default category starts at Home every time (not the device's last-used category, which it never changes). */
function openBulkAdd() {
  let cat = 'home';
  openSheet('<h3>Add tasks from a list</h3><p class="hint">One task per line: name, then a category and points if you like, e.g. "Water plants, home, 3". They\'re added as one-time tasks.</p>' +
    '<label for="bk_text">Tasks</label><textarea id="bk_text" class="tfield bktext" rows="6" placeholder="Water plants, home, 3&#10;Email the landlord&#10;Read 20 pages, growth" autocapitalize="sentences"></textarea>' +
    '<label>Default category</label><div id="bk_cat"></div><div id="bk_prev" class="bkprev" aria-live="polite"></div>' +
    '<div class="btns"><button class="sec" data-bk="cancel">Cancel</button><button class="pri" data-bk="add" disabled>Add tasks</button></div>');
  const draw = () => {
    $('bk_cat').innerHTML = opts('bkcat', C.CATS.map(k => [k, C.CAT_LABEL[k]]), cat);
    const items = C.parseTaskList(S.db, $('bk_text').value, cat), ok = items.filter(it => !it.problem);
    $('bk_prev').innerHTML = items.length ? '<ul>' + items.map(it => '<li class="' + (it.problem ? 'bad' : '') + '">' + (it.problem
      ? '<b>' + esc(it.text) + '</b><span class="bkwhy">Line ' + it.line + ': ' + esc(it.problem) + '. Not added.</span>'
      : '<b>' + esc(it.name) + '</b><span class="bkmeta"><span class="chip tint-' + it.category + '">' + esc(C.CAT_LABEL[it.category]) + '</span>' + (it.points ? '<span>' + plural(it.points, 'point') + '</span>' : '<span>no points</span>') + (it.dup ? '<span class="bkdup">already have one</span>' : '') + '</span>') + '</li>').join('') + '</ul>' : '';
    const b = $('sheet').querySelector('[data-bk="add"]'); b.disabled = !ok.length; b.textContent = ok.length ? 'Add ' + plural(ok.length, 'task') : 'Add tasks';
    return ok;
  };
  draw();
  $('bk_text').oninput = draw;
  $('sheet').onclick = e => {
    const o = e.target.closest('.opts[data-key="bkcat"] .opt'); if (o) { cat = o.dataset.v; draw(); return; }
    const b = e.target.closest('[data-bk]'); if (!b || b.disabled) return;
    if (b.dataset.bk === 'cancel') return closeSheet();
    const items = C.parseTaskList(S.db, $('bk_text').value, cat), n = items.filter(it => !it.problem).length; closeSheet();
    act('bulk-add', () => C.addTasksFromList(S.db, items, new Date()), 'Added ' + plural(n, 'task'));
  };
}
function openAdd(cat) {
  const st = formState(null); if (cat) st.cat = cat;
  openSheet('<h3>New task</h3><button type="button" class="link bklink" id="f_bulk">📋 Add several from a list</button><div id="f_box"></div><div class="btns"><button class="sec" data-a="cancel">Cancel</button><button class="pri" data-a="add">Add</button></div>');
  $('f_bulk').onclick = () => { closeSheet(); openBulkAdd(); }; // 0.1.12 change 3
  const box = $('f_box');
  const ctl = bindForm(box, st, 'add', probs => { $('sheet').querySelector('[data-a="add"]').disabled = probs.length > 0; });
  $('sheet').querySelector('.btns').onclick = e => {
    const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
    if (b.dataset.a === 'cancel') return closeSheet(); // ADD-15
    ctl.read();
    if (formProblems(st).length) { // A2: now the missing name shows, on Basics where the name box is
      st.tried = true; if (!String(st.name).trim()) st.tab = 'basics';
      ctl.redraw(false); const nm = box.querySelector('[name="name"]'); if (nm && !String(st.name).trim()) nm.focus(); return;
    }
    const f = fieldsFrom(st); closeSheet();
    if (C.CATS.indexOf(f.category) >= 0) { S.device.lastCategory = f.category; saveDevice(); } // M1 (N2): this device's last category
    act('add', () => C.addTask(S.db, f, new Date()), 'Added "' + f.name + '"'); // ADD-14, ADD-X1: the form just closes; no "Add another"
  };
}

// ---------------------------------------------------------------- Task detail (DET-1..24)
function refreshDetail() { if (S.detail && S.db.tasks[S.detail.id] && C.live(S.db.tasks[S.detail.id])) drawDetail(); }
/** 0.1.11 change 8: "Sleep until…" for a due recurring task: +1 day, +3 days, +1 week or a picked later day. It leaves What's on
 *  today and the plans until then, and is due again that day; when she does it, the next due counts from then. */
function openSnooze(t, day, back) {
  const opt = (n, l) => '<button type="button" class="sec wide" data-sn="' + C.addDays(day, n) + '">' + l + ' <small>(' + esc(C.fmtMonthDay(C.addDays(day, n))) + ')</small></button>';
  openSheet('<h3>💤 Sleep until…</h3><p class="hint">' + esc(t.name) + ' leaves today\'s list and your plans, and is due again on the day you choose.</p>' +
    '<div class="snbtns">' + opt(1, '+1 day') + opt(3, '+3 days') + opt(7, '+1 week') +
    '<button type="button" class="sec wide" data-snpick>📅 Pick a date</button><input type="date" id="sn_date" class="vh" tabindex="-1" aria-hidden="true" min="' + C.addDays(day, 1) + '"></div>' +
    '<div class="btns"><button type="button" class="sec" data-sncancel>Cancel</button></div>', back || null);
  const go = until => { closeSheet(); act('sleep-until', () => C.sleepTask(S.db, t.id, day, until, new Date()), '💤 Sleeping until ' + C.fmtMonthDay(until)); };
  $('sn_date').onchange = e => { if (e.target.value > day) go(e.target.value); };
  $('sheet').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.sn) return go(b.dataset.sn);
    if ('snpick' in b.dataset) return openDatePick($('sn_date'), 'Sleep until');
    if ('sncancel' in b.dataset) closeSheet();
  };
}
function openDetail(id) {
  S.detail = { id, month: S.viewDay.slice(0, 8) + '01', form: null };
  drawDetail();
}
function drawDetail() {
  const D = S.detail, t = S.db.tasks[D.id], vd = S.viewDay, td = today(), s = C.taskState(S.db, t, vd);
  const g = C.currentGoal(t), simple = t.type === 'one-time' && t.log === 'done' && !g;
  let h = '<div class="dhead"><span class="dot big cat-' + t.category + '"></span><h3>' + esc(t.name) + '</h3></div>';
  if (s.resting || s.sleeping) h += '<button class="pri wide" data-d="early">📅 Due early</button>'; // DET-2
  if (t.type === 'recurring' && t.dueEarlyDay === vd && C.taskState(S.db, Object.assign({}, t, { dueEarlyDay: '' }), vd).resting) h += '<button class="sec wide" data-d="sleep">😴 Back to sleep (undo due early)</button>'; // DET-3
  const cs = C.contributions(S.db, t.id, vd);
  if (simple) { // DET-18
    h += '<div class="kv">Added ' + esc(C.fmtDay(String(t.createdAt).slice(0, 10), td)) + '</div><div class="kv">Last: ' + esc(C.lastLabel(C.lastInfo(S.db, t, vd), td)) + '</div>';
  } else {
    // the old app's .sbox: big number (.sn) over a small label (.sl); a unit ("pages", "times") is smaller and may wrap under the number
    const st = C.stats(S.db, t, vd), box = (v, l) => {
      const s = C.fmtValue(t, v), i = t.log === 'time' ? -1 : s.indexOf(' ');
      const val = i > 0 ? '<span class="num">' + esc(s.slice(0, i)) + '</span> <span class="unit">' + esc(s.slice(i + 1)) + '</span>' : '<span class="num">' + esc(s) + '</span>';
      return '<div class="sbox"><div class="sn">' + val + '</div><div class="sl">' + esc(l) + '</div></div>';
    };
    h += '<div class="stats">' + box(st.today, vd === td ? 'Today' : C.fmtDay(vd, td)) + box(st.week, 'This week') + box(st.month, 'This month') + box(st.life, 'Lifetime') + '</div>';
    const sk = C.taskStreak(S.db, t, vd);
    if (g) h += '<div class="kv">🎯 Goal: ' + esc(C.goalText(t)) + (['day', 'week', 'month', 'year'].indexOf(g.period) >= 0 ? ' · 🔥 ' + sk + ' streak' : '') + '</div>';
    else if (t.type === 'daily') h += '<div class="kv">🔥 ' + sk + ' day streak</div>';
    const gp = C.goalProgress(S.db, t, vd, new Date(), td);
    if (gp) h += '<div class="pbar big' + (gp.met ? ' met' : '') + '"><i style="width:' + gp.pct + '%"></i></div><div class="hint">' + esc(gp.label) + ': ' + esc(t.log === 'time' ? C.fmtMinutes(gp.current) + ' of ' + C.fmtMinutes(gp.target) : t.log === 'count' ? gp.current + ' of ' + gp.target + ' ' + t.unit : gp.current + ' of ' + gp.target + ' times') + ' (' + gp.pct + '%)' + (gp.met ? ' ✓' : '') + '</div>';
    h += '<div class="kv">Last: ' + esc(C.lastLabel(C.lastInfo(S.db, t, vd), td)) + '</div>';
  }
  // MR-43 order: stat boxes → goal and Last → Skip / Not today → graph or calendar → Edit (Basics / Advanced with Steps / Recent) → action row
  if (t.type === 'daily' || g) h += '<button class="sec wide" data-d="skip">' + (s.skipped ? '⏭️ Skipped today (tap to undo)' : '⏭️ Skip today (keeps streak)') + '</button>'; // DET-10
  if (!(t.type === 'recurring' && s.resting && !s.hidden)) h += '<button class="sec wide" data-d="hide">' + (s.hidden ? '🚫 Hidden today (tap to undo)' : '🚫 Not today') + '</button>'; // DET-11
  if (t.type === 'recurring' && !s.resting && !s.sleeping && !s.paused && !t.archived) h += '<button class="sec wide" data-d="snooze">💤 Sleep until…</button>'; // 0.1.11 change 8: beside Not today
  if (!simple) h += graphHtml(t, D.month, vd, td, cs);
  h += '<h4>Edit</h4><div id="f_box"></div>';
  // MR-43: one action row at the very bottom; the separate 🔔 button is gone (the reminder is set under Advanced)
  h += '<div class="iconrow drow"><button class="pri" data-d="save">Save</button>' + ib('pin', '📌', t.pinned, t.pinned ? 'Unpin' : 'Pin') +
    ib('arch', t.archived ? '📤' : '🗄', false, t.archived ? 'Unarchive' : 'Archive') + ib('del', '🗑', false, 'Delete', true) +
    '<button class="sec" data-d="close">Close</button></div>';
  const keepScroll = $('sheet').style.display === 'block' ? $('sheet').scrollTop : 0;
  openSheet(h); $('sheet').scrollTop = keepScroll;
  S.detail = D;
  const st = D.form || formState(t); st.hadRem = !!t.reminder; st.taskId = t.id; D.form = st;
  st.steps = []; // the edit form has no step editor: the live checklist under Advanced changes steps directly (CHK-6)
  const ctl = bindForm($('f_box'), st, 'edit', probs => { $('sheet').querySelectorAll('[data-d="save"]').forEach(b => { b.disabled = probs.length > 0; }); });
  $('sheet').onclick = e => {
    const m = e.target.closest('[data-month]');
    if (m) { D.month = m.dataset.month; ctl.read(); drawDetail(); return; }
    const en = e.target.closest('[data-entry]');
    if (en) { ctl.read(); const id = D.id; openEntryEdit(en.dataset.entry, () => { S.detail = D; if (S.db.tasks[id] && C.live(S.db.tasks[id])) drawDetail(); }); return; }
    const b = e.target.closest('[data-d]'); if (!b || b.disabled) return;
    const k = b.dataset.d, now = new Date();
    if (k === 'close') return closeSheet();
    if (k === 'early') {
      if (t.type === 'recurring' && s.sleeping) act('early', () => C.wakeTask(S.db, t.id, vd, now), '⏰ Awake today'); // 0.1.11 change 8
      else if (t.type === 'one-time') act('early', () => C.update(S.db, 'tasks', t.id, { sleepUntil: '' }, now), '📅 Awake today');
      else act('early', () => C.update(S.db, 'tasks', t.id, { dueEarlyDay: vd }, now), '📅 Due today!');
      return closeSheet();
    }
    if (k === 'snooze') { ctl.read(); return openSnooze(t, vd, () => { S.detail = D; if (S.db.tasks[t.id] && C.live(S.db.tasks[t.id])) drawDetail(); }); } // 0.1.11 change 8
    if (k === 'sleep') { act('sleep', () => C.update(S.db, 'tasks', t.id, { dueEarlyDay: '' }, now), '😴 Back to sleep'); return closeSheet(); }
    if (k === 'skip') { act('skip', () => C.setMark(S.db, t.id, vd, 'skip', !s.skipped, now), s.skipped ? '↩️ Skip removed' : '⏭️ Skipped, streak kept'); ctl.read(); return drawDetail(); }
    if (k === 'hide') { act('hide', () => C.setMark(S.db, t.id, vd, 'hide', !s.hidden, now), s.hidden ? '↩️ Unhidden' : '🚫 Hidden for today'); ctl.read(); return drawDetail(); }
    if (k === 'pin') { ctl.read(); act('pin', () => C.update(S.db, 'tasks', t.id, { pinned: !t.pinned }, now), !t.pinned ? '📌 Pinned' : 'Unpinned'); return drawDetail(); }
    if (k === 'arch') { act('archive', () => C.update(S.db, 'tasks', t.id, { archived: !t.archived }, now), (t.archived ? 'Unarchived "' : 'Archived "') + t.name + '"'); return closeSheet(); }
    if (k === 'del') { closeSheet(); act('delete', () => C.softDelete(S.db, 'tasks', t.id, now), 'Deleted "' + t.name + '"'); return; } // DET-21, UNDO-1
    if (k === 'save') {
      ctl.read(); if (formProblems(st).length) return;
      const f = fieldsFrom(st); delete f.steps; closeSheet(); // the edit form has no checklist (CHK-6): steps are only changed by the checklist at the top
      act('edit', () => C.editTask(S.db, t.id, f, vd, now), 'Saved');
    }
  };
}
function ib(k, icon, on, label, danger) { return '<button data-d="' + k + '" class="ib' + (on ? ' on' : '') + (danger ? ' danger' : '') + '">' + icon + ' ' + label + '</button>'; } // W2-A6: the word shows next to the icon, as "🗑 Delete" in History's popup

// Month graph (DET-12..17)
const TIME_LADDER = [10, 20, 30, 40, 50, 60, 90, 120, 150, 180, 240, 300, 360, 480, 600, 720, 900, 1200, 1800, 2400, 3600, 6000];
function countLadder() { const a = []; for (let p = 1; p <= 1e6; p *= 10) [1, 1.2, 1.6, 2, 3, 4, 5, 6, 8].forEach(f => { const v = Math.round(f * p); if (v >= 2 && v % 2 === 0 && a.indexOf(v) < 0) a.push(v); }); return a.sort((x, y) => x - y); }
function graphHtml(t, month, vd, td, csAll) {
  const p = C.parseDay(month), nd = C.daysInMonth(p.y, p.m), canNext = month < td.slice(0, 8) + '01';
  const prevM = p.m === 1 ? (p.y - 1) + '-12-01' : C.dayKey(p.y, p.m - 1, 1), nextM = p.m === 12 ? (p.y + 1) + '-01-01' : C.dayKey(p.y, p.m + 1, 1);
  let h = '<div class="mhead"><button class="opt" data-month="' + prevM + '">◀</button><b>' + C.MONTH_LONG[p.m - 1] + ' ' + p.y + '</b><button class="opt" ' + (canNext ? 'data-month="' + nextM + '"' : 'disabled') + '>▶</button></div>';
  const all = C.contributions(S.db, t.id);
  if (!all.length) return h + '<div class="empty small">No history yet.</div>'; // DET-19
  const g = C.currentGoal(t), days = []; for (let d = 1; d <= nd; d++) days.push(C.dayKey(p.y, p.m, d));
  const on = k => all.filter(c => c.day === k);
  const flatBars = t.log === 'done' && g && (g.period === 'hour' || (g.period === 'day' && g.target > 1));
  if (t.log === 'done' && !flatBars) { // calendar (DET-17)
    const done = new Set(all.filter(c => c.done > 0).map(c => c.day));
    let cal = C.weekLetters(S.db).map(w => '<div class="cw">' + w + '</div>').join(''); // H0: follows "Week starts on"
    for (let i = 0; i < C.monthLead(S.db, p.y, p.m); i++) cal += '<div></div>';
    days.forEach((k, i) => { cal += '<div class="cd' + (done.has(k) ? ' on' : '') + (k === vd ? ' view' : '') + '">' + (i + 1) + '</div>'; });
    return h + '<div class="cal">' + cal + '</div>';
  }
  const val = cs => (t.log === 'done' ? cs.reduce((s, c) => s + c.done, 0) : C.valueOf(t, cs));
  const bars = days.map(k => val(on(k)));
  const gp = g ? g.period : '', gN = g ? g.target : 0, dayGoal = gp === 'day', runGoal = gp === 'week' || gp === 'month';
  let cum = null;
  if (runGoal) { // running total per period; weeks restart on Monday and include days from the previous month
    cum = []; let sum = gp === 'week' ? val(all.filter(c => c.day >= C.weekStart(days[0], S.db.settings.weekStart) && c.day < days[0])) : 0;
    days.forEach((k, i) => { if (gp === 'week' && i > 0 && C.weekStart(k, S.db.settings.weekStart) === k) sum = 0; sum += bars[i]; cum.push(sum); });
  }
  const raw = Math.max(1, ...bars, dayGoal || runGoal ? gN : 0, ...(cum || []));
  const ladder = t.log === 'time' ? TIME_LADDER : countLadder();
  const mx = ladder.find(v => v >= raw) || Math.ceil(raw / 100) * 100; // DET-14
  const W = 300, H = 80, bw = W / nd, yl = v => (t.log === 'time' ? (v ? C.fmtMinutes(v) : '0') : String(v));
  let svg = [0, 0.5, 1].map(f => '<line x1="0" x2="' + W + '" y1="' + (H - f * H) + '" y2="' + (H - f * H) + '" class="grid"/>').join('');
  svg += bars.map((v, i) => v ? '<rect x="' + (i * bw + 0.5) + '" y="' + (H - Math.max(2, v / mx * H)) + '" width="' + Math.max(1, bw - 1) + '" height="' + Math.max(2, v / mx * H) + '" rx="1.5" class="' + (dayGoal && v >= gN ? 'bar met' : 'bar') + (cum ? ' light' : '') + '"/>' : '').join('');
  if (dayGoal || runGoal) svg += '<line x1="0" x2="' + W + '" y1="' + (H - gN / mx * H) + '" y2="' + (H - gN / mx * H) + '" class="goal"/>';
  if (cum) {
    let seg = [], segs = [];
    days.forEach((k, i) => { if (gp === 'week' && i > 0 && C.weekStart(k, S.db.settings.weekStart) === k) { segs.push(seg); seg = []; } seg.push(i); });
    segs.push(seg);
    segs.forEach(sg => { const met = cum[sg[sg.length - 1]] >= gN; svg += '<polyline class="run' + (met ? ' met' : '') + '" points="' + sg.map(i => ((i + 0.5) * bw).toFixed(1) + ',' + (H - cum[i] / mx * H).toFixed(1)).join(' ') + '"/>'; });
  }
  const per = { day: 'day', week: 'week', month: 'month' }[gp];
  const legend = dayGoal || runGoal ? '<div class="legend"><span><b class="gl">┅</b> goal ' + esc(yl(gN)) + ' per ' + per + '</span>' + (dayGoal ? '<span><b class="gm">■</b> goal met</span>' : '<span><b class="gm">—</b> running total</span>') + '</div>' : '';
  const cap = t.log === 'time' ? 'time per day' : t.log === 'count' ? (t.unit || 'count') + ' per day' : 'times done per day';
  return h + '<div class="cap">' + esc(cap) + '</div><div class="chart"><div class="yax"><span>' + esc(yl(mx)) + '</span><span>' + esc(yl(mx / 2)) + '</span><span>0</span></div>' +
    '<div class="plot"><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' + svg + '</svg><div class="xax"><span>1</span><span>' + Math.ceil(nd / 2) + '</span><span>' + nd + '</span></div></div></div>' + legend;
}

// ---------------------------------------------------------------- More tab: Settings (day reset, import), Recently deleted
function renderMore() {
  const p = $('pane-more');
  renderHeader(); // WB-2: More's screens are opened without a full render, and Metrics needs the day picker (the others hide it)
  if (S.more === 'settings') return renderSettings(p);
  if (S.more === 'deleted') return renderDeleted(p);
  if (S.more === 'stopwatch') return renderTimerScreen(p, 'stopwatch');
  if (S.more === 'pomodoro') return renderTimerScreen(p, 'pomo');
  if (S.more === 'plantimer') return renderTimerScreen(p, 'plan');
  if (S.more === 'metrics') return renderMetrics(p);
  if (S.more === 'insights') return renderInsights(p);
  if (S.more === 'techniques') return renderTechniques(p);
  if (S.more === 'achievements') return renderAchievements(p);
  const later = [];
  p.innerHTML = '<div class="menu">' +
    [['stopwatch', 'stopwatch', '⏱️ Stopwatch', 'Time a task or anything else'], ['pomo', 'pomodoro', '🍅 Pomodoro', 'Work and break in turns']].map(([m, k, n, d]) => { // TMR-1
      const st = S.device.timer;
      return st && (st.plan || st.mode !== m) ? '<div class="mi off"><b>' + n + '</b><span>Stop timer first</span></div>'
        : '<button class="mi" data-more="' + k + '"><b>' + n + '</b><span>' + (st ? 'Running…' : d) + '</span></button>';
    }).join('') +
    '<button class="mi" data-more="deleted"><b>🗑 Recently deleted</b><span>Deleted things, kept for 7 days</span></button>' +
    '<button class="mi" data-more="metrics"><b>📊 Metrics</b><span>Rate your day and see what goes together</span></button>' +
    '<button class="mi" data-more="insights"><b>🔍 Insights</b><span>Your best days, times and categories</span></button>' +
    '<button class="mi" data-more="techniques"><b>🧠 Techniques</b><span>Anti-procrastination tricks and how well each works</span></button>' +
    '<button class="mi" data-more="achievements"><b>🏅 Achievements</b><span>Badges, today\'s achievements and high scores</span></button>' +
    '<button class="mi" data-more="settings"><b>⚙️ Settings</b><span>Day reset hour, import from the old app, version</span></button>' +
    later.map(n => '<div class="mi off"><b>' + n + '</b><span>Coming in a later slice</span></div>').join('') + '</div>';
}
// WB-1 (Isabella, Dec 2): Away lives in Settings (it was in What's on today's ⋯ menu, AWAY-11)
function awayCard() {
  const td = today(), a = C.activeAway(S.db, td), nx = !a && C.nextAway(S.db, td);
  return '<div class="fcard"><b>🏖 Away</b><div class="hint">Going on a trip? Streaks pause and the tasks you choose rest while you\'re away.</div>' +
    (a ? '<button class="sec wide" data-saway="away">🏖 Away until ' + esc(shortDay(a.to)) + ' · change</button><button class="sec wide" data-saway="away-end">🏁 End Away now</button>'
      : nx ? '<button class="sec wide" data-saway="away">🏖 Away ' + esc(shortDay(nx.from)) + '–' + esc(shortDay(nx.to)) + ' (planned)</button><button class="sec wide" data-saway="away-cancel">✖️ Cancel the planned trip</button>'
        : '<button class="sec wide" data-saway="away">🏖 Plan an Away trip</button>') + '</div>';
}
function awayAction(k) {
  if (k === 'away') openAway();
  if (k === 'away-end') endAwayNow();
  if (k === 'away-cancel') { const nx = C.nextAway(S.db, today()); if (nx) act('away-cancel', () => C.cancelAway(S.db, nx.id, new Date()), 'Planned trip cancelled'); }
}
function renderSettings(p) {
  const rh = S.db.settings.resetHour, hours = []; for (let i = 0; i <= 11; i++) hours.push(i);
  const lbl = i => (i === 0 ? '12am (midnight)' : i + 'am');
  const th = S.device.theme || 'default'; // SET-1: Look first; SET-2: this device only
  let h = '<button class="back" data-more="menu">← Back</button><h3>Settings</h3>' +
    '<div class="fcard"><b>🎨 Look</b><label>Theme</label><select id="s_theme">' + Object.keys(C.THEME_LABELS).map(k => '<option value="' + k + '"' + (k === th ? ' selected' : '') + '>' +
      esc(k === 'seasonal' ? 'Seasonal (now: ' + C.THEME_LABELS[C.seasonalTheme(new Date())] + ')' : C.THEME_LABELS[k]) + '</option>').join('') + '</select><div class="hint">Applies to this device only. The Seasonal theme switches on the 1st of each month.</div></div>' + // WB-7
    awayCard() + // WB-1
    '<div class="fcard"><b>Timers</b><label class="chk"><input type="checkbox" id="s_pauto"' + (S.db.settings.pomoAutoExtend ? ' checked' : '') + '> Always adjust the next phase automatically</label><div class="hint">Pomodoro: running over lengthens the next phase, skipping early shortens it, without asking.</div></div>' + // SET-9
    '<div class="fcard"><b>Day</b><label>A new day starts at</label><select id="s_reset">' + hours.map(i => '<option value="' + i + '"' + (i === rh ? ' selected' : '') + '>' + lbl(i) + '</option>').join('') + '</select>' +
      '<label>Calendars start on</label><div class="opts" id="s_cal">' + [['mon', 'Monday'], ['sun', 'Sunday']].map(([v, l]) => '<button type="button" class="opt' + (C.calStart(S.db) === v ? ' on' : '') + '" data-cals="' + v + '">' + l + '</button>').join('') + '</div>' + // 0.1.21 change 5
      '<label>Weeks start on</label><div class="opts" id="s_week">' + [['mon', 'Monday'], ['sun', 'Sunday']].map(([v, l]) => '<button type="button" class="opt' + ((S.db.settings.weekStart === 'sun' ? 'sun' : 'mon') === v ? ' on' : '') + '" data-wks="' + v + '">' + l + '</button>').join('') + '</div>' /* A4: two choices, chips */ + '</div>' + // H0
    syncCard() + // S5: SET-1 order, after Day
    remindersCard() + // R2: after Sync (SET-1)
    '<div class="fcard"><b>📋 Add tasks from a list</b><button class="sec wide" data-bulk="1">Paste a list of tasks</button><div class="hint">One per line, e.g. "Water plants, home, 3". They\'re added as one-time tasks.</div></div>' + // 0.1.12 change 3
    (() => { const ir = Object.assign({ batch: true, batchCount: 5, batchMinutes: 10 }, S.db.settings.insights || {}); // SET-6, INS-7
      return '<div class="fcard"><b>Insights</b><label class="chk"><input type="checkbox" name="ins_batch"' + (ir.batch ? ' checked' : '') + '> Leave out batch-ticked entries</label>' +
        '<div class="inl ibatch"><input id="s_icount" type="number" inputmode="numeric" min="2" max="50" value="' + ir.batchCount + '" aria-label="Entries"' + (ir.batch ? '' : ' disabled') + '><span>entries within</span><input id="s_imin" type="number" inputmode="numeric" min="1" max="120" value="' + ir.batchMinutes + '" aria-label="Minutes"' + (ir.batch ? '' : ' disabled') + '><span>minutes</span></div>' +
        '<div class="hint">Best time of day leaves these out, since they were ticked together later, not done then.</div></div>'; })() +
    '<div class="fcard"><b>💾 Data</b><div class="xbtns"><button class="sec wide" data-xp="report">📄 Export a report</button><button class="sec wide" data-xp="csv">📊 Export a spreadsheet</button>' + // EXP-1..4, Q5
      '<button class="sec wide" data-xp="backup">💾 Download a full backup</button></div><div class="hint">A full backup can be imported again below, here or on another device.</div><label for="s_file">Import a backup (this app or the old app)</label>' +
      '<label class="sec wide filebtn">📂 Choose a backup file…<input type="file" id="s_file" class="vh" accept=".json,application/json"></label>' + '<div id="s_prev"></div></div>' + // W3-A2: an app button, not the browser's grey one; the file field stays focusable
    '<div class="fcard"><b>Backups</b>' +
    (S.backupNote ? '<div class="banner err">' + esc(S.backupNote) + '</div>' : '') +
    (!Backups.idb ? '<div class="hint">Backups aren\'t available in this browser.</div>'
      : S.backups.length ? S.backups.map(b => '<div class="drow"><div><b>' + esc(C.fmtDay(b.day, today())) + '</b><span>' + (b.reason ? 'Before ' + (b.reason === 'import' ? 'an import' : b.reason === 'sync' ? 'sync' : 'a restore') + ' · ' : '') + plural(b.tasks, 'task') + ' · ' + b.entries + (b.entries === 1 ? ' entry' : ' entries') + '</span></div><button class="opt" data-bak="' + esc(b.id) + '">Restore</button></div>').join('')
        : '<div class="hint">No backups yet.</div>') + '<div id="s_rest"></div></div>' +
    '<div class="fcard"><div class="hint">Storage: ' + (Store.mode === 'idb' ? 'this device (IndexedDB)' : Store.mode === 'ls' ? 'this device (fallback storage, smaller)' : 'not saving') + '</div><div class="hint">' + esc(C.APP_NAME) + ' version ' + esc(C.VERSION) + '</div>' +
      '<div id="upd_box">' + updReadyHtml() + '</div><div class="updrow"><button class="sec" data-upd="now">Update now</button><span class="hint" id="upd_note" role="status">' + esc(S.updNote || '') + '</span></div></div>' + // 0.1.11 change 1
    '<div class="fcard" id="rs_card"><b>Start over</b><div class="hint">Deletes your data on this device and turns off sync here. The daily backups stay. Your other devices and the synced copy aren\'t touched.</div><button class="sec wide danger" data-reset="1">🗑️ Delete all data and start over</button></div>'; // 0.1.16 change 1
  p.innerHTML = h;
  showImportPreview();
}
function showImportPreview() {
  const box = $('s_prev'); if (!box) return;
  const P = S.importPreview;
  if (!P) { box.innerHTML = ''; return; }
  if (!P.ok) { box.innerHTML = '<div class="banner err">' + esc(P.error) + '</div>'; return; }
  const v = P.preview, td = today(), lu = v.lastUsed ? new Date(v.lastUsed) : null;
  const lastUsed = lu ? C.fmtDay(C.dayFor(lu, 0), td) + ' at ' + lu.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'never';
  box.innerHTML = '<div class="preview"><b>This backup has:</b><ul><li>' + plural(v.tasks, 'task') + '</li><li>' + v.entries + ' history ' + (v.entries === 1 ? 'entry' : 'entries') + '</li><li>' + plural(v.metrics, 'metric') + ', ' + plural(v.plans, 'saved plan') + '</li>' + // W3-A3
    (v.firstDay ? '<li>From ' + esc(C.fmtDay(v.firstDay, '0000')) + ' to ' + esc(C.fmtDay(v.lastDay, '0000')) + '</li>' : '') + '<li>Last used: ' + esc(lastUsed) + '</li></ul>' +
    
    '<div class="btns"><button class="sec" data-imp="cancel">Cancel</button><button class="pri" data-imp="go">Replace my data</button></div></div>';
}
async function backupBeforeReplace(reason) { // review should-fix 4: keep a copy of what an import / restore replaces
  const b = Backups.idb && C.backupBefore(S.db, today(), new Date(), reason);
  if (!b) return;
  try { await Backups.put(b); S.backups = C.pruneBackups(S.backups.concat([Object.assign({}, b, { data: undefined })])).keep; }
  catch (e) { toast('⚠️ Couldn\'t keep a copy of your current data first (' + (e && e.name || 'error') + '). Undo still works for 10 seconds.'); }
}
function doImport() {
  const P = S.importPreview; if (!P || !P.ok) return;
  S.importPreview = null; // a second tap while the copy is written does nothing
  if (Backups.idb) return backupBeforeReplace('import').then(() => replaceWithImport(P)); // the copy is written first
  replaceWithImport(P);
}
function replaceWithImport(P) {
  const prev = S.db, next = P.db;
  next.deviceId = S.device.deviceId;
  S.importPreview = null; S.db = next;
  C.dayChange(S.db, new Date()); prepareDb();
  saveAll(); S.viewDay = today(); render(); maybeBackup(); // QA-1: a first import on a new device gets that day's backup
  toast('📥 Imported', { undo: () => { S.db = prev; saveAll(); render(); toast('↩️ Import undone'); } }); // EXP-7
}
async function showRestorePreview(id) { // BAK-2: same preview-and-confirm as Import
  const box = $('s_rest'); box.innerHTML = '<div class="hint">Reading the backup…</div>';
  try {
    const row = await Backups.data(id), meta = S.backups.find(b => b.id === id);
    const db = C.restoreBackup({ data: row.data }, S.device.deviceId);
    S.restorePreview = { db, meta };
    box.innerHTML = '<div class="preview"><b>Backup from ' + esc(C.fmtDay(meta.day, today())) + ':</b><ul><li>' + Object.values(db.tasks).filter(C.live).length + ' tasks</li><li>' + C.topLevelEntries(db).length + ' history entries</li></ul>' +
      
      '<div class="btns"><button class="sec" data-rest="cancel">Cancel</button><button class="pri" data-rest="go">Restore this backup</button></div></div>';
  } catch (e) { S.restorePreview = null; box.innerHTML = '<div class="banner err">❌ This backup can\'t be read</div>'; }
}
function doRestore() {
  const P = S.restorePreview; if (!P) return;
  S.restorePreview = null;
  if (Backups.idb) return backupBeforeReplace('restore').then(() => replaceWithRestore(P));
  replaceWithRestore(P);
}
function replaceWithRestore(P) {
  const prev = S.db; S.restorePreview = null; S.db = P.db;
  C.dayChange(S.db, new Date()); prepareDb(); saveAll(); S.viewDay = today(); render();
  toast('🗄 Restored the backup from ' + C.fmtDay(P.meta.day, today()), { undo: () => { S.db = prev; saveAll(); render(); toast('↩️ Restore undone'); } });
}
function renderDeleted(p) {
  const r = C.recentlyDeleted(S.db, new Date());
  const row = (kind, x) => '<div class="drow"><div><b>' + esc(x.kind === 'session' ? sessTitle(x) : x.name || '(entry)') + '</b><span>' + esc(kind === 'tasks' ? 'Task' : (x.kind === 'session' ? 'Plan session · ' + plural(x.childCount || 0, 'task') + ' · ' : 'History entry · ') + C.fmtDay(x.day, today())) + '</span></div><button class="opt" data-restore="' + kind + ':' + esc(x.id) + '">Restore</button></div>';
  p.innerHTML = '<button class="back" data-more="menu">← Back</button><h3>Recently deleted</h3>' +
    (r.tasks.length ? '<h4>Tasks</h4>' + r.tasks.map(x => row('tasks', x)).join('') : '') +
    (r.entries.length ? '<h4>History entries</h4>' + r.entries.map(x => row('entries', x)).join('') : '') +
    (r.metrics.length ? '<h4>Metrics</h4>' + r.metrics.map(x => '<div class="drow"><div><b>' + esc(x.name) + '</b><span>Metric · ratings kept</span></div><button class="opt" data-restore="metrics:' + esc(x.id) + '">Restore</button></div>').join('') : '') + // UNDO-7
    (!r.tasks.length && !r.entries.length && !r.metrics.length ? '<div class="empty">Nothing deleted in the last 7 days.</div>' : '');
}

// ---------------------------------------------------------------- Metrics (metrics-prep 1.1-1.4; MET-1..23)
const MX_COL = ['#ef4444', '#f59e0b', '#a78bfa', '#22c55e']; // Rough, Meh, Good, Great (LOOK-2)
const mxDayWord = d => (d === today() ? 'today' : C.fmtDay(d, today()));
function mxLinks(d) { // worked out once per change of the data and day, not per card
  const k = S.db.meta.clock + '|' + d;
  if (!S.mxLinks || S.mxLinks.k !== k) S.mxLinks = { k, v: C.strongestLinks(S.db, d) };
  return S.mxLinks.v;
}
function mxSentence(a, b, lag, r) { // the same words as core.linkSentence, with the names in bold
  return 'When <b>' + esc(a) + '</b> is better, ' + (lag ? 'next-day ' : '') + '<b>' + esc(b) + '</b> tends to be ' + (r >= 0 ? 'better too.' : 'worse.');
}
const mxName = id => (S.db.metrics[id] || {}).name || '';
function mxLinkHtml(L, tap) {
  return '<button type="button" class="mxlink"' + (tap ? ' data-mxl="' + esc(L.a + ':' + L.b + ':' + L.lag) + '"' : '') + '><span class="mxstr s-' + L.strength.toLowerCase() + '">' + L.strength + '</span> ' + mxSentence(mxName(L.a), mxName(L.b), L.lag, L.r) +
    (tap ? '<small>' + L.days + ' days of data · tap to compare</small>' : '') + '</button>';
}
function mxLine(vals, col, w, h) { // lines only between consecutive rated days; a day not rated is a gap (old B10)
  const n = vals.length, x = i => (n < 2 ? w / 2 : 6 + i * (w - 12) / (n - 1)), y = v => h - 8 - v * (h - 16) / 3;
  let path = '', dots = '';
  vals.forEach((v, i) => {
    if (v == null) return;
    path += (i > 0 && vals[i - 1] != null ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1);
    dots += '<circle cx="' + x(i).toFixed(1) + '" cy="' + y(v).toFixed(1) + '" r="2.6" fill="' + (col || MX_COL[v]) + '"/>';
  });
  return '<path d="' + path + '" fill="none" stroke="' + (col || 'var(--accent)') + '" stroke-width="2" stroke-linejoin="round"/>' + dots;
}
function renderMetrics(p) {
  if (S.mxEdit) return renderMetricsEdit(p);
  const d = S.viewDay, ms = C.metricsOn(S.db, d);
  let h = '<button class="back" data-more="menu">← Back</button><div class="mxhead"><h3>📊 Metrics</h3><button class="lnk" data-mx="edit">Edit</button></div>';
  if (!ms.length) { p.innerHTML = h + '<div class="empty">No metrics yet. Add one in Edit.</div>'; return; }
  const dr = C.dayRatings(S.db, d), pct = dr.total ? Math.round(dr.rated / dr.total * 100) : 0;
  h += '<div class="fcard mxsum"><div class="mxsumrow"><b>' + (dr.all ? '✓ All rated for ' : dr.rated + ' of ' + dr.total + ' rated for ') + esc(mxDayWord(d)) + '</b><span>' + pct + '%</span></div>' +
    '<div class="pbar' + (dr.all ? ' met' : '') + '"><i style="width:' + pct + '%"></i></div></div>';
  ms.forEach(m => {
    const v = C.ratingOf(S.db, m.id, d);
    let dots = '';
    for (let i = 6; i >= 0; i--) { const r = C.ratingOf(S.db, m.id, C.addDays(d, -i)); dots += '<i class="mxdot' + (i === 0 ? ' cur' : '') + '" style="background:' + (r == null ? 'var(--border)' : MX_COL[r]) + '"></i>'; }
    h += '<section class="fcard mxcard" data-mxcard="' + esc(m.id) + '"><button type="button" class="mxname" data-mxd="' + esc(m.id) + '"><b>' + esc(m.name) + '</b><span class="mxdots">' + dots + '</span><span class="mxgo">›</span></button>' +
      '<div class="mxfaces">' + C.FACES.map((f, i) => '<button type="button" class="mxface' + (v === i ? ' on' : '') + '" data-v="' + i + '" data-mxr="' + esc(m.id) + ':' + i + '" aria-pressed="' + (v === i) + '"><span>' + f + '</span><b>' + C.FACE_WORDS[i] + '</b></button>').join('') + '</div></section>';
  });
  const L = mxLinks(d);
  h += '<section class="fcard mxlinks"><h4>✨ Strongest links</h4>' + (L.length ? L.map(x => mxLinkHtml(x, true)).join('') : '<div class="hint">Not enough overlapping days yet. Keep rating for a couple of weeks.</div>') +
    '<div class="hint mxnote">A pattern, not proof that one causes the other.</div></section>';
  if (ms.length >= 2) {
    if (!S.mxA || !ms.some(m => m.id === S.mxA)) S.mxA = ms[0].id;
    if (!S.mxB || !ms.some(m => m.id === S.mxB)) S.mxB = ms[1].id;
    const lag = S.mxLag ? 1 : 0, opt = sel => ms.map(m => '<option value="' + esc(m.id) + '"' + (m.id === sel ? ' selected' : '') + '>' + esc(m.name) + '</option>').join('');
    h += '<section class="fcard mxcmp" id="mxcmp"><h4>🔗 Compare two metrics</h4><div class="mxsel"><select id="mx_a" aria-label="First metric">' + opt(S.mxA) + '</select><span>vs</span><select id="mx_b" aria-label="Second metric">' + opt(S.mxB) + '</select></div>' +
      '<div class="mxlag"><button type="button" class="mxpill' + (!lag ? ' on' : '') + '" data-lag="0" data-mx="lag0">Same day</button><button type="button" class="mxpill' + (lag ? ' on' : '') + '" data-lag="1" data-mx="lag1">Next day</button></div>';
    if (S.mxA === S.mxB) h += '<div class="hint">Pick two different metrics.</div>';
    else {
      const pr = C.pairsFor(S.db, S.mxA, S.mxB, lag, d), r = C.pearson(pr);
      if (r == null) h += '<div class="hint">Need at least 3 overlapping days of data.</div>';
      else {
        const st = C.strengthOf(r), va = [], vb = [];
        for (let i = 29; i >= 0; i--) { const k = C.addDays(d, -i - lag); va.push(C.ratingOf(S.db, S.mxA, k)); vb.push(C.ratingOf(S.db, S.mxB, C.addDays(k, lag))); }
        h += '<div class="mxres"><span class="mxstr s-' + st.toLowerCase() + '">' + st + '</span> ' + (r >= 0 ? 'positive' : 'negative') + ' link <small>(r = ' + r.toFixed(2) + ', ' + pr.length + ' days)</small></div>' +
          '<p class="mxsent">' + mxSentence(mxName(S.mxA), mxName(S.mxB), lag, r) + '</p>' +
          '<svg class="mxgraph" viewBox="0 0 300 80" preserveAspectRatio="none" role="img" aria-label="Last 30 days">' + mxLine(va, '#a78bfa', 300, 80) + mxLine(vb, '#f59e0b', 300, 80) + '</svg>' +
          '<div class="mxkey"><span><i style="background:#a78bfa"></i>' + esc(mxName(S.mxA)) + '</span><span><i style="background:#f59e0b"></i>' + esc(mxName(S.mxB)) + (lag ? ' (next day)' : '') + '</span><span>last 30 days</span></div>';
      }
    }
    h += '</section>';
  }
  p.innerHTML = h;
}
function rateMetric(id, v) { // MET-5; Q6: tapping the chosen face clears that day's rating, with Undo
  const d = S.viewDay, cur = C.ratingOf(S.db, id, d), before = C.dayRatings(S.db, d).all;
  if (cur === v) return act('rate-clear', () => C.clearRating(S.db, id, d, new Date()), 'Rating cleared');
  const out = act('rate', () => C.setRating(S.db, id, d, v, today(), new Date()), null);
  if (out && out.result && !out.result.ok) return toast(out.result.reason === 'future' ? 'You can\'t rate a day that hasn\'t happened yet' : 'Couldn\'t save that rating');
  if (!before && C.dayRatings(S.db, d).all) { toast('✓ All metrics rated for ' + mxDayWord(d)); celebrate(); } // MET-6
}
function openMetricDetail(id, month) { // MET-7..10
  const m = S.db.metrics[id]; if (!m) return;
  const d = S.viewDay, s = C.metricStats(S.db, id, d), mk = month || d.slice(0, 8) + '01', mp = C.parseDay(mk), curM = today().slice(0, 8) + '01';
  const prevM = mp.m === 1 ? (mp.y - 1) + '-12-01' : C.dayKey(mp.y, mp.m - 1, 1), nextM = mp.m === 12 ? (mp.y + 1) + '-01-01' : C.dayKey(mp.y, mp.m + 1, 1);
  const box = (l, a) => '<div class="mxbox"><span>' + l + '</span><b>' + (a == null ? '—' : C.faceOf(a)) + '</b><small>' + (a == null ? 'no ratings' : C.FACE_WORDS[Math.max(0, Math.min(3, Math.floor(a + 0.5)))] + ' · ' + a.toFixed(1)) + '</small></div>';
  const tr = { up: '📈 Improving', down: '📉 Declining', steady: '➡️ Steady' }[s.trend];
  const vals = C.metricMonth(S.db, id, mp.y, mp.m), links = mxLinks(d).filter(L => L.a === id || L.b === id);
  openSheet('<div class="mxdhead"><h3>' + esc(m.name) + '</h3><button class="x" data-mxs="close" aria-label="Close">✕</button></div>' +
    '<div class="mxboxes">' + box('7-day average', s.avg7) + box('This month', s.month) + box('Lifetime', s.life) + '<div class="mxbox"><span>Trend</span><b class="mxtr">' + tr + '</b></div></div>' +
    '<div class="mhead mxmonth"><button class="opt" data-mxs="m:' + prevM + '" aria-label="Previous month">◀</button><b>' + C.MONTH_LONG[mp.m - 1] + ' ' + mp.y + '</b><button class="opt" ' + (mk < curM ? 'data-mxs="m:' + nextM + '"' : 'disabled') + ' aria-label="Next month">▶</button></div>' +
    '<div class="mxchart"><div class="mxside">' + C.FACES.slice().reverse().map(f => '<span>' + f + '</span>').join('') + '</div><svg class="mxgraph" viewBox="0 0 300 100" preserveAspectRatio="none" role="img" aria-label="Ratings this month">' + mxLine(vals, null, 300, 100).replace('stroke="var(--accent)"', 'stroke="var(--border)"') + '</svg></div>' +
    (links.length ? '<h4>Linked with</h4>' + links.map(L => mxLinkHtml(L, false)).join('') : '') +
    '<div class="btns"><button class="sec" data-mxs="close">Close</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-mxs]'); if (!b) return;
    if (b.dataset.mxs === 'close') return closeSheet();
    openMetricDetail(id, b.dataset.mxs.slice(2));
  };
}
function renderMetricsEdit(p) { // MET-19..23
  const all = C.metricsList(S.db, true), on = all.filter(m => !m.archivedDay), arch = all.filter(m => m.archivedDay);
  p.innerHTML = '<button class="back" data-more="menu">← Back</button><div class="mxhead"><h3>📊 Edit metrics</h3><button class="lnk" data-mx="done">Done</button></div>' +
    '<section class="fcard mxedit" id="mxedit">' + (on.length ? on.map(m => '<div class="mxerow" data-mxrow="' + esc(m.id) + '"><span class="shandle mxhandle" data-mdrag="' + esc(m.id) + '" aria-label="Drag to reorder">⋮⋮</span>' +
      '<input class="mxin" data-mxn="' + esc(m.id) + '" maxlength="40" value="' + esc(m.name) + '" aria-label="Metric name"><button class="opt" data-mxa="' + esc(m.id) + '" aria-label="Archive">🗄</button><button class="opt" data-mxdel="' + esc(m.id) + '" aria-label="Delete">🗑</button></div>').join('')
      : '<div class="hint">No metrics yet.</div>') +
    '<div class="mxadd"><input id="mx_new" maxlength="40" placeholder="New metric, e.g. Focus" aria-label="New metric"><button class="pri" data-mx="add">Add</button></div></section>' +
    (arch.length ? '<h4>Archived (ratings kept)</h4><section class="fcard">' + arch.map(m => '<div class="mxerow"><span class="mxarch">' + esc(m.name) + '</span><button class="opt" data-mxu="' + esc(m.id) + '" aria-label="Bring back">📤</button><button class="opt" data-mxdel="' + esc(m.id) + '" aria-label="Delete">🗑</button></div>').join('') + '</section>' : '');
}
function saveMetricNames() { // names are saved when a box is left or on Done, without a redraw (so the next box keeps its focus)
  document.querySelectorAll('#pane-more .mxin').forEach(el => {
    const m = S.db.metrics[el.dataset.mxn], n = el.value.trim();
    if (m && n && n !== m.name) { try { C.transact(S.db, 'metric-rename', () => C.renameMetric(S.db, m.id, n, new Date())); save(); } catch (e) { toast(failMsg(e)); } }
  });
}
function metricsClick(t) { // every tap on the Metrics screens; true when handled
  const r = t.closest('[data-mxr]'); if (r) { const [id, v] = r.dataset.mxr.split(':'); rateMetric(id, +v); return true; }
  const dd = t.closest('[data-mxd]'); if (dd) { openMetricDetail(dd.dataset.mxd); return true; }
  const lk = t.closest('[data-mxl]');
  if (lk) { const [a, b, lag] = lk.dataset.mxl.split(':'); S.mxA = a; S.mxB = b; S.mxLag = +lag; renderMore(); const c = $('mxcmp'); if (c) c.scrollIntoView({ block: 'start', behavior: 'smooth' }); return true; } // MET-13
  const ar = t.closest('[data-mxa]');
  if (ar) { saveMetricNames(); const m = S.db.metrics[ar.dataset.mxa]; act('metric-archive', () => C.archiveMetric(S.db, m.id, S.viewDay, new Date()), 'Archived "' + m.name + '" (ratings kept)'); return true; }
  const un = t.closest('[data-mxu]'); if (un) { const m = S.db.metrics[un.dataset.mxu]; act('metric-unarchive', () => C.unarchiveMetric(S.db, m.id, new Date()), '📤 "' + m.name + '" is back'); return true; }
  const de = t.closest('[data-mxdel]'); if (de) { saveMetricNames(); const m = S.db.metrics[de.dataset.mxdel]; act('metric-delete', () => C.deleteMetric(S.db, m.id, new Date()), '🗑 Deleted "' + m.name + '"'); return true; } // no confirm, Undo (UNDO-1)
  const mx = t.closest('[data-mx]'); if (!mx) return false;
  const k = mx.dataset.mx;
  if (k === 'edit') { S.mxEdit = true; renderMore(); }
  else if (k === 'done') { saveMetricNames(); S.mxEdit = false; render(); }
  else if (k === 'lag0' || k === 'lag1') { S.mxLag = k === 'lag1' ? 1 : 0; renderMore(); }
  else if (k === 'add') {
    saveMetricNames(); const n = ($('mx_new').value || '').trim();
    if (!n) { toast('Type a name first'); return true; }
    act('metric-add', () => C.addMetric(S.db, n, today(), new Date()), '➕ Added "' + n + '"'); // T1: counts toward complete days from today
  }
  return true;
}
// ---------------------------------------------------------------- Insights (metrics-prep 1.5; INS-1..8)
const WD_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function insBars(rows, best, worst, fmt) { // rows: [{label, value}]; bars against the biggest value
  const max = Math.max(1, ...rows.map(r => r.value || 0));
  return rows.map((r, i) => '<div class="ibar' + (r.value == null ? ' nodata' : i === best ? ' best' : i === worst ? ' worst' : '') + '"><span class="il">' /* WB-11: no data is grey */ + r.label + '</span><span class="it"><i style="width:' + Math.round((r.value || 0) / max * 100) + '%"></i></span><span class="v">' + (r.value == null ? '—' : fmt ? fmt(r.value) : r.value) + '</span></div>').join('');
}
function renderInsights(p) {
  const td = today(), mode = S.insMode === 'tasks' ? 'tasks' : 'points', unit = mode === 'tasks' ? 'tasks' : 'pts';
  let h = '<button class="back" data-more="menu">← Back</button><div class="mxhead"><h3>🔍 Insights</h3></div>';
  const n = Object.values(S.db.entries).filter(e => C.live(e) && e.kind !== 'session').length;
  if (n < 3) { p.innerHTML = h + '<div class="empty">Need more data. Complete a few more tasks to see patterns!</div>'; return; } // INS-1
  h += '<div class="iswitch" role="tablist">' + [['points', 'Points'], ['tasks', 'Tasks']].map(([k, l]) => '<button type="button" role="tab" class="' + (mode === k ? 'on' : '') + '" data-imode="' + k + '" aria-selected="' + (mode === k) + '">' + l + '</button>').join('') + '</div>'; // Q3: one switch
  const avg = C.insightsAverage(S.db, td, mode);
  h += '<div class="insights">';
  h += '<section class="fcard iavg"><span>7-day average</span><b class="v">' + avg.value + ' ' + unit + '/day</b><span>' + (avg.days ? 'over ' + plural(avg.days, 'day') + ' you used the app' : 'nothing logged in the last 7 days') + '</span></section>'; // INS-2, INS-8
  const w = C.byWeekday(S.db, td, mode), wi = wd => w.days.findIndex(x => x.wd === wd);
  h += '<section class="fcard"><h4>📅 Best day of week</h4><div class="hint">Average ' + (mode === 'tasks' ? 'tasks' : 'points') + ' per day' + (w.best != null ? ' (' + WD_LONG[w.best] + ' is your best)' : '') + '</div>' +
    insBars(w.days.map(x => ({ label: WDS[x.wd], value: x.avg })), w.best != null ? wi(w.best) : -1, w.worst != null && w.worst !== w.best ? wi(w.worst) : -1) + '</section>'; // INS-3
  const tb = C.byTimeBlock(S.db, mode), bmax = tb.blocks.reduce((m, b, i) => (b.value > (tb.blocks[m] || { value: 0 }).value ? i : m), -1);
  const blabel = { '12-5a': '12–5a', '5-8a': '5–8a', '8a-12p': '8a–12p', '12-5p': '12–5p', '5-9p': '5–9p', '9p-12a': '9p–12a' };
  h += '<section class="fcard"><h4>⏰ Best time of day</h4><div class="hint">Total ' + (mode === 'tasks' ? 'tasks' : 'points') + ' by time block' + (bmax >= 0 ? ' (' + tb.blocks[bmax].label + ' is your peak)' : '') + '</div>' +
    insBars(tb.blocks.map(b => ({ label: blabel[b.key] || b.key, value: b.value })), bmax, -1) +
    '<div class="hint ilo leftout">' + (tb.leftOut ? 'Leaves out ' + tb.leftOut + (tb.leftOut === 1 ? ' entry' : ' entries') + ' added later or ticked in a batch.' : 'Leaves out 0 entries: nothing was added later or ticked in a batch.') + '</div></section>'; // INS-4, INS-6, INS-7
  const cat = C.byCategory(S.db, mode);
  h += '<section class="fcard"><h4>🏷️ Category breakdown</h4><div class="ifix">' + insBars(cat.map(c => ({ label: CAT_ICON[c.cat] + ' ' + C.CAT_LABEL[c.cat], value: c.pct })), -1, -1, v => v + '%') + '</div>' + // W4-A2: one label column
    '<div class="hint ilo">Includes Stopwatch, Pomodoro and plan sessions.</div></section>'; // INS-5, MN-18
  p.innerHTML = h + '</div>';
}
// ---------------------------------------------------------------- Techniques (TECH-1..4; the old app's anti-procrastination tracker)
function renderTechniques(p) {
  const L = C.techsList(S.db);
  const pctCls = r => (r == null ? '' : r >= 60 ? ' good' : r >= 40 ? ' mid' : ' low');
  p.innerHTML = '<button class="back" data-more="menu">← Back</button><div class="mxhead"><h3>🧠 Techniques</h3></div>' +
    (L.length ? L.map(x => {
      const t = x.tech, open = S.tqOpen === t.id;
      return '<section class="fcard tqcard' + (open ? ' open' : '') + '" data-tqcard="' + esc(t.id) + '"><button type="button" class="tqhead" data-tq="' + esc(t.id) + '" aria-expanded="' + open + '"><b>' + esc(t.name) + '</b><span class="tqn">' + plural(x.n, 'use') + '</span><span class="tqpct' + pctCls(x.rate) + '">' + (x.rate == null ? '—' : x.rate + '%') + '</span></button>' +
        (open ? '<div class="tqbody">' + (x.uses.length ? x.uses.map(u => '<div class="tquse"><span class="tqu">' + (u.good ? '👍' : '👎') + ' ' + esc(u.note || '(no note)') + '</span><span class="tqd">' + esc(C.fmtDay(u.day, today())) + '</span><button class="opt tqx" data-tqdu="' + esc(u.id) + '" aria-label="Delete this use">✕</button></div>').join('') : '<div class="hint">No uses yet. Log one below.</div>') +
          '<div class="tqlog"><input class="tqnote" data-tqn="' + esc(t.id) + '" maxlength="200" placeholder="Note (optional)" aria-label="Note"><button class="tqup" data-tqlog="' + esc(t.id) + ':1" aria-label="It worked">👍</button><button class="tqdown" data-tqlog="' + esc(t.id) + ':0" aria-label="It didn\'t work">👎</button></div>' +
          '<button class="tqdel" data-tqdel="' + esc(t.id) + '">Delete technique</button></div>' : '') + '</section>';
    }).join('') : '<div class="empty">No techniques yet.</div>') +
    '<div class="mxadd"><input id="tq_new" maxlength="80" placeholder="New technique" autocapitalize="words" aria-label="New technique"><button class="pri" data-tqadd aria-label="Add technique">+</button></div>';
}
function techniquesClick(t) {
  const h = t.closest('[data-tq]'); if (h) { S.tqOpen = S.tqOpen === h.dataset.tq ? null : h.dataset.tq; renderMore(); return true; }
  const lg = t.closest('[data-tqlog]');
  if (lg) {
    const [id, g] = lg.dataset.tqlog.split(':'), nb = document.querySelector('#pane-more .tqnote[data-tqn="' + CSS.escape(id) + '"]'), note = nb ? nb.value : '';
    act('tech-use', () => C.addTechUse(S.db, id, g === '1', note, today(), new Date()), (g === '1' ? '👍' : '👎') + ' Logged a use of "' + S.db.techs[id].name + '"'); // TECH-2, with Undo
    return true;
  }
  const du = t.closest('[data-tqdu]'); if (du) { act('tech-use-delete', () => C.deleteTechUse(S.db, du.dataset.tqdu, new Date()), 'Use deleted'); return true; } // TECH-3
  const dl = t.closest('[data-tqdel]'); if (dl) { const n = S.db.techs[dl.dataset.tqdel].name; act('tech-delete', () => C.deleteTech(S.db, dl.dataset.tqdel, new Date()), '🗑 Deleted "' + n + '"'); return true; }
  if (t.closest('[data-tqadd]')) { // TECH-4
    const n = ($('tq_new').value || '').trim(); if (!n) { toast('Type a name first'); return true; }
    const out = act('tech-add', () => C.addTech(S.db, n, new Date()), '➕ Added "' + n + '"');
    if (out && out.result) { S.tqOpen = out.result.id; renderMore(); }
    return true;
  }
  return false;
}
// ---------------------------------------------------------------- A3 (tester): date fields in the app's own day-picker style
// Every <input type="date"> on any screen or popup gets "◀ Today · Tue, Dec 1 ▶" (the header picker's look) in front of it;
// the input itself stays in the page, hidden, so the code that reads it is unchanged. Tapping the day opens the phone's own
// calendar for a far jump; ✕ clears an optional date (data-opt). Min and max are kept.
const TIME_STEP = 5; // W2-A1: ◀ ▶ on a time field move it 5 minutes; a tap on the time opens the phone's own picker
const timeLabel = v => { const [h, m] = v.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
const stepTime = (v, n) => { const [h, m] = (v || '12:00').split(':').map(Number), t = ((h * 60 + m + n * TIME_STEP) % 1440 + 1440) % 1440; return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); };
// W4b: "Today · Wed, Sep 30": in a narrow field the line may break after "·", never inside the date (the date part is nowrap)
const dayLabelHtml = s => { const i = s.lastIndexOf(' · '); return i < 0 ? '<span class="nw">' + esc(s) + '</span>' : esc(s.slice(0, i + 2)) + ' <span class="nw">' + esc(s.slice(i + 3)) + '</span>'; };
// Change 10 extension: a field with data-after="<id>" (Away To, export To) can't go before that other field's day; its min
// follows the other field (never below its own min attribute, kept in data-min0)
function linkMin(inp) {
  if (!inp.dataset.after) return;
  if (inp.dataset.min0 == null) inp.dataset.min0 = inp.min || '';
  const o = document.getElementById(inp.dataset.after), a = o && o.value || '', b = inp.dataset.min0;
  inp.min = a > b ? a : b;
}
function dayFieldSync(inp) {
  linkMin(inp);
  if (inp.id) document.querySelectorAll('input[data-after="' + inp.id + '"]').forEach(x => { if (x !== inp) dayFieldSync(x); }); // its partner's limit moved
  const w = inp.previousElementSibling; if (!w || !w.classList.contains('dayf')) return;
  const v = inp.value, td = today();
  if (inp.type === 'time') { w.querySelector('.dfl').textContent = v ? timeLabel(v) : 'No time'; w.classList.toggle('empty', !v); return; }
  w.querySelector('.dfl').innerHTML = v ? dayLabelHtml(C.pickerLabel(v, td)) : 'No date';
  w.classList.toggle('empty', !v);
  w.querySelector('[data-dfs="-1"]').disabled = inp.disabled || (!!v && !!inp.min && v <= inp.min);
  w.querySelector('[data-dfs="1"]').disabled = inp.disabled || (!!v && !!inp.max && v >= inp.max);
  w.querySelector('.dfl').disabled = inp.disabled;
  const x = w.querySelector('[data-dfx]'); if (x) x.hidden = !v || inp.disabled;
}
function enhanceDates(root) {
  (root || document).querySelectorAll('input[type="date"]:not([data-dayf]), input[type="time"]:not([data-dayf])').forEach(inp => {
    inp.setAttribute('data-dayf', '1'); inp.classList.add('dfin'); inp.tabIndex = -1;
    const w = document.createElement('div'), tm = inp.type === 'time'; w.className = 'dayf' + (tm ? ' timef' : '');
    w.innerHTML = '<button type="button" class="dfa" data-dfs="-1" aria-label="' + (tm ? TIME_STEP + ' minutes earlier' : 'Day before') + '">◀</button><button type="button" class="dfl"></button><button type="button" class="dfa" data-dfs="1" aria-label="' + (tm ? TIME_STEP + ' minutes later' : 'Day after') + '">▶</button>' +
      (inp.dataset.opt ? '<button type="button" class="dfx" data-dfx aria-label="Clear the date">✕</button>' : '');
    inp.parentNode.insertBefore(w, inp);
    inp.addEventListener('input', () => dayFieldSync(inp)); inp.addEventListener('change', () => dayFieldSync(inp));
    dayFieldSync(inp);
  });
}
function dayFieldClick(t) { // true when handled
  const w = t.closest('.dayf'); if (!w) return false;
  const inp = w.nextElementSibling; if (!inp || inp.disabled) return true;
  linkMin(inp);
  const set = v => { inp.value = v; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); dayFieldSync(inp); };
  const s = t.closest('[data-dfs]');
  if (s && inp.type === 'time') { set(stepTime(inp.value, +s.dataset.dfs)); return true; }
  if (s) { let v = inp.value ? C.addDays(inp.value, +s.dataset.dfs) : (inp.min && inp.min > today() ? inp.min : today()); if (inp.min && v < inp.min) v = inp.min; if (inp.max && v > inp.max) v = inp.max; set(v); return true; }
  if (t.closest('[data-dfx]')) { set(''); return true; }
  if (t.closest('.dfl') && inp.type === 'date') { openDatePick(inp, calTitle(inp)); return true; } // Change 10 (extended): every date field opens the app's own calendar; its min / max are the allowed range
  if (t.closest('.dfl')) { try { inp.showPicker(); } catch (e) { inp.focus(); } return true; }
  return true;
}
if (typeof MutationObserver !== 'undefined') new MutationObserver(() => enhanceDates()).observe(document.documentElement, { childList: true, subtree: true });
document.addEventListener('click', e => { if (e.target.closest && e.target.closest('.dayf') && dayFieldClick(e.target)) e.stopPropagation(); }, true);

// ---------------------------------------------------------------- export (sync-prep E1-E3, K2; EXP-1..4, Q5-Q9)
function download(name, text, type) { // a file the browser saves; nothing leaves the device
  const url = URL.createObjectURL(new Blob([text], { type })), a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  S.lastDownload = { name, size: text.length, text: text.length < 2e6 ? text : '' }; // read by the page check
}
function exportRange(k, from, to) {
  const td = today();
  if (k === 'week') return [C.periodStart('week', td, S.db.settings.weekStart), td];
  if (k === 'd30') return [C.addDays(td, -29), td];
  if (k === 'year') return [td.slice(0, 4) + '-01-01', td];
  if (k === 'all') { let f = td; Object.values(S.db.entries).forEach(e => { if (C.live(e) && e.day < f) f = e.day; }); return [f, td]; }
  if (k === 'custom') return [from || td, to || td];
  return [td.slice(0, 8) + '01', td]; // This month (Q8)
}
function openExport(kind, keep) { // one popup for the report and the spreadsheet; the dates and parts are kept while the app is open
  const X = S.xp = Object.assign({ range: 'month', from: '', to: '', include: C.REPORT_PARTS.filter(k => k !== 'notes'), hideNames: false, hideCategories: false }, S.xp || {}), td = today();
  if (!keep) { X.hideNames = false; X.hideCategories = false; } // Q9: the sharing boxes start off every time
  const R = [['week', 'This week'], ['month', 'This month'], ['d30', 'Last 30 days'], ['year', 'This year'], ['all', 'All time'], ['custom', 'From / To']];
  const P = { totals: 'Totals', streaks: 'Streaks', top: 'Top tasks', cats: 'Category split', calendar: 'Calendar', notes: 'Notes' };
  // 0.1.8 (Isabella): Report has a "Habit tracker" style: one plan, From / To days, a box per task per day
  const habit = kind === 'report' && X.style === 'habit';
  if (habit && (!X.plan || (X.plan !== 'today' && !C.live(S.db.plans[X.plan] || {})))) X.plan = 'today';
  if (habit && !X.hfrom) { X.hfrom = td.slice(0, 8) + '01'; X.hto = td; }
  const [f, t] = habit ? [X.hfrom, X.hto] : exportRange(X.range, X.from, X.to);
  const lists = [{ id: 'today', name: "What's on today" }].concat(C.plansList(S.db));
  openSheet('<h3>' + (kind === 'report' ? '📄 Export a report' : '📊 Export a spreadsheet') + '</h3>' +
    (kind === 'report' ? '<label>Style</label><div class="opts xstyle"><button type="button" class="opt' + (habit ? '' : ' on') + '" data-xs="summary">Summary</button><button type="button" class="opt' + (habit ? ' on' : '') + '" data-xs="habit">Habit tracker</button></div>' : '') +
    (habit ? '<label>Plan</label><div class="opts xplan">' + lists.map(p => '<button type="button" class="opt' + (X.plan === p.id ? ' on' : '') + '" data-xpl="' + esc(p.id) + '">' + esc(p.name) + '</button>').join('') + '</div>' +
      '<label>Dates</label><div class="awgrid"><label>From<input type="date" id="x_from" max="' + td + '" value="' + f + '"></label><label>To<input type="date" id="x_to" max="' + td + '" data-after="x_from" value="' + t + '"></label></div>' +
      '<div class="hint">A printable page: a row per task, a box per day, filled when it was done. Up to a month per page.</div><div id="x_err"></div>'
    : '<label>Dates</label><div class="opts xrange">' + R.map(([k, l]) => '<button type="button" class="opt' + (X.range === k ? ' on' : '') + '" data-xr="' + k + '">' + l + '</button>').join('') + '</div>' +
    (X.range === 'custom' ? '<div class="awgrid"><label>From<input type="date" id="x_from" max="' + td + '" value="' + f + '"></label><label>To<input type="date" id="x_to" max="' + td + '" data-after="x_from" value="' + t + '"></label></div>' : '<div class="hint">' + esc(C.fmtDay(f, td)) + ' to ' + esc(C.fmtDay(t, td)) + '</div>') +
    (kind === 'report' ? '<label>Include</label>' + C.REPORT_PARTS.map(k => '<label class="chk"><input type="checkbox" data-xi="' + k + '"' + (X.include.indexOf(k) >= 0 ? ' checked' : '') + '> ' + P[k] + '</label>').join('') : '') +
    '<label>For sharing</label><label class="chk"><input type="checkbox" id="x_hn"' + (X.hideNames ? ' checked' : '') + '> Hide task names (for sharing)</label><label class="chk"><input type="checkbox" id="x_hc"' + (X.hideCategories ? ' checked' : '') + '> Hide categories (for sharing)</label>' +
    '<div class="hint">Your task names and categories are included unless you tick these.</div><div id="x_err"></div>') +
    '<div class="btns"><button class="sec" data-xg="cancel">Cancel</button><button class="pri" data-xg="go">Export</button></div>');
  const read = () => {
    if (habit) { X.hfrom = $('x_from').value; X.hto = $('x_to').value; return; }
    if ($('x_from')) { X.from = $('x_from').value; X.to = $('x_to').value; } X.hideNames = $('x_hn').checked; X.hideCategories = $('x_hc').checked;
    if (kind === 'report') X.include = [...$('sheet').querySelectorAll('[data-xi]')].filter(c => c.checked).map(c => c.dataset.xi); };
  $('sheet').onclick = e => {
    const st = e.target.closest('[data-xs]'); if (st) { read(); X.style = st.dataset.xs; return openExport(kind, true); }
    const pl = e.target.closest('[data-xpl]'); if (pl) { read(); X.plan = pl.dataset.xpl; return openExport(kind, true); }
    const r = e.target.closest('[data-xr]'); if (r) { read(); X.range = r.dataset.xr; if (X.range === 'custom' && !X.from) { X.from = f; X.to = t; } return openExport(kind, true); }
    const g = e.target.closest('[data-xg]'); if (!g) return;
    if (g.dataset.xg === 'cancel') return closeSheet();
    read();
    if (habit) {
      const a = X.hfrom, b = X.hto;
      if (!a || !b || a > b) { $('x_err').innerHTML = '<div class="banner err">The start date must be on or before the end date.</div>'; return; }
      const m = C.habitTracker(S.db, X.plan, a, b); if (!m) return;
      closeSheet(); return openHabitReport(m);
    }
    const [a, b] = exportRange(X.range, X.from, X.to);
    if (!a || !b || a > b) { $('x_err').innerHTML = '<div class="banner err">The start date must be on or before the end date.</div>'; return; }
    const o = { hideNames: X.hideNames, hideCategories: X.hideCategories, include: X.include };
    closeSheet();
    if (kind === 'csv') { const rows = C.exportRows(S.db, a, b, o); download('done-' + a + '-to-' + b + '.csv', C.toCsv(rows), 'text/csv;charset=utf-8'); toast('📊 Spreadsheet saved: ' + plural(rows.length, 'row')); return; } // Q6
    openReport(C.reportModel(S.db, a, b, o));
  };
}
function reportHtml(m) { // E2: a self-contained page, no outside requests, no scripts beyond Print
  const td = today(), fmt = d => C.fmtDay(d, '0000'), sec = s => C.fmtSecs(s); // W4-A1
  let h = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Done! report ' + esc(m.from) + ' to ' + esc(m.to) + '</title><style>' +
    'body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#1f2937;margin:24px auto;max-width:760px;padding:0 16px;line-height:1.4}h1{color:#7c3aed;margin:0 0 4px;font-size:1.5rem}h2{font-size:1.05rem;margin:22px 0 8px;color:#7c3aed}' +
    '.sub{color:#6b7280;margin:0 0 12px}.tot{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px}.tot div{background:#f3f4f6;border-radius:12px;padding:10px}.tot b{display:block;font-size:1.3rem;color:#7c3aed}' +
    'table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:5px 6px;border-bottom:1px solid #e5e7eb;font-size:.92rem}th{color:#6b7280;font-weight:600}td.n,th.n{text-align:right}' + // W3-A4: number headers line up with their numbers
    '.bar{height:10px;background:#f3f4f6;border-radius:5px;overflow:hidden}.bar i{display:block;height:100%;background:#a78bfa}.months{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}' +
    '.cal{display:grid;grid-template-columns:repeat(7,1fr);gap:3px;font-size:.7rem}.cal span{aspect-ratio:1;border-radius:4px;background:#f3f4f6;display:flex;flex-direction:column;align-items:center;justify-content:center}' +
    '.cal .l1{background:#ede9fe}.cal .l2{background:#ddd6fe}.cal .l3{background:#c4b5fd}.cal .l4{background:#a78bfa;color:#fff}.cal .c{outline:2px solid #22c55e}.cal .o{opacity:.3}.cal .w{background:none;color:#6b7280}' +
    'button{font:inherit;padding:8px 16px;border-radius:10px;border:none;background:#7c3aed;color:#fff;cursor:pointer}@media print{button{display:none}body{margin:0}}</style></head><body>' +
    '<button onclick="print()">🖨 Print / Save as PDF</button><h1>Done! report</h1><p class="sub">' + esc(fmt(m.from)) + ' to ' + esc(fmt(m.to)) + ' · made ' + esc(fmt(td)) + '</p>';
  if (m.totals) h += '<h2>Totals</h2><div class="tot"><div><b>' + m.totals.points + '</b>points</div><div><b>' + m.totals.done + '</b>tasks done</div><div><b>' + esc(sec(m.totals.seconds)) + '</b>time logged</div><div><b>' + m.totals.days + '</b>days used</div></div>';
  if (m.streaks) h += '<h2>Streaks</h2><p>🔥 Complete days in a row: <b>' + m.streaks.current + '</b> now · 🏆 longest <b>' + m.streaks.longest + '</b></p>';
  if (m.top) h += '<h2>Top tasks</h2>' + (m.top.length ? '<table><tr><th>Task</th><th class="n">Points</th><th class="n">Done</th><th class="n">Time</th></tr>' + m.top.map(x => '<tr><td>' + esc(x.name) + '</td><td class="n">' + x.points + '</td><td class="n">' + x.done + '</td><td class="n">' + (x.seconds ? esc(sec(x.seconds)) : '—') + '</td></tr>').join('') + '</table>' : '<p class="sub">Nothing logged in these dates.</p>');
  if (m.cats) h += '<h2>Category split</h2><table>' + m.cats.map(c => '<tr><td>' + esc(c.label) + '</td><td style="width:55%"><div class="bar"><i style="width:' + c.pct + '%"></i></div></td><td class="n">' + c.pct + '% · ' + c.points + ' pts</td></tr>').join('') + '</table>';
  if (m.months) h += '<h2>Calendar</h2><div class="months">' + m.months.map(mo => '<div><b>' + C.MONTH_LONG[mo.m - 1] + ' ' + mo.y + '</b><div class="cal">' + C.weekLetters(S.db).map(w => '<span class="w">' + w + '</span>').join('') +
    '<span class="w"></span>'.repeat(mo.lead) + mo.days.map(x => '<span class="l' + (x.out ? 0 : x.level) + (x.complete && !x.out ? ' c' : '') + (x.out ? ' o' : '') + '">' + +x.day.slice(8) + (x.points && !x.out ? '<small>' + x.points + '</small>' : '') + '</span>').join('') + '</div></div>').join('') + '</div><p class="sub">Darker = more points · green outline = complete day</p>';
  if (m.notes) h += '<h2>Notes</h2>' + (m.notes.length ? '<table>' + m.notes.map(x => '<tr><td>' + esc(fmt(x.day)) + '</td><td>' + esc(x.name) + '</td><td>' + esc(x.note) + '</td></tr>').join('') + '</table>' : '<p class="sub">No notes in these dates.</p>');
  return h + '</body></html>';
}
function openReport(m) { // Q7: a page in a new tab with Print / Save as PDF; if the browser blocks the tab, the page is saved as a file instead
  const html = reportHtml(m); S.lastReport = html;
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' })), w = window.open(url, '_blank');
  if (!w) { download('done-report-' + m.from + '-to-' + m.to + '.html', html, 'text/html;charset=utf-8'); toast('📄 Report saved as a file (the browser blocked a new tab)'); }
  else toast('📄 Report opened in a new tab');
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}
// 0.1.8 (Isabella): the habit tracker page, bullet-journal style: landscape, one page per calendar month (rows repeated), a row
// per task (name on the left), a column per day (day number + weekday letter). Box: filled in the task's category colour when
// done, a dot when partly done, a dash when skipped / Not today / Away, grey when not scheduled, empty when due and not done.
// 0.1.8 colours (Isabella): the boxes use one lavender for done for every task (habitHtml); each task's name dot keeps a
// clear tone of its category's own hue
const HABIT_DEEP = { growth: '#c9952a', home: '#3c9f68', work: '#5577d4' };
// 0.1.8 look (Isabella: "make it prettier"): bullet-journal style. Dotted paper, the plan name in the theme accent, a month
// name with a thin accent rule, rounded boxes with gaps, weekend columns tinted, today's column outlined, alternating rows.
function habitHtml(m) {
  const td = today(), fmt = d => C.fmtDay(d, '0000'), WL = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const acc = (getComputedStyle(document.documentElement).getPropertyValue('--accent-dark') || '').trim() || '#7c3aed';
  const we = d => { const w = C.weekday(d); return w === 0 || w === 6; };
  const cls = d => (we(d) ? ' we' : '') + (d === td ? ' tdy' : '');
  // Isabella: one colour means finished for every task (a soft lavender of the theme purple); categories stay on the name dots
  const tone = () => '--c:#d4c4fa;--d:#8a68dd';
  const box = (s, cat, d) => '<td class="b ' + s + cls(d) + '"><i class="bx" style="' + tone(cat) + '"></i></td>';
  const sample = (s, cat) => '<i class="bx ' + s + '" style="' + tone(cat) + '"></i>';
  let h = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Done! habit tracker ' + esc(m.name) + ' ' + esc(m.from) + ' to ' + esc(m.to) + '</title><style>' +
    ':root{--acc:' + acc + '}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}@page{size:landscape;margin:12mm}' +
    'body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#1f2937;margin:0;padding:32px 36px;line-height:1.3;background-color:#fffdf8;background-image:radial-gradient(rgba(120,113,108,.22) .9px,transparent 1px);background-size:14px 14px}' +
    // fonts (Isabella: "better fonts"): system stacks only, no downloads, so the page works offline; a journal hand for the
    // headings, a soft serif for the dates, the clean sans for names, day numbers (tabular) and the key
    '.hand{font-family:Noteworthy,"Bradley Hand","Segoe Print","Chalkboard SE",cursive,sans-serif}' +
    'h1{color:var(--acc);margin:0;font-size:2.1rem;font-weight:700;letter-spacing:0;line-height:1.15}' + // the plan name in the journal hand (class "hand"; Isabella kept the old title font)
    '.sub{color:#78716c;margin:2px 0 14px;font-size:.95rem;font-family:"Iowan Old Style",Georgia,serif;font-style:italic}' +
    'h2{font-size:1.35rem;margin:10px 0 8px;color:#292524;font-weight:700;padding-bottom:4px;border-bottom:1.5px solid var(--acc);display:inline-block;min-width:12em}' +
    'th.d{font-variant-numeric:tabular-nums}' +
    '.pg{break-inside:avoid;page-break-inside:avoid;overflow-x:auto}.pg+.pg{break-before:page;page-break-before:always}' +
    'table.ht{border-collapse:separate;border-spacing:2px;table-layout:fixed;min-width:max-content}th,td{padding:0;text-align:center;border:none}' +
    'th.nm,td.nm{text-align:left;width:12em;max-width:12em;padding:2px 8px 2px 4px;font-size:.74rem;color:#292524}td.nm{display:table-cell}td.nm .nn{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:break-word}' +
    'td.nm .cd{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px;vertical-align:1px}th.nm{font-size:.7rem;color:#78716c;font-weight:600}' +
    'th.d{width:1.55rem;min-width:1.55rem;line-height:1.05;font-size:.66rem;font-weight:700;color:#44403c;border-radius:4px;padding:2px 0}th.d small{display:block;font-weight:500;color:#a8a29e;font-size:.58rem}' +
    'th.we,td.we{background:rgba(124,58,237,.06)}th.tdy{color:var(--acc);box-shadow:inset 0 0 0 1.5px var(--acc)}td.tdy .bx{box-shadow:0 0 0 1.5px var(--acc)}' +
    'tr.alt td.nm{background:rgba(120,113,108,.07)}td.b{height:1.55rem;border-radius:5px}tr.alt td.b:not(.we){background:rgba(120,113,108,.05)}' +
    '.bx{display:inline-block;box-sizing:border-box;width:1.15rem;height:1.15rem;border-radius:4px;border:1.2px solid #c7c2bd;background:#fff;vertical-align:middle;position:relative}' +
    'td.done .bx,.bx.done{background:var(--c);border-color:color-mix(in srgb,var(--d) 55%,var(--c))}' +
    'td.part .bx,.bx.part{background:#f3eefe;border-color:#cbb9f6}' +
    'td.part .bx::after,.bx.part::after{content:"";position:absolute;left:50%;top:50%;width:.42rem;height:.42rem;margin:-.21rem 0 0 -.21rem;border-radius:50%;background:var(--d)}' +
    'td.skip .bx::after,.bx.skip::after{content:"";position:absolute;left:28%;right:28%;top:50%;height:1.5px;margin-top:-.75px;border-radius:1px;background:#a8a29e}' +
    'td.off .bx,.bx.off{border-color:#e7e5e4;background:repeating-linear-gradient(135deg,#f5f5f4 0 3px,#e7e5e4 3px 4.5px)}' +
    '.key{display:flex;flex-wrap:wrap;gap:16px;align-items:center;margin:10px 0 4px;font-size:.72rem;color:#57534e}.key span{display:inline-flex;align-items:center;gap:5px}.key .bx{width:.9rem;height:.9rem}' +
    'button{font:inherit;padding:8px 16px;border-radius:10px;border:none;background:var(--acc);color:#fff;cursor:pointer;margin-bottom:10px}' +
    '@media (max-width:600px){body{padding:16px}}@media print{button{display:none}body{padding:0;background-image:radial-gradient(rgba(120,113,108,.16) .8px,transparent 1px)}.pg{overflow:visible}}</style></head><body>' +
    '<button onclick="print()">🖨 Print / Save as PDF</button><h1 class="hand">' + esc(m.name) + '</h1><p class="sub">Habit tracker · ' + esc(fmt(m.from)) + ' to ' + esc(fmt(m.to)) + '</p>';
  m.months.forEach(mo => {
    h += '<section class="pg"><h2 class="hand">' + C.MONTH_LONG[mo.m - 1] + ' ' + mo.y + '</h2><table class="ht"><tr><th class="nm">Task</th>' + mo.days.map(d => '<th class="d' + cls(d) + '">' + +d.slice(8) + '<small>' + WL[C.weekday(d)] + '</small></th>').join('') + '</tr>' +
      (mo.rows.length ? mo.rows.map((r, i) => '<tr' + (i % 2 ? ' class="alt"' : '') + '><td class="nm" title="' + esc(r.name) + '"><span class="nn"><span class="cd" style="background:' + (HABIT_DEEP[r.category] || acc) + '"></span>' + esc(r.name) + '</span></td>' + r.boxes.map((s, j) => box(s, r.category, mo.days[j])).join('') + '</tr>').join('')
        : '<tr><td class="nm" colspan="' + (mo.days.length + 1) + '">No tasks in this plan.</td></tr>') + '</table>' +
      '<div class="key"><span>' + sample('done') + ' done</span><span>' + sample('part', C.CATS[0]) + ' partly done</span><span>' + sample('skip') + ' skipped, not today, or away</span><span>' + sample('off') + ' not scheduled</span><span>' + sample('empty') + ' not done</span></div></section>';
  });
  return h + '</body></html>';
}
function openHabitReport(m) { // like openReport: a new tab with Print; a file when the browser blocks the tab
  const html = habitHtml(m); S.lastReport = html;
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' })), w = window.open(url, '_blank');
  if (!w) { download('done-habits-' + m.from + '-to-' + m.to + '.html', html, 'text/html;charset=utf-8'); toast('📄 Habit tracker saved as a file (the browser blocked a new tab)'); }
  else toast('📄 Habit tracker opened in a new tab');
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}
// ---------------------------------------------------------------- 0.1.16 change 1: "Delete all data and start over" (Isabella:
// this device only; sync off here; the synced copy and her other devices are never touched; no request to GitHub at all)
function openReset(saved) {
  const n = Object.values(S.db.tasks).filter(C.live).length, m = C.topLevelEntries(S.db).length, sy = syncSetUp();
  if (!saved) {
    openSheet('<h3>Delete all data and start over?</h3>' +
      '<p class="tsum">This deletes everything in the app on this device: your tasks, history, plans and settings. Reminders stop on this device. The app starts again empty.</p>' +
      '<p class="tsum">The daily backups kept on this device stay, so you can restore one later in Settings → Backups.</p>' +
      (sy ? '<p class="tsum">Sync is turned off on this device. Your other devices and the synced copy on GitHub are not touched.</p>' : '<p class="tsum">Nothing on your other devices or on GitHub is touched.</p>') +
      '<button class="sec wide" data-rs="backup">💾 Save a backup first</button><button class="sec wide danger" data-rs="nobackup">Delete without backup</button>' +
      '<div class="btns"><button class="pri" data-rs="cancel">Cancel</button></div>');
  } else {
    openSheet('<h3>Delete everything on this device?</h3>' +
      (saved === 'backup' ? '<p class="tsum">💾 Your backup is saved. You can import it again from Settings, here or on another device.</p>' : '') +
      '<ul class="rslist"><li>Deletes ' + plural(n, 'task') + ', ' + m + (m === 1 ? ' entry' : ' entries') + ' and everything else in the app on this device.</li>' +
      '<li>Stops reminders on this device.</li>' +
      (sy ? '<li>Turns off sync on this device and forgets the sync key here.</li>' : '') +
      '<li>Keeps the daily backups on this device (Settings → Backups).</li>' +
      '<li>Your other devices and the synced copy on GitHub stay as they are.</li></ul>' +
      '<p class="tsum">This can\'t be undone, except by restoring a backup' + (saved === 'backup' ? ' or importing the one you just saved.' : '.') + '</p>' +
      '<div class="btns"><button class="pri" data-rs="cancel" autofocus>Cancel</button><button class="dangerbtn" data-rs="go">Delete everything</button></div>');
    const c = document.querySelector('#sheet [data-rs="cancel"]'); if (c) c.focus(); // Cancel is the default
  }
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-rs]'); if (!b) return; const k = b.dataset.rs;
    if (k === 'cancel') return closeSheet();
    if (k === 'backup') { downloadBackup(); return openReset('backup'); }
    if (k === 'nobackup') return openReset('nobackup');
    if (k === 'go') { b.disabled = true; deleteAllData(); }
  };
}
function stopForWipe() {
  WIPED = true; clearTimeout(S.syncT); clearTimeout(S.syncPushT);
  if (syncAbort) syncAbort.abort(); // a sync request on its way is cancelled; none can start (the fetch wrapper refuses)
  SY = null;
  if (S.syncRelease) { const r = S.syncRelease; S.syncRelease = null; r(); } S.syncHolder = false;
}
async function deleteAllData() {
  stopForWipe();
  try { // reminders to this device stop too (the browser's own push service, never GitHub); at most 2 s
    const reg = S.swReg || ('serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null);
    const s = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
    if (s) await Promise.race([s.unsubscribe(), new Promise(r => setTimeout(r, 2000))]);
  } catch (e) { /* nothing subscribed */ }
  await C.wipeLocal({ ls: localStorage, idb: window.indexedDB,
    closeDbs: () => { try { if (Store.idb) Store.idb.close(); } catch (e) {} try { if (Backups.idb) Backups.idb.close(); } catch (e) {} },
    afterLs: () => syncPost({ t: 'wiped' }) }); // the app's other tabs stop and reload too
  location.reload();
}
window.addEventListener('storage', e => { // another tab of this app deleted everything: stop at once, without saving, and reload
  if (e.key !== C.STORAGE.lsSyncPing || !e.newValue || e.newValue.indexOf('"t":"wiped"') < 0 || WIPED) return;
  stopForWipe(); try { if (Store.idb) Store.idb.close(); } catch (x) {} try { if (Backups.idb) Backups.idb.close(); } catch (x) {}
  location.reload();
});
function downloadBackup() { // Q5: a Beta backup file Import can read back; no device settings, nothing secret
  download('done-backup-' + today() + '.json', JSON.stringify(C.backupFile(S.db)), 'application/json');
  toast('💾 Backup saved: ' + plural(Object.values(S.db.tasks).filter(C.live).length, 'task') + ', ' + plural(C.topLevelEntries(S.db).length, 'entry'));
}

// ---------------------------------------------------------------- celebrations (achievements-prep A5; ACH-6/7/9, PTS-5, MN-19): one check per change, no timers
function checkAchievements() {
  if (!S.db) return;
  S.achChecks = (S.achChecks || 0) + 1; // read by the page check (P6)
  let r; try { r = C.afterChange(S.db, today(), new Date()); } catch (e) { console.error(e); return; }
  if (!r.toasts.length && !r.popups.length) return;
  save();
  r.toasts.forEach((m, i) => setTimeout(() => { if (/ Plan complete$/.test(m) && Date.now() - (S.planToastAt || 0) < 5000) return; toastExtra(m); }, 400 + i * 600)); // 0.1.18 change 3: not twice
  if (r.toasts.length) celebrate({ small: true });
  r.popups.forEach(p => S.popQ.push(p));
  drainPopups();
}
function toastExtra(msg) { // ACH-9: never a popup, never replaces the Undo toast
  const el = $('toasts'), d = document.createElement('div');
  d.className = 'toast achtoast'; d.innerHTML = '<span>' + esc(msg) + '</span>'; el.appendChild(d);
  setTimeout(() => d.remove(), 4000);
}
function drainPopups() { // badge and Level Up popups wait for any open popup to close (old B8)
  if (!S.popQ.length || $('sheet').style.display === 'block') return;
  const p = S.popQ.shift();
  if (p.kind === 'badge') openSheet('<div class="achpop"><h3>Achievement Unlocked!</h3><div class="achbig">' + p.badge.icon + '</div><b>' + esc(p.badge.name) + '</b><p>' + esc(p.badge.desc) + '</p>' +
    (p.more ? '<p class="hint">+' + p.more + ' more unlocked!</p>' : '') + '<button class="pri wide" data-achok>Nice! 🎉</button></div>');
  else openSheet('<div class="achpop"><h3>🎊 Level Up!</h3><div class="achbig">Level ' + p.level + '</div><p>Next level needs ' + p.need.toLocaleString() + ' XP. Keep going!</p><button class="pri wide" data-achok>Let\'s go! 🚀</button></div>');
  $('sheet').onclick = e => { if (e.target.closest('[data-achok]')) closeSheet(); };
  celebrate();
}
function prepareDb() { // after load, import or restore: old metrics and techniques once; what the history already earned is marked seen (ACH-8, C4)
  const now = new Date();
  C.convertMetrics(S.db, now, today()); C.convertTechs(S.db, now);
  C.migrateOneTimeOrder(S.db, today(), now); // 0.1.14 change 7: once, One-time keeps the order the old due-date rule showed
  if (C.needsSeed(S.db)) C.seedBadges(S.db, today(), now);
  else C.seedDec2Badges(S.db, today(), now); // ACH-8: the Dec 2 badges her history already earned don't pop up
}
function welcomeBack() { // AWAY-6: once per trip, on the first open after its last day (T2)
  const w = C.welcomeDue(S.db, today()); if (!w) return;
  C.markWelcomed(S.db, w.id, new Date()); save();
  const n = C.awayCounts(S.db); toast('Welcome back!' + (n ? ' ' + plural(n, 'task') + ' resumed' : ''));
}

// ---------------------------------------------------------------- Away mode (W6; AWAY-1, 6, 11, 12, Q12-Q15)
const shortDay = d => new Date(d + 'T12:00').toLocaleDateString([], { month: 'short', day: 'numeric' });
function openAway() {
  const td = today(), a = C.activeAway(S.db, td) || C.nextAway(S.db, td), n = C.awayCounts(S.db);
  const from = a ? a.from : td, to = a ? a.to : C.addDays(td, 6);
  openSheet('<h3>🏖 Away</h3><div class="awgrid"><label>From<input type="date" id="aw_from" value="' + from + '" min="' + td + '"' + (a && a.from <= td ? ' disabled' : '') + '></label>' +
    '<label>To<input type="date" id="aw_to" data-after="aw_from" value="' + to + '" min="' + (a && a.from > td ? a.from : td) + '"></label></div>' +
    '<p class="hint"><b class="awpause">' + plural(n, 'task') + ' will pause.</b> Streaks pause and reminders stay quiet. Points and achievements still count if you do things.</p><div id="aw_err"></div>' +
    '<div class="btns"><button class="sec" data-aw="cancel">Cancel</button><button class="pri" data-aw="go">' + (a ? 'Save' : 'Start') + '</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-aw]'); if (!b) return;
    if (b.dataset.aw === 'cancel') return closeSheet();
    const f = $('aw_from').value, t = $('aw_to').value;
    const out = C.transact(S.db, 'away', () => (a ? C.changeAway(S.db, a.id, t, td, new Date()) : C.startAway(S.db, f, t, td, new Date())));
    const r = out.result;
    if (!r.ok) { $('aw_err').innerHTML = '<div class="banner err">' + ({ order: 'The end date can\'t be before the start (or before today).', past: 'The start can\'t be in the past.', overlap: 'That overlaps another Away trip.', date: 'Pick both dates.' }[r.reason] || 'Couldn\'t save that') + '</div>'; return; }
    closeSheet(); save(); render();
    const until = shortDay(r.away.to), started = r.away.from <= td;
    toast(a ? '🏖 Away until ' + until : started ? '🏖 Away until ' + until + ': ' + (n ? plural(n, 'task') + ' paused, reminders quiet' : 'streaks paused, reminders quiet') : '🏖 Away planned: ' + shortDay(r.away.from) + '–' + until, { undo: () => doUndo(out.tx) }); // Q13
  };
}
function endAwayNow() {
  const n = C.awayCounts(S.db);
  act('away-end', () => C.endAway(S.db, today(), new Date()), 'Welcome back!' + (n ? ' ' + plural(n, 'task') + ' resumed' : ''));
}

// ---------------------------------------------------------------- Achievements page (A6; ACH-1..5, Q2, Q3)
function renderAchievements(p) {
  const td = today(), d = S.viewDay, bs = C.badgeStatus(S.db, td), got = bs.filter(b => b.earned).length, hs = C.highScores(S.db, td);
  const ck = S.db.meta.clock + '|' + td, counts = S.achCounts && S.achCounts.k === ck ? S.achCounts.v : {}; // Q3: "earned N times" walks the whole history,
  if (!S.achCounts || S.achCounts.k !== ck) setTimeout(() => { S.achCounts = { k: ck, v: C.dailyCounts(S.db, td) }; if (S.tab === 'more' && S.more === 'achievements') renderMore(); }, 30); // so it fills in just after the page shows
  const box = (l, r) => '<div class="hsbox"><span>' + l + '</span>' + (r ? '<b>' + r.points + ' pts</b><small>' + plural(r.done, 'task') + ' · ' + esc(shortDay(r.day)) + '</small>' : '<b>—</b><small>no day yet</small>') + '</div>';
  p.innerHTML = '<button class="back" data-more="menu">← Back</button><div class="mxhead"><h3>🏅 Achievements</h3><span class="achn">' + got + '/' + bs.length + ' unlocked</span></div>' +
    '<section class="fcard achtoday"><h4>' + (d === td ? 'Today' : esc(C.fmtDay(d, td))) + '</h4>' + C.dailyAchievements(S.db, d).map(a => '<div class="achrow' + (a.earned ? ' on' : '') + '"><span class="achi">' + a.icon + '</span><span class="achm"><b>' + esc(a.name) + (a.earned ? ' ✓' : '') + '</b><span>' + esc(a.desc) +
      (counts[a.key] ? ' · earned ' + plural(counts[a.key], 'time') : '') + '</span></span></div>').join('') + '</section>' +
    '<section class="fcard achhs"><h4>🏆 Daily High Scores</h4><div class="hsgrid">' + C.HS_LABELS.map(([k, l]) => box(l, hs[k])).join('') + '</div>' +
      '<div class="hint">Today so far: ' + hs.today.points + ' pts · ' + plural(hs.today.done, 'task') + '</div></section>' +
    '<section class="fcard achbadges"><h4>Badges</h4>' + bs.map(b => '<div class="achrow badge' + (b.earned ? ' on' : '') + '"><span class="achi">' + b.icon + '</span><span class="achm"><b>' + esc(b.name) + (b.earned ? ' ✓' : '') + '</b><span>' + esc(b.desc) +
      (b.earned && b.day ? ' · ' + esc(shortDay(b.day)) : '') + '</span></span></div>').join('') + '</section>';
}
let MD = null; // a ⋮⋮ drag in Edit metrics
function metricDragStart(e, el) {
  const row = el.closest('.mxerow'); if (!row) return;
  e.preventDefault(); saveMetricNames(); clearSelection();
  MD = { id: el.dataset.mdrag, row, pid: e.pointerId };
  row.classList.add('dragging'); try { el.setPointerCapture(e.pointerId); } catch (x) {}
}
function metricDragMove(e) {
  const list = $('mxedit'); if (!list) return;
  const rows = [...list.querySelectorAll('.mxerow[data-mxrow]')].filter(r => r !== MD.row);
  const after = rows.find(r => { const b = r.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
  list.insertBefore(MD.row, after || list.querySelector('.mxadd'));
}
function metricDragEnd(e) {
  const cur = MD; MD = null; cur.row.classList.remove('dragging');
  const nx = cur.row.nextElementSibling, before = nx && nx.dataset.mxrow ? nx.dataset.mxrow : null;
  const ids = C.metricsList(S.db, false).map(m => m.id), was = ids[ids.indexOf(cur.id) + 1] || null;
  if (outsideList(e, $('mxedit'))) { renderMore(); return refused(); } // 0.1.14 change 8: away from the list, nothing moves
  if (before === was) return renderMore();
  act('metric-move', () => C.moveMetric(S.db, cur.id, before, new Date()), null);
}

// ---------------------------------------------------------------- group, pin, plan actions
function togglePin(t) { act('pin', () => C.update(S.db, 'tasks', t.id, { pinned: !t.pinned }, new Date()), null); toast(!t.pinned ? '📌 Pinned' : 'Unpinned'); }
function groupMarks(key, kind) {
  const g = C.buildTasksView(S.db, { cats: [], types: [], archived: false }, '', S.viewDay).sections.reduce((f, s) => f || s.items.find(i => i.kind === 'group' && i.key === key), null);
  if (!g) return;
  const allOn = kind === 'skip' ? g.allSkipped : g.allHidden;
  const n = g.memberIds.length;
  act('group-' + kind, () => g.memberIds.forEach(id => C.setMark(S.db, id, S.viewDay, kind, !allOn, new Date())),
    kind === 'skip' ? (allOn ? '↩️ Unskipped ' + g.name : '⏭️ Skipped ' + g.name + ' (' + n + ' tasks)') : (allOn ? '↩️ ' + g.name + ' back for today' : '🚫 ' + g.name + ' not today (' + n + ' tasks)'));
}
function showCtx(t, x, y) { // TASK-33
  const gs = C.groupsList(S.db, t.type).filter(g => C.groupKey(g) !== C.groupKey(t.group));
  const ctx = $('ctx');
  ctx.innerHTML = '<button data-c="plan">📋 Add to plan</button><button data-c="pin">📌 ' + (t.pinned ? 'Unpin' : 'Pin') + '</button><div class="lbl">Move to group</div>' +
    gs.map(g => '<button data-c="grp" data-g="' + esc(g) + '">📁 ' + esc(g) + '</button>').join('') + '<button data-c="newgrp">＋ New group…</button>' + (t.group ? '<button data-c="nogrp">Remove from group</button>' : '');
  ctx.style.display = 'block';
  ctx.style.left = Math.min(x, innerWidth - 210) + 'px'; ctx.style.top = Math.max(8, Math.min(y, innerHeight - ctx.offsetHeight - 8)) + 'px';
  ctx.onclick = e => {
    e.stopPropagation();
    const b = e.target.closest('[data-c]'); if (!b) return;
    const c = b.dataset.c;
    if (c === 'newgrp') {
      ctx.innerHTML = '<div class="lbl">New group name</div><div class="inl pad"><input id="ctx_g" autocapitalize="words"><button class="opt" data-c="mk">Add</button></div>';
      $('ctx_g').focus();
      $('ctx_g').onkeydown = ev => { if (ev.key === 'Enter') ctx.querySelector('[data-c="mk"]').click(); };
      return;
    }
    hideCtx();
    if (c === 'plan') addToPlan(t);
    if (c === 'pin') togglePin(t);
    if (c === 'grp') act('group', () => C.setGroup(S.db, t.id, b.dataset.g, new Date()), 'Moved to group "' + b.dataset.g + '"');
    if (c === 'nogrp') act('group', () => C.setGroup(S.db, t.id, '', new Date()), 'Removed from group');
    if (c === 'mk') { const n = ($('ctx_g') || {}).value || ''; if (n.trim()) act('group', () => C.setGroup(S.db, t.id, n.trim(), new Date()), 'Moved to group "' + n.trim() + '"'); }
  };
}

// ---------------------------------------------------------------- pointer gestures: tap, swipe, drag (pure rules in core.gesture*)
// Ported from the old app's initDragList (old DESIGN.md 4.5): the card lifts out as a copy that follows
// the pointer, the original is hidden, and a gap the size of the card (the placeholder) moves through the
// list to show where it will land. Mouse: hold the left button and move a few pixels, with no wait.
// Touch: hold ~0.4 s first. A quick sideways move is a swipe, a finger's up/down move before the hold is a
// scroll, and buttons, ticks, inputs, the checklist and the log form never start any of these.
// The gap moves within the list the card came from: Pinned, or its type section, where a group counts as
// one item; inside an open group it moves among that group's members, which puts the task in the group
// (TASK-35), and over a collapsed group the whole group lights up instead.
let G = null, dragJustEnded = 0, lastPointerType = 'mouse';
const AFTER_DROP_MS = 400; // a click this soon after a drop never opens task detail (old bug C10)
function onPointerDown(e) {
  if (dragActive() && !e.isPrimary) { cancelDrags(); return; } // 0.1.23: a second finger cancels the drag (and starts nothing)
  if (dragActive()) cancelDrags(); // 0.1.23: a new press while an old gesture is still open (its pointerup was lost): drop the old one
  lastPointerType = e.pointerType || 'mouse';
  if (e.button === 2) return;
  const chipEl = e.target.closest('.chip:not([data-pkcat])'); // 0.1.14 change 3: the picker's own category buttons aren't Tasks-tab chips
  if (chipEl) { chipDown(chipEl); return; }
  const md = e.target.closest('[data-mdrag]');
  if (md) { metricDragStart(e, md); return; } // MET-20: the ⋮⋮ handle in Edit metrics (Q11)
  const sd = e.target.closest('[data-sdrag]');
  if (sd) { stepDragStart(e, sd.dataset.sdrag); return; }
  const pd = e.target.closest('[data-pdrag]');
  if (pd) { stepDragStart(e, pd.dataset.pdrag, true); return; }
  if (e.target.closest('.steplist, .inlog')) return; // the checklist and the log form never start a card gesture
  const ptabEl = e.target.closest('#pane-plan .ptab[data-ptab]');
  if (ptabEl) { if (e.button === 0 && ptabEl.dataset.ptab !== 'today') tabDown(e, ptabEl); return; } // MR-46
  const prw0 = e.target.closest('#planlist .prow');
  if (prw0) { if (e.button === 0 && !e.target.closest('button,input,select,a,label,.steplist')) planDown(e, prw0); return; } // PLD-1; MR-38: the row's checklist is not a row gesture
  const ghEl = e.target.closest('#tasklist .bucket > .group > .gh');
  if (ghEl) { if (e.button === 0) groupDown(e, ghEl); return; } // 0.1.13 change 1: a group's header lifts the whole group
  const sw = e.target.closest('.sw[data-id]');
  if (!sw || e.target.closest('button,input,select,a,label')) return;
  if (e.button !== 0) return;
  const mouse = lastPointerType === 'mouse';
  G = { g: C.gestureStart(e.clientX, e.clientY, { mouse }), sw, cardEl: sw.querySelector('.card'), id: sw.dataset.id, pid: e.pointerId, x: e.clientX, y: e.clientY };
  if (mouse) { e.preventDefault(); return; } // no text selection; the mouse needs no hold, the drag starts when it moves
  const mine = G;
  G.timer = setTimeout(() => { if (G !== mine) return; G.g = C.gestureHold(G.g); if (G.g.mode === 'drag') { startDrag(); if (G && G.clone) moveDrag(G.x, G.y); } }, C.HOLD_MS);
}
const dragItem = (n, inGroup) => !!n && (n.matches('.sw[data-id]') || (!inGroup && n.matches('.group')));
function neighbour(el, dir, skip) { let n = el[dir]; while (n && (n === skip || n.classList.contains('drag-placeholder') || !dragItem(n, false))) n = n[dir]; return n; }
function startDrag() {
  clearSelection(); // MR-34
  const sw = G.sw;
  if (sw.dataset.noswipe || sw.dataset.resting) { G.g = Object.assign({}, G.g, { mode: 'none' }); return; } // archived and resting cards don't reorder
  const r = sw.getBoundingClientRect();
  const cl = sw.cloneNode(true); cl.removeAttribute('data-id'); cl.classList.add('drag-clone');
  Object.assign(cl.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  document.body.appendChild(cl);
  const ph = document.createElement('div'); ph.className = 'drag-placeholder'; ph.style.height = r.height + 'px';
  const was = [neighbour(sw, 'previousElementSibling', sw), neighbour(sw, 'nextElementSibling', sw), sw.parentNode];
  sw.parentNode.insertBefore(ph, sw); sw.style.display = 'none';
  Object.assign(G, { clone: cl, ph, was, offX: G.g.x0 - r.left, offY: G.g.y0 - r.top, bucket: sw.closest('.bucket') || sw.parentNode, box: sw.parentNode, grpHit: null });
  if (G.x == null) { G.x = G.g.x0; G.y = G.g.y0; }
  const tick = () => { if (!G || !G.clone) return; const sp = edgeSpeed(G.y); if (sp) { scrollBy(0, sp); moveDrag(G.x, G.y); } G.raf = requestAnimationFrame(tick); };
  G.raf = requestAnimationFrame(tick); // 0.1.14 bug 5: cards scroll the list near its edges too, like groups
  buzz(); // feedback that the drag has started
  try { sw.setPointerCapture(G.pid); } catch (err) { /* ignore */ }
}
function moveDrag(x, y) {
  G.clone.style.left = (x - G.offX) + 'px'; G.clone.style.top = (y - G.offY) + 'px';
  clearMarks(); G.grpHit = null;
  const el = document.elementFromPoint(x, y);
  const grp = el && !G.sw.dataset.pinned ? el.closest('.group[data-grp]') : null;
  let box;
  if (grp && G.bucket.contains(grp)) {
    if (S.device.collapsed[grp.dataset.grp]) { grp.classList.add('drop'); G.grpHit = grp; G.ph.style.display = 'none'; return; }
    box = grp;
  } else if (el && G.bucket.contains(el)) box = G.bucket;
  else { // off the list: keep the gap where it was going, like the old app; but above or below the section it goes to the section's
    // own top or bottom slot (0.1.14 bug 5: it stayed inside the open group it last passed, so the top slot was out of reach)
    const br = G.bucket.getBoundingClientRect();
    box = y < br.top || y > br.bottom ? G.bucket : G.box;
  }
  G.box = box; G.ph.style.display = '';
  const inGroup = box !== G.bucket;
  const items = [...box.children].filter(c => c !== G.sw && c !== G.ph && dragItem(c, inGroup));
  let next = items.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
  if (next) { if (G.ph.nextElementSibling !== next) box.insertBefore(G.ph, next); return; }
  const last = items[items.length - 1];
  if (last) last.after(G.ph); else if (inGroup) box.querySelector(':scope > .gh').after(G.ph); else box.appendChild(G.ph);
}
// 0.1.13 change 1: drag a whole group by its header within its section (One-time, Daily, Recurring, Evergreen). Same feel as
// cards (DRG-1): the mouse drags as soon as it moves, a finger after the ~0.4 s hold; a quick tap still opens / closes it.
// A copy follows the pointer, a line shows where it lands (never inside another group), and the page scrolls near its edges.
/** 0.1.14 bug 1: the bottom tab bar (and the timer bar) are position:fixed to the layout viewport. With the keyboard up, iOS
 *  (most of all a home-screen app) pans the visual viewport to keep the field in view and can then draw those fixed-bottom bars
 *  on top of the keyboard. So while a text field has the keyboard, body.kbd hides them (they would be behind the keyboard
 *  anyway). Keyboard = a typing field is focused and either the visible area shrank (any phone) or the device has no hover
 *  (iOS reports no resize at all sometimes). 0.1.15 change 1 (Isabella): that is ALL it does: nothing else changes size or
 *  moves when the keyboard opens or closes (0.1.14 also fitted popups above the keyboard and scrolled the field; removed: the
 *  keyboard simply covers what is under it, and the browser itself keeps the focused field in view). */
const KBD_FIELD = 'textarea, [contenteditable=""], [contenteditable="true"], input:not([type]), input[type="text"], input[type="number"], input[type="search"], input[type="email"], input[type="tel"], input[type="url"], input[type="password"]';
function kbdSync() {
  const a = document.activeElement, vv = window.visualViewport, b = document.body;
  if (!b) return;
  const typing = !!(a && a.matches && a.matches(KBD_FIELD) && !a.disabled && !a.readOnly);
  const shrunk = !!vv && vv.height < innerHeight - 120;
  const on = typing && (shrunk || (window.matchMedia && matchMedia('(hover: none)').matches));
  b.classList.toggle('kbd', on);
}
let GG = null;
function groupDown(e, head) {
  const grp = head.parentNode, mouse = lastPointerType === 'mouse';
  GG = { g: C.gestureStart(e.clientX, e.clientY, { mouse, noSwipe: true }), grp, head, key: grp.dataset.grp, type: grp.dataset.type, name: grp.dataset.gname, bucket: grp.parentNode, pid: e.pointerId, x: e.clientX, y: e.clientY };
  if (mouse) { e.preventDefault(); return; }
  const mine = GG;
  GG.timer = setTimeout(() => { if (GG !== mine) return; GG.g = C.gestureHold(GG.g); if (GG.g.mode === 'drag') { groupDragStart(); groupDragMove(GG.x, GG.y); } }, C.HOLD_MS);
}
const gItems = (box, skip) => [...box.children].filter(c => c !== skip && !c.classList.contains('gdrop-line') && (c.matches('.sw[data-id]') || c.matches('.group')));
function groupDragStart() {
  clearSelection();
  const grp = GG.grp, r = grp.getBoundingClientRect();
  const cl = grp.cloneNode(true); cl.removeAttribute('data-grp'); cl.classList.add('drag-clone', 'gdrag-clone');
  Object.assign(cl.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', maxHeight: Math.min(r.height, 220) + 'px', overflow: 'hidden' });
  document.body.appendChild(cl);
  const line = document.createElement('div'); line.className = 'gdrop-line';
  const items = gItems(GG.bucket, null), i0 = items.indexOf(grp);
  GG.was = [items[i0 - 1] || null, items[i0 + 1] || null];
  grp.parentNode.insertBefore(line, grp); grp.style.display = 'none';
  Object.assign(GG, { clone: cl, line, offX: GG.g.x0 - r.left, offY: GG.g.y0 - r.top });
  buzz();
  try { GG.head.setPointerCapture(GG.pid); } catch (err) { /* ignore */ }
  const tick = () => { if (!GG || !GG.clone) return; const sp = edgeSpeed(GG.y); if (sp) { scrollBy(0, sp); groupDragMove(GG.x, GG.y); } GG.raf = requestAnimationFrame(tick); };
  GG.raf = requestAnimationFrame(tick); // near the top or bottom edge the page scrolls, faster the closer the finger
}
function groupDragMove(x, y) {
  GG.clone.style.left = (x - GG.offX) + 'px'; GG.clone.style.top = (y - GG.offY) + 'px';
  const items = gItems(GG.bucket, GG.grp); // only the section's own top-level items: never inside a group
  let next = items.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
  if (next) { if (GG.line.nextElementSibling !== next) GG.bucket.insertBefore(GG.line, next); }
  else { const last = items[items.length - 1]; if (last && last.nextElementSibling !== GG.line) last.after(GG.line); }
}
function groupPointerMove(e) {
  GG.x = e.clientX; GG.y = e.clientY;
  GG.g = C.gestureMove(GG.g, e.clientX, e.clientY);
  if (GG.g.mode === 'drag') { if (!GG.clone) groupDragStart(); groupDragMove(e.clientX, e.clientY); return; }
  if (GG.g.mode !== 'pending') { clearTimeout(GG.timer); GG = null; } // a finger moving before the hold scrolls the page
}
function groupGestureEnd() {
  const cur = GG; GG = null; clearTimeout(cur.timer); cancelAnimationFrame(cur.raf);
  if (cur.clone) cur.clone.remove();
  cur.grp.style.display = '';
  return cur;
}
function groupPointerUp(e) {
  const action = C.gestureEnd(GG.g), dragged = !!GG.clone;
  let prev = null, next = null;
  if (dragged) { const items = gItems(GG.bucket, GG.grp), at = [...GG.bucket.children].indexOf(GG.line); prev = items.filter(c => [...GG.bucket.children].indexOf(c) < at).pop() || null; next = items.find(c => [...GG.bucket.children].indexOf(c) > at) || null; GG.line.remove(); }
  const cur = groupGestureEnd();
  if (!dragged || action !== 'drop') return; // a tap: the click handler opens / closes the group (TASK-38)
  dragJustEnded = Date.now();
  if (outsideList(e, cur.bucket)) return refused(); // 0.1.14 change 8: away from its section (another section, a bar): nothing moves
  if (prev === cur.was[0] && next === cur.was[1]) return; // put back where it was
  const pr = itemRef(prev), nx = itemRef(next); // 0.1.14 change 7: One-time is in her own order, so dated tasks are neighbours like any
  // 0.1.14 change 7: sorted "by due", nothing moves and her own order is left as it was; a toast says why (Use custom)
  if (byDue(cur.type)) { toast(dueMsg(cur.type), { action: dueAction(cur.type) }); return; }
  // 0.1.14 change 6: moving a group is a plain reorder: no toast
  act('group-move', () => C.placeGroup(S.db, cur.key, cur.type, pr, nx, new Date(), tabView()), null);
}
function onPointerMove(e) {
  if (GG) return groupPointerMove(e);
  if (MD) return metricDragMove(e);
  if (SD) return stepDragMove(e);
  if (TG) return tabPointerMove(e);
  if (PG) return planPointerMove(e);
  if (!G) return;
  G.x = e.clientX; G.y = e.clientY;
  G.g = C.gestureMove(G.g, e.clientX, e.clientY);
  if (G.g.mode === 'drag') {
    if (!G.clone) { startDrag(); if (!G.clone) return; } // the mouse starts dragging on its first few pixels
    moveDrag(e.clientX, e.clientY); return;
  }
  if (G.g.mode !== 'pending') clearTimeout(G.timer);
  if (G.g.mode === 'swipe' && !G.sw.dataset.noswipe && !G.sw.dataset.resting) {
    const dx = Math.max(-80, Math.min(80, G.g.dx)); // MR-33 (old app): the card moves at most 80 px, showing a strip; past 50 px on release the action runs and it snaps back
    G.cardEl.style.transition = 'none'; G.cardEl.style.transform = 'translateX(' + dx + 'px)';
    G.sw.querySelector('.lay.plan').style.opacity = dx > 0 ? 1 : 0; // MR-33: solid from the first pixel, so nothing pale shows under the card's corners
    G.sw.querySelector('.lay.pin').style.opacity = dx < 0 ? 1 : 0;
  }
}
// While a card is lifted, stop the page from scrolling under the finger (the card allows vertical panning otherwise).
function onTouchMove(e) { if ((GG && GG.g.mode === 'drag') || MD || (G && G.g.mode === 'drag') || (PG && PG.g.mode === 'drag') || (TG && TG.drag)) e.preventDefault(); }
function endGesture() {
  const cur = G; G = null;
  clearTimeout(cur.timer); cancelAnimationFrame(cur.raf);
  if (cur.clone) cur.clone.remove();
  if (cur.ph) cur.ph.remove();
  cur.sw.style.display = '';
  clearMarks();
  if (cur.cardEl) { cur.cardEl.style.transition = 'transform .2s'; cur.cardEl.style.transform = ''; }
  cur.sw.querySelectorAll('.lay').forEach(l => { l.style.opacity = 0; });
  return cur;
}
/** 0.1.23 (Isabella: a second finger left the dragged row stuck in midair): every drag and hold here ends without applying
 *  anything. Used for a second touch, touchcancel, pointercancel, the window losing focus, the page going hidden, and any tap
 *  (a tab or screen switch) while a drag is still open. The item goes back where it was, nothing is saved, and any leftover
 *  copy, gap or line is removed from the page. */
const dragActive = () => !!(G || GG || PG || TG || MD || SD);
function cancelDrags() {
  const was = dragActive();
  if (GG) { if (GG.line) GG.line.remove(); groupGestureEnd(); }
  if (TG) tabGestureEnd();
  if (PG) planGestureEnd();
  if (G) endGesture();
  if (MD) { const cur = MD; MD = null; cur.row.classList.remove('dragging'); if (S.tab === 'more') renderMore(); } // its row moved live: draw the saved order again
  if (SD) { const cur = SD; SD = null; cur.row.classList.remove('lifted'); cur.list.querySelectorAll('.drop-before,.drop-after').forEach(r => r.classList.remove('drop-before', 'drop-after')); }
  clearTimeout(lp);
  clearMarks();
  document.querySelectorAll('.drag-clone, .drag-placeholder, .gdrop-line, #planlist h4.also.tmp').forEach(x => x.remove());
  if (was) dragJustEnded = Date.now(); // the click the browser may still send is not a tap
}
function onPointerUp(e) {
  if (GG) return groupPointerUp(e);
  if (MD) return metricDragEnd(e);
  if (SD) return stepDragEnd(e);
  if (TG) return tabPointerUp(e);
  if (PG) return planPointerUp(e);
  if (!G) return;
  const action = C.gestureEnd(G.g);
  const dropAt = action === 'drop' && G.clone ? placeholderTarget() : null;
  const cur = endGesture();
  const t = S.db.tasks[cur.id];
  if (action === 'drop') { // 0.1.14 change 8: released away from its own section, nothing moves and a toast says so
    dragJustEnded = Date.now();
    if (cur.clone && outsideList(e, cur.bucket)) return refused();
    if (dropAt) doDrop(t, dropAt); return;
  }
  if (action === 'tap') { if (Date.now() - dragJustEnded > AFTER_DROP_MS) openDetail(cur.id); return; } // TASK-28, MN-5, C10
  if (cur.sw.dataset.noswipe || cur.sw.dataset.resting) return;
  if (action === 'swipe-right') { buzz(); addToPlan(t); } // TASK-30
  if (action === 'swipe-left') { buzz(); togglePin(t); } // TASK-31
}
/** 0.1.14 change 8: a drop that can't be applied, so the item snaps back, always says why. Released outside the list it can
 *  move in (another section, the header, the tab bar ...) with nothing changed: "Can't move it there". The list's own heading
 *  (just above it) counts as inside. A drop back on its own spot is not a refusal and stays quiet. */
function refused(msg, action) { toast(msg || 'Can\'t move it there', action ? { action } : undefined); }
/** Released away from the list the item moves in: over the top bar or the tab bar, or outside the list's box (its heading and
 *  a small margin count as inside), e.g. over another section. */
function outsideList(e, box) {
  if (!e || !box) return false;
  const x = e.clientX, y = e.clientY, el = document.elementFromPoint(x, y);
  if (el && el.closest('header, nav, #tbar')) return true;
  const r = box.getBoundingClientRect(), head = box.previousElementSibling, top = head && head.matches('h4, .sortline') ? head.getBoundingClientRect().top : r.top;
  return y < top - 8 || y > r.bottom + 24 || x < r.left - 24 || x > r.right + 24;
}
function refuseIfOutside(e, box) { if (outsideList(e, box)) refused(); }
function clearMarks() { document.querySelectorAll('.drop,.drop-before,.drop-after').forEach(x => x.classList.remove('drop', 'drop-before', 'drop-after')); }
// Where the gap is decides the drop: just after the item above it, or else just before the item below it.
function placeholderTarget() {
  if (G.grpHit) return { kind: 'grp', name: G.grpHit.dataset.gname };
  const ph = G.ph, box = ph.parentNode;
  if (!box) return null;
  const prev = neighbour(ph, 'previousElementSibling', G.sw), next = neighbour(ph, 'nextElementSibling', G.sw);
  if (box === G.was[2] && prev === G.was[0] && next === G.was[1]) return null; // put back where it was: nothing changes
  const inGroup = box.matches('.group'), pinned = !!G.sw.dataset.pinned;
  const ref = prev || next, after = !!prev;
  if (!ref) return inGroup ? { kind: 'grp', name: box.dataset.gname } : null;
  let tid = ref.dataset.id;
  const me0 = S.db.tasks[G.id];
  if (!inGroup && !pinned) { // 0.1.14 bug 5: at the top level a card goes between its two neighbours' own numbers, groups' places included
    return { kind: 'key', type: me0.type, prev: itemRef(prev), next: itemRef(next) };
  }
  if (ref.matches('.group')) { // beside a group, not in it: next to its first or last member
    const me = S.db.tasks[G.id], k = ref.dataset.grp;
    const mem = Object.values(S.db.tasks).filter(x => C.live(x) && x.id !== me.id && x.type === me.type && C.groupKey(x.group) === k).sort((a, b) => a.order - b.order);
    if (!mem.length) return null;
    tid = (after ? mem[mem.length - 1] : mem[0]).id;
  }
  const t = S.db.tasks[tid];
  return { kind: 'row', t, after, pinned, group: pinned ? null : inGroup ? t.group : '' };
}
function doDrop(me, tgt) {
  // 0.1.14 change 6: a toast (with Undo) only when the card goes into or out of a group; a plain reorder shows none
  const from = me.group || '', to = tgt.kind === 'grp' ? tgt.name : tgt.kind === 'key' ? '' : tgt.group === null ? from : (tgt.group || '');
  const moved = C.groupKey(from) === C.groupKey(to) ? null : to ? 'Moved ' + me.name + ' to ' + to : 'Moved ' + me.name + ' out of ' + from;
  if (tgt.kind === 'grp') { act('group', () => C.setGroup(S.db, me.id, tgt.name, new Date()), moved); return; }
  if (!tgt.pinned && byDue(me.type)) { // 0.1.14 change 7: a section sorted "by due" keeps that order: her own order is left as it
    // was (it shows again on "custom"); only a move into or out of a group is real. Recurring and One-time alike.
    if (moved) act('group', () => C.setGroup(S.db, me.id, to, new Date()), moved); else toast(dueMsg(me.type), { action: dueAction(me.type) });
    return;
  }
  if (tgt.kind === 'key') { act('move', () => C.placeTask(S.db, me.id, tgt.type, tgt.prev, tgt.next, new Date(), tabView()), moved); return; }
  act('move', () => {
    if (tgt.group !== null && C.groupKey(me.group) !== C.groupKey(tgt.group)) C.update(S.db, 'tasks', me.id, { group: tgt.group || '' }); // TASK-35
    C.reorder(S.db, me.id, tgt.t.id, tgt.after, tgt.pinned, new Date()); // writes the moved task only (TASK-36, no C11)
  }, moved);
}
// 0.1.14 bug 5 helpers. Recurring sorted "by due" keeps its due order, whatever is dragged.
function itemRef(el) { return !el ? null : el.matches('.group') ? { group: el.dataset.grp } : { task: el.dataset.id }; }
// TASK-17 / 0.1.14 change 7: the sort switch of Recurring and One-time, the same button. Isabella: the choice SYNCS, so it is a
// field of the synced settings record (settings.recurSort / settings.oneSort; each field keeps its own rev, so the newer
// choice wins and a copy without the field never resets it). Until she first taps it after the update, Recurring keeps this
// device's old choice (dbeta.device) and One-time is "custom"; nothing is written at start-up, so no device overrides another.
function sortKey(type) { return type === 'recurring' ? 'recurSort' : type === 'one-time' ? 'oneSort' : null; }
function sortVal(type) { const k = sortKey(type), v = k && S.db.settings[k]; return v === 'due' || v === 'custom' ? v : type === 'recurring' ? (S.device.recurSort || 'due') : 'custom'; }
function setSort(type, v) { if (sortVal(type) !== v || S.db.settings[sortKey(type)] !== v) act('sort', () => C.update(S.db, 'settings', 'settings', { [sortKey(type)]: v }, new Date()), null); }
function sortBtn(type) { return '<button class="sortsw" data-act="sort" data-sort="' + type + '">↕️ ' + (sortVal(type) === 'due' ? 'by due' : 'custom') + '</button>'; }
function sortOpts() { return { recurSort: sortVal('recurring'), oneSort: sortVal('one-time') }; }
function tabView() { return { day: S.viewDay, opts: sortOpts() }; } // the Tasks tab as drawn, for a drop's neighbours
function byDue(type) { return !!sortKey(type) && sortVal(type) === 'due'; }
const dueMsg = type => 'Can\'t move here: ' + C.TYPE_LABEL[type] + ' is sorted by due'; // 0.1.14 change 8 wording
const dueAction = type => ({ label: 'Use custom', fn: () => setSort(type, 'custom') });
/** 0.1.14 bug 5: page scroll speed for a drag held near an edge. The zones start at the visible list's edges: below the sticky
 *  top bar (about 140 px tall; the old 60 px zone sat inside it, so a held item could never scroll the list up) and above the
 *  tab bar. Faster the deeper the finger. */
function edgeSpeed(y) {
  const hd = document.querySelector('header'), nv = document.querySelector('nav');
  const top = (hd ? hd.getBoundingClientRect().bottom : 0) + 48, bot = (nv && nv.offsetParent !== null ? nv.getBoundingClientRect().top : innerHeight) - 48;
  return y < top ? -Math.min(30, Math.ceil((top - y) / 3)) : y > bot ? Math.min(30, Math.ceil((y - bot) / 3)) : 0;
}
// chips: tap switches, long-press adds (TASK-4)
let lp = null, lpFired = false;
function chipDown(el) { lpFired = false; clearTimeout(lp); if (el.dataset.pcat || el.dataset.hcat || el.dataset.key === 'all' || el.dataset.row === 'archived') return; lp = setTimeout(() => { lpFired = true; buzz(); chipAct(el, true); }, 500); }
/** 0.1.26 change 2: a tap on the bottom tab already shown puts that tab's own screen state back to how the app opens it.
 *  Screen state only, never data; the timer and the other tabs are left as they are. */
function resetTab(tab) {
  if (tab === 'tasks') {
    S.F = { cats: [], types: [], archived: false }; S.q = ''; S.expanded = {}; const s = $('search'); if (s) s.value = '';
    Object.keys(S.openSteps).forEach(k => { if (!/^p:/.test(k)) delete S.openSteps[k]; }); // Tasks cards' steps; plan rows use "p:" keys
  } else if (tab === 'plan') {
    S.ptab = 'today'; S.pcat = 'all'; S.offPlans = false; S.revealOff = false; S.planScroll = {};
    Object.keys(S.openSteps).forEach(k => { if (/^p:/.test(k)) delete S.openSteps[k]; });
  } else if (tab === 'history') {
    S.hOpen = false; S.hq = ''; S.hLimit = 100; S.hClose = false; S.hcat = 'all'; S.hDay = today(); S.hSel = true; S.hmonth = null;
  } else if (tab === 'more') { S.insMode = undefined; S.tqOpen = null; }
}
function chipAct(el, multi) { S.F = C.applyChip(S.F, el.dataset.row, el.dataset.key, multi); renderTasksBody(); }

// ---------------------------------------------------------------- one delegated click handler
function onClick(e) {
  if (!e.target.closest('#ctx')) hideCtx();
  const t = e.target;
  if (t.closest('#sheet-bg')) return closeSheet(); // NAV-7
  const wk = t.closest('#pane-more [data-wks]');
  if (wk) { const v = wk.dataset.wks === 'sun' ? 'sun' : 'mon'; if (v !== (S.db.settings.weekStart === 'sun' ? 'sun' : 'mon')) act('week-start', () => C.update(S.db, 'settings', 'settings', { weekStart: v, calStart: C.calStart(S.db) }, new Date()), 'Weeks now start on ' + (v === 'sun' ? 'Sunday' : 'Monday')); return; } // H0, A4; 0.1.21 change 5: the calendars keep theirs
  const cl = t.closest('#pane-more [data-cals]');
  if (cl) { const v = cl.dataset.cals === 'sun' ? 'sun' : 'mon'; if (v !== C.calStart(S.db)) act('cal-start', () => C.update(S.db, 'settings', 'settings', { calStart: v }, new Date()), 'Calendars now start on ' + (v === 'sun' ? 'Sunday' : 'Monday')); return; } // 0.1.21 change 5
  if (t.closest('#spill')) return openSyncSettings(); // Q2: the pill opens Settings → Sync
  if (t.closest('[data-rmfix]')) { S.tab = 'more'; S.more = 'settings'; render(); const c = $('rm_card'); if (c && c.scrollIntoView) c.scrollIntoView({ block: 'start' }); return; } // REM-12
  const rmb = t.closest('#pane-more [data-rm]'); if (rmb) { const k = rmb.dataset.rm; if (k === 'here') return remindersHere(false); if (k === 'key') { const v = ($('rm_key').value || '').trim(); if (v && !/^[A-Za-z0-9_-]{80,100}$/.test(v)) return toast('That doesn\'t look like a reminder public key'); C.setShared(S.db, 'vapidPublic', v, new Date()); save(); render(); return toast(v ? '🔔 Reminder key saved' : 'Reminder key removed'); } return pushAction(k); }
  const sy = t.closest('#pane-more [data-sy]'); if (sy) { const k = sy.dataset.sy; return k === 'setup' ? openSyncSetup(false) : k === 'change' ? openSyncSetup(true) : k === 'forget' ? openSyncForget() : k === 'rename' ? openSyncRename() : syncKick('now'); }
  if (t.closest('#pane-more [data-upd]')) return updateNow(); // 0.1.11 change 1
  if (t.closest('#pane-more [data-bulk]')) return openBulkAdd(); // 0.1.12 change 3
  if (t.closest('#pane-more [data-reset]')) return openReset(); // 0.1.16 change 1
  const xp = t.closest('#pane-more [data-xp]'); if (xp) return xp.dataset.xp === 'backup' ? downloadBackup() : openExport(xp.dataset.xp); // EXP-1..4
  const sa = t.closest('[data-saway]'); if (sa) return awayAction(sa.dataset.saway); // WB-1: Away in Settings
  if (t.closest('[data-awayopen]')) return openAway(); // Q15: change the end date
  if (t.closest('[data-awayend]')) return endAwayNow();
  if (t.closest('[data-mxopen]')) { // PLAN-12: the check-in card opens Metrics on the viewed day
    S.tab = 'more'; S.more = 'metrics'; S.mxEdit = false; render();
    // Isabella (Dec 2): it lands at the top, at the ratings, never at the Plan's scroll position; if the first metric still to
    // rate is below the screen, it is brought into view (NAV-3's per-tab memory still applies to the tab bar)
    window.scrollTo(0, 0);
    const c = [...document.querySelectorAll('#pane-more [data-mxcard]')].find(x => !x.querySelector('.mxface.on'));
    if (c && c.getBoundingClientRect().bottom > window.innerHeight) c.scrollIntoView({ block: 'center' });
    return;
  }
  if (S.tab === 'more' && S.more === 'metrics' && t.closest('#pane-more') && metricsClick(t)) return;
  if (S.tab === 'more' && S.more === 'techniques' && t.closest('#pane-more') && techniquesClick(t)) return;
  const im = t.closest('#pane-more [data-imode]'); if (im) { S.insMode = im.dataset.imode; return renderMore(); } // Q3: kept while the app is open
  const pc = t.closest('[data-pcat]'); if (pc) { S.pcat = pc.dataset.pcat; return renderPlan(); } // PLAN-2
  if (t.closest('[data-pnew]')) return openPlanForm(null); // PLAN-14
  if (t.closest('[data-pmenu]')) return openPlanMenu(S.ptab); // PLAN-18
  if (t.closest('[data-padd]')) return openPlanPicker(S.ptab);
  if (t.closest('[data-poff]')) { // MR-45: show or tuck away the plans that don't run today
    const offSel = S.ptab !== 'today' && S.db.plans[S.ptab] && !C.planActiveOn(S.db.plans[S.ptab], S.viewDay);
    const open = !!S.offPlans || offSel; S.offPlans = !open; S.revealOff = !open; if (open && offSel) S.ptab = 'today';
    return renderPlan();
  }
  const pt = t.closest('[data-ptab]'); if (pt && Date.now() - dragJustEnded < AFTER_DROP_MS) return; // MR-46: the click after a tab drop
  if (pt) { S.ptab = pt.dataset.ptab; closeInlineLog(); return renderPlan(); } // PLAN-3
  const hc0 = t.closest('[data-hcat]'); if (hc0) { S.hcat = hc0.dataset.hcat; return renderHistory(); } // HIST-5/6, before the Tasks chips' own handler
  const chipEl = t.closest('.chip:not([data-pkcat])');
  if (chipEl) { clearTimeout(lp); if (lpFired) { lpFired = false; return; } chipAct(chipEl, e.ctrlKey || e.metaKey); return; }
  const nav = t.closest('#nav button');
  if (dragActive()) cancelDrags(); // 0.1.23: a tap (a tab or screen switch) while a drag is still open ends it first
  if (nav) {
    if (nav.dataset.tab === S.tab) { // NAV-5; 0.1.26 change 2: the tab goes back to how it looks when the app opens
      if (inlineLog && inlineLog.isConnected && [...inlineLog.querySelectorAll('input,textarea')].some(i => i.value !== i.defaultValue)) return; // a log form with typed input stays open, untouched
      closeInlineLog(); resetTab(S.tab); window.scrollTo(0, 0); if (S.tab === 'more') S.more = 'menu';
    }
    const toH = nav.dataset.tab === 'history';
    if (toH && (S.tab === 'history' || !S.hLeftAt || Date.now() - S.hLeftAt > 60000)) S.hmonth = null; // NAV-5 / NAV-6: back to the viewed day's month, that day selected
    if (S.tab === 'history' && !toH) S.hLeftAt = Date.now();
    const from = S.tab, to = nav.dataset.tab;
    if (from !== to) { // NAV-3: each tab keeps its scroll position; back within a minute returns there, later starts at the top
      S.tabScroll = Object.assign({}, S.tabScroll, { [from]: { y: window.scrollY, at: Date.now() } });
      const k = S.tabScroll[to]; S.tab = to; render();
      window.scrollTo(0, k && Date.now() - k.at <= 60000 ? k.y : 0); return;
    }
    S.tab = to; render(); window.scrollTo(0, 0); return; // the same tab again (a different one returned above)
  }
  if (t.closest('[data-jump]')) return openJump('day'); // I
  if (t.closest('[data-hjump]')) return openJump('month'); // I
  if (t.closest('[data-htoday]')) { S.hmonth = null; S.hSel = true; S.hDay = today(); return renderHistory(); } // WB-3: back to today's month, today selected
  if (t.closest('[data-hsearch]')) { if (!S.hOpen) { S.hOpen = true; S.hq = ''; S.hLimit = 100; renderHistory(); } const q = $('hq'); if (q) q.focus(); return; } // 0.1.25: focus in the tap, so the keyboard opens
  if (t.closest('[data-hmore]')) { S.hLimit = (S.hLimit || 100) + 100; return renderHistory(); }
  const hg = t.closest('[data-hgo]'); if (hg) { S.hOpen = false; S.hq = ''; S.hSel = true; S.hDay = hg.dataset.hgo; S.hmonth = S.hDay.slice(0, 8) + '01'; renderHistory(); window.scrollTo(0, 0); return; } // a result opens its day
  const hd = t.closest('[data-hday]'); if (hd) { S.hSel = true; S.hDay = hd.dataset.hday; return renderHistory(); } // HX-5: a square picks History's day (P-BUG-7: not the app's viewed day)
  const hm = t.closest('[data-hmonth]'); if (hm) { S.hmonth = hm.dataset.hmonth; S.hSel = false; return renderHistory(); } // HIST-1: changing month clears the selection
  const hc = t.closest('[data-hcat]'); if (hc) { S.hcat = hc.dataset.hcat; return renderHistory(); } // HIST-5/6: kept in memory, All on reload
  const he = t.closest('#pane-history [data-hentry]'); if (he) return openEntryEdit(he.dataset.hentry, () => render()); // HIST-19: the shared popup
  const hs = t.closest('#pane-history [data-hsess]'); if (hs) return openSessionSheet(hs.dataset.hsess);
  const day = t.closest('[data-day]');
  if (day && !day.disabled) return setViewDay(C.addDays(S.viewDay, +day.dataset.day));
  if (t.closest('[data-back-today]')) return setViewDay(today());
  if (t.closest('[data-iwas]')) { const d = S.viewDay, was = C.awayOn(S.db, d); return act('away-day', () => C.toggleAwayDay(S.db, d, today(), new Date()), (was ? 'Not away on ' : 'Away on ') + C.fmtDay(d, today())); } // 0.1.23 change 2
  const stp = t.closest('[data-step]');
  if (stp) { // CHK-2: a step tick is its own undoable record and never completes the task
    const [tid, sid] = stp.dataset.step.split('|');
    stepAct('step', () => C.toggleStep(S.db, tid, sid, S.viewDay, new Date()), null); return;
  }
  const srn = t.closest('[data-srename]');
  if (srn) { S.renaming = srn.dataset.srename; rerenderSteps(); return; }
  const srm = t.closest('[data-sremove]');
  if (srm) { const [tid, sid] = srm.dataset.sremove.split('|'); stepAct('step-remove', () => C.removeStep(S.db, tid, sid, new Date()), 'Step removed'); return; }
  const sb = t.closest('[data-steps]');
  if (sb) { S.openSteps[sb.dataset.steps] = !S.openSteps[sb.dataset.steps]; return S.tab === 'plan' ? renderPlan() : renderTasksBody(); }
  if (t.closest('#sheet')) return; // sheets bind their own handlers
  const tpa = t.closest('[data-tptsadj], [data-ptptsadj]'); // MR-58: adjust the points by hand, or back to automatic
  if (tpa && S.device.timer) { const st = S.device.timer, now = Date.now(), k = tpa.dataset.tptsadj || tpa.dataset.ptptsadj;
    if (tpa.dataset.ptptsadj) { const id = st.plan && st.plan.cur, cur = id && S.db.tasks[id]; if (cur) timerSave(C.planTimerSetPoints(st, id, k === 'auto' ? null : Math.max(0, C.planItemPoints(cur, C.planItem(st, id, now)) + +k))); }
    else timerSave(C.timerSetPoints(st, k === 'auto' ? null : Math.max(0, C.timerPoints(S.db, st, now) + +k)));
    return render(); }
  const swb = t.closest('[data-sw]'); if (swb) return timerAction(swb.dataset.sw);
  const ptb = t.closest('[data-pt]'); if (ptb) return planTimerAction(ptb.dataset.pt, ptb.dataset.id);
  if (t.closest('[data-prun]')) return startPlanTimer(S.ptab); // PTMR-1 (PLD-4 ends: ▶ is shown now)
  if (t.closest('#tbar')) { S.timerFrom = { tab: S.tab, more: S.more }; S.tab = 'more'; S.more = timerScreen(S.device.timer); return render(); } // TBAR-3
  if (t.closest('[data-tback]')) { const f = S.timerFrom || { tab: 'more', more: 'menu' }; S.timerFrom = null; S.tab = f.tab; S.more = f.tab === 'more' && f.more && !/^(stopwatch|pomodoro|plantimer)$/.test(f.more) ? f.more : 'menu'; return render(); } // MR-19: More reopens on its menu later
  const psl = t.closest('#planlist [data-psleep]'); if (psl) return openDetail(psl.dataset.psleep); // Change 8: "Hidden today (tap to undo)" is there
  if (t.closest('#planlist .steplist')) return; // 0.1.19 change 1: the row's checklist ("+ Add step", renaming a step) never opens the row popup
  const prw = t.closest('#planlist .prow');
  if (prw && !t.closest('.inlog') && Date.now() - dragJustEnded < AFTER_DROP_MS) return;
  if (prw && !t.closest('.inlog')) { // Plan rows: ✓ ticks (PLAN-24) or, when already done, asks (PLAN-25); the rest of the row opens its popup
    if (t.closest('[data-ck]')) return prw.classList.contains('done') ? openDoneSheet(prw.dataset.prow, prw.dataset.plan) : tick(prw.dataset.prow);
    return planRowTap(prw);
  }
  const ck = t.closest('[data-ck]'); if (ck) return tick(ck.dataset.ck);
  const a = t.closest('[data-act]');
  if (a) {
    if (a.dataset.act === 'add') return openAdd();
    if (a.dataset.act === 'quick') return openQuickLog();
    if (a.dataset.act === 'sort') { const ty = a.dataset.sort || 'recurring'; return setSort(ty, sortVal(ty) === 'due' ? 'custom' : 'due'); } // TASK-17; 0.1.14 change 7: One-time too, synced
  }
  const gs = t.closest('[data-gskip]'); if (gs) return groupMarks(gs.dataset.gskip, 'skip');
  const ghd = t.closest('[data-ghide]'); if (ghd) return groupMarks(ghd.dataset.ghide, 'hide');
  const gh = t.closest('[data-gh]');
  if (gh && Date.now() - dragJustEnded > 150) { const k = gh.dataset.gh; if (S.device.collapsed[k]) delete S.device.collapsed[k]; else S.device.collapsed[k] = 1; saveDevice(); return renderTasksBody(); } // TASK-38
  const ex = t.closest('[data-expand]'); if (ex) { S.expanded[ex.dataset.expand] = !S.expanded[ex.dataset.expand]; return renderTasksBody(); }
  const mo = t.closest('[data-more]'); if (mo) { if (/^(stopwatch|pomodoro|plantimer)$/.test(mo.dataset.more)) S.timerFrom = { tab: 'more', more: S.more }; S.more = mo.dataset.more; renderMore(); return renderTimerBar(); } // MR-19: the bar follows too
  const rs = t.closest('[data-restore]');
  if (rs) { const [coll, id] = rs.dataset.restore.split(':'); act('restore', () => (coll === 'entries' ? C.restoreEntry(S.db, id, new Date()) : C.restore(S.db, coll, id, new Date())), 'Restored'); return; } // HX-4: a session comes back with its lines
  const bk = t.closest('[data-bak]');
  if (bk) { showRestorePreview(bk.dataset.bak); return; }
  const rp = t.closest('[data-rest]');
  if (rp) { if (rp.dataset.rest === 'go') doRestore(); else { S.restorePreview = null; $('s_rest').innerHTML = ''; } return; }
  const imp = t.closest('[data-imp]');
  if (imp) { if (imp.dataset.imp === 'go') doImport(); else { S.importPreview = null; showImportPreview(); } }
}
function onChange(e) {
  if (e.target.id === 's_theme') { S.device.theme = e.target.value; saveDevice(); applyTheme(); celebrate(); render(); toast('🎨 ' + C.THEME_LABELS[e.target.value]); return; } // THM-1: applies at once, with its confetti and sound
  if (/^rm_(plan|ph|pm|pap)$/.test(e.target.id)) { // REM-14: the finish-plan reminder, off until she turns it on, 8:00 PM suggested (Q11)
    const cur = Object.assign({ on: false, time: '20:00' }, S.db.settings.remindPlan || {});
    if (e.target.id === 'rm_plan') cur.on = e.target.checked;
    else { let hh = (+$('rm_ph').value) % 12; if ($('rm_pap').value === 'PM') hh += 12; cur.time = String(hh).padStart(2, '0') + ':' + $('rm_pm').value; }
    act('remind-plan', () => C.update(S.db, 'settings', 'settings', { remindPlan: cur }, new Date()), cur.on ? '🔔 Reminder set: ' + new Date(2000, 0, 1, +cur.time.slice(0, 2), +cur.time.slice(3)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '🔕 Reminder turned off');
    return;
  }
  if (e.target.name === 'ins_batch' || e.target.id === 's_icount' || e.target.id === 's_imin') { // SET-6, INS-7
    const cur = Object.assign({ batch: true, batchCount: 5, batchMinutes: 10 }, S.db.settings.insights || {});
    if (e.target.name === 'ins_batch') cur.batch = e.target.checked;
    if (e.target.id === 's_icount') cur.batchCount = Math.max(2, Math.min(50, Math.floor(+e.target.value) || 5));
    if (e.target.id === 's_imin') cur.batchMinutes = Math.max(1, Math.min(120, Math.floor(+e.target.value) || 10));
    act('insights-rule', () => C.update(S.db, 'settings', 'settings', { insights: cur }, new Date()), cur.batch ? 'Insights leave out ' + cur.batchCount + ' or more entries within ' + cur.batchMinutes + ' minutes' : 'Insights keep batch-ticked entries');
    return;
  }
  if (e.target.id === 'mx_a' || e.target.id === 'mx_b') { S[e.target.id === 'mx_a' ? 'mxA' : 'mxB'] = e.target.value; renderMore(); return; } // MET-16
  if (e.target.dataset && e.target.dataset.mxn) { saveMetricNames(); return; }
  if (e.target.id === 's_pauto') { const on = e.target.checked; act('pomo-auto', () => C.update(S.db, 'settings', 'settings', { pomoAutoExtend: on }, new Date()), on ? 'Pomodoro: the next phase is adjusted automatically' : 'Pomodoro: asked each time'); return; } // SET-9
  if (e.target.id === 's_reset') { act('reset-hour', () => C.update(S.db, 'settings', 'settings', { resetHour: +e.target.value }, new Date()), 'Day now starts at ' + (+e.target.value === 0 ? 'midnight' : e.target.value + 'am')); S.viewDay = today(); render(); }
  if (e.target.id === 's_file') {
    const f = e.target.files[0]; if (!f) return;
    const r = new FileReader();
    r.onload = () => { S.importPreview = C.previewImport(String(r.result), { now: new Date(), deviceId: S.device.deviceId }); showImportPreview(); };
    r.onerror = () => { S.importPreview = { ok: false, error: "❌ This file can't be read" }; showImportPreview(); };
    r.readAsText(f);
  }
}
function clearSelection() { const s = window.getSelection && window.getSelection(); if (s && s.rangeCount && !(document.activeElement && document.activeElement.matches('input,textarea,[contenteditable]'))) s.removeAllRanges(); }
function onContext(e) {
  if (e.target.closest('#pane-plan .ptab') && lastPointerType !== 'mouse') { e.preventDefault(); return; } // MR-46: a long-press on a tab is a hold
  const prw = e.target.closest('#planlist .prow'); if (prw) { e.preventDefault(); if (lastPointerType !== 'mouse' || PG) return; return planRowTap(prw); } // laptop: right-click a plan row; MR-34: a touch long-press is a hold, never a menu
  const chipEl = e.target.closest('.chip:not([data-pkcat])'); if (chipEl) { e.preventDefault(); return; }
  const sw = e.target.closest('.sw[data-id]');
  if (!sw) return;
  if (lastPointerType !== 'mouse' || G) { e.preventDefault(); return; } // a touch long-press is a drag, not a menu
  if (sw.dataset.noswipe || sw.dataset.resting) return;
  e.preventDefault(); showCtx(S.db.tasks[sw.dataset.id], e.clientX, e.clientY);
}

// ---------------------------------------------------------------- day reset and coming back (DAY-5, DAY-8, DAY-12)
function checkDay() {
  if (!S.db) return;
  if (curTheme() !== S.themeShown) applyTheme(); // Seasonal changes at midnight on the 1st even with the app left open (Q13)
  const now = new Date(), r = C.dayChange(S.db, now);
  if (r.ran) { save(); S.viewDay = today(); render(); maybeBackup(); welcomeBack(); syncKick('day'); }
  // MR-44: hourly-goal tasks come back at the start of each hour, so the screen is redrawn when the hour turns,
  // but never in the middle of a drag or an open log form
  const hr = now.getHours();
  if (S.lastHour !== undefined && S.lastHour !== hr && !r.ran && !G && !PG && !inlineLog && S.viewDay === today()) render();
  if (!G && !PG && !inlineLog) S.lastHour = hr;
}
function onVisibility() {
  if (document.hidden && dragActive()) cancelDrags(); // 0.1.23
  if (!S.db) return;
  if (document.hidden) { S.device.view = { day: S.viewDay, lastSeen: Date.now() }; saveDevice(); syncKick('hide'); return; }
  S.viewDay = C.restoreViewDay(S.device.view, new Date(), resetHour());
  checkDay(); render();
  if (SY && S.syncHolder) { SY.check().then(renderSyncBits); syncLoop(); } // back on screen: check at once, then every 3 s
}

// ---------------------------------------------------------------- boot
async function boot() {
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointercancel', cancelDrags); // 0.1.23: every drag, the metric and step handles too
  document.addEventListener('touchstart', e => { if (e.touches && e.touches.length > 1 && dragActive()) cancelDrags(); }, { passive: true }); // 0.1.23: a second finger
  document.addEventListener('touchcancel', () => { if (dragActive()) cancelDrags(); });
  window.addEventListener('blur', () => { if (dragActive()) cancelDrags(); });
  // MR-31 (Isabella: nothing ever zooms). iOS Safari can ignore user-scalable=no, so pinch gestures and two-finger moves
  // are cancelled here too. One-finger moves (scroll, swipe, drag) are left alone.
  ['gesturestart', 'gesturechange'].forEach(n => document.addEventListener(n, e => e.preventDefault(), { passive: false }));
  document.addEventListener('touchmove', e => { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });
  document.addEventListener('touchmove', onTouchMove, { passive: false });
  // MR-34: holding a card, plan row or On deck row never starts a text selection or the copy / paste callout;
  // fields and notes stay selectable
  document.addEventListener('selectstart', e => { const el = e.target.nodeType === 1 ? e.target : e.target.parentElement; if (!el || !el.closest('input,textarea,[contenteditable]')) e.preventDefault(); }); // MR-34: nothing but fields ever starts a selection
  document.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse' && !e.target.closest('input,textarea,[contenteditable]')) clearSelection(); }, true);
  document.addEventListener('keydown', onStepKey);
  document.addEventListener('focusout', e => { const rn = e.target.closest && e.target.closest('[data-srenamein]'); if (rn) setTimeout(() => finishRename(rn), 0); });
  // 0.1.14 bug 1: keyboard state, app-wide (see kbdSync)
  document.addEventListener('focusin', kbdSync);
  document.addEventListener('focusout', () => setTimeout(kbdSync, 60)); // focus moving to the next field keeps it on
  if (window.visualViewport) { visualViewport.addEventListener('resize', kbdSync); visualViewport.addEventListener('scroll', kbdSync); }
  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  document.addEventListener('contextmenu', onContext);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('storage', e => { // review B1: another window started, changed or stopped the timer
    if (e.key !== C.STORAGE.lsDevice || !S.db || !syncTimer()) return;
    if (!S.device.timer && $('sheet').style.display === 'block' && $('ph_over')) closeSheet(); // its end-of-phase popup goes with it
    render();
  });
  window.addEventListener('pagehide', () => { if (S.db) { S.device.view = { day: S.viewDay, lastSeen: Date.now() }; saveDevice(); } });
  $('pane-tasks').innerHTML = '<div class="empty">Loading…</div>';
  await Store.open();
  let rows = [];
  try { rows = await Store.loadAll(); } catch (e) { saveFailed(e); }
  S.db = rows.length ? C.fromRows(rows, S.device.deviceId) : C.newDb(S.device.deviceId);
  if (!rows.length) saveAll();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const bakOk = await Backups.open(); // before sync, so a "Before sync" backup can be kept
  // S6 (R-C): with sync set up, the first check runs before the day change (up to 3 s, then on offline), so a device that
  // was away at the reset hour writes its day records from fresh data
  if (syncStart()) { await syncLock(); if (S.syncHolder) await Promise.race([SY.check(), new Promise(r => setTimeout(r, 3000))]); }
  const dc = C.dayChange(S.db, new Date()); S.popQ = []; prepareDb(); C.reminderOffPast(S.db, today(), new Date()); saveReminderTz(); save(); applyTheme(); // REM-10, REM-11
  S.viewDay = C.restoreViewDay(S.device.view, new Date(), resetHour());
  saveDevice();
  render(); welcomeBack();
  S.booted = true;
  if (SY && S.syncHolder) { if (dc && dc.ran) syncKick('day'); else syncKick('change'); syncLoop(); }
  if (S.device.lastVersion && S.device.lastVersion !== C.VERSION) toast('🆕 Updated to ' + C.VERSION); // APP-6
  S.device.lastVersion = C.VERSION; saveDevice();
  setInterval(checkDay, 30000);
  setInterval(timerTickUI, 250); // 4 times a second, so the shown second never skips (a 1 s timer drifts and jumps 2 s now and then); only changed text is written
  if (bakOk) maybeBackup();
  swRegister().then(pushCheck);
  updateCheck(true); document.addEventListener('visibilitychange', () => { if (!document.hidden) updateCheck(false); }); // 0.1.11: the quiet "new version is ready" line
  if (/^#smoke/.test(location.hash)) window.__smoke = { S, sync: () => SY, openSyncQuestion, render, doImport, openDetail, tick, timerTickUI, celebrate, drainPopups, toast, save }; // used only by the headless smoke check
}
boot();
})();
