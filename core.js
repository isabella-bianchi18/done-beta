/* Done! Beta - core rules and data model. No DOM in this file.
 * Loaded by index.html as a classic script (global DoneCore) and by the tests in Node.
 * See TECH-DESIGN.md for the why behind every rule here. */
(function (root) {
'use strict';

const VERSION = '0.1.26'; // +1 patch for each GitHub upload copy only (Isabella, Dec 1). The ONE place the version lives: tools\stamp.js copies it into the ?v= tags (0.1.11)
const APP_NAME = 'Done!'; // Isabella (Dec 2): the app is "Done!" now. Storage names below keep "dbeta" so her data stays where it is.
// Every storage name Beta uses. All carry the Beta-only prefix; none starts with the old app's prefix.
const STORAGE = {
  idbName: 'dbeta-db',          // IndexedDB database
  idbStore: 'dbeta-records',        // one object per record, key 'collection:id'
  lsFallback: 'dbeta.db',       // whole-database copy, only when IndexedDB is unavailable
  lsDevice: 'dbeta.device',     // this device's own settings (never synced)
  lsSecret: 'dbeta.secret',     // the sync key, this device only; read by ui.js secretGet and nothing else (K1)
  lsSyncState: 'dbeta.syncstate', // what this device last read from the sync storage (branch head, file ids); never synced
  lsSyncPing: 'dbeta.syncping', // a note between this device's tabs: "I saved a change" / "reload, I merged" (N8)
  idbBackups: 'dbeta-backups',  // separate IndexedDB database for the daily on-device backups (BAK-*)
  idbBackupMeta: 'dbeta-bak-meta', // its small list rows (day, counts)
  idbBackupData: 'dbeta-bak-data', // its full copies, read only when restoring
  cachePrefix: 'dbeta-cache-'   // the service worker's caches (sw.js has the same prefix; tools\stamp.js checks they agree)
};
const CATS = ['growth', 'home', 'work'];
const CAT_LABEL = { growth: 'Growth', home: 'Home', work: 'Work' };
const TYPES = ['one-time', 'recurring', 'daily', 'evergreen'];
const TYPE_LABEL = { 'one-time': 'One-time', recurring: 'Recurring', daily: 'Daily', evergreen: 'Evergreen' };
const COLLS = ['tasks', 'entries', 'groups', 'marks', 'snaps', 'plans', 'planRows', 'dayEdits', 'metrics', 'ratings', 'techs', 'techUses', 'aways', 'badges', 'shows'];
const DELETED_KEEP_DAYS = 7;          // Recently deleted window (UNDO-3)
const TOMBSTONE_RULE = 'forever';     // deletion markers are kept forever (they are ~80 bytes)
const AWAY_RETURN_MS = 5 * 60 * 1000; // DAY-12
const CK = '\u2705';                   // the check-mark emoji the old app put in names

// ---------------------------------------------------------------- small helpers
const pad = n => String(n).padStart(2, '0');
const clone = o => (o == null ? o : JSON.parse(JSON.stringify(o)));
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"'`]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));
}
function randHex(n) {
  const c = (root && root.crypto) || (typeof globalThis !== 'undefined' && globalThis.crypto);
  let out = '';
  if (c && c.getRandomValues) { const a = new Uint8Array(n); c.getRandomValues(a); a.forEach(b => { out += b.toString(16).padStart(2, '0'); }); }
  else for (let i = 0; i < n; i++) out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
  return out;
}
function rid(prefix) { return prefix + '_' + Date.now().toString(36) + randHex(5); }
const iso = d => (d || new Date()).toISOString();

// ---------------------------------------------------------------- days (labels, never moments)
function dayKey(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }
function parseDay(k) { return { y: +k.slice(0, 4), m: +k.slice(5, 7), d: +k.slice(8, 10) }; }
function utcOf(k) { const p = parseDay(k); return Date.UTC(p.y, p.m - 1, p.d); }
function fromUtc(t) { const x = new Date(t); return dayKey(x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate()); }
function addDays(k, n) { const p = parseDay(k); return fromUtc(Date.UTC(p.y, p.m - 1, p.d + n)); }
function daysBetween(a, b) { return Math.round((utcOf(b) - utcOf(a)) / 86400000); } // calendar labels in UTC: no DST inside
function weekday(k) { return new Date(utcOf(k)).getUTCDay(); } // 0 = Sunday
function weekStart(k, ws) { return addDays(k, ws === 'sun' ? -weekday(k) : -((weekday(k) + 6) % 7)); } // Monday, or Sunday with 'Week starts on: Sunday' (H0)
/** 0.1.21 change 5: "Calendars start on" (calStart); old data has only weekStart, which then sets the calendars too. */
function calStart(db) { const c = db.settings.calStart; return c === 'sun' || c === 'mon' ? c : db.settings.weekStart === 'sun' ? 'sun' : 'mon'; }
function monthLead(db, y, m) { const wd = weekday(dayKey(y, m, 1)); return calStart(db) === 'sun' ? wd : (wd + 6) % 7; } // blank squares before the 1st (H0; 0.1.21 change 5: the calendars' own setting)
function weekLetters(db) { return calStart(db) === 'sun' ? ['S', 'M', 'T', 'W', 'T', 'F', 'S'] : ['M', 'T', 'W', 'T', 'F', 'S', 'S']; }
function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
function periodStart(period, k, ws) {
  if (period === 'week') return weekStart(k, ws);
  if (period === 'month') return k.slice(0, 8) + '01';
  if (period === 'year') return k.slice(0, 5) + '01-01';
  return k;
}
function periodEnd(period, k, ws) {
  const s = periodStart(period, k, ws), p = parseDay(s);
  if (period === 'week') return addDays(s, 6);
  if (period === 'month') return dayKey(p.y, p.m, daysInMonth(p.y, p.m));
  if (period === 'year') return p.y + '-12-31';
  return s;
}
/** The day a moment counts for: local calendar date, minus one if the local hour is before the reset hour.
 *  Built from wall-clock components, never by subtracting hours from the instant (DST-safe). */
function dayFor(date, resetHour) {
  const k = dayKey(date.getFullYear(), date.getMonth() + 1, date.getDate());
  return date.getHours() < resetHour ? addDays(k, -1) : k;
}
function nextResetMoment(todayK, resetHour) {
  const p = parseDay(todayK);
  return new Date(p.y, p.m - 1, p.d + 1, resetHour, 0, 0, 0);
}
/** Old app dates: local wall-clock digits with a lying "Z". Read the digits as LOCAL time. */
function fromFakeZ(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?)?/.exec(String(s || ''));
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), +((m[7] || '0').padEnd(3, '0')));
}
function restoreViewDay(saved, now, resetHour) {
  const today = dayFor(now, resetHour);
  if (!saved || !saved.day || !saved.lastSeen || saved.day >= today) return today;
  if (now.getTime() - saved.lastSeen > AWAY_RETURN_MS) return today;
  if (dayFor(new Date(saved.lastSeen), resetHour) !== today) return today; // a reset happened since
  return saved.day;
}
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function fmtDay(k, todayK) {
  const p = parseDay(k);
  let s = WD[weekday(k)] + ', ' + MO[p.m - 1] + ' ' + p.d;
  if (todayK && k.slice(0, 4) !== todayK.slice(0, 4)) s += ', ' + p.y;
  return s;
}
function fmtMonthDay(k) { const p = parseDay(k); return MO[p.m - 1] + ' ' + p.d; }
function pickerLabel(k, todayK) {
  if (k === todayK) return 'Today · ' + fmtDay(k, todayK);
  if (k === addDays(todayK, -1)) return 'Yesterday · ' + fmtDay(k, todayK);
  return fmtDay(k, todayK);
}
function relDay(k, todayK) {
  if (!k) return 'never';
  const n = daysBetween(k, todayK);
  if (n === 0) return 'today';
  if (n === 1) return 'yesterday';
  if (n > 1 && n < 7) return n + ' days ago';
  return fmtDay(k, todayK);
}
function fmtMinutes(m) {
  m = Math.round(m || 0);
  const h = Math.floor(m / 60), r = m % 60;
  return h ? (r ? h + 'h ' + r + 'm' : h + 'h') : r + 'm';
}
// W4-A1: a short duration from seconds that never reads "0m" for under a minute: "10s", "12m", "12m 30s", "1h 5m"
function fmtSecs(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  if (sec < 60) return sec + 's';
  const s = sec % 60;
  return fmtMinutes(Math.floor(sec / 60)) + (s && sec < 3600 ? ' ' + s + 's' : '');
}

// ---------------------------------------------------------------- database and records
function newDb(deviceId) {
  return {
    schema: 1, epoch: rid('ep'), deviceId: deviceId || rid('dev'),
    tasks: {}, entries: {}, groups: {}, marks: {}, snaps: {}, plans: {}, planRows: {}, dayEdits: {}, metrics: {}, ratings: {}, techs: {}, techUses: {}, aways: {}, badges: {}, shows: {},
    settings: { id: 'settings', resetHour: 4, lastCategory: 'growth', weekStart: 'mon', insights: { batch: true, batchCount: 5, batchMinutes: 10 }, rev: 0 },
    legacy: {}, shared: newShared(), // shared: what both devices see in data/meta.json (S3)
    meta: { clock: 0, lastDay: '', dirty: {}, importedAt: null },
    _unsaved: {}, _tx: null
  };
}
const live = r => !!r && !r.deletedAt;
// ---------------------------------------------------------------- the sync key (K1): it lives only in this device's dbeta.secret
// (ui.js secretGet/Set/Forget). Nothing here ever reads it; these two keep it out of text.
const KEY_RE = /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;
const KEY_TEXT_FIELDS = ['name', 'note', 'text', 'desc', 'label', 'unit', 'group'];
function looksLikeKey(text) { KEY_RE.lastIndex = 0; return KEY_RE.test(String(text == null ? '' : text)); }
/** Every sync message shown on screen goes through this: key-shaped text, "Bearer ..." and the saved key itself become "••••". */
function redact(text, key) {
  let s = String(text == null ? '' : text).replace(KEY_RE, '••••').replace(/Bearer\s+\S+/gi, 'Bearer ••••');
  if (key && String(key).length >= 4) s = s.split(String(key)).join('••••');
  return s;
}
function hasKeyText(rec) {
  return KEY_TEXT_FIELDS.some(f => typeof rec[f] === 'string' && looksLikeKey(rec[f])) || (Array.isArray(rec.steps) && rec.steps.some(s => s && looksLikeKey(s.text)));
}
const FR_SKIP = { id: 1, rev: 1, modifiedAt: 1, modifiedBy: 1, createdAt: 1, fr: 1 }; // bookkeeping, not her data
function getRec(db, coll, id) { return coll === 'settings' ? db.settings : db[coll][id]; }
/** The only way records are written. Stamps a Lamport-style rev, remembers the before-copy for undo,
 *  and marks the record for saving (persistence) and for sync (meta.dirty). */
function touch(db, coll, rec, now) {
  // T3 (sync-prep K1): a sync key typed or pasted into a name, note or step is refused, so it never reaches synced data
  // or an export. Only inside an action she makes (an import or a day change never throws on old text).
  if (db._tx && hasKeyText(rec)) { const e = new Error('looks like a sync key'); e.code = 'looks-like-key'; throw e; }
  const key = coll + ':' + rec.id, prev = getRec(db, coll, rec.id), t = iso(now);
  if (db._tx && !(key in db._tx.before)) db._tx.before[key] = prev ? clone(prev) : null;
  db.meta.clock = Math.max(db.meta.clock, prev && prev.rev || 0) + 1;
  rec.rev = db.meta.clock;
  // M1 (sync N1): each top-level field that changed remembers the rev that changed it, so two devices editing different
  // fields of one record both keep their change. Not on creation; a record changed in place stamps every field.
  if (prev) {
    const fr = Object.assign({}, prev.fr || {});
    Object.keys(Object.assign({}, prev, rec)).forEach(k => {
      if (FR_SKIP[k]) return;
      if (prev === rec || JSON.stringify(prev[k]) !== JSON.stringify(rec[k])) fr[k] = rec.rev;
    });
    rec.fr = fr;
  }
  rec.modifiedAt = t;
  rec.modifiedBy = db.deviceId;
  if (!rec.createdAt) rec.createdAt = prev && prev.createdAt || t;
  if (coll === 'settings') db.settings = rec; else db[coll][rec.id] = rec;
  db.meta.dirty[key] = 1;
  db._unsaved[key] = 1;
  if (db._tx) db._tx.after[key] = rec.rev;
  return rec;
}
function update(db, coll, id, changes, now) {
  const cur = getRec(db, coll, id);
  return touch(db, coll, Object.assign(clone(cur), changes), now);
}
/** Run fn as one undoable action. On an exception everything fn changed is put back. */
function transact(db, label, fn) {
  if (db._tx) return { tx: null, result: fn() }; // nested: belongs to the outer action
  db._tx = { label, before: {}, after: {} };
  let result;
  try { result = fn(); }
  catch (e) { const tx = db._tx; db._tx = null; rawRestore(db, tx); throw e; }
  const tx = db._tx; db._tx = null;
  return { tx, result };
}
function rawRestore(db, tx) {
  Object.keys(tx.before).forEach(key => {
    const i = key.indexOf(':'), coll = key.slice(0, i), id = key.slice(i + 1), b = tx.before[key];
    if (coll === 'settings') db.settings = b; else if (b) db[coll][id] = b; else delete db[coll][id];
    db._unsaved[key] = 1;
  });
}
/** Undo one action: puts back exactly what it changed, or refuses if something else changed it since. */
function undo(db, tx, now) {
  if (!tx) return { ok: false, reason: 'nothing' };
  const keys = Object.keys(tx.before);
  for (const key of keys) {
    const i = key.indexOf(':'), cur = getRec(db, key.slice(0, i), key.slice(i + 1));
    if ((cur ? cur.rev : null) !== tx.after[key]) return { ok: false, reason: 'conflict', message: 'Changed on another device, undo cancelled' };
  }
  keys.forEach(key => {
    const i = key.indexOf(':'), coll = key.slice(0, i), id = key.slice(i + 1), b = tx.before[key];
    if (b) touch(db, coll, clone(b), now);
    else touch(db, coll, Object.assign(clone(getRec(db, coll, id)), { deletedAt: iso(now), undone: true }), now);
  });
  return { ok: true };
}
function softDelete(db, coll, id, now) { return update(db, coll, id, { deletedAt: iso(now), undone: false }, now); }
function restore(db, coll, id, now) {
  const r = getRec(db, coll, id);
  if (!r || !r.deletedAt || r.purged) return { ok: false };
  update(db, coll, id, { deletedAt: null, undone: false }, now);
  return { ok: true };
}
function recentlyDeleted(db, now) {
  const cut = (now || new Date()).getTime() - DELETED_KEEP_DAYS * 86400000, out = { tasks: [], entries: [], metrics: [] };
  ['tasks', 'entries', 'metrics'].forEach(c => Object.values(db[c]).forEach(r => {
    if (r.deletedAt && !r.undone && !r.purged && Date.parse(r.deletedAt) >= cut) out[c].push(r);
  }));
  // HX-4 (trap T1): a session deleted with its lines is one item (childCount); those lines aren't listed on their own
  const sess = {}; out.entries.forEach(r => { if (r.kind === 'session') sess[r.id] = r.deletedAt; });
  const kids = {}; out.entries.forEach(r => { if (r.sessionId && sess[r.sessionId] === r.deletedAt) kids[r.sessionId] = (kids[r.sessionId] || 0) + 1; });
  out.entries = out.entries.filter(r => !(r.sessionId && sess[r.sessionId] === r.deletedAt)).map(r => (r.kind === 'session' ? Object.assign({}, r, { childCount: kids[r.id] || 0 }) : r));
  Object.values(out).forEach(l => l.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1)));
  return out;
}
/** After 7 days a deleted record keeps only its marker, so sync still knows it was deleted. */
function purgeOld(db, now) {
  const cut = (now || new Date()).getTime() - DELETED_KEEP_DAYS * 86400000;
  let n = 0;
  COLLS.forEach(c => Object.values(db[c]).forEach(r => {
    if (r.deletedAt && !r.purged && Date.parse(r.deletedAt) < cut) {
      touch(db, c, Object.assign({ id: r.id, deletedAt: r.deletedAt, purged: true, createdAt: r.createdAt }, r.day ? { day: r.day } : {}), now); n++; // the day keeps it in its sync shard
    }
  }));
  Object.values(db.ratings || {}).forEach(r => { // a purged metric takes its ratings with it (metrics-prep M3)
    const m = db.metrics[r.metricId];
    if (!r.purged && m && m.purged) { touch(db, 'ratings', { id: r.id, deletedAt: r.deletedAt || m.deletedAt, purged: true, createdAt: r.createdAt }, now); n++; }
  });
  return n;
}

// ---------------------------------------------------------------- sync merge (S1; SYNC-2, N1, N3-N5)
// Record by record, field by field: the higher field stamp (fr, else the record's rev) wins, then the device id; never a
// clock. Both devices compute the same answer in either order, and merging twice changes nothing.
const sortedJson = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, kk) => { o[kk] = x[kk]; return o; }, {}) : x));
const cmpVer = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);
const fieldVer = (r, f) => [(r.fr && r.fr[f]) || 0, r.rev || 0, r.modifiedBy || ''];
const recVer = r => [r.rev || 0, 0, r.modifiedBy || ''];
function mergeByFrom(a, b, aWins) { // N3: "must finish" histories, one entry per day; the same day keeps the winning side's value
  const out = {};
  (aWins ? [b, a] : [a, b]).forEach(list => (list || []).forEach(x => { if (x && x.from != null) out[x.from] = x; }));
  return Object.keys(out).sort().map(k => out[k]);
}
function mergeRec(coll, l, r) {
  if (!l) return r;
  if (!r) return l;
  if (l.rev === r.rev && l.modifiedBy === r.modifiedBy && (l === r || sortedJson(l) === sortedJson(r))) return l; // the same write on both sides
  const lv = recVer(l), rv = recVer(r), lNewer = cmpVer(lv, rv) > 0 || (cmpVer(lv, rv) === 0 && sortedJson(l) > sortedJson(r));
  if (l.purged || r.purged) return l.purged && r.purged ? (lNewer ? l : r) : l.purged ? l : r; // a purged marker wins over everything
  if (coll === 'snaps') { // N5: write-once; the first copy is kept, the same on both devices
    const lc = l.createdAt || '', rc = r.createdAt || '';
    return lc < rc ? l : rc < lc ? r : ((l.modifiedBy || '') <= (r.modifiedBy || '') ? l : r);
  }
  const out = {}, fr = {};
  Object.keys(Object.assign({}, l, r)).forEach(k => {
    if (FR_SKIP[k]) return;
    const c = cmpVer(fieldVer(l, k), fieldVer(r, k)), lw = c > 0 || (c === 0 && lNewer), w = lw ? l : r;
    if (k in w && w[k] !== undefined) out[k] = clone(w[k]);
    if ((k === 'todayMustFrom' || k === 'mustFrom') && sortedJson(l[k]) !== sortedJson(r[k])) out[k] = mergeByFrom(l[k], r[k], lw);
    const s = Math.max((l.fr && l.fr[k]) || 0, (r.fr && r.fr[k]) || 0); if (s) fr[k] = s;
  });
  if (coll === 'shows' && live(l) && live(r)) { // N4: celebrations seen on either device stay seen
    if (Array.isArray(l.keys) || Array.isArray(r.keys)) out.keys = [...new Set([].concat(l.keys || [], r.keys || []))].sort();
    if ((Array.isArray(l.labels) || Array.isArray(r.labels)) && l.day === r.day) out.labels = [...new Set([].concat(l.labels || [], r.labels || []))].sort();
    if (l.level != null || r.level != null) out.level = Math.max(l.level || 0, r.level || 0);
  }
  const top = lNewer ? l : r;
  out.id = l.id; out.rev = top.rev; out.modifiedAt = top.modifiedAt; out.modifiedBy = top.modifiedBy;
  out.createdAt = [l.createdAt, r.createdAt].filter(Boolean).sort()[0];
  if (!out.createdAt) delete out.createdAt;
  if (Object.keys(fr).length) out.fr = fr;
  return out;
}
const SYNC_COLLS = COLLS.concat(['settings']);
const recsOf = (db, coll) => (coll === 'settings' ? (db.settings ? { settings: db.settings } : {}) : db[coll] || {});
/** What a merge would do, without changing anything: [{coll, id, rec, toLocal, toRemote}] plus what it would delete here. */
function mergePlan(local, remote) {
  const out = [], del = { entries: 0, tasks: 0, plans: 0, total: 0 };
  SYNC_COLLS.forEach(coll => {
    const L = recsOf(local, coll), R = recsOf(remote, coll);
    Object.keys(R).forEach(id => {
      const l = L[id], r = R[id], m = mergeRec(coll, l, r);
      if (m === l) return;
      const sm = sortedJson(m), toLocal = !l || sm !== sortedJson(l), toRemote = m !== r && sm !== sortedJson(r);
      if (!toLocal) return;
      out.push({ coll, id, rec: m, toRemote });
      if (live(l) && !live(m)) { del.total++; if (del[coll] != null) del[coll]++; }
    });
  });
  return { changes: out, deletes: del };
}
/** S1: merge another copy's records into this one. Records taken from the other copy are saved here but not sent back
 *  (no meta.dirty), unless the merged record differs from theirs too; meta.clock moves past every rev seen. */
function mergeRecords(local, remote) {
  const plan = mergePlan(local, remote);
  let maxRev = 0;
  SYNC_COLLS.forEach(c => Object.values(recsOf(remote, c)).forEach(r => { if (r && r.rev > maxRev) maxRev = r.rev; }));
  plan.changes.forEach(({ coll, id, rec, toRemote }) => {
    const key = coll + ':' + id;
    if (coll === 'settings') local.settings = rec; else local[coll][id] = rec;
    local._unsaved[key] = 1;
    if (toRemote) local.meta.dirty[key] = 1; else delete local.meta.dirty[key];
  });
  const sh = remote.shared || remote.legacy ? mergeShared(local, remote) : { changed: false };
  local.meta.clock = Math.max(local.meta.clock, maxRev) + (plan.changes.length ? 1 : 0); // a new clock also refreshes every cached count
  return { db: local, applied: plan.changes.length, sharedChanged: !!sh.changed, deletes: plan.deletes.total, entriesFromRemote: plan.changes.filter(c => c.coll === 'entries').length };
}

// ---------------------------------------------------------------- shared values both devices see (data/meta.json)
// Device names, which device gets reminders, its time zone, the reminder public key and push subscriptions (S3, R2, R4).
// Each value carries [rev, device] in shared.v, so the later setting wins, the same on both devices.
const SHARED_FIELDS = ['reminderDevice', 'tz', 'vapidPublic'], SHARED_MAPS = ['devices', 'pushSubs'];
const newShared = () => ({ devices: {}, pushSubs: {}, reminderDevice: '', tz: '', vapidPublic: '', v: {} });
function sharedOf(db) { if (!db.shared) db.shared = newShared(); SHARED_MAPS.forEach(m => { db.shared[m] = db.shared[m] || {}; }); db.shared.v = db.shared.v || {}; return db.shared; }
function setShared(db, field, value, now, entryId) {
  const sh = sharedOf(db), vk = entryId ? field + '.' + entryId : field;
  db.meta.clock += 1;
  if (entryId) { if (value == null) delete sh[field][entryId]; else sh[field][entryId] = value; } else sh[field] = value;
  sh.v[vk] = [db.meta.clock, db.deviceId];
  db.meta.dirty['meta:shared'] = 1; db._unsaved['head:db'] = 1;
  return sh;
}
function mergeShared(local, remote) { // returns {changed, newer}: whether this copy took something, and whether it holds something newer
  const L = sharedOf(local), R = remote.shared || newShared(), keys = new Set(Object.keys(L.v).concat(Object.keys(R.v || {})));
  let changed = false, newer = false;
  keys.forEach(vk => {
    const lv = L.v[vk] || [0, ''], rv = (R.v || {})[vk] || [0, ''], c = (lv[0] - rv[0]) || (lv[1] < rv[1] ? -1 : lv[1] > rv[1] ? 1 : 0);
    if (c > 0) { newer = true; return; }
    if (c === 0) return;
    const dot = vk.indexOf('.'), f = dot < 0 ? vk : vk.slice(0, dot), id = dot < 0 ? null : vk.slice(dot + 1);
    if (id == null) L[f] = clone(R[f]); else if (R[f] && id in R[f]) L[f][id] = clone(R[f][id]); else delete L[f][id];
    L.v[vk] = rv.slice(); changed = true;
    if (rv[0] > local.meta.clock) local.meta.clock = rv[0];
  });
  if ((!local.legacy || !Object.keys(local.legacy).length) && remote.legacy && Object.keys(remote.legacy).length) { local.legacy = clone(remote.legacy); changed = true; } // N6: set once per epoch
  if (changed) local._unsaved['head:db'] = 1;
  if (newer) local.meta.dirty['meta:shared'] = 1; else if (changed) delete local.meta.dirty['meta:shared'];
  return { changed, newer };
}

// ---------------------------------------------------------------- shards (S3): the files in the sync storage
// data/meta.json, data/core.json, data/state.json, data/entries-YYYY-MM.json, data/days-YYYY-MM.json. Records sorted by id,
// keys in a fixed order, one record per line, so an unchanged shard is byte-identical and is never uploaded.
const SHARD_OF = { tasks: 'core', groups: 'core', plans: 'core', planRows: 'core', metrics: 'core', techs: 'core', settings: 'core',
  aways: 'state', badges: 'state', shows: 'state', entries: 'entries', marks: 'days', dayEdits: 'days', snaps: 'days', ratings: 'days', techUses: 'days' };
const SHARD_COLLS = { core: ['tasks', 'groups', 'plans', 'planRows', 'metrics', 'techs', 'settings'], state: ['aways', 'badges', 'shows'], entries: ['entries'], days: ['marks', 'dayEdits', 'snaps', 'ratings', 'techUses'] };
function shardPath(coll, rec) {
  const s = SHARD_OF[coll];
  if (!s) return null;
  if (s === 'core' || s === 'state') return 'data/' + s + '.json';
  const m = /(\d{4}-\d\d)-\d\d/.exec(rec.day || '') || /(\d{4}-\d\d)-\d\d/.exec(rec.id || '');
  return 'data/' + s + '-' + (m ? m[1] : 'none') + '.json';
}
function metaFile(db) {
  const sh = sharedOf(db);
  return '{\n' + [['schema', db.schema], ['epoch', db.epoch], ['legacy', db.legacy || {}]].concat(SHARED_MAPS.concat(SHARED_FIELDS, ['v']).sort().map(k => [k, sh[k]]))
    .map(([k, v]) => JSON.stringify(k) + ':' + sortedJson(v == null ? '' : v)).join(',\n') + '\n}\n';
}
/** {path: text} for every shard, or only the shards holding a record marked for sync (and meta.json when shared changed). */
function shardFiles(db, onlyDirty) {
  const want = onlyDirty ? {} : null;
  if (onlyDirty) Object.keys(db.meta.dirty).forEach(key => {
    const i = key.indexOf(':'), coll = key.slice(0, i), id = key.slice(i + 1);
    if (coll === 'meta') { want['data/meta.json'] = 1; return; }
    const rec = getRec(db, coll, id); if (rec) { const p = shardPath(coll, rec); if (p) want[p] = 1; }
  });
  const groups = {};
  SYNC_COLLS.forEach(coll => Object.values(recsOf(db, coll)).forEach(rec => {
    const p = shardPath(coll, rec); if (!p || (want && !want[p])) return;
    (groups[p] = groups[p] || {})[coll] = (groups[p][coll] || []).concat([rec]);
  }));
  const out = {};
  if (!want || want['data/meta.json']) out['data/meta.json'] = metaFile(db);
  Object.keys(groups).sort().forEach(p => {
    const kind = SHARD_OF[Object.keys(groups[p])[0]];
    out[p] = '{\n' + SHARD_COLLS[kind].filter(c => groups[p][c]).map(c => JSON.stringify(c) + ':[\n' +
      groups[p][c].slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(sortedJson).join(',\n') + '\n]').join(',\n') + '\n}\n';
  });
  return out;
}
/** A db-like copy from shard texts (all of them, or only the ones that changed). Without core.json it has no settings. */
function fromShards(files, deviceId) {
  const db = newDb(deviceId), paths = Object.keys(files || {});
  db.settings = null; db.empty = !paths.length; db.partial = !files['data/core.json'];
  paths.forEach(p => {
    const o = JSON.parse(files[p]);
    if (p === 'data/meta.json') {
      db.schema = o.schema || 1; db.epoch = o.epoch; db.legacy = o.legacy || {};
      db.shared = newShared(); SHARED_MAPS.concat(SHARED_FIELDS, ['v']).forEach(k => { if (o[k] != null && o[k] !== '') db.shared[k] = o[k]; });
      return;
    }
    Object.keys(o).forEach(coll => (o[coll] || []).forEach(rec => {
      if (!rec || !rec.id || !SHARD_OF[coll]) return;
      if (coll === 'settings') { db.settings = db.settings ? mergeRec(coll, db.settings, rec) : rec; return; }
      const cur = db[coll][rec.id]; db[coll][rec.id] = cur ? mergeRec(coll, cur, rec) : rec; // a record seen in two files (it moved month)
      if (rec.rev > db.meta.clock) db.meta.clock = rec.rev;
    }));
  });
  if (!files['data/meta.json']) db.epoch = null;
  return db;
}
/** "Use the other copy" and a fresh device: this device becomes the other copy, keeping its own device id. */
function adoptRemote(remote, deviceId) {
  const db = newDb(deviceId);
  COLLS.forEach(c => { db[c] = clone(remote[c] || {}); });
  if (remote.settings) db.settings = clone(remote.settings);
  db.epoch = remote.epoch; db.schema = remote.schema || 1; db.legacy = clone(remote.legacy || {}); db.shared = clone(remote.shared || newShared());
  let mx = 0; SYNC_COLLS.forEach(c => Object.values(recsOf(db, c)).forEach(r => { if (r.rev > mx) mx = r.rev; }));
  Object.values(db.shared.v || {}).forEach(v => { if (v[0] > mx) mx = v[0]; });
  db.meta.clock = mx; db.meta.dirty = {}; db._unsaved = {}; db._needFullSave = true;
  return db;
}
/** "Keep this device's data": a new dataset, so the other device asks once and takes this one. */
function startEpoch(db) { db.epoch = rid('ep'); db._unsaved['head:db'] = 1; return db.epoch; }

// ---------------------------------------------------------------- reminders (R1; REM-2..7, 9, 10, 13, 14)
// One set of rules for the app and the sender job (old B8): the job loads this file in Node and calls remindersDue.
// Times are wall-clock "HH:MM" in the reminder device's saved time zone (shared.tz, REM-11), never UTC by accident (B10).
function validTz(tz) { if (!tz) return false; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; } }
function tzParts(ms, tz) {
  const p = {}; new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute };
}
const tzDay = (ms, tz) => { const p = tzParts(ms, tz); return dayKey(p.y, p.m, p.d); };
function tzMoment(day, hhmm, tz) { // the instant a wall-clock time happens on that day in that zone (DST-safe; a skipped hour moves forward)
  const p = parseDay(day), [h, mi] = hhmm.split(':').map(Number), want = Date.UTC(p.y, p.m - 1, p.d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) { const q = tzParts(t, tz), seen = Date.UTC(q.y, q.m - 1, q.d, q.h, q.mi); if (seen === want) break; t += want - seen; }
  return t;
}
/** "9:00", "09:00" -> "09:00"; anything else -> null (shown in diagnostics, never sent). */
function normTime(s) { const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(s == null ? '' : s)); if (!m || +m[1] > 23 || +m[2] > 59) return null; return pad(+m[1]) + ':' + m[2]; }
/** 0.1.12 change 4: a reminder's frequency. 'recurring-due' (saved before 0.1.12, the only choice a recurring task had) is
 *  "On due days"; a recurring task's reminder with no frequency is too. Every other saved frequency is kept as it is. */
function remFreq(t, r) { const f = r && r.freq; return f === 'recurring-due' || (!f && t.type === 'recurring') ? 'due-days' : f || 'daily'; }
/** The frequency a NEW reminder starts with for a task type: one-time -> One-time, recurring -> On due days, else Daily. */
function remDefaultFreq(type) { return type === 'one-time' ? 'once' : type === 'recurring' ? 'due-days' : 'daily'; }
function remindsOn(db, t, r, day) { // the reminder's schedule (REM-4, REM-5)
  const wd = weekday(day);
  if (remFreq(t, r) === 'due-days') { // 0.1.12 change 4 "On due days" ('recurring-due' before 0.1.12, the same rule)
    if (t.type === 'one-time') return !!t.dueDate && t.dueDate === day; // the due date only, not each overdue day
    if (t.type !== 'recurring') return false; // daily and evergreen tasks aren't offered it
    // once, on the day it becomes due (after a Sleep until or Due early too): due today, and yesterday it either wasn't due
    // or got done (an overdue task doesn't remind again)
    const y = addDays(day, -1);
    if (!dueAtStart(db, t, day, true, true)) return false;
    if (t.repeat === 'weekdays' && (t.weekdays || []).indexOf(wd) >= 0 && !sleepOn(t, day)) return true; // each chosen weekday is a due day, even after a missed one (WKD-2)
    return !dueAtStart(db, t, y, true, true) || dayDone(db, t, y);
  }
  if (r.freq === 'weekly') return wd === +r.weekday;
  if (r.freq === 'monthly') { const p = parseDay(day); return r.dayOfMonth === 'last' ? p.d === daysInMonth(p.y, p.m) : p.d === +r.dayOfMonth; } // months without that day are skipped
  if (r.freq === 'once') return r.date === day;
  const days = Array.isArray(r.days) && r.days.length ? r.days.map(Number) : [0, 1, 2, 3, 4, 5, 6];
  return days.indexOf(wd) >= 0;
}
function reminderMet(db, t, day) { // REM-6: the goal or requirement for the current period is already met (plan-timer completions count)
  if (t.type === 'one-time') return oneTimeFinished(t, contributions(db, t.id));
  const g = currentGoal(t);
  if (g && g.period !== 'hour' && g.period !== 'day') { const gp = goalProgress(db, t, day, null, day); if (gp && gp.met) return true; }
  return dayDone(db, t, day);
}
const REM_LOOKBACK_MS = 36 * 3600000; // a run that was skipped for hours still sends what it missed (REM-2), but not days of it
/** [{taskId, occurrence, title, body, at}] due between lastRunMs (exclusive) and nowMs, not already in sent ({'taskId|day': 1}). */
function remindersDue(db, nowMs, lastRunMs, sent, opts) {
  const tz = (opts && opts.tz) || sharedOf(db).tz, out = [];
  if (!validTz(tz)) return out;
  sent = sent || {};
  const from = Math.max(lastRunMs == null ? nowMs - 3600000 : lastRunMs, nowMs - REM_LOOKBACK_MS), rh = db.settings.resetHour || 0;
  const days = []; for (let d = addDays(tzDay(from, tz), -1); d <= tzDay(nowMs, tz); d = addDays(d, 1)) days.push(d);
  const appDay = (day, hhmm) => (+hhmm.slice(0, 2) < rh ? addDays(day, -1) : day); // the app's day for that moment (DAY-1)
  const fire = (id, day, hhmm, mk) => {
    const occ = id + '|' + day; if (sent[occ]) return;
    const at = tzMoment(day, hhmm, tz); if (!(at > from && at <= nowMs)) return;
    const x = mk(appDay(day, hhmm)); if (x) out.push(Object.assign({ taskId: id, occurrence: day, at }, x));
  };
  Object.values(db.tasks).forEach(t => {
    const r = t.reminder; if (!live(t) || t.archived || !r || !r.on) return;
    const hhmm = normTime(r.time); if (!hhmm) return;
    days.forEach(day => {
      if (!remindsOn(db, t, r, day)) return;
      fire(t.id, day, hhmm, ad => {
        if (awayOn(db, ad) && !(t.type === 'recurring' && t.awayMode === 'keep')) return null; // REM-7, AWAY-4
        if (reminderMet(db, t, ad)) return null;
        return { title: t.name, body: remFreq(t, r) === 'due-days' ? (t.type === 'recurring' ? 'This is due again today.' : 'This is due today.') : 'Reminder from your task list.' }; // REM-9
      });
    });
  });
  const rp = db.settings.remindPlan, pt = rp && rp.on ? normTime(rp.time) : null; // REM-14
  if (pt) days.forEach(day => fire('plan', day, pt, ad => {
    if (awayOn(db, ad)) return null;
    const p = planDoneOf(db, ad), left = p.n && !p.done ? todayMembers(db, ad).filter(id => db.tasks[id] && !dayDone(db, db.tasks[id], ad)).length : 0;
    return left ? { title: 'Finish today\'s plan', body: 'Still to do today: ' + left + (left === 1 ? ' task' : ' tasks') } : null;
  }));
  return out.sort((a, b) => a.at - b.at);
}
const hashId = s => { let h = 0x811c9dc5; String(s).split('').forEach(c => { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }); return h.toString(16).padStart(8, '0'); };
/** REM-13: log lines for the public Actions page: counts and hashed ids only, never a name. */
function reminderLog(due, checked) {
  return ['checked ' + (checked == null ? '?' : checked) + ' reminders, due ' + due.length].concat(due.map(x => 'due #' + hashId(x.taskId) + ' ' + x.occurrence));
}
function fmt12(hhmm) { const [h, m] = hhmm.split(':').map(Number); return (h % 12 || 12) + ':' + pad(m) + ' ' + (h < 12 ? 'AM' : 'PM'); }
const REM_FREQ = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', once: 'One-time', 'due-days': 'On due days' };
/** Settings → Reminders: each reminder in 12-hour time, unreadable times, the saved zone and a mismatch with this device's. */
function reminderDiagnostics(db, liveTz) {
  const sh = sharedOf(db), rows = [];
  Object.values(db.tasks).forEach(t => {
    const r = t.reminder; if (!live(t) || t.archived || !r || !r.on) return;
    const hhmm = normTime(r.time), freq = remFreq(t, r);
    let how = REM_FREQ[freq] || 'Daily';
    if (freq === 'weekly') how += ', ' + WD[+r.weekday || 0];
    if (freq === 'monthly') how += r.dayOfMonth === 'last' ? ', last day' : ', day ' + r.dayOfMonth;
    if (freq === 'once') how += ', ' + (r.date ? fmtDay(r.date, '0000') : 'no date');
    if (freq === 'due-days' && t.type === 'one-time') how += t.dueDate ? ', ' + fmtDay(t.dueDate, '0000') : ', no due date';
    rows.push({ taskId: t.id, name: t.name, time12: hhmm ? fmt12(hhmm) : String(r.time || ''), how, bad: !hhmm || (freq === 'once' && !isDayKey(r.date)) || (freq === 'due-days' && t.type === 'one-time' && !t.dueDate) });
  });
  rows.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const rp = db.settings.remindPlan;
  return { rows, plan: rp && rp.on ? { time12: normTime(rp.time) ? fmt12(normTime(rp.time)) : String(rp.time || ''), bad: !normTime(rp.time) } : null,
    tz: sh.tz || '', noTz: !validTz(sh.tz), mismatch: !!(liveTz && sh.tz && liveTz !== sh.tz), device: sh.reminderDevice || '' };
}
/** REM-3: reminders go to one device; another device asks first. */
function reminderMove(db, deviceId, opts, now) {
  const cur = sharedOf(db).reminderDevice;
  if (cur === deviceId) return { ok: true, same: true };
  if (cur && !(opts && opts.confirmed)) return { needsConfirm: true, current: cur };
  setShared(db, 'reminderDevice', deviceId, now || new Date());
  return { ok: true };
}
/** REM-10: a one-time reminder whose date has passed switches itself off. Returns how many. */
function reminderOffPast(db, today, now) {
  let n = 0;
  Object.values(db.tasks).forEach(t => { const r = t.reminder; if (live(t) && r && r.on && r.freq === 'once' && t.type !== 'recurring' && isDayKey(r.date) && r.date < today) { update(db, 'tasks', t.id, { reminder: Object.assign({}, r, { on: false }) }, now); n++; } });
  return n;
}

/** What the safety question shows for one copy: live tasks, history entries (as History counts them), plans, last used. */
function dataCounts(db) {
  let last = '';
  ['tasks', 'entries', 'marks', 'plans'].forEach(c => Object.values(db[c] || {}).forEach(r => { if (r.modifiedAt && r.modifiedAt > last) last = r.modifiedAt; }));
  const liveEntries = Object.values(db.entries || {}).filter(live).length;
  return { tasks: Object.values(db.tasks || {}).filter(live).length, entries: liveEntries ? topLevelEntries(db).length : 0, liveEntries, plans: Object.values(db.plans || {}).filter(live).length, lastUsed: last || null };
}
const LOSS_ENTRIES = 50, LOSS_SHARE = 0.1;
/** S2 (SYNC-6): null when merging is safe; otherwise why not. 'empty-remote': nothing stored yet (first device);
 *  'fresh': this device has no tasks and no entries, so it takes the other copy, epoch included, without asking;
 *  'epoch': both have data from different imports (never merged, T1); 'loss': the merge would delete a large part of
 *  the history, every task or every plan. It looks at what the merge would really delete, not at counts (old B3). */
function syncCheck(local, remote) {
  const lc = dataCounts(local);
  if (!remote || remote.empty) return { reason: 'empty-remote', local: lc, remote: null };
  const rc = dataCounts(remote), rHas = rc.tasks > 0 || rc.liveEntries > 0, lHas = lc.tasks > 0 || lc.liveEntries > 0;
  if (remote.epoch !== local.epoch) {
    if (!lHas) return { reason: 'fresh', local: lc, remote: rc };
    if (!rHas) return { reason: 'empty-remote', local: lc, remote: rc };
    return { reason: 'epoch', local: lc, remote: rc };
  }
  const d = mergePlan(local, remote).deletes;
  if ((d.entries > LOSS_ENTRIES && d.entries > LOSS_SHARE * lc.liveEntries) || (lc.tasks > 0 && d.tasks >= lc.tasks) || (lc.plans > 0 && d.plans >= lc.plans))
    return { reason: 'loss', local: lc, remote: rc, deletes: d };
  return null;
}

// ---------------------------------------------------------------- persistence (records <-> storage rows)
function takeUnsaved(db) {
  const rows = Object.keys(db._unsaved).map(key => {
    const i = key.indexOf(':'), coll = key.slice(0, i), id = key.slice(i + 1);
    if (coll === 'head') return headerRow(db);
    return { key, value: coll === 'settings' ? db.settings : (db[coll] && db[coll][id]) || null };
  });
  db._unsaved = {};
  return rows;
}
/** A write that failed puts its rows back, so the next save writes them again (review should-fix 3: before this,
 *  a failed write lost those changes for good). A replace-all write that failed asks for a full write next time. */
function putBackUnsaved(db, rows, all) {
  if (all) { db._needFullSave = true; return; }
  (rows || []).forEach(r => { if (r && r.key) db._unsaved[r.key] = 1; });
}
function headerRow(db) { return { key: 'head:db', value: { schema: db.schema, epoch: db.epoch, deviceId: db.deviceId, legacy: db.legacy, shared: sharedOf(db), meta: db.meta } }; }
function allRows(db) {
  const rows = [headerRow(db), { key: 'settings:settings', value: db.settings }];
  COLLS.forEach(c => Object.values(db[c]).forEach(r => rows.push({ key: c + ':' + r.id, value: r })));
  return rows;
}
function fromRows(rows, deviceId) {
  const db = newDb(deviceId);
  rows.forEach(({ key, value }) => {
    if (!value) return;
    const i = key.indexOf(':'), coll = key.slice(0, i);
    if (coll === 'head') { Object.assign(db, { schema: value.schema, epoch: value.epoch, deviceId: value.deviceId || db.deviceId, legacy: value.legacy || {}, shared: value.shared || newShared(), meta: Object.assign(db.meta, value.meta) }); }
    else if (coll === 'settings') db.settings = value;
    else if (db[coll]) db[coll][value.id] = value;
  });
  return db;
}
function serialize(db) { return JSON.stringify(allRows(db)); }
function deserialize(text, deviceId) { return fromRows(JSON.parse(text), deviceId); }

// ---------------------------------------------------------------- groups
const groupKey = name => String(name || '').trim().toLowerCase();
function ensureGroup(db, name, now) {
  const k = groupKey(name);
  if (!k) return '';
  const id = 'g:' + k;
  const g = db.groups[id];
  if (g && live(g)) return g.name;
  const n = Object.keys(db.groups).length;
  touch(db, 'groups', { id, name: String(name).trim(), colorIndex: g ? g.colorIndex : n % 6 }, now);
  return String(name).trim();
}
function groupInfo(db, name) { const g = db.groups['g:' + groupKey(name)]; return g || { name, colorIndex: 0 }; }
/** 0.1.13 change 1: where a group sits in its Tasks-tab section, on the same scale as task.order. A group she has dragged keeps
 *  its own number (orders[type] on the group record, synced: the newer change wins); one never dragged sits at its first
 *  member, as before. */
function groupSortKey(db, key, type) {
  const g = db.groups['g:' + key], o = g && live(g) && g.orders ? g.orders[type] : null;
  if (o != null) return o;
  let m = Infinity; Object.values(db.tasks).forEach(t => { if (live(t) && t.type === type && groupKey(t.group) === key && t.order < m) m = t.order; });
  return m === Infinity ? 0 : m;
}
/** 0.1.14 bug 5 (a): where a group sits in its section as drawn. A group she dragged: its own place. One never dragged: its first
 *  member that the section SHOWS (where it sits before any group is dragged). groupSortKey counts every member, also a pinned
 *  one (drawn under Pinned), a finished one or one resting today, so once one group had its own place, a never-dragged group
 *  could jump above it on such a hidden member's low number: the dropped group looked as if it snapped back down. */
function shownGroupKey(db, it, type) {
  const g = db.groups['g:' + it.key], o = g && live(g) && g.orders ? g.orders[type] : null;
  if (o != null) return o;
  return it.members && it.members.length ? Math.min(...it.members.map(x => x.task.order)) : groupSortKey(db, it.key, type);
}
function viewGroupKeys(db, type, viewDay, opts) {
  const s = buildTasksView(db, { cats: [], types: [], archived: false }, '', viewDay, opts).sections.find(x => x.type === type);
  return s ? s.groupKeys : {};
}
/** Drop a whole group between two neighbours of its section (their sort keys; null at an end). */
function moveGroup(db, key, type, prevKey, nextKey, now, at) {
  const id = 'g:' + key, g = db.groups[id];
  const v = at != null ? at : orderBetween(prevKey, nextKey);
  if (!g || !live(g)) { const name = (Object.values(db.tasks).find(t => live(t) && groupKey(t.group) === key) || {}).group || key; ensureGroup(db, name, now); }
  const cur = db.groups[id];
  return update(db, 'groups', id, { orders: Object.assign({}, cur.orders || {}, { [type]: v }) }, now);
}
function groupsList(db, type) {
  const seen = {};
  Object.values(db.tasks).forEach(t => {
    if (!live(t) || t.archived || !t.group || (type && t.type !== type)) return;
    // Change 11 (Isabella, 0.1.8): a group shows only while one of its tasks shows on the Tasks tab, so a finished one-time
    // task no longer keeps it alive either. One rule from the tasks: the group record (name, colour) is never deleted, so
    // restoring, unarchiving or undoing brings it back as it was.
    if (t.type === 'one-time' && oneTimeFinished(t, contributions(db, t.id))) return;
    const k = groupKey(t.group); if (!seen[k]) seen[k] = groupInfo(db, t.group).name;
  });
  return Object.values(seen).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

// ---------------------------------------------------------------- tasks
function normTask(f) {
  const t = Object.assign({
    name: '', category: 'growth', type: 'one-time', cadenceDays: 0, sleepUntil: '', group: '',
    log: 'done', unit: '', points: { mode: 'none', fixed: 0, amount: 0, per: 0 }, goals: [], goalBank: 0,
    pinned: false, archived: false, order: 0, pinOrder: 0, dueEarlyDay: '', reminder: null, awayMode: 'keep', deletedAt: null,
    repeat: 'interval', weekdays: [], dueDate: '', steps: []
  }, f);
  if (t.type !== 'recurring') { t.cadenceDays = 0; t.repeat = 'interval'; t.weekdays = []; }
  if (t.repeat === 'weekdays') { t.cadenceDays = 0; t.weekdays = (t.weekdays || []).map(Number).filter(d => d >= 0 && d <= 6).sort(); }
  else t.weekdays = [];
  if (t.type !== 'one-time') { if (t.type !== 'recurring') t.sleepUntil = ''; t.dueDate = ''; } // 0.1.11 change 8: a recurring task can sleep too
  if (t.type !== 'recurring' || !Array.isArray(t.sleeps)) delete t.sleeps; // [[from, until], ...]: days she put it to sleep (streaks step over them)
  t.steps = (t.steps || []).filter(s => s && String(s.text || '').trim()).map(s => ({ id: s.id || rid('st'), text: String(s.text).trim() }));
  if (t.log !== 'count') t.unit = '';
  if (t.log === 'done' && t.points.mode === 'rate') t.points = { mode: 'none', fixed: 0, amount: 0, per: 0 };
  // H (Dec 2): "Add to What's on today automatically". null = the type's own rule; true / false only when she chose
  // the other way. One-time tasks keep their due-date rule (DUE-3) either way; 0.1.21 change 1: they can be Yes too (default No).
  // Old data has no field and reads as null.
  t.autoToday = typeof t.autoToday === 'boolean' && t.autoToday !== autoTodayDefault(t.type) ? t.autoToday : null;
  const g = currentGoal(t);
  if (g && t.type === 'one-time' && g.period !== 'total') t.goals = [];
  return t;
}
const autoTodayDefault = type => type === 'daily' || type === 'recurring'; // daily every day, recurring when due; evergreen never
function autoTodayOf(t) { return typeof t.autoToday === 'boolean' ? t.autoToday : autoTodayDefault(t.type); }
function currentGoal(t) { return t.goals && t.goals.length ? t.goals[t.goals.length - 1] : null; }
function goalFor(t, day) { // the goal version in force on a day (DET-24)
  let v = null;
  (t.goals || []).forEach(g => { if (!g.from || g.from <= day) v = g; });
  return v;
}
/** A goal change starts a new version from the current period, so old periods keep their old target. */
function withGoal(t, goal, viewDay, ws) {
  const cur = currentGoal(t);
  if (!goal || !(goal.target > 0)) return { goals: [], goalBank: 0 };
  if (cur && cur.target === goal.target && cur.period === goal.period) return { goals: t.goals, goalBank: t.goalBank };
  if (!cur) return { goals: [{ target: goal.target, period: goal.period, from: '' }], goalBank: t.goalBank || 0 };
  const from = periodStart(goal.period, viewDay, ws), goals = t.goals.filter(g => !g.from || g.from < from);
  goals.push({ target: goal.target, period: goal.period, from });
  return { goals, goalBank: t.goalBank || 0 };
}
function maxOrder(db, field) { let m = 0; Object.values(db.tasks).forEach(t => { if (live(t) && t[field] > m) m = t[field]; }); return m; }
function addTask(db, fields, now) {
  const t = normTask(Object.assign({}, fields, { id: rid('t') }, fields.goal !== undefined ? withGoal({ goals: [] }, fields.goal, '') : {}));
  delete t.goal;
  if (currentGoal(t) && t.type === 'one-time' && currentGoal(t).period !== 'total') t.goals = [];
  clampSleep(t, dayFor(now || new Date(), db.settings.resetHour)); // 0.1.11 change 14: the due date wins over Sleep until
  if (t.group) t.group = ensureGroup(db, t.group, now);
  if (t.group) { // land right after the group's last member so it shows inside the folder
    const mem = Object.values(db.tasks).filter(x => live(x) && x.type === t.type && groupKey(x.group) === groupKey(t.group));
    t.order = mem.length ? orderAfterGroup(db, mem) : maxOrder(db, 'order') + 1000;
  } else t.order = maxOrder(db, 'order') + 1000;
  t.pinOrder = maxOrder(db, 'pinOrder') + 1000;
  touch(db, 'tasks', t, now);
  // M1 (sync N2): "the category I last used" belongs to this device (ui.js keeps it in dbeta.device), so adding a task
  // no longer rewrites the one synced settings record
  return t;
}
function orderAfterGroup(db, members) {
  const last = members.reduce((a, b) => (b.order > a.order ? b : a));
  const after = sortedBy(db, 'order').find(x => x.order > last.order);
  return orderBetween(last.order, after ? after.order : null);
}
function editTask(db, id, fields, viewDay, now) {
  const cur = db.tasks[id];
  const next = normTask(Object.assign(clone(cur), fields));
  clampSleep(next, dayFor(now || new Date(), db.settings.resetHour)); // 0.1.11 change 14
  if ('goal' in fields) Object.assign(next, withGoal(cur, fields.goal, viewDay, db.settings.weekStart));
  delete next.goal;
  next.group = next.group ? ensureGroup(db, next.group, now) : '';
  return touch(db, 'tasks', next, now);
}

// ---------------------------------------------------------------- ordering (only the moved task changes)
function orderBetween(a, b) {
  if (a == null && b == null) return 1000;
  if (a == null) return b - 1000;
  if (b == null) return a + 1000;
  return (a + b) / 2;
}
function sortedBy(db, field, filter) {
  return Object.values(db.tasks).filter(t => live(t) && (!filter || filter(t))).sort((a, b) => a[field] - b[field] || (a.id < b.id ? -1 : 1));
}
/** Move a task to just before/after another one. Writes the moved task only (TASK-36, MN-4). */
function reorder(db, movedId, targetId, after, pinned, now) {
  const field = pinned ? 'pinOrder' : 'order';
  const list = sortedBy(db, field, t => t.id !== movedId && (!pinned || t.pinned));
  const i = list.findIndex(t => t.id === targetId);
  if (i < 0) return null;
  const a = after ? list[i] : list[i - 1], b = after ? list[i + 1] : list[i];
  const v = orderBetween(a ? a[field] : null, b ? b[field] : null);
  if ((a && Math.abs(v - a[field]) < 1e-6) || (b && Math.abs(b[field] - v) < 1e-6)) { renumber(db, field, now); return reorder(db, movedId, targetId, after, pinned, now); }
  return update(db, 'tasks', movedId, { [field]: v }, now);
}
function renumber(db, field, now) {
  const list = sortedBy(db, field), slots = {};
  // 0.1.14 bug 5: a dragged group's place (orders[type]) is on the same scale as task.order, so it is moved with the tasks:
  // it keeps the same tasks below and above it (and the same order among groups in that gap)
  if (field === 'order') Object.values(db.groups).forEach(g => {
    if (!live(g) || !g.orders) return;
    Object.keys(g.orders).forEach(type => { const o = g.orders[type]; if (o == null) return;
      const n = list.filter(t => t.order < o).length, tie = list.some(t => t.order === o);
      (slots[n + (tie ? 't' : 'g')] = slots[n + (tie ? 't' : 'g')] || []).push({ g, type, o, n, tie }); });
  });
  list.forEach((t, i) => update(db, 'tasks', t.id, { [field]: (i + 1) * 1000 }, now));
  const changed = {};
  Object.values(slots).forEach(s => s.sort((a, b) => a.o - b.o).forEach((x, j) => {
    const v = x.tie ? (x.n + 1) * 1000 : x.n * 1000 + 1000 * (j + 1) / (s.length + 1); // tied with task n+1: tied again
    const c = changed[x.g.id] = changed[x.g.id] || Object.assign({}, x.g.orders); c[x.type] = v;
  }));
  Object.keys(changed).forEach(id => update(db, 'groups', id, { orders: changed[id] }, now));
}
/** 0.1.14 bug 5: where an item of a Tasks-tab section sits on the shared order scale: a card its order, a group groupSortKey. */
function itemKey(db, ref, type, gk) {
  if (!ref) return null;
  if (ref.group != null) return gk && gk[ref.group] != null ? gk[ref.group] : groupSortKey(db, ref.group, type);
  return db.tasks[ref.task] ? db.tasks[ref.task].order : null;
}
// view = { day, opts }: the Tasks tab the drop was made on, so a never-dragged neighbour group counts where it is drawn
function gapBetween(db, type, prev, next, now, view) { // the number between two neighbours; numbers too close together are spread first
  const keys = () => { const gk = view ? viewGroupKeys(db, type, view.day, view.opts) : null; return [itemKey(db, prev, type, gk), itemKey(db, next, type, gk)]; };
  let [a, b] = keys();
  if (a != null && b != null && b - a < 1e-6) { renumber(db, 'order', now); [a, b] = keys(); }
  return orderBetween(a, b);
}
/** 0.1.14 bug 5: drop a card at the top level of its section, between two neighbours ({task: id} or {group: key}; null at an end).
 *  Placed by the neighbours' own numbers, groups included, so it lands exactly where it was dropped; it leaves any group. */
function placeTask(db, id, type, prev, next, now, view) { return update(db, 'tasks', id, { order: gapBetween(db, type, prev, next, now, view), group: '' }, now); }
/** The same for a whole group (0.1.13 change 1's moveGroup, with neighbours given as items). */
function placeGroup(db, key, type, prev, next, now, view) { return moveGroup(db, key, type, null, null, now, gapBetween(db, type, prev, next, now, view)); }
function setGroup(db, id, name, now) {
  const t = db.tasks[id], g = name ? ensureGroup(db, name, now) : '';
  const changes = { group: g };
  if (g) {
    const mem = Object.values(db.tasks).filter(x => live(x) && x.id !== id && x.type === t.type && groupKey(x.group) === groupKey(g));
    if (mem.length) changes.order = orderAfterGroup(db, mem);
  }
  return update(db, 'tasks', id, changes, now);
}

// ---------------------------------------------------------------- entries and the single-completion rule
function pointsFor(task, v) {
  const p = task.points || {};
  if (p.mode === 'fixed') return Math.max(0, +p.fixed || 0);
  if (p.mode === 'rate' && p.per > 0) {
    const x = task.log === 'time' ? (v && v.minutes) || 0 : task.log === 'count' ? (v && v.count) || 0 : 0;
    return Math.max(0, Math.floor(x * p.amount / p.per));
  }
  return 0;
}
function hasPoints(task) { const p = task.points || {}; return (p.mode === 'fixed' && p.fixed > 0) || (p.mode === 'rate' && p.amount > 0 && p.per > 0); }
function makeEntry(db, f, now) {
  const d = now || new Date();
  const e = { id: rid('e'), kind: f.kind, at: iso(d), tz: -d.getTimezoneOffset(), day: f.day, deletedAt: null };
  ['taskId', 'sessionId', 'name', 'category', 'taskType', 'minutes', 'seconds', 'count', 'unit', 'points', 'done', 'originalDay', 'source', 'note', 'fin', 'rate', 'pomo', 'workSeconds', 'breakSeconds', 'workedAt', 'ptsSet', 'phases', 'listed']
    .forEach(k => { if (f[k] != null && f[k] !== '') e[k] = f[k]; });
  if (e.points == null) e.points = 0;
  if (e.done == null) e.done = 0;
  // 0.1.11 change 11 (rule 3): a completion notes that the task was on that day's What's on today, so a later settings change
  // can't take a task she already did off that day's list
  if (e.done > 0 && e.taskId && e.listed == null && live(db.tasks[e.taskId]) && todayList(db, e.day).main.indexOf(e.taskId) >= 0) e.listed = 1;
  return touch(db, 'entries', e, now);
}
/** Per-task contributions: THE one place every number on screen is computed from. Cached per db revision. */
const _cache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
function index(db) {
  const c = _cache && _cache.get(db);
  if (c && c.clock === db.meta.clock) return c;
  const byTask = {};
  Object.values(db.entries).forEach(e => {
    if (!live(e) || !e.taskId || (e.kind !== 'task' && e.kind !== 'timer')) return;
    (byTask[e.taskId] = byTask[e.taskId] || []).push({ taskId: e.taskId, day: e.day, at: e.at, minutes: e.minutes || 0, seconds: e.seconds || 0, count: e.count || 0, points: e.points || 0, done: e.done || 0, fin: e.fin || 0, listed: e.listed || 0, entryId: e.id });
  });
  const marks = {};
  const steps = {};
  Object.values(db.marks).forEach(m => {
    if (!live(m)) return;
    marks[m.id] = m;
    if (m.kind === 'step') (steps[m.taskId] = steps[m.taskId] || []).push(m);
  });
  const out = { clock: db.meta.clock, byTask, marks, steps };
  if (_cache) _cache.set(db, out);
  return out;
}
function contributions(db, taskId, upTo, from) {
  const keep = c => (!upTo || c.day <= upTo) && (!from || c.day >= from);
  const base = (index(db).byTask[taskId] || []).filter(keep), extra = LIVE.filter(c => c.taskId === taskId && keep(c));
  return extra.length ? base.concat(extra) : base;
}
/** MN-2: the running timer's work so far, set by the screen before it draws and cleared while a session is being saved. */
let LIVE = [];
function setLive(list) { LIVE = Array.isArray(list) ? list : []; }
function liveFromTimer(db, st, nowMs) {
  if (!st) return [];
  const day = dayFor(new Date(st.startedAt), db.settings.resetHour), at = iso(new Date(nowMs));
  const one = (taskId, sec, count, done) => ({ taskId, day, at, minutes: Math.floor(sec / 60), seconds: 0, count: count || 0, points: 0, done: done || 0, fin: 0, live: true });
  const out = st.plan ? Object.keys(st.plan.items).map(id => { const it = planItem(st, id, nowMs), tk = db.tasks[id];
      const amt = tk && tk.log === 'time' ? Math.floor(it.sec / 60) : (it.count || 0);
      const dn = it.done && logOnly(tk) ? logRuleDone(db, tk, day, amt) : it.done && oneGoal(tk, day) ? (finishNeeds(db, tk, day, amt) ? 0 : 1) : it.done; // 0.1.16 change 4; 0.1.17 change 1
      return one(id, it.sec, it.count, dn); })
    : st.taskId ? [one(st.taskId, timerTotals(st, nowMs).workSec, 0, 0)] : [];
  return out.filter(c => live(db.tasks[c.taskId]) && (c.minutes > 0 || c.count > 0 || c.done > 0));
}
function valueOf(task, cs) {
  if (task.log === 'time') return cs.reduce((s, c) => s + c.minutes, 0);
  if (task.log === 'count') return cs.reduce((s, c) => s + c.count, 0);
  return cs.reduce((s, c) => s + c.done, 0);
}
const completions = cs => cs.reduce((s, c) => s + c.done, 0);
function lifetimePoints(db) {
  return Object.values(db.entries).reduce((s, e) => s + (live(e) ? e.points || 0 : 0), 0);
}
/** Tasks done on a day, defined once (PTS-8): completions plus one per Quick Log. */
function tasksDoneOn(db, day) {
  return Object.values(db.entries).reduce((s, e) => !live(e) || e.day !== day ? s : s + (e.kind === 'quick' ? 1 : (e.kind === 'task' || e.kind === 'timer') ? e.done || 0 : 0), 0);
}

// ---------------------------------------------------------------- task state
function hasMark(db, taskId, day, kind) { return !!index(db).marks[taskId + '|' + day + '|' + kind]; }
function doneOnDay(task, cs) { // cs = that day's contributions
  const g = currentGoal(task), dayGoal = g && g.period === 'day' ? g.target : 0;
  if (task.log === 'done') return completions(cs) >= (dayGoal || 1);
  return completions(cs) >= 1 || (dayGoal > 0 && valueOf(task, cs) >= dayGoal);
}
function byDay(cs) { const m = {}; cs.forEach(c => { (m[c.day] = m[c.day] || []).push(c); }); return m; }
function lastDoneDay(task, cs, strict) {
  const m = byDay(cs); let last = '';
  Object.keys(m).forEach(d => { if (d > last && (strict ? doneOnDay(task, m[d]) : completions(m[d]) > 0)) last = d; });
  return last;
}
function oneTimeFinished(task, cs) {
  const g = currentGoal(task);
  // A one-time task with a total goal finishes only when the total is reached or she explicitly finishes it;
  // logging work (or ticking a flat task) counts toward the goal and keeps it on the list.
  if (g && g.period === 'total') return valueOf(task, cs) >= g.target || cs.some(c => c.fin);
  return completions(cs) >= 1;
}
function hourMet(db, task, g, now) { // MR-44: this clock hour's goal for an hourly task
  const h0 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours()).getTime();
  return valueOf(task, contributions(db, task.id).filter(c => { const t = Date.parse(c.at); return t >= h0 && t < h0 + 3600000; })) >= g.target;
}
function taskState(db, task, viewDay, now) {
  const cs = contributions(db, task.id, viewDay);
  const s = { skipped: hasMark(db, task.id, viewDay, 'skip'), hidden: hasMark(db, task.id, viewDay, 'hide'), resting: false, finished: false, sleeping: false, dueIn: null, never: false, list: null };
  const early = task.dueEarlyDay === viewDay;
  if (task.type === 'one-time') {
    s.finished = oneTimeFinished(task, cs);
    s.sleeping = oneTimeAsleep(task, viewDay);
    if (task.dueDate) s.dueDateIn = daysBetween(viewDay, task.dueDate); // DUE-2: 0 = due today, < 0 = overdue
  } else if (task.type === 'recurring') {
    const r = recurInfo(task, cs, viewDay, createdDayOf(db, task), d => awaySched(db, d));
    s.never = r.never; s.dueIn = r.dueIn; s.paused = !!r.paused;
    s.sleeping = !!r.sleeping; // 0.1.11 change 8: put to sleep until a later day
    s.resting = !r.due && !early && !s.sleeping;
  } else if (task.type === 'daily') {
    // MR-44: on today an hourly goal keeps the task on the list until this hour's goal is met; it comes back each new hour.
    // Past days, streaks and complete days still use doneOnDay.
    const g = currentGoal(task), d = now || new Date();
    if (g && g.period === 'hour' && viewDay === dayFor(d, db.settings.resetHour)) s.resting = hourMet(db, task, g, d) && !early;
    else s.resting = doneOnDay(task, cs.filter(c => c.day === viewDay)) && !early;
  }
  s.active = !task.archived && !s.finished && !s.sleeping && !s.resting && !s.skipped && !s.hidden;
  if (!task.archived && !s.finished && !s.active) s.list = task.type === 'recurring' ? 'recurring' : task.type === 'daily' ? 'daily' : 'nottoday';
  return s;
}
/** Is a recurring task due on a day? Every-N-days counts calendar days from the last completion;
 *  weekday tasks are due on the latest chosen weekday not yet done since (WKD-2: a missed day stays due
 *  until done or until the next chosen weekday replaces it, so it never piles up). */
function recurInfo(task, cs, day, created, isAway) { // 0.1.11 change 8: asleep until a later day, then due that day (not "overdue")
  const r = recurAway(task, cs, day, created, isAway), sl = sleepOn(task, day), su = task.sleepUntil;
  if (sl) return Object.assign({}, r, { due: false, sleeping: true, dueIn: daysBetween(day, sl[1]) });
  return r.due && su && su <= day ? Object.assign({}, r, { dueIn: Math.max(r.dueIn, -daysBetween(su, day)) }) : r; // overdue counts from the wake day
}
/** 0.1.11 change 14: the latest day a one-time task may sleep until: the day before its due date, when DUE-3 puts it on the
 *  list ("due tomorrow"). '' when it has no due date (no limit). */
function sleepCap(task) { return task && task.type === 'one-time' && task.dueDate ? addDays(task.dueDate, -1) : ''; }
/** Store-time form of the same rule: a sleep past the cap becomes the cap, or is cleared when the cap is today or earlier. */
function clampSleep(t, todayK) {
  const cap = sleepCap(t);
  if (cap && t.sleepUntil && t.sleepUntil > cap) t.sleepUntil = cap > todayK ? cap : '';
  return t;
}
/** Is a one-time task asleep on a day? Its due date always wins: a sleep (typed, older, or synced from another device) never
 *  hides it from the day before its due date on. */
function oneTimeAsleep(task, day) {
  if (!task.sleepUntil || !(task.sleepUntil > day)) return false;
  const cap = sleepCap(task);
  return !cap || day < cap;
}
/** 0.1.11 change 8: the sleep [from, until) covering a day, if any. Only the days she chose: a past day before she put it to
 *  sleep keeps what it was. */
function sleepOn(task, day) { return task.type === 'recurring' && Array.isArray(task.sleeps) ? task.sleeps.find(p => p[0] <= day && day < p[1]) || null : null; }
/** 0.1.20: asleep on a day by Sleep until (ADD-5, C8), whatever list it is in; a one-time task's due date still wins (C14). */
function taskAsleep(task, day) { return task.type === 'one-time' ? oneTimeAsleep(task, day) : !!sleepOn(task, day); }
/** 0.1.11 change 8: put a due recurring task to sleep from `day` until `until` (a later day), when it is due again. */
function sleepTask(db, taskId, day, until, now) {
  const t = db.tasks[taskId];
  if (!live(t) || t.type !== 'recurring' || !(until > day)) return null;
  const sleeps = (Array.isArray(t.sleeps) ? t.sleeps.filter(p => p[1] <= day) : []).concat([[day, until]]).slice(-20);
  return update(db, 'tasks', taskId, { sleepUntil: until, sleeps }, now);
}
/** Wake it now (Due early on a sleeping task): the sleep ends on `day`. */
function wakeTask(db, taskId, day, now) {
  const t = db.tasks[taskId]; if (!live(t)) return null;
  const sleeps = (Array.isArray(t.sleeps) ? t.sleeps : []).map(p => (p[0] <= day && day < p[1] ? [p[0], day] : p)).filter(p => p[1] > p[0]);
  return update(db, 'tasks', taskId, t.type === 'recurring' ? { sleepUntil: '', sleeps } : { sleepUntil: '' }, now);
}
function recurAway(task, cs, day, created, isAway) { // isAway (W3): a "pauses while away" task is not due on Away days
  const r = recurPlain(task, cs, day, created);
  if (!isAway || task.awayMode !== 'pause') return r; // "keeps its schedule" tasks are unchanged and can be overdue after a trip (Q11)
  if (isAway(day)) return Object.assign({}, r, { due: false, paused: true, dueIn: Math.max(1, r.dueIn == null ? 1 : r.dueIn) });
  if (!r.due) return r;
  let n = 0; // the first day back: the days it waited during a trip don't count as overdue (dueIn 0, not "5d overdue")
  for (let d = addDays(day, r.dueIn), k = 0; d < day && k < 400; d = addDays(d, 1), k++) if (isAway(d)) n++;
  return Object.assign({}, r, { dueIn: Math.min(0, r.dueIn + n) });
}
function recurPlain(task, cs, day, created) { // created: the day the task was made, by the day-reset rule
  const last = lastDoneDay(task, cs, true);
  if (task.repeat === 'weekdays') {
    const wd = task.weekdays || [];
    if (!wd.length) return { due: false, dueIn: null, never: !last };
    let prev = null, next = null;
    for (let i = 0; i < 7 && !prev; i++) { const d = addDays(day, -i); if (wd.indexOf(weekday(d)) >= 0) prev = d; }
    for (let i = 1; i <= 7 && !next; i++) { const d = addDays(day, i); if (wd.indexOf(weekday(d)) >= 0) next = d; }
    const due = !!prev && (!created || prev >= created) && (!last || last < prev);
    return { due, dueIn: due ? -daysBetween(prev, day) : daysBetween(day, next), never: !last, next };
  }
  if (!last) return { due: true, dueIn: 0, never: true };
  const dueIn = task.cadenceDays - daysBetween(last, day);
  return { due: dueIn <= 0, dueIn, never: false };
}
function dueAtStart(db, task, day, evenHidden, byType) { // for the day snapshot: was it on that day's list when the day began? (evenHidden: as if not Not today, Change 8; byType: ignore her "automatically" choice, Change 9)
  if (task.archived || !live(task) || hasMark(db, task.id, day, 'skip') || (!evenHidden && hasMark(db, task.id, day, 'hide'))) return false;
  if (!byType && task.type !== 'one-time' && typeof task.autoToday === 'boolean') { // H: her own choice for this task; adding or removing by hand still works
    if (!task.autoToday) return false;
    if (task.type === 'evergreen') return true; // every day, like a daily task
  }
  if (task.type === 'daily') return true;
  const before = contributions(db, task.id, addDays(day, -1));
  if (task.type === 'one-time') // DUE-3: due tomorrow, due today and overdue join the main list
    return (task.autoToday === true || (!!task.dueDate && daysBetween(day, task.dueDate) <= 1)) && !oneTimeFinished(task, before) && !oneTimeAsleep(task, day); // 0.1.21 change 1: "automatically: Yes" every day until finished
  if (task.type !== 'recurring') return false;
  if (task.dueEarlyDay === day) return true;
  return recurInfo(task, before, day, createdDayOf(db, task), d => awaySched(db, d)).due;
}

// ---------------------------------------------------------------- checklist steps (CHK-*)
/** Steps reset each time a repeating task comes due again: daily tasks every day, other repeating
 *  tasks after each completion. One-time tasks never reset. */
function stepCycleStart(db, task, viewDay) {
  if (task.type === 'one-time') return '';
  if (task.type === 'daily') return viewDay;
  const last = lastDoneDay(task, contributions(db, task.id, addDays(viewDay, -1)), false);
  return last ? addDays(last, 1) : '';
}
function stepsState(db, task, viewDay) {
  const from = stepCycleStart(db, task, viewDay), ticks = (index(db).steps[task.id] || []).filter(m => m.day >= from && m.day <= viewDay);
  return (task.steps || []).map(s => ({ id: s.id, text: s.text, done: ticks.some(m => m.stepId === s.id) }));
}
/** Ticking a step only records the tick; it never completes the task (CHK-2). */
function toggleStep(db, taskId, stepId, viewDay, now) {
  const task = db.tasks[taskId], from = stepCycleStart(db, task, viewDay);
  const ticks = (index(db).steps[taskId] || []).filter(m => m.stepId === stepId && m.day >= from && m.day <= viewDay);
  if (ticks.length) { ticks.forEach(m => update(db, 'marks', m.id, { deletedAt: iso(now) }, now)); return false; }
  const id = taskId + '|' + viewDay + '|step:' + stepId, cur = db.marks[id];
  touch(db, 'marks', { id, taskId, day: viewDay, kind: 'step', stepId, deletedAt: null, createdAt: cur && cur.createdAt }, now);
  return true;
}

/** Editing steps outside the form (CHK-4..6). Each is one change to the task record, so Undo restores it. */
function addStep(db, taskId, text, now) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const step = { id: rid('st'), text: t };
  update(db, 'tasks', taskId, { steps: (db.tasks[taskId].steps || []).concat([step]) }, now);
  return step;
}
function renameStep(db, taskId, stepId, text, now) { // keeps the id, so ticks stay attached
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  update(db, 'tasks', taskId, { steps: db.tasks[taskId].steps.map(s => (s.id === stepId ? { id: s.id, text: t } : s)) }, now);
  return true;
}
function removeStep(db, taskId, stepId, now) {
  update(db, 'tasks', taskId, { steps: db.tasks[taskId].steps.filter(s => s.id !== stepId) }, now);
}
function moveStep(db, taskId, stepId, toIndex, now) { // toIndex = its position in the list after the move
  const list = db.tasks[taskId].steps.slice(), from = list.findIndex(s => s.id === stepId);
  if (from < 0) return;
  const [s] = list.splice(from, 1);
  list.splice(Math.max(0, Math.min(list.length, toIndex)), 0, s);
  update(db, 'tasks', taskId, { steps: list }, now);
}

// ---------------------------------------------------------------- daily on-device backups (BAK-*)
const BACKUPS_KEPT = 7;
function backupOf(db, day, now) {
  return { id: 'bak:' + day, day, at: iso(now), tasks: Object.values(db.tasks).filter(live).length, entries: topLevelEntries(db).length, data: serialize(db) };
}
/** Review should-fix 4: a copy of the data an import or a restore is about to replace, kept beside the daily
 *  backups (labelled, never counted as the day's backup). Nothing to keep on an empty device: null. */
function backupBefore(db, day, now, reason) {
  if (!Object.values(db.tasks).some(live) && !Object.values(db.entries).some(live)) return null;
  return Object.assign(backupOf(db, day, now), { id: 'bak:' + day + ':' + reason + ':' + now.getTime(), reason });
}
// QA-1: an empty dataset (a new device before its import) is never backed up, so the day's one backup isn't
// spent on nothing and taken again only tomorrow
function backupDue(list, day, db) {
  if (db && !Object.values(db.tasks).some(live) && !Object.values(db.entries).some(live)) return false;
  return !(list || []).some(b => b.day === day && !b.reason); // a before-import copy is not the day's backup
}
/** Keep the newest 7 by DAY (never by list order); return which to drop. */
function pruneBackups(list) {
  const sorted = (list || []).slice().sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return { keep: sorted.slice(0, BACKUPS_KEPT), drop: sorted.slice(BACKUPS_KEPT) };
}
/** When space runs low, the backup to give up first is the oldest by day (BAK-3). */
function backupToDropForSpace(list) {
  const sorted = (list || []).slice().sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return sorted[0] || null;
}
function restoreBackup(b, deviceId) {
  const db = deserialize(b.data, deviceId);
  db.deviceId = deviceId || db.deviceId;
  db.epoch = rid('ep'); // a restore replaces the dataset, like an import
  db._unsaved = {};
  return db;
}

// ---------------------------------------------------------------- stats, goals, streaks
function stats(db, task, viewDay) {
  const cs = contributions(db, task.id, viewDay);
  const inRange = (a, b) => cs.filter(c => c.day >= a && c.day <= b);
  return {
    today: valueOf(task, inRange(viewDay, viewDay)),
    week: valueOf(task, inRange(weekStart(viewDay, db.settings.weekStart), viewDay)),
    month: valueOf(task, inRange(periodStart('month', viewDay), viewDay)),
    life: valueOf(task, cs)
  };
}
function fmtValue(task, v) {
  v = v || 0; // "0m" / "0 pages" / "0 times", not a "—" that shows as a bare bar in the boxes
  if (task.log === 'time') return fmtMinutes(v);
  if (task.log === 'count') return v + (task.unit ? ' ' + task.unit : '');
  return v + (v === 1 ? ' time' : ' times'); // words, not a "×" sign that reads as an odd symbol in the boxes
}
function goalText(task, g) {
  g = g || currentGoal(task); if (!g) return '';
  const per = { hour: ' / hour', day: ' / day', week: ' / week', month: ' / month', year: ' / year', total: ' total' }[g.period];
  const v = task.log === 'time' ? fmtMinutes(g.target) : task.log === 'count' ? g.target + ' ' + (task.unit || '') : g.target + (g.target === 1 ? ' time' : ' times');
  return v + per;
}
function goalProgress(db, task, viewDay, now, todayK) {
  const g = currentGoal(task); if (!g) return null;
  let cs, label;
  if (g.period === 'hour') {
    if (viewDay !== todayK) return null; // hourly progress only makes sense for the hour we are in
    const d = now || new Date(), h0 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime();
    cs = contributions(db, task.id, viewDay).filter(c => Date.parse(c.at) >= h0 && Date.parse(c.at) < h0 + 3600000);
    label = 'This hour';
  } else if (g.period === 'total') { cs = contributions(db, task.id, viewDay); label = 'So far'; }
  else { cs = contributions(db, task.id, viewDay, periodStart(g.period, viewDay, db.settings.weekStart)); label = { day: 'Today', week: 'This week', month: 'This month', year: 'This year' }[g.period]; }
  if (g.period === 'day' && viewDay !== todayK) label = fmtDay(viewDay, todayK);
  const current = valueOf(task, cs), pct = Math.min(100, Math.round(current / g.target * 100));
  return { current, target: g.target, pct, met: current >= g.target, label, period: g.period };
}
/** Streak walk: each period counts, breaks, or is stepped over (skip mark, away day, unfinished current period). */
function streak(db, task, viewDay, opts) {
  const g = currentGoal(task), P = g ? g.period : 'day';
  if (g && ['day', 'week', 'month', 'year'].indexOf(P) < 0) return 0;
  if (!g && task.type !== 'daily') return 0;
  const away = (opts && opts.isAway) || (() => false);
  const days = byDay(contributions(db, task.id, viewDay));
  const created = String(task.createdAt || '').slice(0, 10);
  const rangeCs = (a, b) => { const out = []; Object.keys(days).forEach(d => { if (d >= a && d <= b) out.push.apply(out, days[d]); }); return out; };
  const stepped = (a, b) => { for (let d = a; d <= b; d = addDays(d, 1)) if (hasMark(db, task.id, d, 'skip') || away(d) || sleepOn(task, d)) return true; return false; }; // 0.1.11 change 8: asleep days step over like a skip
  const ws = db.settings.weekStart; let p = periodStart(P, viewDay, ws), n = 0, first = true, guard = 1000;
  while (guard--) {
    const end = periodEnd(P, p, ws) < viewDay ? periodEnd(P, p, ws) : viewDay;
    let met;
    if (g) { const v = goalFor(task, p); if (!v || v.period !== P) break; met = valueOf(task, rangeCs(p, end)) >= v.target; }
    else met = doneOnDay(task, days[p] || []);
    if (met) n++;
    else if (!first && !stepped(p, end)) break;
    first = false;
    if (!met && created && end < created) break;
    p = periodStart(P, addDays(p, -1), ws);
  }
  return n + (g ? task.goalBank || 0 : 0);
}
function lastInfo(db, task, viewDay) {
  const cs = contributions(db, task.id, viewDay);
  const d = lastDoneDay(task, cs, false);
  if (d) return { day: d, kind: 'done' };
  const w = cs.reduce((m, c) => (c.day > m ? c.day : m), '');
  return w ? { day: w, kind: 'work' } : { day: '', kind: 'never' };
}
/** 0.1.11 change 3: what the "Add tasks" picker's line under a task shows. Exactly one thing, the first that applies:
 *  due (a due date, or a recurring task's due status) > goal progress (day/week/month/year goal) > streak > last done > category.
 *  ui.js words it with the same helpers as the task card. */
function pickLine(db, task, viewDay, todayK, now) {
  const s = taskState(db, task, viewDay);
  if (s.dueDateIn != null && !s.finished) return { kind: 'due', n: s.dueDateIn };
  if (task.type === 'recurring' && !s.paused && !s.never && s.dueIn != null && (s.dueIn > 0 || !s.resting)) return { kind: 'rdue', state: s }; // the card's recurring status
  const g = currentGoal(task);
  if (g && ['day', 'week', 'month', 'year'].indexOf(g.period) >= 0) { const gp = goalProgress(db, task, viewDay, now, todayK); if (gp) return { kind: 'goal', current: gp.current, target: gp.target, period: gp.period }; }
  const k = taskStreak(db, task, viewDay);
  if (k > 0) return { kind: 'streak', n: k };
  const li = lastInfo(db, task, viewDay);
  if (li.day) return { kind: 'last', n: Math.max(0, daysBetween(li.day, todayK)) };
  return { kind: 'cat', category: task.category };
}
function lastLabel(info, todayK) {
  if (!info.day) return 'Never';
  const n = daysBetween(info.day, todayK);
  return n === 0 ? 'Today' : n === 1 ? 'Yesterday' : fmtDay(info.day, todayK);
}
function recentValues(db, task) { // quick-fill chips (LOG-5): newest distinct values
  const cs = contributions(db, task.id).slice().sort((a, b) => (a.at < b.at ? 1 : -1));
  const out = [];
  cs.forEach(c => { const v = task.log === 'time' ? c.minutes : c.count; if (v > 0 && out.indexOf(v) < 0 && out.length < 3) out.push(v); });
  return out;
}
function investedMinutes(db, task, viewDay) { return contributions(db, task.id, viewDay).reduce((s, c) => s + c.minutes, 0); }

// ---------------------------------------------------------------- actions
// ---------------------------------------------------------------- 0.1.16 change 4 (Isabella's Log / Finished! design, LOG-8, MR-18)
// Daily and Recurring time or count tasks have one "Log" button (Evergreen keeps its own rules). A log counts as done for the
// day (rests the task) unless the task has a DAY goal; then only once the day's total reaches the goal. No goal, or a week,
// month or year goal: any log rests it. Existing entries are never changed (no migration).
const logOnly = task => !!task && (task.type === 'daily' || task.type === 'recurring') && (task.log === 'time' || task.log === 'count');
function logRuleDone(db, task, day, add) {
  const g = goalFor(task, day);
  if (!g || (g.period !== 'day' && g.period !== 'total')) return 1;
  // a day goal counts today; a total goal (shortcut: not in her rules; treated like the plan row's rowGoalMet, all time) counts every entry
  const cs = contributions(db, task.id, day, g.period === 'day' ? day : null).filter(c => !c.live);
  return valueOf(task, cs) + Math.max(0, +add || 0) >= g.target ? 1 : 0;
}
// One-time time or count tasks have "Log" and "Finished!". With any goal, Finished! needs this entry to bring the task's total
// (all time for a total goal, else the goal's period) to the goal. Returns null when it may finish, else { target, have, unit }.
// exceptEntryId leaves out the entry being edited; the running timer's live work is left out (the caller passes it as `add`).
// 0.1.17 change 1: a One-time time or count task WITH a goal has one button: "Log" while its total plus this entry stays below the
// goal, "Finished!" once it would reach it (so never a Log and a Finished! that do the same thing). No goal: both buttons.
const oneGoal = (task, day) => !!task && task.type === 'one-time' && (task.log === 'time' || task.log === 'count') && !!goalFor(task, day);
function finishNeeds(db, task, day, add, exceptEntryId) {
  if (!task || task.type !== 'one-time' || (task.log !== 'time' && task.log !== 'count')) return null;
  const g = goalFor(task, day); if (!g || !(g.target > 0)) return null;
  const from = g.period === 'total' ? null : periodStart(g.period, day, db.settings.weekStart);
  const cs = contributions(db, task.id, day, from).filter(c => !c.live && (!exceptEntryId || c.entryId !== exceptEntryId));
  const have = valueOf(task, cs) + Math.max(0, +add || 0);
  return have >= g.target ? null : { target: g.target, have, unit: task.log === 'time' ? 'min' : (task.unit || 'units') };
}
function logTask(db, taskId, o, viewDay, now) {
  const task = db.tasks[taskId];
  const v = { minutes: Math.max(0, +o.minutes || 0), count: Math.max(0, +o.count || 0) };
  if (task.log === 'count' && !(v.count >= 1)) return { ok: false, reason: 'count required' };
  const g = currentGoal(task), before = goalProgress(db, task, viewDay, now, viewDay);
  let done, fin = 0;
  if (task.log === 'done' || task.type === 'evergreen') {
    done = 1;
    if (task.type === 'one-time' && g && g.period === 'total' && o.finishGoal) fin = 1;
  }
  else if (o.logRule && logOnly(task)) done = logRuleDone(db, task, viewDay, task.log === 'time' ? v.minutes : v.count); // 0.1.16 change 4: the one Log button (an explicit finish flag from other callers is kept)
  else if (task.type === 'one-time' && g && g.period === 'total') {
    const prior = valueOf(task, contributions(db, taskId, viewDay));
    const add = task.log === 'time' ? v.minutes : task.log === 'count' ? v.count : 1;
    done = prior < g.target && prior + add >= g.target ? 1 : 0; // LOG-9: the entry that reaches the total completes it
    if (o.finishGoal && !done) { done = 1; fin = 1; } // she explicitly finished it before the total
  } else done = o.finish ? 1 : 0;
  if (!done && !(v.minutes > 0) && !(v.count > 0)) return { ok: false, reason: 'nothing to log' }; // review: "Worked on it" with no time saved an empty entry
  const pts = o.points != null && o.points !== '' ? Math.max(0, +o.points || 0) : pointsFor(task, v);
  const e = makeEntry(db, {
    kind: 'task', day: viewDay, taskId, name: task.name, category: task.category, taskType: task.type,
    minutes: v.minutes || null, count: task.log === 'count' ? v.count : null, unit: task.log === 'count' ? task.unit : null, points: pts, done, fin: fin || null, note: cleanNote(o.note)
  }, now);
  if (done && task.dueEarlyDay) update(db, 'tasks', taskId, { dueEarlyDay: '' }, now);
  if (done && task.type === 'recurring' && task.sleepUntil) update(db, 'tasks', taskId, { sleepUntil: '' }, now); // 0.1.11 change 8: done, so the next due counts from now
  const after = goalProgress(db, db.tasks[taskId], viewDay, now, viewDay);
  return { ok: true, entry: e, done, goalHit: !!(after && after.met && !(before && before.met)) };
}
function quickLog(db, f, viewDay, now) {
  return makeEntry(db, { kind: 'quick', day: viewDay, name: f.name, category: f.category, minutes: f.minutes || null, count: f.count || null, unit: f.count ? f.unit || 'units' : null, points: Math.max(0, +f.points || 0), done: 1, note: cleanNote(f.note) }, now);
}
const NOTE_MAX = 200;
function cleanNote(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX); } // one line (NOTE-1)
function setEntryNote(db, entryId, note, now) { // NOTE-2: notes are edited with the entry
  const n = cleanNote(note), e = db.entries[entryId];
  const next = clone(e); if (n) next.note = n; else delete next.note;
  return touch(db, 'entries', next, now);
}
// HIST-12/HIST-19 (MR-43, extended by HX-6/HX-7): the shared entry-edit popup's rules. f may hold minutes, seconds, count,
// done, points, note, and for Quick Log name and category; day + time ('HH:MM') move it. Returns {ok, entry} or {ok:false, reason}
// with a reason code (EDIT_REASONS has the words). Points follow a new amount unless they were set by hand or sent in f.points.
const EDIT_REASONS = { future: "Can't move an entry into the future", 'count required': 'A count needs at least 1', empty: 'Nothing left in this entry. Use Delete instead.',
  negative: 'Numbers must be 0 or more', 'not allowed': "This line's date and time follow its plan session", gone: 'This entry was already deleted' };
function editEntry(db, entryId, f, now) {
  const e = db.entries[entryId]; if (!e || !live(e)) return { ok: false, reason: 'gone' };
  const task = e.taskId ? db.tasks[e.taskId] : null, next = clone(e), d = now || new Date(), sess = e.kind === 'session', bonus = e.kind === 'bonus';
  const num = v => (v == null || v === '' ? null : +v);
  if (['minutes', 'seconds', 'count', 'points', 'done'].some(k => num(f[k]) != null && !(num(f[k]) >= 0))) return { ok: false, reason: 'negative' };
  let moved = 0;
  if (f.day != null || f.time != null) { // HX-7: date and time
    if (e.sessionId || bonus) return { ok: false, reason: 'not allowed' };
    const day = /^\d{4}-\d{2}-\d{2}$/.test(f.day || '') ? f.day : e.day, old = new Date(e.at), tm = /^(\d{1,2}):(\d{2})$/.exec(f.time || '');
    const hh = tm ? +tm[1] : old.getHours(), mm = tm ? +tm[2] : old.getMinutes(), ss = tm ? 0 : old.getSeconds(), p = parseDay(day);
    const moment = new Date(p.y, p.m - 1, p.d + (hh < db.settings.resetHour ? 1 : 0), hh, mm, ss); // T2: 1:30 AM is the night after the date picked
    if (day > dayFor(d, db.settings.resetHour) || moment > d) return { ok: false, reason: 'future' };
    if (iso(moment) !== e.at || day !== e.day) {
      moved = moment.getTime() - Date.parse(e.at);
      if (!e.loggedAt) next.loggedAt = e.at;
      if (day !== e.day && !e.originalDay) next.originalDay = e.day; // HIST-13
      next.day = day; next.at = iso(moment); next.tz = -moment.getTimezoneOffset();
      if (next.originalDay === day) delete next.originalDay;
      if (next.loggedAt === next.at) delete next.loggedAt;
      if (Array.isArray(next.phases)) next.phases = next.phases.map(x => Object.assign({}, x, { at: iso(new Date(Date.parse(x.at) + moved)) })); // 0.1.7: phases move with it
    }
  }
  if (!sess && !bonus) { // HX-6: amounts
    const mIn = num(f.minutes), sIn = num(f.seconds);
    if (mIn != null || sIn != null) {
      const m = mIn != null ? Math.round(mIn) : e.minutes || 0;
      const s = sIn != null ? Math.round(sIn) : m === (e.minutes || 0) ? e.seconds || 0 : 0; // minutes unchanged: its extra seconds stay
      const tot = m * 60 + s;
      if (tot !== entrySeconds(e)) { next.minutes = Math.floor(tot / 60) || null; next.seconds = tot % 60 || null; if (e.workSeconds != null && !e.sessionId) next.workSeconds = tot; }
    }
    if (num(f.count) != null) next.count = Math.round(num(f.count)) || (e.count == null ? null : 0);
    if (task && task.log === 'count' && e.kind === 'task' && !e.sessionId && !(next.count >= 1)) return { ok: false, reason: 'count required' }; // LOG-4
    if (num(f.done) != null && (e.sessionId || (e.kind === 'task' && task && task.log !== 'done'))) next.done = Math.round(num(f.done)) ? (e.sessionId ? Math.max(1, Math.round(num(f.done))) : 1) : 0;
    if (e.kind === 'quick') { const nm = String(f.name == null ? '' : f.name).trim(); if (nm) next.name = nm.slice(0, 80); if (CATS.indexOf(f.category) >= 0) next.category = f.category; }
  }
  if (f.ptsSet != null) { if (f.ptsSet) next.ptsSet = true; else delete next.ptsSet; } // W3-A1: she typed the points (or went back to the task's)
  if (num(f.points) != null) next.points = Math.round(num(f.points));
  else if (task && (entrySeconds(next) !== entrySeconds(e) || (next.count || 0) !== (e.count || 0)) && (e.points || 0) === pointsFor(task, { minutes: e.minutes || 0, count: e.count || 0 }))
    next.points = pointsFor(task, { minutes: next.minutes || 0, count: next.count || 0 });
  if (f.note !== undefined && !bonus) { const n = cleanNote(f.note); if (n) next.note = n; else delete next.note; }
  if (!sess && !bonus && !next.done && !(entrySeconds(next) > 0) && !(next.count > 0) && !(next.points > 0)) return { ok: false, reason: 'empty' };
  if (sess && moved) childrenOf(db, e.id).forEach(k => update(db, 'entries', k.id, { day: next.day, at: iso(new Date(Date.parse(k.at) + moved)) }, now)); // a session moves with its lines
  return { ok: true, entry: touch(db, 'entries', next, now) };
}

// ---------------------------------------------------------------- Metrics (metrics-prep M1-M4, M7, M9): ratings 0..3 (Rough, Meh, Good, Great)
const FACES = ['😩', '😕', '🙂', '😄'], FACE_WORDS = ['Rough', 'Meh', 'Good', 'Great'];
function metricsList(db, withArchived) { return Object.values(db.metrics || {}).filter(m => live(m) && (withArchived || !m.archivedDay)).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1)); }
function convertMetrics(db, now, today) { // M1: the old metrics, once. They count toward complete days only from today (Isabella: no migration of old days)
  const old = db.legacy && db.legacy.pending && db.legacy.pending.metrics;
  if (!old || !old.length || Object.keys(db.metrics || {}).length) return 0;
  let n = 0, order = 0;
  old.forEach(m => {
    const id = String(m.id || rid('m')), name = String(m.name || '').trim(); if (!name) return;
    touch(db, 'metrics', { id, name, order: (order += 1000), archivedDay: '', createdDay: today, deletedAt: null }, now);
    (m.entries || []).forEach(x => {
      const d = String(x.date || '').slice(0, 10), v = +x.val;
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d <= today && v >= 0 && v <= 3 && v === Math.floor(v)) { touch(db, 'ratings', { id: id + '|' + d, metricId: id, day: d, val: v, deletedAt: null }, now); n++; }
    });
  });
  return n;
}
function addMetric(db, name, day, now) {
  const n = String(name || '').trim(); if (!n) return null;
  const last = metricsList(db, true).slice(-1)[0];
  return touch(db, 'metrics', { id: rid('m'), name: n.slice(0, 40), order: orderBetween(last ? last.order : null, null), archivedDay: '', createdDay: day, deletedAt: null }, now);
}
function renameMetric(db, id, name, now) { const n = String(name || '').trim(); return n && live(db.metrics[id]) ? update(db, 'metrics', id, { name: n.slice(0, 40) }, now) : null; }
function moveMetric(db, id, beforeId, now) {
  if (!live(db.metrics[id]) || id === beforeId) return null;
  const list = metricsList(db, true).filter(m => m.id !== id), i = beforeId ? list.findIndex(m => m.id === beforeId) : list.length;
  if (i < 0) return null;
  const a = list[i - 1], b = list[i], v = orderBetween(a ? a.order : null, b ? b.order : null);
  const tight = (a && Math.abs(v - a.order) < 1e-6) || (b && Math.abs(b.order - v) < 1e-6);
  if (tight) { list.forEach((m, k) => update(db, 'metrics', m.id, { order: (k + 1) * 1000 }, now)); return moveMetric(db, id, beforeId, now); }
  return update(db, 'metrics', id, { order: v }, now);
}
function archiveMetric(db, id, day, now) { return live(db.metrics[id]) ? update(db, 'metrics', id, { archivedDay: day }, now) : null; }
function unarchiveMetric(db, id, now) { return live(db.metrics[id]) ? update(db, 'metrics', id, { archivedDay: '' }, now) : null; }
function deleteMetric(db, id, now) { return live(db.metrics[id]) ? softDelete(db, 'metrics', id, now) : null; }
function metricsOn(db, day) { // T1: a metric counts from the day it was added until the day it was archived
  return Object.values(db.metrics || {}).filter(m => live(m) && (m.createdDay || '') <= day && !(m.archivedDay && m.archivedDay <= day)).sort((a, b) => a.order - b.order);
}
function ratingOf(db, mid, day) { const r = (db.ratings || {})[mid + '|' + day]; return r && live(r) && live(db.metrics[mid]) ? r.val : null; }
function setRating(db, mid, day, val, today, now) {
  if (!live(db.metrics[mid])) return { ok: false, reason: 'gone' };
  if (day > today) return { ok: false, reason: 'future' };
  const v = +val; if (!(v >= 0 && v <= 3) || v !== Math.floor(v)) return { ok: false, reason: 'value' };
  touch(db, 'ratings', { id: mid + '|' + day, metricId: mid, day, val: v, deletedAt: null }, now);
  return { ok: true };
}
function clearRating(db, mid, day, now) { const r = (db.ratings || {})[mid + '|' + day]; if (r && live(r)) softDelete(db, 'ratings', r.id, now); }
function dayRatings(db, day) { const ms = metricsOn(db, day), rated = ms.filter(m => ratingOf(db, m.id, day) != null).length; return { rated, total: ms.length, all: rated === ms.length }; }
function metricVals(db, id, upTo) { return Object.values(db.ratings || {}).filter(r => live(r) && r.metricId === id && (!upTo || r.day <= upTo)).sort((a, b) => (a.day < b.day ? -1 : 1)); }
const avgOf = a => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
function faceOf(avg) { return avg == null ? '—' : FACES[Math.max(0, Math.min(3, Math.floor(avg + 0.5)))]; } // halves round up
function trend(vals) { // least-squares slope over the last 14 ratings, at least 5 of them
  const v = vals.slice(-14); if (v.length < 5) return 'steady';
  const mx = (v.length - 1) / 2, my = avgOf(v); let num = 0, den = 0;
  v.forEach((y, x) => { num += (x - mx) * (y - my); den += (x - mx) * (x - mx); });
  const k = den ? num / den : 0;
  return k > 0.04 ? 'up' : k < -0.04 ? 'down' : 'steady';
}
function metricStats(db, id, day) {
  const all = metricVals(db, id, day), from7 = addDays(day, -6), mStart = day.slice(0, 8) + '01';
  return { avg7: avgOf(all.filter(r => r.day >= from7).map(r => r.val)), month: avgOf(all.filter(r => r.day >= mStart).map(r => r.val)), life: avgOf(all.map(r => r.val)), trend: trend(all.map(r => r.val)) };
}
function metricMonth(db, id, y, m) { const out = []; for (let d = 1; d <= daysInMonth(y, m); d++) out.push(ratingOf(db, id, dayKey(y, m, d))); return out; }
function pairsFor(db, a, b, lag, upTo) {
  const out = [];
  metricVals(db, a, upTo).forEach(r => { const d2 = addDays(r.day, lag || 0); if (upTo && d2 > upTo) return; const y = ratingOf(db, b, d2); if (y != null) out.push([r.val, y]); });
  return out;
}
function pearson(pairs) { // null with fewer than 3 pairs or no variance: never a fake 0
  if (pairs.length < 3) return null;
  const mx = avgOf(pairs.map(p => p[0])), my = avgOf(pairs.map(p => p[1]));
  let sxy = 0, sx = 0, sy = 0;
  pairs.forEach(p => { sxy += (p[0] - mx) * (p[1] - my); sx += (p[0] - mx) * (p[0] - mx); sy += (p[1] - my) * (p[1] - my); });
  return sx && sy ? sxy / Math.sqrt(sx * sy) : null;
}
function strengthOf(r) { const a = Math.abs(r); return a >= 0.7 ? 'Strong' : a >= 0.4 ? 'Moderate' : 'Weak'; }
function linkSentence(an, bn, lag, r) { return 'When ' + an + ' is better, ' + (lag ? 'next-day ' : '') + bn + ' tends to be ' + (r >= 0 ? 'better too.' : 'worse.'); }
function strongestLinks(db, day) {
  const ms = metricsOn(db, day), out = [];
  ms.forEach((a, i) => ms.forEach((b, j) => [0, 1].forEach(lag => {
    if (a.id === b.id || (lag === 0 && j <= i)) return; // never itself (Q9); same-day pairs once (T3)
    const pr = pairsFor(db, a.id, b.id, lag, day), r = pearson(pr);
    if (r != null && pr.length >= 14 && Math.abs(r) >= 0.3) out.push({ a: a.id, b: b.id, lag, r, days: pr.length, strength: strengthOf(r), text: linkSentence(a.name, b.name, lag, r) });
  })));
  return out.sort((x, y) => Math.abs(y.r) - Math.abs(x.r)).slice(0, 3);
}

// ---------------------------------------------------------------- Insights (metrics-prep I1-I3)
const INS_DEFAULT = { batch: true, batchCount: 5, batchMinutes: 10 };
const insRule = db => Object.assign({}, INS_DEFAULT, db.settings.insights || {});
const insEntries = db => Object.values(db.entries).filter(e => live(e) && (e.kind === 'task' || e.kind === 'timer' || e.kind === 'quick')); // a session counts through its lines
const insVal = (e, mode) => (mode === 'tasks' ? doneOf(e) : e.points || 0);
function usedDays(db, from, to) { const s = new Set(); Object.values(db.entries).forEach(e => { if (live(e) && e.day >= from && e.day <= to) s.add(e.day); }); return s; }
function insightsAverage(db, today, mode) { // the last 7 full days (yesterday back); days not used are left out (INS-8, Q1)
  const from = addDays(today, -7), to = addDays(today, -1), used = usedDays(db, from, to);
  if (!used.size) return { value: 0, days: 0 };
  const sum = insEntries(db).filter(e => e.day >= from && e.day <= to).reduce((s, e) => s + insVal(e, mode), 0);
  return { value: Math.round(sum / used.size * 10) / 10, days: used.size };
}
function byWeekday(db, today, mode) {
  const order = db.settings.weekStart === 'sun' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0], sums = {}, days = {};
  // WB-11 (Isabella): a weekday counts only from the entries Insights reads; one with no such data has no average (grey, never the worst)
  insEntries(db).forEach(e => { if (e.day <= today) { const w = weekday(e.day); (days[w] = days[w] || new Set()).add(e.day); sums[w] = (sums[w] || 0) + insVal(e, mode); } });
  const out = order.map(wd => ({ wd, avg: days[wd] ? Math.round((sums[wd] || 0) / days[wd].size * 10) / 10 : null })), have = out.filter(x => x.avg != null);
  return { days: out, best: have.length >= 2 ? have.reduce((m, x) => (x.avg > m.avg ? x : m)).wd : null, worst: have.length >= 2 ? have.reduce((m, x) => (x.avg < m.avg ? x : m)).wd : null };
}
function byCategory(db, mode) { // MN-18: timer and plan points by their own category; entries with none are left out (Q5)
  const t = {}; CATS.forEach(c => { t[c] = 0; });
  insEntries(db).forEach(e => { if (t[e.category] != null) t[e.category] += insVal(e, mode); });
  const p = pcts100(CATS.map(c => t[c]));
  return CATS.map((c, i) => ({ cat: c, value: t[c], pct: p[i] }));
}
// W4-A2: whole percentages that add up to exactly 100 (largest remainder); all zero stays all zero
function pcts100(vals) {
  const all = vals.reduce((s, v) => s + (v > 0 ? v : 0), 0);
  if (!all) return vals.map(() => 0);
  const raw = vals.map(v => (v > 0 ? v : 0) / all * 100), out = raw.map(Math.floor);
  let left = 100 - out.reduce((s, v) => s + v, 0);
  raw.map((r, i) => [r - out[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).forEach(([, i]) => { if (left > 0) { out[i]++; left--; } });
  return out;
}
function localHour(e) { return new Date(Date.parse(e.at) + (e.tz || 0) * 60000).getUTCHours(); }
function startMoment(db, e) { // Q4: a timer counts when it started; a plan line when that task was worked on, else at the session's start
  if (e.sessionId) {
    if (e.workedAt) return e.workedAt;
    const s = db.entries[e.sessionId];
    return s ? iso(new Date(Date.parse(s.at) - ((s.workSeconds || 0) + (s.breakSeconds || 0)) * 1000)) : e.at;
  }
  if (e.kind === 'timer') return iso(new Date(Date.parse(e.at) - (e.workSeconds != null ? (e.workSeconds || 0) + (e.breakSeconds || 0) : entrySeconds(e)) * 1000));
  return e.at;
}
function isBackdated(e, resetHour) { // INS-6: logged for another day, or moved
  if (e.originalDay || e.loggedAt) return true;
  const d = new Date(Date.parse(e.at) + (e.tz || 0) * 60000), k = dayKey(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  return (d.getUTCHours() < resetHour ? addDays(k, -1) : k) !== e.day;
}
function batchIds(db, rule) { // INS-7: runs of batchCount or more entries within batchMinutes of the run's first
  const out = new Set(); if (!rule.batch) return out;
  const list = Object.values(db.entries).filter(e => live(e) && !e.sessionId && e.kind !== 'bonus').sort((a, b) => (a.at < b.at ? -1 : 1));
  for (let i = 0; i < list.length;) {
    const t0 = Date.parse(list[i].at); let j = i;
    while (j + 1 < list.length && Date.parse(list[j + 1].at) - t0 <= rule.batchMinutes * 60000) j++;
    if (j - i + 1 >= rule.batchCount) for (let k = i; k <= j; k++) { out.add(list[k].id); childrenOf(db, list[k].id).forEach(c => out.add(c.id)); }
    i = j + 1;
  }
  return out;
}
const BLOCKS = [['12-5a', 'Late Night', 0, 5], ['5-8a', 'Early Morning', 5, 8], ['8a-12p', 'Morning', 8, 12], ['12-5p', 'Afternoon', 12, 17], ['5-9p', 'Evening', 17, 21], ['9p-12a', 'Night', 21, 24]];
function byTimeBlock(db, mode, rule) {
  const r = rule || insRule(db), batch = batchIds(db, r), sums = {}; let left = 0;
  insEntries(db).forEach(e => {
    const top = e.sessionId ? db.entries[e.sessionId] || e : e;
    if (isBackdated(top, db.settings.resetHour) || batch.has(e.id)) { left++; return; }
    const h = localHour(Object.assign({}, e, { at: startMoment(db, e) })), b = BLOCKS.find(x => h >= x[2] && h < x[3]);
    sums[b[0]] = (sums[b[0]] || 0) + insVal(e, mode);
  });
  return { blocks: BLOCKS.map(x => ({ key: x[0], label: x[1], value: sums[x[0]] || 0 })), leftOut: left };
}

// ---------------------------------------------------------------- Techniques (TECH-1..4): anti-procrastination techniques and how each use went
function convertTechs(db, now) { // the old app's techniques, once, from the import
  const old = db.legacy && db.legacy.pending && db.legacy.pending.techniques;
  if (!old || !old.length || Object.keys(db.techs || {}).length) return 0;
  let n = 0;
  old.forEach(t => {
    const id = String(t.id || rid('tq')), name = String(t.name || t.title || '').trim(); if (!name) return;
    touch(db, 'techs', { id, name, desc: String(t.desc || t.description || ''), deletedAt: null }, now);
    (t.entries || t.uses || []).forEach((u, i) => { // the old app: entries [{date, note, thumbsUp}]
      if (!u || typeof u !== 'object') return;
      const bad = u.thumbsUp === false || (u.thumbsUp == null && u.good === false);
      touch(db, 'techUses', { id: id + '|' + i, techId: id, day: String(u.date || '').slice(0, 10), good: bad ? 0 : 1, note: cleanNote(u.note), deletedAt: null }, now); n++;
    });
  });
  return n;
}
function techsList(db) { // TECH-1: by success rate, then by number of uses
  return Object.values(db.techs || {}).filter(live).map(t => {
    const uses = Object.values(db.techUses || {}).filter(u => live(u) && u.techId === t.id).sort((a, b) => (a.day !== b.day ? (a.day < b.day ? 1 : -1) : (a.createdAt || '') < (b.createdAt || '') ? 1 : -1)), good = uses.filter(u => u.good).length;
    return { tech: t, uses, n: uses.length, rate: uses.length ? Math.round(good / uses.length * 100) : null };
  }).sort((a, b) => (b.rate == null ? -1 : b.rate) - (a.rate == null ? -1 : a.rate) || b.n - a.n || (a.tech.name < b.tech.name ? -1 : 1));
}
function addTechUse(db, techId, good, note, day, now) { return live(db.techs[techId]) ? touch(db, 'techUses', { id: rid('tu'), techId, day, good: good ? 1 : 0, note: cleanNote(note), deletedAt: null }, now) : null; }
function addTech(db, name, now) { const n = String(name || '').trim(); return n ? touch(db, 'techs', { id: rid('tq'), name: n.slice(0, 80), desc: '', deletedAt: null }, now) : null; }
// ---------------------------------------------------------------- themes (sync-prep T1; THM-1..3, SET-2, SET-8, CLR-4): the old app's own values
const THEMES = {
  default: { accent: '#a78bfa', accentDark: '#7c3aed', bg: '#f9fafb', surface: '#fff', cardTask: '#ede9fe', cardNeutral: '#f3f4f6', text: '#1f2937', textDim: '#6b7280', border: '#e5e7eb' },
  fall: { accent: '#d97706', accentDark: '#92400e', bg: '#fffbeb', surface: '#fff', cardTask: '#fef3c7', cardNeutral: '#f5f5f4', text: '#451a03', textDim: '#78350f', border: '#fde68a' },
  winter: { accent: '#3b82f6', accentDark: '#1e40af', bg: '#f0f9ff', surface: '#fff', cardTask: '#dbeafe', cardNeutral: '#f1f5f9', text: '#1e3a5f', textDim: '#475569', border: '#bfdbfe' },
  spring: { accent: '#ec4899', accentDark: '#9d174d', bg: '#fdf2f8', surface: '#fff', cardTask: '#fce7f3', cardNeutral: '#faf5ff', text: '#1e293b', textDim: '#6b7280', border: '#fbcfe8' },
  summer: { accent: '#eab308', accentDark: '#a16207', bg: '#fefce8', surface: '#fff', cardTask: '#fef08a', cardNeutral: '#fefce8', text: '#3f6212', textDim: '#854d0e', border: '#fde047' },
  christmas: { accent: '#dc2626', accentDark: '#991b1b', bg: '#fef2f2', surface: '#fff', cardTask: '#fee2e2', cardNeutral: '#f5f5f4', text: '#14532d', textDim: '#166534', border: '#fbbf24' },
  halloween: { accent: '#a855f7', accentDark: '#6b21a8', bg: '#fdf4ff', surface: '#fff', cardTask: '#f3e8ff', cardNeutral: '#f4f4f5', text: '#1e1b2e', textDim: '#6b21a8', border: '#c084fc' },
  birthday: { accent: '#4ade80', accentDark: '#15803d', bg: '#f0fdf4', surface: '#fff', cardTask: '#dcfce7', cardNeutral: '#f5f5f4', text: '#052e16', textDim: '#15803d', border: '#86efac' }
};
const CAT_COLORS_BY_THEME = {
  fall: { work: '#f0dcae', home: '#f3c8a0', growth: '#c8dba0' }, winter: { work: '#cfe3f7', home: '#e2e0fb', growth: '#bfeee0' },
  spring: { work: '#dcd6f5', home: '#ffe1ef', growth: '#c9f2c9' }, summer: { work: '#fdf0a0', home: '#fdd8a0', growth: '#d4f0a0' },
  christmas: { work: '#fbd0d0', home: '#c8e6c9', growth: '#fce8b0' }, halloween: { work: '#fcd9b0', home: '#e0c8f5', growth: '#cbe8b0' },
  birthday: { work: '#c8e0fb', home: '#fbd0e8', growth: '#fdf0b0' }
};
const THEME_LABELS = { default: '🟣 Default', dark: '🌙 Dark', seasonal: '📅 Seasonal (auto)', fall: '🍂 Fall', winter: '❄️ Winter', spring: '🌸 Spring', summer: '☀️ Summer', christmas: '🎄 Christmas', halloween: '🎃 Halloween', birthday: '🎈 Birthday' };
function seasonalTheme(date) { // THM-2 by the calendar month of the moment: it switches at midnight on the 1st (Isabella, Q13), not at the day reset
  const m = (date || new Date()).getMonth();
  return m <= 1 ? 'winter' : m <= 4 ? 'spring' : m === 5 ? 'birthday' : m <= 7 ? 'summer' : m === 9 ? 'halloween' : m === 11 ? 'christmas' : 'fall';
}
const resolveTheme = (name, date) => (name === 'seasonal' ? seasonalTheme(date) : name === 'dark' || THEMES[name] ? name : 'default'); // 0.1.18 change 1: "dark" is the stylesheet's own dark colours (html.theme-dark), no palette of its own
function themeVars(name) { // CSS variables a theme sets; null for Default (the stylesheet's own light and dark colours, LOOK-2)
  const t = THEMES[name]; if (!t || name === 'default') return null;
  const c = CAT_COLORS_BY_THEME[name];
  return { '--accent': t.accent, '--accent-dark': t.accentDark, '--bg': t.bg, '--card': t.surface, '--accent-soft': t.cardTask, '--neutral': t.cardNeutral, '--text': t.text, '--dim': t.textDim, '--border': t.border,
    '--growth-tint': c.growth, '--home-tint': c.home, '--work-tint': c.work }; // shortcut: other themes use their light palette in dark mode too (the old app has no dark variants); add some if she asks
}

// ---------------------------------------------------------------- Away mode (achievements-prep W1-W5; AWAY-1..12)
const awaysLive = db => Object.values(db.aways || {}).filter(a => live(a) && !a.off); // 0.1.23: `off` = every day of it was un-marked by "I wasn't away"
/** 0.1.23 change 2: "Away" for recurring schedules ("pauses while away"). "I was away" never shifts a schedule after the fact,
 *  so schedules read a trip's range as it was before that button first touched it (`sched`; a record without it uses its
 *  own range; a record the button made has sched null and never counts here). */
function awaySched(db, day) {
  return Object.values(db.aways || {}).filter(live).some(a => { const r = a.sched === undefined ? (a.off ? null : a) : a.sched; return !!r && r.from <= day && day <= r.to; });
}
/** 0.1.23 change 2 (Isabella): "I was away" / "I wasn't away" on a past day. Marks that one day Away, joining a trip that ends
 *  the day before or starts the day after (both: one trip), or takes just that day out of the trip(s) covering it (the middle
 *  of a trip splits in two). Only a past day; startAway still refuses a manual trip that starts in the past. */
function toggleAwayDay(db, day, today, now) {
  if (!isDayKey(day) || !(day < today)) return { ok: false, reason: 'past-only' };
  const freeze = a => (a.sched === undefined ? { sched: { from: a.from, to: a.to } } : {}); // keep its schedule range as it was
  const prev = addDays(day, -1), next = addDays(day, 1);
  if (awayOn(db, day)) {
    awaysLive(db).filter(a => a.from <= day && day <= a.to).forEach(a => {
      const f = freeze(a);
      if (a.from === day && a.to === day) update(db, 'aways', a.id, Object.assign(f, { off: true }), now);
      else if (a.from === day) update(db, 'aways', a.id, Object.assign(f, { from: next }), now);
      else if (a.to === day) update(db, 'aways', a.id, Object.assign(f, { to: prev }), now);
      else { // the middle: the first part keeps the record, the rest is a new one with the same schedule range
        const sched = a.sched === undefined ? { from: a.from, to: a.to } : a.sched;
        update(db, 'aways', a.id, { sched, to: prev }, now);
        touch(db, 'aways', { id: rid('aw'), from: next, to: a.to, welcomed: a.welcomed, sched: null, deletedAt: null }, now); // the schedule range stays on the first part only
      }
    });
    return { ok: true, away: false };
  }
  const before = awaysLive(db).find(a => a.to === prev), after = awaysLive(db).find(a => a.from === next);
  if (before && after) { update(db, 'aways', before.id, Object.assign(freeze(before), { to: after.to, welcomed: before.welcomed && after.welcomed }), now); update(db, 'aways', after.id, Object.assign(freeze(after), { off: true }), now); }
  else if (before) update(db, 'aways', before.id, Object.assign(freeze(before), { to: day }), now);
  else if (after) update(db, 'aways', after.id, Object.assign(freeze(after), { from: day }), now);
  else touch(db, 'aways', { id: rid('aw'), from: day, to: day, welcomed: true, sched: null, deletedAt: null }, now); // no Welcome back for a day already past
  return { ok: true, away: true };
}
function awayOn(db, day) { return awaysLive(db).some(a => a.from <= day && day <= a.to); } // From..To inclusive; overlapping ranges from two devices are fine
function activeAway(db, today) { return awaysLive(db).filter(a => a.from <= today && today <= a.to).sort((a, b) => (a.to < b.to ? 1 : -1))[0] || null; }
function nextAway(db, today) { return awaysLive(db).filter(a => a.from > today).sort((a, b) => (a.from < b.from ? -1 : 1))[0] || null; } // Q12: a trip planned ahead
const isDayKey = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
function startAway(db, from, to, today, now) {
  if (!isDayKey(from) || !isDayKey(to)) return { ok: false, reason: 'date' };
  if (to < from) return { ok: false, reason: 'order' };
  if (from < today) return { ok: false, reason: 'past' };
  if (awaysLive(db).some(a => a.from <= to && from <= a.to)) return { ok: false, reason: 'overlap' };
  return { ok: true, away: touch(db, 'aways', { id: rid('aw'), from, to, welcomed: false, deletedAt: null }, now) };
}
function changeAway(db, id, to, today, now) { // Q15: a new end date
  const a = db.aways[id]; if (!live(a)) return { ok: false, reason: 'gone' };
  if (!isDayKey(to) || to < a.from || to < today) return { ok: false, reason: 'order' };
  if (awaysLive(db).some(x => x.id !== id && x.from <= to && a.from <= x.to)) return { ok: false, reason: 'overlap' };
  return { ok: true, away: update(db, 'aways', id, Object.assign({ to }, a.sched ? { sched: { from: a.sched.from, to } } : {}), now) }; // 0.1.23: a frozen schedule range follows the new end
}
function endAway(db, today, now) { // Q10: today is a normal day again; a trip that started today is removed (Undo restores it)
  const a = activeAway(db, today); if (!a) return { ok: false };
  const y = addDays(today, -1);
  if (y < a.from) { softDelete(db, 'aways', a.id, now); return { ok: true, removed: true, away: a }; }
  return { ok: true, away: update(db, 'aways', a.id, Object.assign({ to: y, welcomed: true }, a.sched ? { sched: { from: a.sched.from, to: y } } : {}), now) }; // T2; 0.1.23: a frozen schedule range follows: End now says Welcome back itself
}
function cancelAway(db, id, now) { return live(db.aways[id]) ? softDelete(db, 'aways', id, now) : null; } // Q12: a planned trip
function awayCounts(db) { return Object.values(db.tasks).filter(t => live(t) && !t.archived && t.type === 'recurring' && t.awayMode === 'pause').length; }
function welcomeDue(db, today) { return awaysLive(db).filter(a => a.to < today && !a.welcomed).sort((a, b) => (a.to < b.to ? 1 : -1))[0] || null; }
function markWelcomed(db, id, now) { return live(db.aways[id]) ? update(db, 'aways', id, { welcomed: true }, now) : null; }
function taskStreak(db, task, day) { return streak(db, task, day, { isAway: d => awayOn(db, d) }); } // W2: what every screen calls

// ---------------------------------------------------------------- Achievements, high scores, levels (achievements-prep A1-A5; ACH-1..9, PTS-4/5/8)
const topOf = (db, e) => (e.sessionId && db.entries[e.sessionId]) || e;
const localDayOf = e => { const d = new Date(Date.parse(e.at) + (e.tz || 0) * 60000); return dayKey(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); };
const DAILY_ACH = [
  ['early', '🌅', 'Early start', 'A task done before 9am'], ['hattrick', '🎩', 'Hat trick', '3 tasks done'], ['plan', '📋', 'Plan complete', 'Everything in What\'s on today done'],
  ['focus', '⏱️', 'Focused hour', '60 minutes on a timer'], ['checkin', '📊', 'Checked in', 'All metrics rated'], ['sweep', '🧹', 'Clean sweep', 'A task in Growth, Home and Work']];
function dailyAchievements(db, day) {
  const es = Object.values(db.entries).filter(e => live(e) && e.day === day), rh = db.settings.resetHour, done = es.filter(e => doneOf(e) > 0);
  const ms = metricsOn(db, day);
  const focus = es.reduce((s, e) => s + (e.kind === 'session' ? e.workSeconds || 0 : e.kind === 'timer' ? (e.workSeconds != null ? e.workSeconds : entrySeconds(e)) : 0), 0); // Q6: typed time doesn't count
  const cats = new Set(done.map(e => e.category).filter(Boolean));
  const got = {
    early: done.some(e => { const h = localHour(e); return !isBackdated(topOf(db, e), rh) && localDayOf(e) === day && h >= rh && h < 9; }), // Q4
    hattrick: tasksDoneOn(db, day) >= 3, plan: completeDayState(db, day, { metrics: false, needTasks: true }) === 'complete', // 0.1.7: every list that must be finished that day; Q5: the metrics check-in doesn't count here; a past day reads its snapshot, like a complete day
    focus: focus >= 3600, checkin: ms.length > 0 && dayRatings(db, day).all, sweep: CATS.every(c => cats.has(c))
  };
  return DAILY_ACH.filter(a => a[0] !== 'checkin' || ms.length).map(([key, icon, name, desc]) => ({ key, icon, name, desc, earned: got[key] }));
}
function dailyCounts(db, today) { // Q3: "Earned N times", over every day with entries (cached per change)
  const k = db.meta.clock + '|' + today; if (db._dc && db._dc.k === k) return db._dc.v;
  const days = new Set(); Object.values(db.entries).forEach(e => { if (live(e) && e.day <= today) days.add(e.day); });
  const v = {}; days.forEach(d => dailyAchievements(db, d).forEach(a => { if (a.earned) v[a.key] = (v[a.key] || 0) + 1; }));
  Object.defineProperty(db, '_dc', { value: { k, v }, writable: true, configurable: true, enumerable: false });
  return v;
}
const BADGES = [['first', '🌱', 'First Task', 'Complete your first task'], ['week', '🔥', 'Week Warrior', '7 complete days in a row'], ['speed', '⚡', 'Speed Demon', '3 tasks in 1 hour'],
  ['century', '💯', 'Century Club', 'Earn 100 points'], ['rising', '⭐', 'Rising Star', 'Earn 500 points'], ['summit', '🏔️', 'Summiteer', 'Earn 1,000 points'], ['rocket', '🚀', 'Rocket', 'Earn 2,000 points'],
  ['legend', '👑', 'Legend', 'Earn 5,000 points'], ['diamond', '💎', 'Diamond', 'Earn 10,000 points'], ['decathlon', '🔟', 'Decathlon', '10 tasks in one day'], ['consistency', '📅', 'Consistency', '30 complete days in a row'],
  // Dec 2 (BADGE-IDEAS.md; Isabella: all 12, with the drafted numbers)
  ['fortnight', '🗓️', 'Fortnight', '14 complete days in a row'], ['fullmoon', '🌕', 'Full Moon', '60 complete days in a row'], ['centurion', '💯', 'Centurion', '100 complete days in total'],
  ['tomato', '🍅', 'Tomato Farmer', '25 Pomodoro work phases'], ['deepwork', '⏳', 'Deep Work', '10 hours of timer time'], ['marathon', '🏃', 'Marathon', 'One timer session of 2 hours or more'],
  ['planmaster', '📋', 'Plan Master', 'What\'s on today fully ticked on 10 days'], ['allrounder', '🌈', 'All-Rounder', 'Clean sweep on 7 days'], ['selfaware', '📈', 'Self-Aware', 'All metrics rated on 30 days'],
  ['goalgetter', '🎯', 'Goal Getter', '10 weekly or monthly goals met'], ['earlybird', '🌅', 'Early Bird', 'Early start on 20 days'], ['rested', '🏖️', 'Well Rested', 'A complete day on the first day back from Away']];
const BADGES_DEC2 = ['fortnight', 'fullmoon', 'centurion', 'tomato', 'deepwork', 'marathon', 'planmaster', 'allrounder', 'selfaware', 'goalgetter', 'earlybird', 'rested'];
const DAILY_BADGE = { plan: ['planmaster', 10], sweep: ['allrounder', 7], checkin: ['selfaware', 30], early: ['earlybird', 20] }; // counted over her whole history (ACH-8)
const PTS_BADGE = { century: 100, rising: 500, summit: 1000, rocket: 2000, legend: 5000, diamond: 10000 };
function badgeStatus(db, today) { // Q1: always worked out from the history, so deleting what earned a badge loses it
  const k = db.meta.clock + '|' + today; if (db._bs && db._bs.k === k) return db._bs.v;
  const es = Object.values(db.entries).filter(e => live(e) && e.day <= today).sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : (a.at < b.at ? -1 : 1)));
  const firstDay = {}; let pts = 0, n = 0; const perDay = {};
  es.forEach(e => {
    pts += e.points || 0; const dn = doneOf(e); n += dn; perDay[e.day] = (perDay[e.day] || 0) + dn;
    if (n >= 1 && !firstDay.first) firstDay.first = e.day;
    Object.keys(PTS_BADGE).forEach(b => { if (pts >= PTS_BADGE[b] && !firstDay[b]) firstDay[b] = e.day; });
    if (perDay[e.day] >= 10 && !firstDay.decathlon) firstDay.decathlon = e.day;
  });
  const rh = db.settings.resetHour, ticks = es.filter(e => doneOf(e) > 0 && !isBackdated(topOf(db, e), rh)).sort((a, b) => (a.at < b.at ? -1 : 1)); // Q9: past-day ticks don't count
  for (let i = 2; i < ticks.length && !firstDay.speed; i++) if (Date.parse(ticks[i].at) - Date.parse(ticks[i - 2].at) <= 3600000) firstDay.speed = ticks[i].day;
  { // the complete-day streak walk (as completeStreak), noting the day a run first reaches 7 and 30
    let cur = 0, total = 0, d = es.length ? es[0].day : today;
    const at = (key, n, v) => { if (v >= n && !firstDay[key]) firstDay[key] = d; };
    for (; d <= today; d = addDays(d, 1)) {
      const cs = completeDayState(db, d);
      if (cs === 'complete') { cur++; total++; at('week', 7, cur); at('consistency', 30, cur); at('fortnight', 14, cur); at('fullmoon', 60, cur); at('centurion', 100, total); continue; }
      if (d === today || awayOn(db, d) || cs === 'none') continue; // 0.1.7: a day no list counts is stepped over
      cur = 0;
    }
  }
  { // Dec 2 timer badges, from the saved timer seconds (the same seconds as "Focused hour"; typed time doesn't count)
    let work = 0, tomatoes = 0;
    es.forEach(e => {
      const sec = e.kind === 'session' ? e.workSeconds || 0 : e.kind === 'timer' ? (e.workSeconds != null ? e.workSeconds : entrySeconds(e)) : 0;
      if (!(sec > 0)) return;
      work += sec; if (work >= 36000 && !firstDay.deepwork) firstDay.deepwork = e.day;
      if (sec >= 7200 && !firstDay.marathon) firstDay.marathon = e.day;
      // 0.1.7: an entry with phase records counts its work phases that reached their full set length. shortcut: entries saved
      // before 0.1.7 have no phases, so those still count their work seconds in whole work lengths (an estimate)
      const len = e.pomo ? +String(e.pomo).split('/')[0] : 0;
      const n = Array.isArray(e.phases) ? e.phases.filter(x => x && x.type === 'work' && x.len > 0 && x.sec >= x.len).length : len > 0 ? Math.floor(sec / (len * 60)) : 0;
      if (n > 0) { tomatoes += n; if (tomatoes >= 25 && !firstDay.tomato) firstDay.tomato = e.day; }
    });
  }
  { // Dec 2 badges built on the daily achievements: every day with entries or ratings
    const days = new Set(es.map(e => e.day)); Object.values(db.ratings || {}).forEach(r => { if (live(r) && r.day <= today) days.add(r.day); });
    const n = {};
    [...days].sort().forEach(d => dailyAchievements(db, d).forEach(a => {
      const b = DAILY_BADGE[a.key]; if (!a.earned || !b) return;
      n[a.key] = (n[a.key] || 0) + 1; if (n[a.key] >= b[1] && !firstDay[b[0]]) firstDay[b[0]] = d;
    }));
  }
  { // Goal Getter: a weekly or monthly goal reached within its period (the goal in force when the period started)
    const met = [], ws = db.settings.weekStart;
    Object.values(db.tasks).forEach(t => {
      if (!live(t)) return;
      const cs = contributions(db, t.id, today).filter(c => !c.live).sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : (a.at < b.at ? -1 : 1)));
      if (!cs.length) return;
      ['week', 'month'].forEach(P => {
        for (let p = periodStart(P, cs[0].day, ws), guard = 3000; p <= today && guard-- > 0; p = addDays(periodEnd(P, p, ws), 1)) {
          const v = goalFor(t, p); if (!v || v.period !== P || !(v.target > 0)) continue;
          const end = periodEnd(P, p, ws); let sum = 0;
          for (const c of cs) { if (c.day < p) continue; if (c.day > end) break; sum += valueOf(t, [c]); if (sum >= v.target) { met.push(c.day); break; } }
        }
      });
    });
    met.sort(); if (met.length >= 10) firstDay.goalgetter = met[9];
  }
  awaysLive(db).forEach(a => { // Well Rested: a complete day on the first day back from an Away trip
    const back = addDays(a.to, 1);
    if (back <= today && !awayOn(db, back) && isCompleteDay(db, back) && (!firstDay.rested || back < firstDay.rested)) firstDay.rested = back;
  });
  const v = BADGES.map(([key, icon, name, desc]) => ({ key, icon, name, desc, earned: !!firstDay[key], day: firstDay[key] || null }));
  Object.defineProperty(db, '_bs', { value: { k, v }, writable: true, configurable: true, enumerable: false });
  return v;
}
function newBadges(db, today, now) { // badges earned now that weren't celebrated; a lost badge forgets it was shown, so earning it again celebrates again
  const out = [];
  badgeStatus(db, today).forEach(b => {
    const id = 'badge:' + b.key, r = db.badges[id], shown = !!(r && live(r) && r.shown);
    if (b.earned && !shown) { touch(db, 'badges', { id, key: b.key, shown: true, deletedAt: null }, now); out.push(b); }
    else if (!b.earned && shown) touch(db, 'badges', { id, key: b.key, shown: false, deletedAt: null }, now);
  });
  return out;
}
const HS_LABELS = [['all', 'All-time'], ['year', 'Last 365 days'], ['d30', 'Last 30 days'], ['d7', 'Last 7 days']]; // biggest first (Q8); "This year" renamed (Isabella, Q7)
function highScores(db, today) { // PTS-8: the best day's points with its tasks done; today left out; old daily-goal bonus points don't count
  const by = {};
  Object.values(db.entries).forEach(e => { if (!live(e) || e.day > today) return; const d = by[e.day] = by[e.day] || { points: 0, done: 0, day: e.day }; if (e.kind !== 'bonus') d.points += e.points || 0; d.done += doneOf(e); });
  const days = Object.values(by).filter(d => d.day < today), best = from => days.filter(d => d.day >= from && d.points > 0).reduce((m, d) => (!m || d.points > m.points ? d : m), null);
  return { all: best(''), year: best(addDays(today, -365)), d30: best(addDays(today, -30)), d7: best(addDays(today, -7)), today: by[today] || { points: 0, done: 0, day: today } };
}
function beatenRecord(db, today, now) { // the biggest record today beats, once per record per day; one "shown" record, replaced each day (old S2)
  const h = highScores(db, today), rec = db.shows['hs:shown'], labels = rec && live(rec) && rec.day === today ? rec.labels.slice() : [];
  const beat = HS_LABELS.filter(([k]) => h[k] && h.today.points > h[k].points && labels.indexOf(k) < 0);
  if (!beat.length) return null;
  touch(db, 'shows', { id: 'hs:shown', day: today, labels: labels.concat(beat.map(b => b[0])), deletedAt: null }, now);
  return { label: beat[0][0], name: beat[0][1], old: h[beat[0][0]].points, now: h.today.points };
}
function levelOf(points) { // PTS-4: level L starts at 25·L·(L+1) XP, so each level needs 50 more than the one before
  const p = Math.max(0, Math.floor(points || 0));
  let L = Math.floor((Math.sqrt(1 + 4 * p / 25) - 1) / 2);
  while (25 * (L + 1) * (L + 2) <= p) L++;
  while (L > 0 && 25 * L * (L + 1) > p) L--;
  const into = p - 25 * L * (L + 1), need = (L + 1) * 50;
  return { level: L, into, need, pct: Math.floor(into / need * 100) };
}
function levelUp(db, now) { // only a level above the highest one celebrated (old B11)
  const L = levelOf(lifetimePoints(db)), r = db.shows.lvl, top = r && live(r) ? r.level : 0;
  if (L.level <= top) return null;
  touch(db, 'shows', { id: 'lvl', level: L.level, deletedAt: null }, now);
  return { level: L.level, need: L.need };
}
/** ACH-8 for the Dec 2 badges: once, on an app that was already seeded before they existed, what her history already
 *  earned is marked seen without popups. Returns true when it wrote. */
function seedDec2Badges(db, today, now) {
  if (live(db.shows['seeded:dec2'])) return false;
  badgeStatus(db, today).forEach(b => { if (b.earned && BADGES_DEC2.indexOf(b.key) >= 0) touch(db, 'badges', { id: 'badge:' + b.key, key: b.key, shown: true, deletedAt: null }, now); });
  touch(db, 'shows', { id: 'seeded:dec2', at: iso(now), deletedAt: null }, now);
  return true;
}
function seedBadges(db, today, now) { // ACH-8 (and C4): what the history already earned is marked seen, without popups
  seedDec2Badges(db, today, now);
  newBadges(db, today, now);
  const L = levelOf(lifetimePoints(db)).level, r = db.shows.lvl; if (!r || !live(r) || r.level < L) touch(db, 'shows', { id: 'lvl', level: L, deletedAt: null }, now);
  touch(db, 'shows', { id: 'daily:' + today, day: today, keys: dailyAchievements(db, today).filter(a => a.earned).map(a => a.key), deletedAt: null }, now);
  const h = highScores(db, today); touch(db, 'shows', { id: 'hs:shown', day: today, labels: HS_LABELS.filter(([k]) => h[k] && h.today.points > h[k].points).map(x => x[0]), deletedAt: null }, now);
  touch(db, 'shows', { id: 'seeded', at: iso(now), deletedAt: null }, now);
}
const needsSeed = db => !live(db.shows.seeded);
/** S6: after a merge brought in the other device's entries, what they earned is marked seen without popups (it was
 *  celebrated there). Writes only what actually changes, so two devices never trade the same records back and forth. */
function quietSeen(db, today, now) {
  newBadges(db, today, now);
  const L = levelOf(lifetimePoints(db)).level, r = db.shows.lvl; if (!r || !live(r) || r.level < L) touch(db, 'shows', { id: 'lvl', level: L, deletedAt: null }, now);
  const dk = 'daily:' + today, d = db.shows[dk], keys = dailyAchievements(db, today).filter(a => a.earned).map(a => a.key);
  const have = d && live(d) ? d.keys || [] : [], add = keys.filter(k => have.indexOf(k) < 0);
  if (add.length) touch(db, 'shows', { id: dk, day: today, keys: have.concat(add), deletedAt: null }, now);
  const h = highScores(db, today), hs = db.shows['hs:shown'], labels = HS_LABELS.filter(([k]) => h[k] && h.today.points > h[k].points).map(x => x[0]);
  const hv = hs && live(hs) && hs.day === today ? hs.labels || [] : [], hadd = labels.filter(l => hv.indexOf(l) < 0);
  if (hadd.length) touch(db, 'shows', { id: 'hs:shown', day: today, labels: hv.concat(hadd), deletedAt: null }, now);
}
function afterChange(db, today, now) { // A5: one check after each change, no timers (old S6); toasts and popups for the screen to show
  const out = { toasts: [], popups: [] };
  seedDec2Badges(db, today, now); // normally done on load (prepareDb); a no-op once seeded
  const id = 'daily:' + today, r = db.shows[id], seen = r && live(r) ? r.keys : [];
  const fresh = dailyAchievements(db, today).filter(a => a.earned && seen.indexOf(a.key) < 0);
  if (fresh.length) { touch(db, 'shows', { id, day: today, keys: seen.concat(fresh.map(a => a.key)), deletedAt: null }, now); fresh.forEach(a => out.toasts.push(a.icon + ' ' + a.name)); }
  const hs = beatenRecord(db, today, now); if (hs) out.toasts.push('🏆 New high score! ' + hs.name + ': ' + hs.old + ' → ' + hs.now + ' pts');
  const nb = newBadges(db, today, now); if (nb.length) out.popups.push({ kind: 'badge', badge: nb[0], more: nb.length - 1, list: nb });
  const lv = levelUp(db, now); if (lv) out.popups.push(Object.assign({ kind: 'level' }, lv));
  Object.values(db.shows).forEach(x => { if (live(x) && /^daily:/.test(x.id) && x.day < addDays(today, -7)) softDelete(db, 'shows', x.id, now); }); // MN-21: only the last week is kept
  return out;
}
function deleteTech(db, id, now) { return live(db.techs[id]) ? softDelete(db, 'techs', id, now) : null; } // TECH-2: at once, with Undo; its uses go with it
function deleteTechUse(db, id, now) { return live(db.techUses[id]) ? softDelete(db, 'techUses', id, now) : null; } // TECH-3

// ---------------------------------------------------------------- History (history-prep H1-H4)
const entrySeconds = e => { const s = e.seconds || 0, m = e.minutes || 0; return s >= 60 ? Math.max(s, m * 60) : m * 60 + s; }; // imported old entries can carry the whole time in seconds
const fmtDuration = sec => fmtLong(sec);
const doneOf = e => (e.kind === 'quick' ? 1 : e.kind === 'task' || e.kind === 'timer' ? e.done || 0 : 0);
function childrenOf(db, sid, all) { return Object.values(db.entries).filter(k => k.sessionId === sid && (all || live(k))); } // creation order
function historyRows(db, list, cat) { // a day's top-level entries as rows; a session's numbers are its (matching) lines' sums
  const rows = [];
  list.forEach(e => {
    if (e.sessionId || e.kind === 'spent') return;
    if (e.kind === 'session') {
      const all = childrenOf(db, e.id), kids = all.filter(k => cat === 'all' || k.category === cat);
      if (cat !== 'all' && !kids.length) return;
      const src = all.length ? kids : [e];
      rows.push({ id: e.id, kind: e.kind, entry: e, children: kids, points: src.reduce((s, k) => s + (k.points || 0), 0), seconds: src.reduce((s, k) => s + entrySeconds(k), 0), done: kids.reduce((s, k) => s + doneOf(k), 0) });
      return;
    }
    if (cat !== 'all' && e.category !== cat) return;
    rows.push({ id: e.id, kind: e.kind, entry: e, points: e.points || 0, seconds: entrySeconds(e), done: doneOf(e) });
  });
  rows.sort((a, b) => (a.entry.at < b.entry.at ? -1 : a.entry.at > b.entry.at ? 1 : 0)); // earliest first (Q2)
  return rows;
}
function historyDay(db, day, cat) {
  const rows = historyRows(db, Object.values(db.entries).filter(e => live(e) && e.day === day), cat || 'all');
  return { day, rows, summary: { points: rows.reduce((s, r) => s + r.points, 0), done: rows.reduce((s, r) => s + r.done, 0), seconds: rows.reduce((s, r) => s + r.seconds, 0) } };
}
function historyMonth(db, y, m, cat) { // one item per day; level 0..4 follows POINTS against the month's best day (Q14)
  const n = daysInMonth(y, m), first = dayKey(y, m, 1), last = dayKey(y, m, n), by = {};
  Object.values(db.entries).forEach(e => { if (live(e) && !e.sessionId) { const k = e.day; if (k >= first && k <= last) (by[k] = by[k] || []).push(e); } });
  const out = [];
  for (let d = 1; d <= n; d++) {
    const k = dayKey(y, m, d), rows = by[k] ? historyRows(db, by[k], cat || 'all') : [];
    out.push({ day: k, points: rows.reduce((s, r) => s + r.points, 0), done: rows.reduce((s, r) => s + r.done, 0), complete: by[k] ? isCompleteDay(db, k) : false });
  }
  const top = Math.max(0, ...out.map(x => x.points));
  out.forEach(x => { const lv = top && x.points > 0 ? Math.ceil(x.points / top * 4) : 0; x.level = Math.min(4, lv); });
  return out;
}
/** 0.1.25 change 1: History search. Every live entry whose name contains q (case-insensitive), all dates, newest first, with
 *  the History category filter. A plan session's own line is not a match (its name is the plan's); its lines are, with the
 *  session as `session`. Lines of a deleted session are left out, as History leaves them out. An empty q matches nothing. */
function historySearch(db, q, cat) {
  const s = String(q || '').trim().toLowerCase(), out = [];
  if (!s) return out;
  Object.values(db.entries).forEach(e => {
    if (!live(e) || e.kind === 'session' || e.kind === 'spent') return;
    if (cat && cat !== 'all' && e.category !== cat) return;
    if (String(e.name || '').toLowerCase().indexOf(s) < 0) return;
    const sess = e.sessionId ? db.entries[e.sessionId] : null;
    if (e.sessionId && !(sess && live(sess))) return;
    out.push({ entry: e, session: sess });
  });
  out.sort((a, b) => (a.entry.day !== b.entry.day ? (a.entry.day < b.entry.day ? 1 : -1) : a.entry.at < b.entry.at ? 1 : a.entry.at > b.entry.at ? -1 : 0));
  return out;
}
function completeStreak(db, today, opts) { // HIST-2: complete days in a row; an unfinished today and an incomplete Away day are stepped over
  const away = opts && opts.isAway || (d => awayOn(db, d)); // W2: Away days by default, so no screen can forget them
  let first = today; Object.values(db.entries).forEach(e => { if (live(e) && e.day < first) first = e.day; });
  let cur = 0, longest = 0;
  for (let d = first; d <= today; d = addDays(d, 1)) {
    const cs = completeDayState(db, d);
    if (cs === 'complete') { cur++; if (cur > longest) longest = cur; continue; }
    if (d === today || away(d) || cs === 'none') continue; // 0.1.7: a day no list must be finished on is stepped over
    cur = 0;
  }
  return { current: cur, longest };
}
function deleteEntry(db, id, now) { // HIST-15/16: a session goes with its lines; the last line takes its session with it
  const e = db.entries[id]; if (!e || !live(e)) return { ok: false };
  if (e.kind === 'session') childrenOf(db, e.id).forEach(k => softDelete(db, 'entries', k.id, now));
  softDelete(db, 'entries', id, now);
  if (e.sessionId && db.entries[e.sessionId] && live(db.entries[e.sessionId]) && !childrenOf(db, e.sessionId).length) softDelete(db, 'entries', e.sessionId, now);
  return { ok: true };
}
function restoreEntry(db, id, now) { // Recently deleted: a session comes back with the lines deleted with it, a line with its session
  const e = db.entries[id]; if (!e || !e.deletedAt) return { ok: false };
  const sid = e.kind === 'session' ? e.id : e.sessionId, s = sid && db.entries[sid];
  if (s && s.deletedAt && (e.kind === 'session' || s.deletedAt === e.deletedAt)) {
    const when = s.deletedAt; restore(db, 'entries', s.id, now);
    childrenOf(db, s.id, true).filter(k => k.deletedAt === when).forEach(k => restore(db, 'entries', k.id, now));
    if (e.kind !== 'session' && e.deletedAt) restore(db, 'entries', e.id, now);
    return { ok: true };
  }
  return restore(db, 'entries', id, now);
}
function recentEntries(db, taskId, viewDay, n) { // task detail's recent entries, newest first by day then time
  return Object.values(db.entries).filter(e => live(e) && e.taskId === taskId && e.day <= viewDay)
    .sort((a, b) => (a.day !== b.day ? (a.day < b.day ? 1 : -1) : (a.at < b.at ? 1 : -1))).slice(0, n || 5);
}
function setMark(db, taskId, day, kind, on, now, auto) {
  const id = taskId + '|' + day + '|' + kind, cur = db.marks[id];
  if (on) {
    const other = db.marks[taskId + '|' + day + '|' + (kind === 'skip' ? 'hide' : 'skip')];
    if (other && live(other)) update(db, 'marks', other.id, { deletedAt: iso(now) }, now); // skip and not-today cancel each other
    if (!cur || !live(cur)) touch(db, 'marks', { id, taskId, day, kind, auto: !!auto, deletedAt: null, createdAt: cur && cur.createdAt }, now);
  } else if (cur && live(cur)) update(db, 'marks', id, { deletedAt: iso(now) }, now);
}

// ---------------------------------------------------------------- day change (DAY-8, DAY-10, PLAN-35)
/** The weekend auto-mark a work task gets at the reset of a Saturday or Sunday ('skip' or 'hide'), or '' (none). */
function weekendKind(db, t, day) {
  const wd = weekday(day);
  if ((wd !== 6 && wd !== 0) || !live(t) || t.archived || t.category !== 'work') return '';
  if (t.type === 'one-time' && taskState(db, t, day).finished) return '';
  return t.type === 'daily' || currentGoal(t) ? 'skip' : 'hide';
}
function dayChange(db, now) {
  const today = dayFor(now, db.settings.resetHour);
  if (db.meta.lastDay === today) return { ran: false, today };
  const prev = db.meta.lastDay;
  // record each finished day's list; deterministic id so two devices agree. 0.1.11 change 11 rule 4: also the days the app
  // wasn't opened (at most 60 back), so a later settings change can't rewrite them either
  for (let d = prev && prev < today ? (daysBetween(prev, today) > 60 ? addDays(today, -60) : prev) : today, k = 0; d < today && k < 61; d = addDays(d, 1), k++) {
    const members = todayList(db, d).main.slice().sort(); // PLAN-35: the day's "What's on today", hand edits included
    const id = 'daysnap:' + d;
    if (!db.snaps[id]) touch(db, 'snaps', { id, day: d, members, deletedAt: null }, now);
    // 0.1.7: which "must finish" saved plans counted on the finished day and the tasks each held, so editing or deleting a
    // plan later doesn't change that day; whether they were done stays live (a late tick still turns the day green)
    const pid = 'planres:' + d;
    if (!db.snaps[pid]) touch(db, 'snaps', { id: pid, day: d, plans: savedPlanTasks(db, d), deletedAt: null }, now);
  }
  Object.values(db.tasks).forEach(t => {
    const kind = weekendKind(db, t, today);
    if (kind && !db.marks[t.id + '|' + today + '|' + kind]) setMark(db, t.id, today, kind, true, now, true);
  });
  { // 0.1.11 change 7: once she has an order, a task new to the list gets its place at the bottom, so it stays put after that
    const list = todayList(db, today).main;
    let max = Math.max(0, ...Object.values(db.tasks).filter(t => live(t) && t.todayOrder != null).map(t => t.todayOrder));
    if (max > 0) list.forEach(id => { if (db.tasks[id].todayOrder == null) { max += 1000; update(db, 'tasks', id, { todayOrder: max }, now); } });
  }
  purgeOld(db, now);
  db.meta.lastDay = today;
  db._unsaved['head:db'] = 1;
  return { ran: true, today };
}

// ---------------------------------------------------------------- Tasks tab: filters and sections
function applyChip(F, row, key, multi) {
  const f = { cats: F.cats.slice(), types: F.types.slice(), archived: F.archived };
  if (row === 'archived') { f.archived = !f.archived; if (f.archived) { f.cats = []; f.types = []; } return f; }
  if (key === 'all') { f[row] = []; f.archived = false; return f; }
  f.archived = false;
  const list = f[row], i = list.indexOf(key);
  if (multi) { if (i < 0) list.push(key); else list.splice(i, 1); }
  else f[row] = list.length === 1 && list[0] === key ? [] : [key];
  return f;
}
function matchTask(t, F, q, ignore) {
  if (!!t.archived !== !!F.archived) return false;
  if (ignore !== 'cats' && F.cats.length && F.cats.indexOf(t.category) < 0) return false;
  if (ignore !== 'types' && F.types.length && F.types.indexOf(t.type) < 0) return false;
  if (q && String(t.name).toLowerCase().indexOf(q) < 0) return false;
  return true;
}
function buildTasksView(db, F, query, viewDay, opts) {
  const q = String(query || '').trim().toLowerCase();
  const recurSort = (opts && opts.recurSort) || 'due', oneSort = (opts && opts.oneSort) || 'custom'; // 0.1.14 change 7
  const all = Object.values(db.tasks).filter(live).map(t => ({ task: t, state: taskState(db, t, viewDay) }));
  const listable = all.filter(x => x.task.archived || !x.state.finished);
  const counts = { cats: {}, types: {}, archived: all.filter(x => x.task.archived).length };
  const nonArch = Object.assign({}, F, { archived: false });
  CATS.forEach(k => { counts.cats[k] = listable.filter(x => !x.task.archived && x.task.category === k && matchTask(x.task, nonArch, q, 'cats')).length; });
  TYPES.forEach(k => { counts.types[k] = listable.filter(x => !x.task.archived && x.task.type === k && matchTask(x.task, nonArch, q, 'types')).length; });
  const shown = listable.filter(x => matchTask(x.task, F, q));
  const view = { counts, empty: shown.length === 0, archived: !!F.archived, showHeads: F.types.length !== 1, pinned: [], sections: [], resting: [] };
  if (F.archived) { view.list = shown.sort((a, b) => a.task.order - b.task.order); return view; }
  view.pinned = shown.filter(x => x.task.pinned).sort((a, b) => a.task.pinOrder - b.task.pinOrder);
  const types = F.types.length ? TYPES.filter(k => F.types.indexOf(k) >= 0) : TYPES;
  const byOrder = (a, b) => a.task.order - b.task.order;
  types.forEach(type => {
    let act = shown.filter(x => !x.task.pinned && x.task.type === type && x.state.active).sort(byOrder);
    // 0.1.14 change 7 (Isabella): One-time has Recurring's sort switch. "custom" (the default) = her own order; "by due" = due
    // dates first, soonest first (ties in her order), then the undated ones in her order; groups sit at their first member in
    // that order, as in Recurring's "by due". The old fixed DUE-2 rule is gone; opts.dueFirst (the old rule exactly, groups'
    // own places included) is used only by the one-time migration that writes that order down (migrateOneTimeOrder).
    if (type === 'one-time' && (oneSort === 'due' || (opts && opts.dueFirst))) act.sort((a, b) => { // due dates first, soonest first
      const da = a.task.dueDate || '', db2 = b.task.dueDate || '';
      if (da && db2 && da !== db2) return da < db2 ? -1 : 1;
      if (!!da !== !!db2) return da ? -1 : 1;
      return byOrder(a, b);
    });
    if (type === 'recurring' && recurSort === 'due') act.sort((a, b) => (a.state.never === b.state.never ? a.state.dueIn - b.state.dueIn || byOrder(a, b) : a.state.never ? -1 : 1));
    const items = [], seen = {};
    act.forEach(x => {
      const k = groupKey(x.task.group);
      if (!k) { items.push({ kind: 'task', task: x.task, state: x.state }); return; }
      if (seen[k]) { seen[k].members.push(x); return; }
      const gi = groupInfo(db, x.task.group);
      seen[k] = { kind: 'group', key: k, name: gi.name, colorIndex: gi.colorIndex, type, members: [x] };
      items.push(seen[k]);
    });
    // a group whose members are all resting today still shows its header, so its Skip / Not today can be undone
    shown.filter(x => !x.task.pinned && x.task.type === type && !x.state.active && (x.state.skipped || x.state.hidden) && groupKey(x.task.group)).forEach(x => {
      const k = groupKey(x.task.group); if (seen[k]) return;
      const gi = groupInfo(db, x.task.group);
      seen[k] = { kind: 'group', key: k, name: gi.name, colorIndex: gi.colorIndex, type, members: [] }; items.push(seen[k]);
    });
    // 0.1.13 change 1: once a group of this section has been dragged, groups take their own places among the loose tasks
    // (groupSortKey); dated one-time tasks still come first (DUE-2). Recurring "by due" keeps its own order.
    if (!(type === 'recurring' && recurSort === 'due') && !(type === 'one-time' && oneSort === 'due') && items.some(it => it.kind === 'group' && (db.groups['g:' + it.key] || {}).orders && db.groups['g:' + it.key].orders[type] != null)) {
      const k = it => (it.kind === 'group' ? shownGroupKey(db, it, type) : it.task.order), dated = it => (opts && opts.dueFirst && type === 'one-time' && it.kind === 'task' && it.task.dueDate ? 0 : 1);
      const idx = new Map(items.map((it, i) => [it, i]));
      items.sort((a, b) => dated(a) - dated(b) || (dated(a) === 0 ? idx.get(a) - idx.get(b) : k(a) - k(b) || idx.get(a) - idx.get(b)));
    }
    items.forEach(it => {
      if (it.kind !== 'group') return;
      const mem = all.filter(x => !x.task.archived && x.task.type === type && groupKey(x.task.group) === it.key && !x.state.finished);
      it.left = it.members.length;
      it.allSkipped = mem.length > 0 && mem.every(x => x.state.skipped);
      it.allHidden = mem.length > 0 && mem.every(x => x.state.hidden);
      it.memberIds = mem.map(x => x.task.id);
    });
    const sec = { type, label: TYPE_LABEL[type], items, resting: null, groupKeys: {} };
    items.forEach(it => { if (it.kind === 'group') sec.groupKeys[it.key] = shownGroupKey(db, it, type); }); // 0.1.14 bug 5
    if (type === 'recurring' || type === 'daily') sec.resting = restList(shown.filter(x => !x.task.pinned && x.task.type === type && x.state.list), type === 'recurring' ? '💤 Recurring - Upcoming' : '💤 Daily - Upcoming');
    view.sections.push(sec);
  });
  const nt = shown.filter(x => !x.task.pinned && (x.task.type === 'one-time' || x.task.type === 'evergreen') && x.state.list && types.indexOf(x.task.type) >= 0);
  view.notToday = nt.length ? restList(nt, '🚫 Not Today') : null;
  return view;
}
/** 0.1.14 change 4: task ids in the Tasks tab's order (all filters off): Pinned, then each section's cards and groups (a group's
 *  members together, where the group sits; 0.1.13 group places included), then that section's resting ones, then Not today.
 *  Each entry: { id, pinned, group } (group = the key when the task is shown inside its group). Tasks the Tasks tab doesn't show
 *  (finished one-time tasks, archived) aren't in it; a caller sorts those after, by order. */
function tasksTabOrder(db, viewDay, opts) {
  const v = buildTasksView(db, { cats: [], types: [], archived: false }, '', viewDay, opts), out = [];
  v.pinned.forEach(x => out.push({ id: x.task.id, pinned: true, group: '' }));
  v.sections.forEach(sec => {
    sec.items.forEach(it => { if (it.kind === 'group') it.members.forEach(x => out.push({ id: x.task.id, pinned: false, group: it.key })); else out.push({ id: it.task.id, pinned: false, group: '' }); });
    if (sec.resting) sec.resting.items.forEach(x => out.push({ id: x.task.id, pinned: false, group: '' }));
  });
  if (v.notToday) v.notToday.items.forEach(x => out.push({ id: x.task.id, pinned: false, group: '' }));
  const seen = {}; return out.filter(e => (seen[e.id] ? false : (seen[e.id] = true)));
}
/** 0.1.14 change 7: once per data set, write down the One-time order she sees under the old DUE-2 rule (due dates first,
 *  soonest first), so nothing moves when that rule goes. Every one-time card and group gets a number in that order; tasks
 *  not shown (resting, pinned, finished, archived) keep their place relative to the shown ones. Deterministic: the same data
 *  gives the same numbers on every device, and settings.oneTimeManual (synced) stops it running again. Returns true if run. */
function migrateOneTimeOrder(db, viewDay, now) {
  if (db.settings.oneTimeManual) return false;
  const ones = Object.values(db.tasks).filter(t => live(t) && t.type === 'one-time');
  if (ones.some(t => t.dueDate)) {
    const sec = buildTasksView(db, { cats: [], types: [], archived: false }, '', viewDay, { dueFirst: true }).sections.find(s => s.type === 'one-time');
    const want = {}, gWant = {};
    (sec ? sec.items : []).forEach((it, i) => {
      const base = (i + 1) * 1000;
      if (it.kind === 'group') { gWant[it.key] = base; it.members.forEach((x, j) => { want[x.task.id] = base + j; }); } else want[it.task.id] = base;
    });
    // the rest, by the old rule's order, each right after the shown task before it
    const old = ones.slice().sort((a, b) => { const da = a.dueDate || '', d2 = b.dueDate || ''; return da && d2 && da !== d2 ? (da < d2 ? -1 : 1) : !!da !== !!d2 ? (da ? -1 : 1) : a.order - b.order || (a.id < b.id ? -1 : 1); });
    let cur = 0, k = 0;
    old.forEach(t => { if (want[t.id] != null) { cur = want[t.id]; k = 0; } else want[t.id] = cur + 0.5 + 0.001 * k++; });
    Object.keys(want).forEach(id => { if (db.tasks[id].order !== want[id]) update(db, 'tasks', id, { order: want[id] }, now); });
    Object.keys(gWant).forEach(key => { const g = db.groups['g:' + key]; if (g && live(g) && g.orders && g.orders['one-time'] != null) update(db, 'groups', 'g:' + key, { orders: Object.assign({}, g.orders, { 'one-time': gWant[key] }) }, now); });
  }
  update(db, 'settings', 'settings', { oneTimeManual: true }, now);
  return true;
}
function restList(items, label) {
  const key = x => (x.state.dueIn != null ? x.state.dueIn : 0);
  items.sort((a, b) => key(a) - key(b) || a.task.order - b.task.order);
  return { label, items, total: items.length, skipped: items.filter(x => x.state.skipped || x.state.hidden).length };
}

// ---------------------------------------------------------------- gestures (pure, so MN-5 is testable)
// Press and hold a card (HOLD_MS) to pick it up, then drag. Moving more than HOLD_SLOP before the hold
// fires makes it a swipe (mostly sideways) or a scroll (mostly up/down) instead; a release within
// TAP_SLOP is a tap. A hold that is released without moving is a drop, never a tap (old bug C10).
// With a mouse there is no wait: once the button is down, a move past TAP_SLOP that is mostly up/down
// is a drag straight away (a mouse never scrolls by dragging); a mostly sideways one is still a swipe.
const TAP_SLOP = 5, HOLD_SLOP = 8, SWIPE_MIN = 50, HOLD_MS = 400; // MR-33: the old app's 50 px swipe threshold (the card's travel stops at 80 px)
function gestureStart(x, y, opts) { return { x0: x, y0: y, dx: 0, dy: 0, mode: 'pending', mouse: !!(opts && opts.mouse), noSwipe: !!(opts && opts.noSwipe) }; }
function gestureHold(g) {
  if (g.mode === 'pending' && Math.abs(g.dx) <= HOLD_SLOP && Math.abs(g.dy) <= HOLD_SLOP) return Object.assign({}, g, { mode: 'drag' });
  return g;
}
function gestureMove(g, x, y) {
  const s = Object.assign({}, g, { dx: x - g.x0, dy: y - g.y0 });
  if (s.mode === 'pending' && s.mouse && (Math.abs(s.dx) > TAP_SLOP || Math.abs(s.dy) > TAP_SLOP)) s.mode = !s.noSwipe && Math.abs(s.dx) > 2 * Math.abs(s.dy) ? 'swipe' : 'drag'; // review SF3: only a clearly sideways move swipes
  if (s.mode === 'pending' && (Math.abs(s.dx) > HOLD_SLOP || Math.abs(s.dy) > HOLD_SLOP)) s.mode = Math.abs(s.dy) > Math.abs(s.dx) ? 'scroll' : 'swipe';
  return s;
}
function gestureEnd(g) {
  if (g.mode === 'drag') return 'drop';
  if (g.mode === 'swipe') return g.dx > SWIPE_MIN ? 'swipe-right' : g.dx < -SWIPE_MIN ? 'swipe-left' : 'none';
  if (g.mode === 'pending' && Math.abs(g.dx) <= TAP_SLOP && Math.abs(g.dy) <= TAP_SLOP) return 'tap';
  return 'none';
}

// ---------------------------------------------------------------- plans (slice 2, step 2.1: data only; PLAN-SLICE-2.md section 2)
// A plan is a record; each task in it is its own planRow with id planId|taskId (so a task is in a plan at most
// once, and adding it again revives the same row with its place and plan goal). Nothing about ticks is stored:
// whether a row is done is worked out from entries (step 2.2). Orders are fractional: a move writes one row.
const planRowId = (planId, taskId) => planId + '|' + taskId;
const normDays = days => [...new Set((days || []).map(Number).filter(d => d >= 0 && d <= 6 && d === Math.floor(d)))].sort((a, b) => a - b);
function plansList(db) { return Object.values(db.plans).filter(live).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1)); }
// MR-45: a plan is active on a day unless it repeats on chosen weekdays and that day isn't one (one-off and every-day plans always are)
function planActiveOn(plan, day) { return plan.kind === 'oneoff' || !plan.days || !plan.days.length || plan.days.indexOf(weekday(day)) >= 0; }
// 0.1.19 change 2: a Weekly plan is a repeating plan with no chosen days and every: 'week'. It shows every day (like an every-day
// plan) but refills only at Monday's day reset; older copies without this read it as an every-day plan.
const planWeekly = plan => !!plan && plan.kind === 'repeat' && plan.every === 'week';
const weekStartOf = (day, ws) => weekStart(day, ws); // 0.1.21 change 5: the first day of the week by "Weeks start on" (Monday by default)
function nextActiveDay(plan, day) { for (let i = 0; i <= 7; i++) { const d = addDays(day, i); if (planActiveOn(plan, d)) return d; } return day; }
function addPlan(db, f, day, now) { // PLAN-14
  const name = String((f && f.name) || '').trim();
  if (!name) return null;
  const last = plansList(db).slice(-1)[0], oneoff = f.kind === 'oneoff', weekly = f.kind === 'weekly';
  return touch(db, 'plans', { id: rid('pl'), name, kind: oneoff ? 'oneoff' : 'repeat', days: oneoff || weekly ? [] : normDays(f.days), every: weekly ? 'week' : '', order: orderBetween(last ? last.order : null, null), createdDay: day, deletedAt: null }, now);
}
function renamePlan(db, planId, name, now) {
  const n = String(name || '').trim();
  if (!n || !live(db.plans[planId])) return null;
  return update(db, 'plans', planId, { name: n }, now);
}
function setPlanRepeat(db, planId, kind, days, now, day) { // PLAN-18: change repeat days, make one-off, make repeating
  const plan = db.plans[planId];
  if (!live(plan)) return null;
  const oneoff = kind === 'oneoff';
  if (oneoff && plan.kind !== 'oneoff') { // review SF2: the one-off window starts now, so old ticks don't come back; rows hidden by a Clear stay cleared
    const d = day || dayFor(new Date(now), db.settings.resetHour);
    planRowsOf(db, planId).forEach(r => {
      const hidden = !!r.clearedDay && r.clearedDay >= planWindowStart(plan, r, d, db.settings.weekStart) && r.clearedDay <= d;
      update(db, 'planRows', r.id, hidden ? { addedDay: d, clearedDay: '', clearedAt: '', deletedAt: iso(now), undone: false, cleared: true } : { addedDay: d, clearedDay: '', clearedAt: '' }, now);
    });
  }
  const weekly = kind === 'weekly'; // 0.1.19 change 2
  return update(db, 'plans', planId, { kind: oneoff ? 'oneoff' : 'repeat', days: oneoff || weekly ? [] : normDays(days), every: weekly ? 'week' : '' }, now);
}
function planRowsOf(db, planId) { // live rows in plan order (a row cleared for the day is still a member; step 2.2 hides it)
  return Object.values(db.planRows).filter(r => live(r) && r.planId === planId).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}
function deletePlan(db, planId, now) { // PLAN-18 "Delete plan (with Undo)": the plan and its rows go together, so one undo restores all
  if (!live(db.plans[planId])) return null;
  planRowsOf(db, planId).forEach(r => softDelete(db, 'planRows', r.id, now));
  return softDelete(db, 'plans', planId, now);
}
function addToPlan(db, planId, taskId, day, now) { // PLAN-11, PLAN-20: one row per task per plan
  if (!live(db.plans[planId]) || !live(db.tasks[taskId])) return null;
  const id = planRowId(planId, taskId), cur = db.planRows[id];
  if (cur && live(cur) && !cur.clearedDay) return { row: cur, already: true };
  if (cur && !cur.purged) return { row: update(db, 'planRows', id, { deletedAt: null, undone: false, clearedDay: '', addedDay: cur.deletedAt ? day : cur.addedDay }, now), already: false };
  const last = planRowsOf(db, planId).slice(-1)[0];
  return { row: touch(db, 'planRows', { id, planId, taskId, order: orderBetween(last ? last.order : null, null), planGoal: null, addedDay: day, clearedDay: '', deletedAt: null }, now), already: false };
}
function removeFromPlan(db, planId, taskId, now) { // PLAN-11: never changes the task itself
  const id = planRowId(planId, taskId);
  return live(db.planRows[id]) ? softDelete(db, 'planRows', id, now) : null;
}
function setPlanGoal(db, planId, taskId, target, now) { // PLAN-21: a goal for this plan only; empty or 0 removes it
  const id = planRowId(planId, taskId);
  if (!live(db.planRows[id])) return null;
  return update(db, 'planRows', id, { planGoal: +target > 0 ? { target: +target } : null }, now);
}
function movePlanRow(db, planId, taskId, beforeTaskId, now) { // PLAN-26: before another row, or to the end when beforeTaskId is empty
  const id = planRowId(planId, taskId);
  if (!live(db.planRows[id])) return null;
  const list = planRowsOf(db, planId).filter(r => r.id !== id);
  const i = beforeTaskId ? list.findIndex(r => r.taskId === beforeTaskId) : list.length;
  if (i < 0) return null;
  const a = list[i - 1], b = list[i], v = orderBetween(a ? a.order : null, b ? b.order : null);
  if ((a && Math.abs(v - a.order) < 1e-6) || (b && Math.abs(b.order - v) < 1e-6)) { // too close: space this plan's rows out once
    list.forEach((r, k) => update(db, 'planRows', r.id, { order: (k + 1) * 1000 }, now));
    return movePlanRow(db, planId, taskId, beforeTaskId, now);
  }
  return update(db, 'planRows', id, { order: v }, now);
}
/** 0.1.21 change 3: Reset on What's on today / tomorrow: the day's list goes back to its automatic fill. That day's hand adds,
 *  removes and order are dropped; nothing else changes (no entry, tick or mark; a day goal and a Clear done stay on their row;
 *  the lasting order and an earlier day's carried-over add are not that day's). Returns how many records changed. */
function resetDayList(db, day, now, dry) { // dry: only count what a Reset would change
  let n = 0;
  Object.values(db.dayEdits).forEach(e => {
    if (!live(e) || e.day !== day) return;
    const hand = e.op === 'add' || e.op === 'remove' || e.op === 'order', ord = e.order != null;
    if (!hand && !ord) return;
    n++; if (dry) return;
    if (e.planGoal || e.hidden || e.reset) update(db, 'dayEdits', e.id, { op: 'keep', order: null }, now); // keep what isn't a hand edit
    else softDelete(db, 'dayEdits', e.id, now);
  });
  // Isabella (0.1.21): a hand-add carried over from an earlier day (MR-37) goes too, and its carry-over ends there, so the list is
  // the automatic fill. A `reset` mark on that day's record stops carriedAdd from that day on; a new add replaces it.
  const edits = {};
  Object.values(db.dayEdits).forEach(x => { if (live(x) && x.day < day && (x.op === 'add' || x.op === 'remove' || x.reset)) (edits[x.taskId] = edits[x.taskId] || []).push(x); });
  Object.values(db.tasks).forEach(t => {
    if (!live(t) || t.archived || !edits[t.id] || dueAtStart(db, t, day, true) || !carriedAdd(db, t, day, edits[t.id])) return;
    const e = dayEditOf(db, day, t.id);
    if (e && e.reset && e.op === 'keep') return; // already stopped (a dry count after a Reset)
    n++; if (dry) return;
    if (e) update(db, 'dayEdits', e.id, { reset: true }, now);
    else touch(db, 'dayEdits', { id: day + '|' + t.id, day, taskId: t.id, op: 'keep', reset: true, at: iso(now), deletedAt: null }, now);
  });
  return n;
}
/** 0.1.21 change 2: the saved plans and "What's on tomorrow" ('tomorrow') in tab order, [{id, order}]; What's on today is
 *  always first and not listed. Tomorrow's place is settings.tomorrowOrder (synced); until she moves it, right after today. */
function listsOrder(db) {
  const ps = plansList(db), t = db.settings.tomorrowOrder;
  const tOrd = typeof t === 'number' ? t : orderBetween(null, ps.length ? ps[0].order : null);
  return [{ id: 'tomorrow', order: tOrd }].concat(ps.map(p => ({ id: p.id, order: p.order }))).sort((a, b) => a.order - b.order || (a.id === 'tomorrow' ? -1 : b.id === 'tomorrow' ? 1 : 0));
}
function movePlan(db, planId, beforePlanId, now) { // MR-46: drag a plan's tab before another plan's tab, or to the end when beforePlanId is empty (0.1.21: 'tomorrow' too)
  const isT = id => id === 'tomorrow';
  if ((!isT(planId) && !live(db.plans[planId])) || planId === beforePlanId) return null;
  const all = listsOrder(db);
  if (typeof db.settings.tomorrowOrder !== 'number') update(db, 'settings', 'settings', { tomorrowOrder: all.find(x => isT(x.id)).order }, now); // its place is fixed from now on
  const setOrd = (id, v) => (isT(id) ? update(db, 'settings', 'settings', { tomorrowOrder: v }, now) : update(db, 'plans', id, { order: v }, now));
  const list = all.filter(p => p.id !== planId);
  const i = beforePlanId ? list.findIndex(p => p.id === beforePlanId) : list.length;
  if (i < 0) return null;
  const a = list[i - 1], b = list[i], v = orderBetween(a ? a.order : null, b ? b.order : null);
  const squeezed = (a && Math.abs(v - a.order) < 1e-6) || (b && Math.abs(b.order - v) < 1e-6);
  if (squeezed) { // the gap is used up: space the lists out once
    list.forEach((p, k) => setOrd(p.id, (k + 1) * 1000));
    return movePlan(db, planId, beforePlanId, now);
  }
  return setOrd(planId, v);
}
/** 0.1.21 change 2: "What's on tomorrow" for the day after today: what the reset will put on it, with her edits for that day
 *  on top (todayAdd / todayRemove / todayMove on that day). No ticks. */
function tomorrowView(db, day) {
  const L = todayList(db, day), row = id => ({ taskId: id, done: false, goal: null, current: null, start: day });
  return { rows: L.main.map(row), also: L.also.map(row), sleep: [], done: 0, total: L.main.length };
}

// ---------------------------------------------------------------- plans (slice 2, step 2.2): which rows are done, "What's on today", complete days
// PLAN-SLICE-2.md section 2. Nothing is cached or stored about ticks: everything below reads entries and marks,
// so undo, past-day ticks and History edits are always reflected.
function createdDayOf(db, task) { const d = task.createdAt ? new Date(task.createdAt) : null; return d && !isNaN(d) ? dayFor(d, db.settings.resetHour) : ''; }
/** 0.1.12 change 3: "Add tasks from a list". One task per line, `name[, part][, part]`: a later part that is a category name
 *  (any case) sets the category, a whole number 0 or more sets the points (as the task form's Points box: 0 or empty = none);
 *  at most one of each, in either order. Blank lines and empty parts (a trailing comma) are skipped. A line with a problem
 *  gets `problem` in plain words and is not added. `dup` notes a name a live task already has (still allowed). */
function parseTaskList(db, text, defaultCat) {
  const have = new Set(Object.values(db.tasks).filter(t => live(t)).map(t => String(t.name).trim().toLowerCase()));
  const byLabel = {}; CATS.forEach(k => { byLabel[k] = k; byLabel[String(CAT_LABEL[k]).toLowerCase()] = k; });
  const out = [];
  String(text == null ? '' : text).split(/\r\n|\r|\n/).forEach((raw, i) => {
    if (!raw.trim()) return;
    const parts = raw.split(',').map(s => s.trim()), name = parts[0], rest = parts.slice(1).filter(Boolean);
    const it = { line: i + 1, text: raw.trim(), name, category: defaultCat || 'home', points: 0, catGiven: false, problem: '', dup: false };
    if (!name) it.problem = 'No name before the first comma';
    else if (looksLikeKey(raw)) it.problem = 'That looks like a sync key, so it won\'t be added';
    else if (rest.length > 2) it.problem = 'Too many parts: give at most a category and a number after the name';
    else rest.forEach(p => {
      if (it.problem) return;
      const cat = byLabel[p.toLowerCase()];
      if (cat) { if (it.catGiven) it.problem = 'Two categories ("' + p + '"): give one'; else { it.category = cat; it.catGiven = true; } return; }
      if (/^[+-]?\d+([.,]\d*)?$|^[+-]?[.,]\d+$/.test(p)) {
        if (it.ptsGiven) it.problem = 'Two numbers ("' + p + '"): give one points number';
        else if (!/^\d+$/.test(p)) it.problem = '"' + p + '" isn\'t a whole number of points (0 or more)';
        else { it.points = +p; it.ptsGiven = true; }
        return;
      }
      it.problem = '"' + p + '" isn\'t a category (' + CATS.map(k => CAT_LABEL[k]).join(', ') + ') or a number';
    });
    delete it.ptsGiven;
    if (!it.problem && have.has(name.toLowerCase())) it.dup = true;
    out.push(it);
  });
  return out;
}
/** Add the lines without a problem as one-time tasks, with the task form's defaults ("Just done", points only when given). */
function addTasksFromList(db, items, now) {
  return items.filter(it => !it.problem).map(it => addTask(db, { name: it.name, category: it.category, type: 'one-time', log: 'done',
    points: it.points > 0 ? { mode: 'fixed', fixed: it.points, amount: 0, per: 0 } : { mode: 'none', fixed: 0, amount: 0, per: 0 } }, now));
}
/** 0.1.12 bug 1: a plan row of a task with its own DAY goal is crossed off only when that day's goal is met; a one-time task's
 *  total goal only when the total is met. null = no such goal, so the row uses the task's usual rule (any completion that day):
 *  no goal, an hourly goal (MR-44), and (0.1.13 bug, Isabella) a week / month / year goal, whose pill still shows its progress. */
function rowGoalMet(db, task, day) {
  const g = goalFor(task, day);
  if (!g || (g.period !== 'day' && g.period !== 'total')) return null;
  if (g.period === 'total') return oneTimeFinished(task, contributions(db, task.id, day));
  return valueOf(task, contributions(db, task.id, day, day)) >= g.target;
}
function dayDone(db, task, day) { // done on that day, by the same rules as the Tasks tab
  const cs = contributions(db, task.id, day, day);
  return task.type === 'one-time' ? completions(cs) >= 1 : doneOnDay(task, cs);
}
function dayEditOf(db, day, taskId) { const e = db.dayEdits[day + '|' + taskId]; return live(e) ? e : null; }
/** "What's on today" for a day (PLAN-9..11, PLAN-39..41, DUE-3): main list and "Also available". */
function todayList(db, day) {
  // 0.1.21 change 2: a day after the last reset (What's on tomorrow) reads the weekend auto-marks its reset will write, so
  // tomorrow shows exactly what it will be. shortcut: the reset's cancelling of an opposite skip / Not today mark is not mirrored.
  const ahead = !!db.meta.lastDay && day > db.meta.lastDay;
  const mark = (id, k) => hasMark(db, id, day, k) || (ahead && weekendKind(db, db.tasks[id], day) === k && !db.marks[id + '|' + day + '|' + k]);
  const tasks = Object.values(db.tasks).filter(t => live(t) && !t.archived && (!createdDayOf(db, t) || createdDayOf(db, t) <= day))
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  const main = [], also = [], hand = {}, edits = {};
  let lastOrdDay = '', lastOrd = {}; // 0.1.11 change 7: the latest earlier day's hand order (before todayOrder existed), read as a fallback
  Object.values(db.dayEdits).forEach(x => {
    if (!live(x) || x.day > day) return;
    if (x.op === 'add' || x.op === 'remove' || x.reset) (edits[x.taskId] = edits[x.taskId] || []).push(x); // 0.1.21: a Reset ends a carry-over
    if (x.day < day && x.order != null && x.day >= lastOrdDay) { if (x.day > lastOrdDay) { lastOrdDay = x.day; lastOrd = {}; } lastOrd[x.taskId] = x.order; }
  });
  // Change 8 (Isabella, 0.1.7): a task that is Not today for this day is placed where it would be (dueAtStart evenHidden), in
  // its usual order, then taken out of the main list and Also available into `sleep` (shown at the very bottom), whether it was
  // marked during the day or at the reset. Unmarking it puts it straight back in its place. Skip is unchanged.
  tasks.forEach(t => {
    if (mark(t.id, 'skip')) return; // 0.1.7 (Isabella): a skipped task leaves What's on today and Also available however it got there (hand-added and removed ones too)
    if (taskAsleep(t, day)) return; // 0.1.20 (ADD-5, C8): asleep, it leaves both lists however it got there (by hand, dragged in, DUE-3) until its wake day
    const e = dayEditOf(db, day, t.id), due = dueAtStart(db, t, day, true);
    if (e && e.op === 'remove') { // P-BUG-3 (Isabella, replaces MR-37's "a hand-added one leaves"): any task taken out of today goes to "Also available" for the day, so it can be added back
      if (!(t.type === 'one-time' && oneTimeFinished(t, contributions(db, t.id, addDays(day, -1))))) also.push(t.id);
      return;
    }
    const c = e && e.op === 'add' ? e : !due && !(e && e.reset) && carriedAdd(db, t, day, edits[t.id]); // MR-37 (restored, P-BUG-5): a hand-added task stays every day until done
    if (c) hand[t.id] = c.at;
    const kept = !due && !c && contributions(db, t.id, day, day).some(x => x.done > 0 && x.listed); // 0.1.11 change 11 rule 3: done on the list that day, it stays (crossed off)
    if (due || c || kept) { main.push(t.id); return; }
    // Change 9 (Isabella, 0.1.7): "Add to What's on today automatically: No" puts a daily or recurring task in Also available on
    // the days its type would have added it (not skipped, sleeping or done that day), one tap from today; never in the list itself
    if (t.type !== 'one-time') { if (t.autoToday === false && t.type !== 'evergreen' && dueAtStart(db, t, day, true, true) && !(t.type === 'recurring' ? sleepOn(t, day) : t.sleepUntil && t.sleepUntil > day) && !dayDone(db, t, day)) also.push(t.id); return; }
    const before = contributions(db, t.id, addDays(day, -1));
    if (oneTimeFinished(t, before) || oneTimeAsleep(t, day) || hasMark(db, t.id, day, 'skip')) return;
    // 0.1.18 change 5 (Isabella): "Remove from today", a move out of today and "Not today" apply to that day only. Nothing from an
    // earlier day hides a one-time task: P-BUG-5's "removed on an earlier day stays out until added again" rule is gone, and being
    // in (or moved to) a saved plan never hid it. Existing records need no change: the rule was here, not in her data.
    also.push(t.id); // PLAN-39
  });
  // 0.1.11 change 11 rule 4: a finished day keeps the list it was recorded with (its day snapshot), plus the hand edits she
  // makes on that day later, so changing a task's settings today never changes a past day's list or its complete-day result
  const snap = db.snaps['daysnap:' + day];
  if (snap && live(snap)) {
    const want = new Set(snap.members);
    Object.values(db.dayEdits).forEach(x => { if (live(x) && x.day === day) { if (x.op === 'add') want.add(x.taskId); if (x.op === 'remove') want.delete(x.taskId); } });
    const all = Object.values(db.tasks).filter(t => live(t) && want.has(t.id)).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1)); // archived later: still on that day, as planDoneOf counts it
    main.splice(0, main.length, ...all.filter(t => !hasMark(db, t.id, day, 'skip')).map(t => t.id));
    also.splice(0, also.length, ...also.filter(id => !want.has(id)));
  }
  // Change 8: Not today tasks leave both lists for `sleep`, main ones first, each in its own order. W4: no "Also available"
  // on an Away day, so none of its tasks sleep there either.
  const hid = id => mark(id, 'hide'), split = m => ({ main: m.filter(id => !hid(id)), also: awayOn(db, day) ? [] : also.filter(id => !hid(id)), sleep: m.filter(hid).concat(awayOn(db, day) ? [] : also.filter(hid)) });
  // hand-added tasks go after the automatic ones, in the order they were added
  const auto = main.filter(id => !hand[id]), added = main.filter(id => hand[id]).sort((a, b) => (hand[a] < hand[b] ? -1 : 1));
  // WB-20: "Also available" in her own order (alsoOrder on the task, kept and synced like plan order); tasks never moved keep their place after it
  const ao = id => db.tasks[id].alsoOrder;
  if (also.some(id => ao(id) != null)) also.splice(0, also.length, ...also.filter(id => ao(id) != null).sort((a, b) => ao(a) - ao(b)), ...also.filter(id => ao(id) == null));
  const out = auto.concat(added), ord = id => (dayEditOf(db, day, id) || {}).order;
  if (out.some(id => ord(id) != null)) { // PLAN-26: a hand reorder of the day's list; tasks it doesn't cover keep their place after it
    const placed = out.filter(id => ord(id) != null).sort((a, b) => ord(a) - ord(b));
    return split(placed.concat(out.filter(id => ord(id) == null)));
  }
  const anyLasting = Object.values(db.tasks).some(t => live(t) && t.todayOrder != null); // the old per-day order counts only until she has a lasting one
  return split(lastingOrder(db, out, anyLasting ? null : lastOrd)); // W4 (AWAY-9, PLAN-42): no "Also available" on an Away day; a due one-time task stays in the main list
}
/** MR-37: a task added by hand on an earlier day carries over each day until it's done (on a day before this one) or
 *  removed. Returns that "add" record, or null. `list` holds the task's add / remove records up to `day`. */
function carriedAdd(db, t, day, list) {
  const recs = (list || []).filter(x => x.day < day).sort((a, b) => (a.day < b.day ? 1 : -1));
  const last = recs[0];
  if (!last || last.op !== 'add') return null;
  for (let d = last.day; d < day; d = addDays(d, 1)) if (dayDone(db, t, d)) return null;
  return last;
}
/** P-BUG-5: the op ('add' / 'remove') of a task's latest add or remove record on a day before `day`, or null. */
function lastDayEdit(list, day) {
  const recs = (list || []).filter(x => x.day < day).sort((a, b) => (a.day < b.day ? 1 : -1));
  return recs.length ? recs[0].op : null;
}
function setDayEdit(db, day, taskId, op, now) {
  if (!live(db.tasks[taskId])) return null;
  return touch(db, 'dayEdits', { id: day + '|' + taskId, day, taskId, op, at: iso(now), deletedAt: null }, now);
}
function todayAdd(db, day, taskId, now) { // PLAN-11, PLAN-28, PLAN-41 (commit from "Also available")
  if (todayList(db, day).main.indexOf(taskId) >= 0) return { already: true };
  setDayEdit(db, day, taskId, 'add', now); return { already: false };
}
function todayRemove(db, day, taskId, now) { return setDayEdit(db, day, taskId, 'remove', now); } // PLAN-11, PLAN-34
/** PLD-5 (pending Isabella): Clear done on "What's on today" only tidies the screen. The task stays in the day,
 *  so it still counts toward the complete day and the day record; it is just not drawn while it is done. */
function todayHide(db, day, taskId, now) {
  const e = dayEditOf(db, day, taskId);
  if (e) return update(db, 'dayEdits', e.id, { hidden: true, hiddenAt: iso(now) }, now);
  return touch(db, 'dayEdits', { id: day + '|' + taskId, day, taskId, op: 'keep', hidden: true, hiddenAt: iso(now), at: iso(now), deletedAt: null }, now);
}
/** Review SF1: the latest completion of a task between two days (inclusive), for "Undo completion". */
function lastCompletionIn(db, taskId, from, to) {
  return Object.values(db.entries).filter(e => live(e) && e.taskId === taskId && e.done > 0 && e.day >= from && e.day <= to && !e.sessionId)
    .sort((a, b) => (a.day !== b.day ? (a.day < b.day ? 1 : -1) : (a.at < b.at ? 1 : -1)))[0] || null;
}
/** 0.1.11 change 7: "What's on today" in her lasting order (todayOrder on the task, kept for later days and synced like alsoOrder).
 *  Tasks with a place come first in that order; tasks never placed go below them: first those placed by an older per-day reorder
 *  (lastOrd, data from before 0.1.11), then the rest in the automatic order. */
function lastingOrder(db, ids, lastOrd) {
  const to = id => db.tasks[id].todayOrder, lo = id => (lastOrd || {})[id];
  const placed = ids.filter(id => to(id) != null).sort((a, b) => to(a) - to(b));
  const old = ids.filter(id => to(id) == null && lo(id) != null).sort((a, b) => lo(a) - lo(b));
  return placed.concat(old, ids.filter(id => to(id) == null && lo(id) == null));
}
/** Write `seq` (the day's list in its new order) as the lasting order. Tasks not on that day's list keep their spot relative to
 *  the ones around them (a weekly task returns where it was), and everything is renumbered; writes only changed tasks. */
function writeTodayOrder(db, seq, now) {
  const all = Object.values(db.tasks).filter(t => live(t) && t.todayOrder != null && seq.indexOf(t.id) < 0).sort((a, b) => a.todayOrder - b.todayOrder);
  const out = seq.slice();
  all.forEach(t => { // after the nearest earlier task (in the old lasting order) that is on the list, else first
    const before = Object.values(db.tasks).filter(u => live(u) && u.todayOrder != null && u.todayOrder < t.todayOrder && out.indexOf(u.id) >= 0).sort((a, b) => b.todayOrder - a.todayOrder)[0];
    out.splice(before ? out.indexOf(before.id) + 1 : 0, 0, t.id);
  });
  out.forEach((id, k) => { const order = (k + 1) * 1000; if (db.tasks[id].todayOrder !== order) update(db, 'tasks', id, { todayOrder: order }, now); });
}
/** PLAN-26 on "What's on today": move a task before another (or to the end). Stored as that day's order on its dayEdits records,
 *  so that day keeps its own record. 0.1.11 change 7: on today (or a later day) it is also her lasting order for the days after;
 *  a reorder on a past day changes only that past day. Writes only the records whose position changed. */
function todayMove(db, day, taskId, beforeTaskId, now) {
  const rest = todayList(db, day).main;
  if (rest.indexOf(taskId) < 0) return null;
  rest.splice(rest.indexOf(taskId), 1);
  const i = beforeTaskId ? rest.indexOf(beforeTaskId) : rest.length;
  if (i < 0) return null;
  rest.splice(i, 0, taskId);
  rest.forEach((id, k) => {
    const e = dayEditOf(db, day, id), order = (k + 1) * 1000;
    if (e && e.order === order) return;
    if (e) update(db, 'dayEdits', e.id, { order }, now);
    else touch(db, 'dayEdits', { id: day + '|' + id, day, taskId: id, op: 'order', order, at: iso(now), deletedAt: null }, now);
  });
  if (day === dayFor(now || new Date(), db.settings.resetHour)) writeTodayOrder(db, rest, now); // 0.1.21 change 2: a reorder on What's on tomorrow is that day's own (today keeps its order)
  return { ok: true };
}
/** WB-20: move a task in that day's "Also available" before another (or to the end). The order is stored on the tasks
 *  (alsoOrder), so it is kept for later days and synced; writes only the tasks whose position changed. */
function alsoMove(db, day, taskId, beforeTaskId, now) {
  const rest = todayList(db, day).also;
  if (rest.indexOf(taskId) < 0) return null;
  rest.splice(rest.indexOf(taskId), 1);
  const i = beforeTaskId ? rest.indexOf(beforeTaskId) : rest.length;
  if (i < 0) return null;
  rest.splice(i, 0, taskId); // WB-20
  rest.forEach((id, k) => { const order = (k + 1) * 1000; if (db.tasks[id].alsoOrder !== order) update(db, 'tasks', id, { alsoOrder: order }, now); });
  return { ok: true };
}
/** PLAN-27 "Move to": from one list to another. 'today' is "What's on today" (for that day only), 'also' its Also-available list
 *  (nothing to take it out of). A plan goal travels with the task between your own plans. 0.1.21: 'tomorrow' is What's on
 *  tomorrow (the day after today, its own edits); 'talso' its Also available. */
const dayListDay = (db, id, day, now) => (id === 'tomorrow' || id === 'talso' ? addDays(dayFor(now || new Date(), db.settings.resetHour), 1) : day);
const isDayList = id => id === 'today' || id === 'tomorrow';
const noRow = id => isDayList(id) || id === 'also' || id === 'talso';
function listAdd(db, toId, taskId, day, now) { return isDayList(toId) ? todayAdd(db, dayListDay(db, toId, day, now), taskId, now) : addToPlan(db, toId, taskId, day, now); }
function moveToPlan(db, fromId, toId, taskId, day, now) {
  if (fromId === toId || toId === 'also' || toId === 'talso' || !live(db.tasks[taskId])) return null;
  if (!isDayList(toId) && !live(db.plans[toId])) return null;
  const old = !noRow(fromId) ? db.planRows[planRowId(fromId, taskId)] : null, goal = live(old) ? old.planGoal : null;
  const r = listAdd(db, toId, taskId, day, now);
  if (!r) return null;
  if (goal && !isDayList(toId) && !r.already) setPlanGoal(db, toId, taskId, goal.target, now);
  if (isDayList(fromId)) todayRemove(db, dayListDay(db, fromId, day, now), taskId, now); // that day only
  else if (!noRow(fromId)) removeFromPlan(db, fromId, taskId, now);
  return { already: !!r.already };
}
/** 0.1.18 change 6 "Copy to.": put the task in another list too and keep it where it is. Already there: nothing changes
 *  ({already: true}). A plan goal is copied with it between your own plans. Being in a saved plan never hides a task (change 5). */
function copyToPlan(db, fromId, toId, taskId, day, now) {
  if (toId === fromId || toId === 'also' || toId === 'talso' || !live(db.tasks[taskId])) return null; // not to its own list
  if (!isDayList(toId) && !live(db.plans[toId])) return null;
  if (inList(db, toId, taskId, day, now)) return { already: true };
  const old = !noRow(fromId) ? db.planRows[planRowId(fromId, taskId)] : null, goal = live(old) ? old.planGoal : null;
  const r = listAdd(db, toId, taskId, day, now);
  if (!r) return null;
  if (goal && !r.already && !isDayList(toId)) setPlanGoal(db, toId, taskId, goal.target, now); // the copy gets the plan goal too
  return { already: !!r.already };
}
/** 0.1.18 change 6: is the task in that list ('today' = that day's What's on today, 'tomorrow' = What's on tomorrow, else a saved
 *  plan, cleared rows not counted)? */
function inList(db, listId, taskId, day, now) {
  if (isDayList(listId)) return todayList(db, dayListDay(db, listId, day, now)).main.indexOf(taskId) >= 0;
  const row = db.planRows[planRowId(listId, taskId)];
  return !!(row && live(row) && !row.clearedDay);
}
/** PLAN-33..36: complete when everything in that day's main list is done that day; an empty list never is.
 *  A finished day's list comes from its snapshot (PLAN-35), plus any hand edits made to it afterwards. */
/** 0.1.7 Change 7 (Isabella): each list's "Must finish for a complete day", day by day. The list of changes [{from, on}] lives
 *  on the plan (`mustFrom`) and, for What's on today, in settings (`todayMustFrom`); a day uses the latest change on or before
 *  it, else the default (on for What's on today, off for saved plans), so turning it on or off never changes a past day. */
function mustOn(list, day, dflt) {
  let v = dflt, at = '';
  (Array.isArray(list) ? list : []).forEach(x => { if (x && x.from <= day && x.from >= at) { at = x.from; v = !!x.on; } });
  return v;
}
function listMust(db, listId, day) { return listId === 'today' ? mustOn(db.settings.todayMustFrom, day, true) : mustOn((db.plans[listId] || {}).mustFrom, day, false); }
function setListMust(db, listId, on, day, now) { // the change takes effect on `day` (the current day); a same-day change replaces the earlier one
  const rec = listId === 'today' ? db.settings : db.plans[listId];
  if (!rec || (listId !== 'today' && !live(rec))) return null;
  const key = listId === 'today' ? 'todayMustFrom' : 'mustFrom';
  const list = (Array.isArray(rec[key]) ? rec[key] : []).filter(x => x && x.from !== day).concat({ from: day, on: !!on }).sort((a, b) => (a.from < b.from ? -1 : 1));
  return update(db, listId === 'today' ? 'settings' : 'plans', listId === 'today' ? 'settings' : listId, { [key]: list }, now);
}
/** The ONE complete-day rule (PLAN-33 as changed by 0.1.7): 'complete' when every list that must be finished that day and is
 *  scheduled that day is finished (and the metrics check-in, MX-4, unless o.metrics === false); 'none' when no list counts that
 *  day (not green; streaks step over it like an incomplete Away day); otherwise 'incomplete'. A saved plan is scheduled on its
 *  run days (any day for a one-off plan) from the day it was made; a finished plan has at least one row, all ticked that day.
 *  A finished day's saved plans and their tasks come from the 'planres:<day>' record made when the day ended (like PLAN-35's
 *  list); whether each task was done is always worked out from that day's entries. */
function savedPlanTasks(db, day) { // {planId: [taskId]} for every saved plan that must be finished and runs that day: the tasks it held (not Not today ones)
  const out = {};
  Object.values(db.plans).forEach(p => {
    if (!live(p) || !listMust(db, p.id, day) || !planActiveOn(p, day) || (p.createdDay && p.createdDay > day)) return;
    const v = planView(db, p.id, day); out[p.id] = v ? v.rows.map(r => r.taskId) : [];
  });
  return out;
}
/** Is a saved plan finished on a day, given the tasks it held then? "Done" is worked out live from that day's entries, so a
 *  late tick or a deleted entry still changes the day; the plan's own rule (its window, a plan goal) when the plan and the row
 *  still exist, otherwise the task's own rule for the day. A deleted task counts for nothing either way. */
function savedPlanFinished(db, planId, ids, day) {
  const v = live(db.plans[planId]) ? planView(db, planId, day) : null, row = id => v && v.rows.find(r => r.taskId === id);
  const held = ids.filter(id => live(db.tasks[id]));
  return { n: held.length, done: held.every(id => { const r = row(id); return r ? r.done : dayDone(db, db.tasks[id], day); }) }; // an empty list is finished (0.1.7)
}
/** Isabella (0.1.7): an empty "must finish" list never blocks a green day, so a day whose checked lists are all empty is green
 *  by the metrics check-in alone. o.needTasks also asks for at least one task in them (the "Plan complete" daily achievement,
 *  which a day with nothing on its lists shouldn't earn). */
function completeDayState(db, day, o) {
  const lists = [];
  if (listMust(db, 'today', day)) lists.push(() => planDoneOf(db, day));
  // a finished day reads the saved plans' tasks recorded when it ended (dayChange); a day without a record (today, and days
  // before 0.1.7, when no saved plan counted) works them out from the plans as they are
  const rec = db.snaps['planres:' + day], held = rec && live(rec) && rec.plans ? rec.plans : savedPlanTasks(db, day);
  Object.keys(held).forEach(id => lists.push(() => savedPlanFinished(db, id, Array.isArray(held[id]) ? held[id] : [], day)));
  if (!lists.length) return 'none';
  const rs = lists.map(f => f());
  if (rs.every(r => r.n === 0) && !metricsOn(db, day).length) return 'none'; // nothing to finish and no check-in: not green, stepped over (0.1.8)
  const ok = rs.every(r => r.done) && (!(o && o.needTasks) || rs.some(r => r.n > 0)) && (o && o.metrics === false || dayRatings(db, day).all);
  return ok ? 'complete' : 'incomplete';
}
function isCompleteDay(db, day) { return completeDayState(db, day) === 'complete'; } // MX-4: and the metrics check-in
function planDone(db, day) { const r = planDoneOf(db, day); return r.n > 0 && r.done; } // Plan complete (Q5): a non-empty What's on today all done
function planDoneOf(db, day) { // {n, done}: that day's What's on today, its size and whether everything in it is done (empty = done, 0.1.7)
  const snap = db.snaps['daysnap:' + day];
  let ids = snap && live(snap) ? snap.members.slice() : todayList(db, day).main;
  if (snap && live(snap)) Object.values(db.dayEdits).forEach(e => {
    if (!live(e) || e.day !== day) return;
    if (e.op === 'add' && ids.indexOf(e.taskId) < 0) ids.push(e.taskId);
    if (e.op === 'remove') ids = ids.filter(id => id !== e.taskId);
  });
  ids = ids.filter(id => live(db.tasks[id]));
  return { n: ids.length, done: ids.every(id => todayRow(db, day, id).done) }; // a day's goal on a row counts (morning round)
}
/** Where a plan row's window starts (PLD-2, PLD-3): today for an every-day plan; the latest repeat day for a
 *  plan with chosen days (so its off days keep the last ticks); the day it was added for a one-off plan. */
// MR-47 (replaces PLD-2): on a day a plan with chosen days doesn't run, its window is its NEXT run day, which is after the day
// being viewed, so nothing in it is ticked yet: the plan shows how that day will start. Its own run days show their own ticks.
function planWindowStart(plan, row, day, ws) {
  if (plan.kind === 'oneoff') return row.addedDay || day;
  if (planWeekly(plan)) return weekStartOf(day, ws); // 0.1.19 change 2: refilled at the reset on the week's first day (0.1.21 change 5: "Weeks start on"), kept as it is the rest of the week
  if (!plan.days || !plan.days.length) return day;
  return nextActiveDay(plan, day);
}
/** One plan on one day: its rows with done / plan-goal progress (PLAN-6, PLAN-7, PLAN-20..23). */
// P-BUG-6 (0.1.7, Isabella): `today` is the real day. On a PAST day a row whose window hadn't begun yet (a one-off plan's row
// added later, or a chosen-days plan's off day, whose MR-47 window is its next run day) uses that day itself, so whatever was
// done that day is crossed off, as on "What's on today". Today and future days keep MR-47 ("how the day will start").
function planView(db, planId, day, today) {
  const plan = db.plans[planId];
  if (!live(plan)) return null;
  const rows = [], sleep = [];
  planRowsOf(db, planId).forEach(r => {
    const t = db.tasks[r.taskId];
    if (!live(t) || t.archived) return; // DET-22 / MN-8: a deleted task is in no plan; Undo brings its rows back as they were
    let start = planWindowStart(plan, r, day, db.settings.weekStart);
    if (today && day < today && start > day) start = day; // P-BUG-6
    if (r.clearedDay && r.clearedDay >= start && r.clearedDay <= day) return; // PLAN-16: cleared until the next refill
    if (plan.kind === 'repeat' && t.type === 'one-time' && oneTimeFinished(t, contributions(db, t.id, addDays(start, -1)))) return; // PLAN-19
    if (taskAsleep(t, day)) return; // 0.1.11 change 8: asleep, it leaves the plan until the day it wakes (0.1.20: one-time tasks too, ADD-5)
    if (hasMark(db, t.id, day, 'hide')) { sleep.push({ taskId: t.id, done: false, sleep: true, start }); return; } // Change 8: Not today sleeps at the bottom, outside done/total
    const cs = contributions(db, t.id, day, start);
    let done, current = null;
    if (r.planGoal) { current = valueOf(t, cs); done = current >= r.planGoal.target; } // PLAN-21/22: this plan only
    else if (t.type === 'daily') done = start <= day && dayDone(db, t, day);
    else if (t.type === 'recurring') { // P-BUG-2: ticked only by a completion in its current due period (every N days, or since its latest chosen weekday)
      const rp = recurPlain(t, contributions(db, t.id, day), day, createdDayOf(db, t));
      done = start <= day && !rp.never && !rp.due;
    } // P-BUG-1 (Isabella): a daily task's tick is for that day only, in every plan (a one-off plan's window kept yesterday's tick)
    else { done = false; for (let d = start; d <= day && !done; d = addDays(d, 1)) done = dayDone(db, t, d); }
    if (!r.planGoal && start <= day) { const gm = rowGoalMet(db, t, day); if (gm !== null) done = gm; } // 0.1.12 bug 1: the task's goal decides
    rows.push({ taskId: t.id, done, goal: r.planGoal, current, start });
  });
  return { plan, rows, sleep, done: rows.filter(x => x.done).length, total: rows.length };
}
/** Morning round: a goal for a task on "What's on today", for that day only. Empty or 0 removes it. */
function setTodayGoal(db, day, taskId, target, now) {
  if (!live(db.tasks[taskId])) return null;
  const g = +target > 0 ? { target: +target } : null, e = dayEditOf(db, day, taskId);
  if (e) return update(db, 'dayEdits', e.id, { planGoal: g }, now);
  if (!g) return null;
  return touch(db, 'dayEdits', { id: day + '|' + taskId, day, taskId, op: 'keep', planGoal: g, at: iso(now), deletedAt: null }, now);
}
function todayRow(db, day, id) { // done by the day's goal when it has one, otherwise by the task's own rules
  const t = db.tasks[id], e = dayEditOf(db, day, id), g = e && e.planGoal;
  if (!g) { const gm = rowGoalMet(db, t, day); return { taskId: id, done: gm !== null ? gm : dayDone(db, t, day), goal: null, current: null, start: day }; } // 0.1.12 bug 1
  const current = valueOf(t, contributions(db, id, day, day));
  return { taskId: id, done: current >= g.target, goal: g, current, start: day };
}
function todayView(db, day) { // "What's on today" in the same shape, plus "Also available"
  const L = todayList(db, day), row = id => todayRow(db, day, id);
  const rows = L.main.map(row).filter(r => !(r.done && (dayEditOf(db, day, r.taskId) || {}).hidden)); // PLD-5: cleared done rows are not drawn
  const ck = dayRatings(db, day); // MX-4: the metrics check-in, not a task row (PLAN-12)
  return { rows, also: L.also.map(row), sleep: L.sleep.map(id => ({ taskId: id, done: false, sleep: true })), done: rows.filter(x => x.done).length, total: rows.length, checkin: ck.total ? { rated: ck.rated, total: ck.total, done: ck.all } : null };
}
/** PLAN-29: Clear done / Clear all. Repeating plans hide the rows until the next refill; one-off plans remove them
 *  (kept 7 days in Recently cleared, PLAN-30); "What's on today" takes them out for that day. */
function clearPlan(db, planId, mode, day, now, cat) { // cat: the category filter on screen, so only visible rows are cleared (review SF5)
  const v = planId === 'today' ? todayView(db, day) : planView(db, planId, day, dayFor(new Date(now || Date.now()), db.settings.resetHour)); // P-BUG-6: as on screen
  if (!v) return [];
  const rows = v.rows.filter(r => (mode === 'all' || r.done) && (!cat || cat === 'all' || (db.tasks[r.taskId] || {}).category === cat)), ids = rows.map(r => r.taskId);
  rows.forEach(r => {
    const id = r.taskId;
    if (planId === 'today') { if (r.done) todayHide(db, day, id, now); else todayRemove(db, day, id, now); } // PLD-5
    else if (db.plans[planId].kind === 'repeat') update(db, 'planRows', planRowId(planId, id), { clearedDay: day, clearedAt: iso(now) }, now);
    else update(db, 'planRows', planRowId(planId, id), { deletedAt: iso(now), undone: false, cleared: true }, now);
  });
  return ids;
}
const CLEARED_DAYS = 7; // PLAN-30
/** PLAN-30: what was cleared from a list and can still be put back, newest first: [{taskId, at}].
 *  "What's on today": tasks taken off that day's list. A repeating plan: rows hidden until the next refill
 *  (after the refill they are back anyway). A one-off plan: rows cleared in the last 7 days. */
function recentlyCleared(db, planId, day, now) {
  const out = [], ok = id => live(db.tasks[id]) && !db.tasks[id].archived;
  if (planId === 'today') {
    Object.values(db.dayEdits).forEach(e => { if (live(e) && e.day === day && (e.op === 'remove' || e.hidden) && ok(e.taskId)) out.push({ taskId: e.taskId, at: e.op === 'remove' ? e.at : e.hiddenAt }); });
  } else {
    const plan = db.plans[planId];
    if (!live(plan)) return [];
    const since = new Date(new Date(now).getTime() - CLEARED_DAYS * 86400000).toISOString();
    Object.values(db.planRows).forEach(r => {
      if (r.planId !== planId || !ok(r.taskId)) return;
      if (plan.kind === 'repeat' && live(r) && r.clearedDay && r.clearedDay >= planWindowStart(plan, r, day, db.settings.weekStart) && r.clearedDay <= day) out.push({ taskId: r.taskId, at: r.clearedAt || '' });
      if (plan.kind === 'oneoff' && r.cleared && r.deletedAt && !r.purged && r.deletedAt >= since) out.push({ taskId: r.taskId, at: r.deletedAt });
    });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
function putBack(db, planId, taskId, day, now) { // PLAN-30: "Put back" from Recently cleared
  if (!recentlyCleared(db, planId, day, now).some(x => x.taskId === taskId)) return null;
  if (planId === 'today') {
    const e = dayEditOf(db, day, taskId);
    if (e && e.op !== 'remove') { update(db, 'dayEdits', e.id, { hidden: false, hiddenAt: '' }, now); return { ok: true }; } // PLD-5: a hidden done task is shown again
    softDelete(db, 'dayEdits', day + '|' + taskId, now);
    if (todayList(db, day).main.indexOf(taskId) < 0) setDayEdit(db, day, taskId, 'add', now); // it was on the list by hand
    return { ok: true };
  }
  const id = planRowId(planId, taskId);
  if (db.plans[planId].kind === 'repeat') update(db, 'planRows', id, { clearedDay: '', clearedAt: '' }, now);
  else update(db, 'planRows', id, { deletedAt: null, undone: false, cleared: false }, now);
  return { ok: true };
}

// ---------------------------------------------------------------- timers (slice 3, step 3.1): pure rules on a plain timer state
// PLAN-SLICE-3-TIMERS.md. The running timer is a plain object kept in this device's key (TBAR-4, MN-13); time is a list of
// segments {start, end, phase} in ms, so paused time and break time never count as work (TMR-17, TMR-18, MN-16).
// MR-48: sessions under a minute are saved too; only a session with no time at all (and nothing done or counted) isn't
function timerStart(f, nowMs) { // f: {mode:'stopwatch'|'pomo', taskId, name, rate:{amount, per}, work, brk} (TMR-2, TMR-4, TMR-11)
  const mode = f.mode === 'pomo' ? 'pomo' : 'stopwatch';
  const rate = f.rate && +f.rate.amount > 0 && +f.rate.per > 0 ? { amount: +f.rate.amount, per: +f.rate.per } : null;
  const work = Math.max(1, Math.round(+f.work || 25)), brk = Math.max(1, Math.round(+f.brk || 5));
  return { v: 1, mode, taskId: f.taskId || null, name: String(f.name || '').trim(), rate, startedAt: nowMs, paused: false, ptsOverride: f.ptsOverride == null || f.ptsOverride === '' ? null : Math.max(0, Math.round(+f.ptsOverride) || 0),
    segs: [{ start: nowMs, end: null, phase: 'work' }],
    pomo: mode === 'pomo' ? { work, brk, phase: 'work', len: work, phaseStart: nowMs, log: [] } : null }; // log: finished phases (0.1.7)
}
function timerPause(st, nowMs) {
  if (st.paused) return st;
  const s = clone(st); s.segs[s.segs.length - 1].end = nowMs; s.paused = true; return s;
}
function timerResume(st, nowMs) {
  if (!st.paused) return st;
  const s = clone(st); s.segs.push({ start: nowMs, end: null, phase: s.pomo ? s.pomo.phase : 'work' }); s.paused = false; return s;
}
const segMs = (g, nowMs) => Math.max(0, (g.end == null ? nowMs : g.end) - g.start);
function timerTotals(st, nowMs) { // whole seconds of work and of break so far
  let work = 0, brk = 0;
  st.segs.forEach(g => { if (g.phase === 'break') brk += segMs(g, nowMs); else work += segMs(g, nowMs); });
  return { workSec: Math.floor(work / 1000), breakSec: Math.floor(brk / 1000) };
}
function timerPhase(st, nowMs) { // Pomodoro: the current phase, its running seconds, what's left and the overtime (TMR-12, TMR-14, TMR-15)
  if (!st.pomo) return null;
  const ms = st.segs.filter(g => g.start >= st.pomo.phaseStart).reduce((s, g) => s + segMs(g, nowMs), 0);
  const sec = Math.floor(ms / 1000), lenSec = Math.round(st.pomo.len * 60);
  return { phase: st.pomo.phase, sec, lenSec, left: Math.max(0, lenSec - sec), over: Math.max(0, sec - lenSec), ended: sec >= lenSec };
}
/** MR-13 exchange rate (replaces MR-9): rate = base work / base break. The next phase is its BASE length plus the time over
 *  (or minus the time short) of this phase's offered length, converted by the rate: work time / rate = break time, break time x rate
 *  = work time. 25/5: 30 min of work offers a 6:00 break; 8 min of that 6:00 break offers 35:00 of work. */
function pomoExchange(st, nowMs) {
  const p = timerPhase(st, nowMs);
  if (!p) return null;
  const work = p.phase === 'work', normal = work ? st.pomo.brk : st.pomo.work, rate = st.pomo.work / st.pomo.brk;
  const delta = p.sec - p.lenSec; // seconds over (+) or short (-) of this phase's offered length
  return { p, normal, sec: Math.round(normal * 60 + (work ? delta / rate : delta * rate)) };
}
function overrunOffer(st, nowMs) { // TMR-16: null unless the phase ran over its offered length
  const x = pomoExchange(st, nowMs);
  if (!x || !(x.p.over > 0)) return null;
  return x.sec > x.normal * 60 ? { minutes: x.sec / 60, sec: x.sec, normal: x.normal } : null;
}
function shortenOffer(st, nowMs) { // Skip before the end: the same rule, at least 1 second (a 0-second phase can't run)
  const x = pomoExchange(st, nowMs);
  if (!x || x.p.ended) return null;
  const sec = Math.max(1, x.sec);
  return sec < x.normal * 60 ? { minutes: sec / 60, sec, normal: x.normal } : null;
}
/** 0.1.7 (Isabella, Dec 2): each Pomodoro phase is saved with the session: {type 'work'|'break', at (its start, ISO), sec (time
 *  spent in it, pauses left out), len (its set length in seconds, after any longer/shorter offer)}; over = sec - len when > 0.
 *  A phase with no time at all is left out. A timer started before 0.1.7 has no log, so it saves no phases (none are invented). */
function phaseRecord(st, nowMs) {
  const p = timerPhase(st, nowMs);
  return p && p.sec >= 1 ? { type: p.phase, at: iso(new Date(st.pomo.phaseStart)), sec: p.sec, len: p.lenSec } : null;
}
function timerPhases(st, nowMs) { // the finished phases plus the current one; `stopped` when Stop cut it short of its set length
  if (!st.pomo || !Array.isArray(st.pomo.log)) return null;
  const cur = phaseRecord(st, nowMs), out = st.pomo.log.slice();
  if (cur) { if (cur.sec < cur.len) cur.stopped = true; out.push(cur); }
  return out.length ? out : null;
}
function timerSwitch(st, nowMs, nextLen) { // Skip to Break / Skip Break / Start break / Let's go! (TMR-13..15); also resumes
  if (!st.pomo) return st;
  const s = clone(st), done = phaseRecord(st, nowMs);
  if (done && Array.isArray(s.pomo.log)) s.pomo.log.push(done);
  if (!s.paused) s.segs[s.segs.length - 1].end = nowMs;
  const next = s.pomo.phase === 'work' ? 'break' : 'work';
  s.pomo.phase = next; s.pomo.len = Math.max(1 / 60, Math.round((+nextLen || (next === 'work' ? s.pomo.work : s.pomo.brk)) * 60) / 60); s.pomo.phaseStart = nowMs; // len in minutes, to the second
  s.segs.push({ start: nowMs, end: null, phase: next }); s.paused = false;
  return s;
}
function timerRatePoints(st, nowMs) { // points so far from the rate, with fractions (TMR-6, TMR-12)
  return st.rate ? timerTotals(st, nowMs).workSec / 60 * st.rate.amount / st.rate.per : 0;
}
/** Stop: one timer entry on the day the session started (TMR-19, TMR-20). o.done = "Yes, done!" (TMR-8, TMR-9: one completion,
 *  plus the task's fixed points; evergreen never), o.count for a count task (TMR-7). Rate-point fractions carry over (PTS-7). */
/** Timer points 6 (Isabella, Dec 2): a session whose points are a Points number (the task's fixed points, or one she typed)
 *  earns them only "when done", so even an evergreen task gets the "Yes, done!" question then (it used to be skipped, so an
 *  evergreen fixed-points task could never earn its points from a timer). */
function timerEarnsWhenDone(task, st) { return !!task && (st.ptsOverride != null || (!st.rate && !!task.points && task.points.mode === 'fixed' && +task.points.fixed > 0)); }
function timerAsksDone(task, st) { return !!task && (task.type !== 'evergreen' || timerEarnsWhenDone(task, st)); }
function timerFinish(db, st, o, now) {
  o = o || {};
  const nowMs = +now, t = timerTotals(st, nowMs), task = st.taskId && live(db.tasks[st.taskId]) ? db.tasks[st.taskId] : null;
  const count = task && task.log === 'count' ? Math.max(0, Math.floor(+o.count || 0)) : 0;
  const lday = dayFor(new Date(st.startedAt), db.settings.resetHour);
  const done = task && timerAsksDone(task, st) && o.done // 0.1.16 change 4: "Yes, done!" on a Daily/Recurring task counts by the Log rule (a day goal needs the day's total)
    ? (logOnly(task) ? logRuleDone(db, task, lday, task.log === 'time' ? Math.floor(t.workSec / 60) : count) : 1) : 0;
  if (t.workSec < 1 && !done && !count && st.ptsOverride == null) return { ok: false, reason: 'empty', workSec: t.workSec };
  // Timer points 4 (Isabella, Dec 2, replaces PTS-7's carry for timers): what the screen shows is what she gets if she stops
  // then: whole rate points from this session's seconds, rounded down the same way for the screen and the save, no hidden carry
  const ratePts = st.rate ? Math.floor(timerRatePoints(st, nowMs) + 1e-9) : 0;
  // Timer points 3 (Isabella, Dec 2): a fixed-points task timed on Points rate earns the rate only, never rate plus fixed
  const fixed = done && !st.rate && task.points && task.points.mode === 'fixed' ? +task.points.fixed || 0 : 0; // evergreen too (Timer points 6)
  const countPts = count && task.points && task.points.mode === 'rate' ? pointsFor(task, { count }) : 0;
  const e = makeEntry(db, {
    kind: 'timer', day: dayFor(new Date(st.startedAt), db.settings.resetHour), taskId: task ? task.id : null,
    name: task ? task.name : st.name || 'Timer', category: task ? task.category : null, taskType: task ? task.type : null,
    minutes: Math.floor(t.workSec / 60) || null, seconds: t.workSec % 60 || null, count: count || null, unit: count ? task.unit : null,
    // MR-58: a number she typed wins. Timer points 5 (Isabella, Dec 2): a Points number is earned "when done": "Not yet" gives 0
    // (a timer with no task has no done question, so its number counts on Stop); a rate keeps what the time earned
    points: st.ptsOverride != null ? (done || !task ? st.ptsOverride : 0) : ratePts + fixed + countPts, done,
    ptsSet: (st.ptsOverride != null && !!(done || !task)) || null, // W3-A1: only a number she typed is "set by you"
    rate: st.rate ? st.rate.amount + '/' + st.rate.per : null, // TMR-19 (was lost behind the comment above it)
    pomo: st.pomo ? st.pomo.work + '/' + st.pomo.brk : null, workSeconds: st.pomo ? t.workSec : null, breakSeconds: st.pomo ? t.breakSec : null,
    phases: timerPhases(st, nowMs) // 0.1.7
  }, now);
  return { ok: true, entry: e, workSec: t.workSec, breakSec: t.breakSec, points: e.points };
}
// MR-58 (Isabella): a timer's points follow the task's own points rule (the card's and calculator's pointsFor) from the time so far,
// live; a number she types (ptsOverride) wins for that session until she goes back to automatic.
// W3-A1: a session earns a task's fixed points only with "Yes, done!" (TMR-9), so its worth while running leaves them out;
// doneBonus is what "Yes, done!" adds on top (never for an evergreen task, which a timer never completes).
function taskWorth(task, v) { return task && !(task.points && task.points.mode === 'fixed') ? pointsFor(task, v || {}) : 0; }
function doneBonus(task) { return task && task.points && task.points.mode === 'fixed' ? Math.max(0, +task.points.fixed || 0) : 0; } // Timer points 6: evergreen too
function timerAutoPoints(db, st, nowMs) { // Timer points 4: exactly the rate points timerFinish saves (only the timer's own rate earns from time)
  return st.rate ? Math.floor(timerRatePoints(st, nowMs) + 1e-9) : 0;
}
function timerPoints(db, st, nowMs) { return st.ptsOverride != null ? st.ptsOverride : timerAutoPoints(db, st, nowMs); }
function timerSetPoints(st, v) { const s = clone(st); s.ptsOverride = v == null || v === '' ? null : Math.max(0, Math.round(+v) || 0); return s; }
function planTimerSetPoints(st, id, v) { const s = clone(st); if (s.plan && s.plan.items[id]) s.plan.items[id].ptsOverride = v == null || v === '' ? null : Math.max(0, Math.round(+v) || 0); return s; }
function fmtClock(sec) { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60, p = n => String(n).padStart(2, '0'); return (h ? h + ':' + p(m) : m) + ':' + p(s); }
function fmtLong(sec) { // TMR-10: "1 hour 25 minutes", never "85 minutes"
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), x = sec % 60, pl = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
  return [h ? pl(h, 'hour') : '', m ? pl(m, 'minute') : '', x || (!h && !m) ? pl(x, 'second') : ''].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------- timers (slice 3, step 3.4): the plan timer (PTMR-1..11)
// The same timer state, plus st.plan: the queue of not-done tasks in plan order, the current task, and per-task numbers.
// A task's own clock is the work time since it became current (pauses and breaks never count). Saved as one session entry
// plus one task entry per task worked on, the shape the import already uses (PTMR-10), on the day the session started.
function planTimerStart(db, listId, day, f, nowMs) { // PTMR-2: the not-done rows, in the plan's order
  const v = listId === 'today' ? todayView(db, day) : planView(db, listId, day, dayFor(new Date(nowMs), db.settings.resetHour));
  if (!v) return null;
  const queue = v.rows.filter(r => !r.done && live(db.tasks[r.taskId])).map(r => r.taskId);
  if (!queue.length) return null;
  const name = listId === 'today' ? "What's on today" : db.plans[listId].name;
  const st = timerStart(Object.assign({}, f, { taskId: null, name: 'Plan: ' + name, rate: null }), nowMs);
  st.plan = { listId, name, queue, cur: queue[0], curFrom: 0, items: {}, order: queue.slice() };
  queue.forEach(id => { st.plan.items[id] = { sec: 0, count: 0, done: 0 }; });
  return st;
}
function planCurSec(st, nowMs) { return Math.max(0, timerTotals(st, nowMs).workSec - st.plan.curFrom); } // PTMR-3: the current task's clock
function planItem(st, id, nowMs) { // one task's numbers so far, the current one included
  const it = st.plan.items[id] || { sec: 0, count: 0, done: 0 };
  return Object.assign({}, it, { sec: it.sec + (st.plan.cur === id ? planCurSec(st, nowMs) : 0) });
}
function planItemRaw(task, it) { // rate points with their fraction: from the seconds worked, or the count (review SF1)
  const p = task && task.points || {};
  if (p.mode !== 'rate' || !(p.per > 0)) return 0;
  return (task.log === 'time' ? it.sec / 60 : task.log === 'count' ? it.count : 0) * p.amount / p.per;
}
function planItemPoints(task, it) { // shown while running: whole rate points so far, plus fixed points once done
  if (!task) return 0;
  if (it && it.ptsOverride != null) return it.ptsOverride; // MR-58
  const p = task.points || {};
  if (p.mode === 'fixed') return it.done ? +p.fixed || 0 : 0;
  return Math.floor(planItemRaw(task, it) + 1e-9);
}
function planBank(st, nowMs) { // the current task's time goes onto its own row
  const s = clone(st), w = timerTotals(st, nowMs).workSec;
  if (s.plan.cur) {
    const it = s.plan.items[s.plan.cur], add = Math.max(0, w - s.plan.curFrom);
    if (add > 0 && it.firstMs == null) it.firstMs = nowMs - add * 1000; // Q4: when this task first got work; never overwritten
    it.sec += add;
  }
  s.plan.curFrom = w;
  return s;
}
function planTimerDone(st, nowMs, count, again) { // PTMR-4/5: Done ticks the current task and moves on; PTMR-8 the last one ends the queue
  const s = planBank(st, nowMs), id = s.plan.cur; // MR-20: `again` (a plan goal of 3 times, 1 done) counts it and keeps it the current task (MR-24)
  if (!id) return s;
  s.plan.items[id].done += 1; s.plan.items[id].count += Math.max(0, Math.floor(+count || 0));
  if (!again) s.plan.queue = s.plan.queue.filter(x => x !== id); // MR-24: a goal not met yet (1/3) stays the current task, ready to go again
  s.plan.cur = s.plan.queue[0] || null;
  return s;
}
function planTimerSkip(st, nowMs) { // PTMR-4/7: only with more than one task left; the skipped task goes to the back
  if (st.plan.queue.length < 2) return st;
  const s = planBank(st, nowMs);
  s.plan.queue = s.plan.queue.slice(1).concat(s.plan.queue[0]);
  s.plan.cur = s.plan.queue[0];
  return s;
}
function planTimerUp(st, taskId, nowMs) { // PTMR-6: ↑ moves a task up the on-deck list; to the top makes it the current task
  const i = st.plan.queue.indexOf(taskId);
  if (i <= 0) return st;
  const s = planBank(st, nowMs), q = s.plan.queue;
  q.splice(i, 1); q.splice(i - 1, 0, taskId);
  s.plan.cur = q[0];
  return s;
}
function planTimerMove(st, taskId, to) { // MR-17: drag an On deck task to position `to` (1 = next); the current task keeps timing
  const q = st.plan.queue, i = q.indexOf(taskId);
  if (i <= 0) return st;
  const s = clone(st), sq = s.plan.queue, j = Math.max(1, Math.min(sq.length - 1, Math.floor(+to) || 1));
  sq.splice(i, 1); sq.splice(j, 0, taskId);
  return s;
}
/** Stop (or the last Done): one session entry and one task entry per task worked on (PTMR-9, PTMR-10). */
function planTimerFinish(db, st, now) {
  const nowMs = +now, s = planBank(st, nowMs), t = timerTotals(s, nowMs), day = dayFor(new Date(s.startedAt), db.settings.resetHour);
  const rows = s.plan.order.map(id => ({ id, task: live(db.tasks[id]) ? db.tasks[id] : null, it: s.plan.items[id] })) // MN-12: a deleted task keeps nobody else's numbers
    .filter(x => x.task && (x.it.sec >= 1 || x.it.done || x.it.count));
  if (t.workSec < 1 && !rows.some(x => x.it.done || x.it.count)) return { ok: false, reason: 'empty', workSec: t.workSec };
  const sess = makeEntry(db, { kind: 'session', day, name: s.name, minutes: Math.floor(t.workSec / 60) || null, seconds: t.workSec % 60 || null,
    pomo: s.pomo ? s.pomo.work + '/' + s.pomo.brk : null, workSeconds: t.workSec, breakSeconds: s.pomo ? t.breakSec : null, points: 0, phases: timerPhases(s, nowMs) }, now);
  const out = rows.map(x => {
    // Timer points 4 (Isabella, Dec 2): each task saves exactly the "+N pts" its line showed (planItemPoints), no carried fractions
    if (x.it.done && (logOnly(x.task) || oneGoal(x.task, day))) { // 0.1.16 change 4: a row she tapped "Log" on is done by the Log rule (Stop alone saves the time, MR-15)
      const amt = x.task.log === 'time' ? Math.floor(x.it.sec / 60) : (x.it.count || 0); // 0.1.17 change 1: a One-time goal row finishes only at the goal
      x.it = Object.assign({}, x.it, { done: logOnly(x.task) ? logRuleDone(db, x.task, day, amt) : finishNeeds(db, x.task, day, amt) ? 0 : 1 });
    }
    const pts = planItemPoints(x.task, x.it);
    makeEntry(db, { kind: 'task', day, sessionId: sess.id, taskId: x.id, name: x.task.name, category: x.task.category, taskType: x.task.type,
      minutes: Math.floor(x.it.sec / 60) || null, seconds: x.it.sec % 60 || null, count: x.it.count || null, unit: x.it.count ? x.task.unit : null, points: pts, done: x.it.done, workedAt: x.it.firstMs != null ? iso(new Date(x.it.firstMs)) : null }, now);
    return { taskId: x.id, name: x.task.name, sec: x.it.sec, count: x.it.count, done: x.it.done, points: pts };
  });
  return { ok: true, session: sess, rows: out, workSec: t.workSec, breakSec: t.breakSec, done: out.filter(x => x.done).length, points: out.reduce((a, x) => a + x.points, 0) };
}

// ---------------------------------------------------------------- import of an old-app backup
const PERIOD_MAP = { hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', annually: 'year', yearly: 'year', total: 'total' };
function isOldMarker(h) {
  return !h._tracking && !h.planTasks && h.points === 0 && typeof h.task === 'string' && h.task.indexOf(CK) >= 0 &&
    !(h.minutes > 0) && !(h.count > 0) && !Object.prototype.hasOwnProperty.call(h, 'taskType');
}
function isTimerLabel(s) { return /^(\u23f1|\ud83c\udf45)/.test(String(s || '')); }
function convertOld(old, opts) {
  opts = opts || {};
  const now = opts.now || new Date();
  const db = newDb(opts.deviceId);
  const tasksIn = Array.isArray(old.tasks) ? old.tasks : [];
  const hist = Array.isArray(old.pointsHistory) ? old.pointsHistory : [];
  const legacy = { spent: [], rewards: old.rewards || [], groceries: old.groceries || [], recipes: old.recipes || [], planSectionRewards: old.planSectionRewards || {}, dailyGoalLog: old.dailyGoalLog || {}, metricsTask: null,
    pending: { metrics: old.metrics || [], techniques: old.techniques || [], savedPlans: old.savedPlans || [], achievements: old._unlockedAchievements || null, fractional: old.fractional || 0, theme: old.settings && old.settings.theme || '' } };
  const atOf = s => { const d = fromFakeZ(s); return d && !isNaN(d) ? d : null; };
  const dayOf = s => String(s || '').slice(0, 10);
  // first-seen day per task, for missing createdAt (APP-11)
  const first = {};
  const note = (id, d) => { if (id && d && (!first[id] || d < first[id])) first[id] = d; };
  hist.forEach(h => { note(h.taskId, dayOf(h.date)); (h.planTasks || []).forEach(p => note(p.taskId, dayOf(h.date))); });
  // tasks
  const seen = {}, taskById = {};
  let i = 0;
  tasksIn.forEach(o => {
    if (!o || !o.id || seen[o.id]) return; seen[o.id] = 1;
    if (o._metricsTask) { legacy.metricsTask = o; return; }
    const log = o.timeBased ? 'time' : o.countBased ? 'count' : 'done';
    let points = { mode: 'none', fixed: 0, amount: 0, per: 0 };
    if (log !== 'done' && o.ptsAmount > 0 && (log === 'time' ? o.ptsPerMinutes : o.ptsPerCount) > 0) points = { mode: 'rate', fixed: 0, amount: +o.ptsAmount, per: +(log === 'time' ? o.ptsPerMinutes : o.ptsPerCount) };
    else if (o.points > 0) points = { mode: 'fixed', fixed: +o.points, amount: 0, per: 0 };
    const goal = o.goal && o.goal.target > 0 && PERIOD_MAP[o.goal.period] ? { target: +o.goal.target, period: PERIOD_MAP[o.goal.period], from: '' } : null;
    const c = atOf(o.createdAt);
    const created = c ? iso(c) : (first[o.id] ? iso(fromFakeZ(first[o.id])) : iso(now));
    const type = TYPES.indexOf(o.type) >= 0 ? o.type : 'one-time';
    const t = normTask({
      id: o.id, name: String(o.name || 'Untitled'), category: CATS.indexOf(o.category) >= 0 ? o.category : 'work', type,
      cadenceDays: type === 'recurring' ? Math.max(1, +o.cadenceDays || 1) : 0, group: o.group ? ensureGroup(db, o.group, now) : '',
      log, unit: log === 'count' ? (o.countUnit || 'units') : '', points, goals: goal ? [goal] : [], goalBank: +o.goalStreakBank || 0,
      pinned: !!o.pinned, archived: !!o.archived, order: (++i) * 1000, pinOrder: i * 1000, dueEarlyDay: o.dueEarly ? dayOf(o.dueEarly) : '',
      reminder: o.reminder ? clone(o.reminder) : null, createdAt: created
    });
    touch(db, 'tasks', t, now); db.tasks[t.id].createdAt = created; taskById[t.id] = t;
    (o.goalSkips || []).forEach(d => setMark(db, t.id, dayOf(d), 'skip', true, now));
    (o.hiddenToday || []).forEach(d => setMark(db, t.id, dayOf(d), 'hide', true, now));
  });
  const snap = id => { const t = taskById[id]; return t ? { category: t.category, taskType: t.type } : {}; };
  const sessions = [], markers = [], tracking = [];
  hist.forEach(h => {
    if (!h || typeof h !== 'object') return;
    if (h.type === 'spent') { legacy.spent.push(h); return; }
    const at = atOf(h.date) || now, day = dayOf(h.date);
    const base = { at: iso(at), tz: -at.getTimezoneOffset(), day, source: 'import' };
    if (h.originalDate) base.originalDay = dayOf(h.originalDate);
    if (h.planTasks) { sessions.push({ h, base, t: at.getTime() }); return; }
    if (h._tracking) { tracking.push({ h, base, t: at.getTime() }); return; }
    if (isOldMarker(h)) { markers.push({ h, base, t: at.getTime() }); return; }
    if (h.taskId) {
      push(db, Object.assign({}, base, snap(h.taskId), {
        kind: h.taskType ? 'task' : 'timer', taskId: h.taskId, name: stripCk(h.task), category: h.category || snap(h.taskId).category, taskType: h.taskType || snap(h.taskId).taskType,
        minutes: h.minutes, seconds: h.seconds, count: h.count, unit: h.countUnit, points: +h.points || 0, done: String(h.task || '').indexOf(CK) >= 0 ? 1 : 0, rate: h.rate, pomo: h.pomo
      }), now);
      return;
    }
    if (h.category || isTimerLabel(h.task)) {
      push(db, Object.assign({}, base, { kind: isTimerLabel(h.task) ? 'timer' : 'quick', name: String(h.task || ''), category: h.category, minutes: h.minutes, seconds: h.seconds, count: h.count, unit: h.countUnit, points: +h.points || 0, done: isTimerLabel(h.task) ? 0 : 1, rate: h.rate, pomo: h.pomo }), now);
      return;
    }
    push(db, Object.assign({}, base, { kind: 'bonus', name: String(h.task || 'Bonus'), points: +h.points || 0 }), now);
  });
  // plan sessions: one session record, one entry per task inside it; markers and tracking rows are folded in
  const capacity = [];
  sessions.forEach(({ h, base, t }) => {
    const sid = rid('s');
    let itemPts = 0;
    (h.planTasks || []).forEach(p => {
      const done = p.flatDone > 0 ? +p.flatDone : p.completed ? 1 : 0;
      if (!done && !(p.minutes > 0) && !(p.count > 0) && !(p.points > 0)) return;
      itemPts += +p.points || 0;
      push(db, Object.assign({}, base, snap(p.taskId), { kind: 'task', sessionId: sid, taskId: p.taskId, name: p.name, minutes: p.minutes, seconds: p.seconds, count: p.count, unit: p.countUnit || null, points: +p.points || 0, done }), now);
      capacity.push({ taskId: p.taskId, t, left: done, work: (p.minutes > 0 || p.count > 0) });
    });
    push(db, Object.assign({}, base, { kind: 'session', id: sid, name: String(h.task || 'Plan'), minutes: h.minutes, seconds: h.seconds, pomo: h.pomo, workSeconds: h.workSeconds, breakSeconds: h.breakSeconds, points: (+h.points || 0) - itemPts }), now);
  });
  const WINDOW = 10 * 60 * 1000;
  markers.forEach(({ h, base, t }) => {
    const c = capacity.find(x => x.taskId === h.taskId && x.left > 0 && Math.abs(x.t - t) <= WINDOW);
    if (c) { c.left--; return; }
    push(db, Object.assign({}, base, snap(h.taskId), { kind: 'task', taskId: h.taskId, name: stripCk(h.task), points: 0, done: 1, source: 'import-marker' }), now);
  });
  // saved plans (old "📋 Saved Plans": {name, items: [taskId], rewards}) become one-off plans in the same order (PLAN-SLICE-2 step 2.8).
  // Rows count from the import day, so old ticks don't show as done. Unknown or repeated task ids are skipped; rewards wait for the rewards slice.
  const importDay = dayFor(now, db.settings.resetHour);
  (Array.isArray(old.savedPlans) ? old.savedPlans : []).forEach(sp => {
    if (!sp || typeof sp !== 'object') return;
    const p = addPlan(db, { name: String(sp.name || '').trim() || 'Saved plan', kind: 'oneoff' }, importDay, now);
    (Array.isArray(sp.items) ? sp.items : []).forEach(id => { if (taskById[id]) addToPlan(db, p.id, id, importDay, now); });
  });
  // _tracking rows only ever duplicate a plan row's per-task numbers, so all of them are dropped.
  legacy.droppedTrackingRows = tracking.length;
  db.legacy = legacy;
  db.meta.importedAt = iso(now);
  db.meta.dirty = {}; // a new dataset epoch: sync will upload it whole, so no per-record change list is needed
  db.meta.lastDay = '';
  return db;
}
function stripCk(s) { return String(s || '').replace(/\s*\u2705\s*$/, ''); }
function push(db, f, now) {
  const e = { id: f.id || rid('e'), deletedAt: null };
  Object.keys(f).forEach(k => { if (k !== 'id' && f[k] != null && f[k] !== '') e[k] = f[k]; });
  if (e.points == null) e.points = 0;
  if (e.done == null && e.kind !== 'session') e.done = 0;
  touch(db, 'entries', e, now);
}
function topLevelEntries(db) { return Object.values(db.entries).filter(e => live(e) && !e.sessionId); }
function previewImport(text, opts) {
  let old;
  try { old = JSON.parse(text); } catch (e) { return { ok: false, error: "❌ This file can't be read" }; }
  if (old && old.app === 'done-beta' && Array.isArray(old.rows)) return previewBackupFile(old, opts); // K2: a full backup from Beta itself
  if (!old || typeof old !== 'object' || !Array.isArray(old.tasks) || !Array.isArray(old.pointsHistory)) return { ok: false, error: "❌ This file can't be read" };
  let db;
  try { db = convertOld(old, opts); } catch (e) { return { ok: false, error: "❌ This file can't be read" }; }
  const rows = topLevelEntries(db);
  let firstDay = '', lastDay = '', lastAt = '';
  rows.forEach(e => { if (!firstDay || e.day < firstDay) firstDay = e.day; if (e.day > lastDay) lastDay = e.day; if (e.at > lastAt) lastAt = e.at; });
  return { ok: true, db, preview: { tasks: Object.values(db.tasks).filter(live).length, entries: rows.length, metrics: db.legacy.pending.metrics.length, plans: Object.values(db.plans).filter(live).length, firstDay, lastDay, lastUsed: lastAt } };
}

// ---------------------------------------------------------------- export (sync-prep K2, E1, E2; EXP-1..4, Q5-Q9)
/** Q5: a full backup she can import again. Only the records: no device settings (the theme) and nothing secret. */
function backupFile(db) { // R4: push subscriptions never leave the device in a file
  const rows = allRows(db).map(r => (r.key !== 'head:db' ? r : { key: r.key, value: Object.assign({}, r.value, { shared: Object.assign({}, r.value.shared, { pushSubs: {} }) }) }));
  return { app: 'done-beta', version: VERSION, exportedAt: iso(new Date()), rows };
}
function previewBackupFile(f, opts) {
  let db;
  try { db = fromRows(f.rows, opts && opts.deviceId); } catch (e) { return { ok: false, error: "❌ This file can't be read" }; }
  db.epoch = rid('ep'); db._unsaved = {}; db.meta.dirty = {}; // a new dataset, like an import (sync uploads it whole)
  const rows = topLevelEntries(db); let firstDay = '', lastDay = '', lastAt = '';
  rows.forEach(e => { if (!firstDay || e.day < firstDay) firstDay = e.day; if (e.day > lastDay) lastDay = e.day; if (e.at > lastAt) lastAt = e.at; });
  return { ok: true, db, kind: 'beta', preview: { tasks: Object.values(db.tasks).filter(live).length, entries: rows.length, metrics: Object.values(db.metrics).filter(live).length, plans: Object.values(db.plans).filter(live).length, firstDay, lastDay, lastUsed: lastAt } };
}
const EXPORT_COLS = ['Date', 'Time', 'Task', 'Category', 'Type', 'Minutes', 'Seconds', 'Count', 'Unit', 'Points', 'Done', 'Note'];
function exportEntries(db, from, to) { // everything logged in the range, a plan session through its task lines; earliest first
  return Object.values(db.entries).filter(e => live(e) && e.day >= from && e.day <= to && e.kind !== 'session' && e.kind !== 'spent')
    .sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)));
}
function anonymiser() { const seen = {}; let n = 0; return key => seen[key] || (seen[key] = 'Task ' + (++n)); } // the same task always the same number
function exportRows(db, from, to, opts) { // E1, Q6, Q9: names and categories are in unless she hides them for sharing
  const o = opts || {}, anon = anonymiser();
  return exportEntries(db, from, to).map(e => {
    const sec = entrySeconds(e), d = new Date(Date.parse(e.at) + (e.tz || 0) * 60000), t = db.tasks[e.taskId];
    return { Date: e.day, Time: pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()), Task: o.hideNames ? anon(e.taskId || 'q:' + e.name) : e.name || (t && t.name) || '',
      Category: o.hideCategories || !e.category ? '' : CAT_LABEL[e.category] || e.category, Type: e.kind === 'quick' ? 'Quick Log' : e.kind === 'timer' ? 'Timer' : e.kind === 'bonus' ? 'Bonus' : TYPE_LABEL[e.taskType] || '',
      Minutes: sec ? Math.floor(sec / 60) : '', Seconds: sec % 60 || '', Count: e.count || '', Unit: e.count ? e.unit || '' : '', Points: e.points || 0, Done: doneOf(e) || '', Note: o.hideNames ? '' : e.note || '' }; // a note can name the task, so it goes with the names
  });
}
function toCsv(rows) { // UTF-8 with BOM, CRLF, every cell quoted; a cell that a spreadsheet would run as a formula starts with ' (OWASP)
  const cols = rows.length ? Object.keys(rows[0]) : EXPORT_COLS;
  const cell = v => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  return '\uFEFF' + [cols.map(cell).join(',')].concat(rows.map(r => cols.map(c => cell(r[c])).join(','))).join('\r\n') + '\r\n';
}
const REPORT_PARTS = ['totals', 'streaks', 'top', 'cats', 'calendar', 'notes'];
function reportModel(db, from, to, opts) { // E2: what the printable report shows; the numbers are History's own (HIST-*)
  const o = opts || {}, inc = k => (o.include ? o.include.indexOf(k) >= 0 : k !== 'notes'), anon = anonymiser(), m = { from, to };
  let points = 0, done = 0, seconds = 0, days = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) { const s = historyDay(db, d, 'all').summary; points += s.points; done += s.done; seconds += s.seconds; if (s.points || s.done || s.seconds) days++; }
  if (inc('totals')) m.totals = { points, done, seconds, days };
  if (inc('streaks')) { const k = completeStreak(db, to); m.streaks = { current: k.current, longest: k.longest }; }
  const es = exportEntries(db, from, to);
  if (inc('top')) {
    const by = {}; es.forEach(e => { const k = e.taskId || 'q:' + e.name, x = by[k] = by[k] || { key: k, name: e.name || '', points: 0, done: 0, seconds: 0 }; x.points += e.points || 0; x.done += doneOf(e); x.seconds += entrySeconds(e); });
    m.top = Object.values(by).sort((a, b) => b.points - a.points || b.done - a.done || b.seconds - a.seconds).slice(0, 10).map(x => ({ name: o.hideNames ? anon(x.key) : x.name, points: x.points, done: x.done, seconds: x.seconds }));
  }
  if (inc('cats') && !o.hideCategories) {
    const t = {}; CATS.forEach(c => { t[c] = 0; }); es.forEach(e => { if (t[e.category] != null) t[e.category] += e.points || 0; });
    const pc = pcts100(CATS.map(c => t[c])); m.cats = CATS.map((c, i) => ({ cat: c, label: CAT_LABEL[c], points: t[c], pct: pc[i] })); // W4-A2
  }
  if (inc('calendar')) {
    m.months = []; const f = parseDay(from), l = parseDay(to);
    for (let y = f.y, mo = f.m; y < l.y || (y === l.y && mo <= l.m); mo === 12 ? (y++, mo = 1) : mo++) m.months.push({ y, m: mo, lead: monthLead(db, y, mo), days: historyMonth(db, y, mo, 'all').map(x => ({ day: x.day, points: x.points, complete: x.complete, level: x.level, out: x.day < from || x.day > to })) });
  }
  if (inc('notes') && !o.hideNames) m.notes = es.filter(e => e.note).map(e => ({ day: e.day, name: e.name || '', note: e.note }));
  return m;
}

// ---------------------------------------------------------------- 0.1.8 habit tracker report (Isabella): one plan, a box per task per day
const HABIT_STATES = ['done', 'part', 'skip', 'off', 'empty'];
function todayMembers(db, day) { // the tasks on What's on today that day: its snapshot when the day has one (PLAN-35), else the list
  const snap = db.snaps['daysnap:' + day];
  return snap && live(snap) ? snap.members.slice() : todayList(db, day).main.slice();
}
/** One box: 'done' (done that day; a goal task = the day's goal met, dayDone, the rule History and the plans use), 'part'
 *  (something logged towards it that day, under target), 'skip' (skipped, Not today, or an Away day), 'off' (not scheduled:
 *  before the task existed, a recurring task between due days, a plan not running that day, not on What's on today that day,
 *  a one-time task already finished), else 'empty' (due, not done). */
function habitBox(db, listId, t, day) {
  if (!t || !live(t)) return 'off';
  const created = createdDayOf(db, t);
  if (created && day < created) return 'off';
  if (dayDone(db, t, day)) return 'done';
  if (hasMark(db, t.id, day, 'skip') || hasMark(db, t.id, day, 'hide') || awayOn(db, day)) return 'skip';
  if (listId === 'today') { if (todayMembers(db, day).indexOf(t.id) < 0) return 'off'; }
  else {
    const p = db.plans[listId];
    if (!p || !planActiveOn(p, day) || (p.createdDay && p.createdDay > day)) return 'off';
    if (t.type === 'recurring' && !dueAtStart(db, t, day, true, true)) return 'off';
    if (t.type === 'one-time' && oneTimeFinished(t, contributions(db, t.id, addDays(day, -1)))) return 'off';
  }
  return contributions(db, t.id, day, day).some(c => (c.minutes || 0) + (c.seconds || 0) + (c.count || 0) > 0) ? 'part' : 'empty';
}
/** The tracker for one list and a range: rows are the plan's tasks (for What's on today every task on it on any day in the
 *  range), columns the days, split into one page per calendar month. */
function habitTracker(db, listId, from, to) {
  const isToday = listId === 'today', plan = isToday ? null : db.plans[listId];
  if (!isToday && !live(plan)) return null;
  let ids = [];
  if (isToday) { for (let d = from; d <= to; d = addDays(d, 1)) todayMembers(db, d).forEach(id => { if (ids.indexOf(id) < 0) ids.push(id); }); }
  else ids = planRowsOf(db, listId).map(r => r.taskId);
  const tasks = ids.map(id => db.tasks[id]).filter(t => t && live(t) && !t.archived);
  const months = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const key = d.slice(0, 7); let m = months[months.length - 1];
    if (!m || m.key !== key) months.push(m = { key, y: +d.slice(0, 4), m: +d.slice(5, 7), days: [] });
    m.days.push(d);
  }
  months.forEach(m => { m.rows = tasks.map(t => ({ taskId: t.id, name: t.name, category: t.category, boxes: m.days.map(d => habitBox(db, listId, t, d)) })); });
  return { name: isToday ? "What's on today" : plan.name, from, to, months };
}

// ---------------------------------------------------------------- 0.1.16 change 1: "Delete all data and start over" (this device only)
// Removes every one of this app's own entries on this device: localStorage keys starting "dbeta." (the data fallback, device
// settings, the sync key, sync state and the tab-to-tab note) and IndexedDB databases starting "dbeta-" (the data and the sync
// queue in its dirty list). Other apps on the same address keep theirs (the prefix is this app's alone).
// KEPT (Isabella, 0.1.16 follow-up): the daily on-device backups (dbeta-backups). They never sync, nothing restores them except
// her tap on Restore, and an empty app makes no new daily backup (backupDue), so the old ones aren't rotated out by empty copies.
// The app files and service worker caches ("dbeta-cache-*" is Cache Storage, not IndexedDB) stay, so it still opens offline.
// It makes no network request: env.stopSync() must cut sync off first. A database another tab holds open is deleted once that
// tab lets go (the browser queues it ahead of any new open); the wait here is capped so the reload is never held up.
const WIPE_LS = 'dbeta.', WIPE_IDB = 'dbeta-', WIPE_KEEP = [STORAGE.idbBackups];
async function wipeLocal(env) { // env: { ls, idb, stopSync?, closeDbs?, afterLs?, waitMs? }
  if (env.stopSync) env.stopSync();
  if (env.closeDbs) env.closeDbs();
  const lsKeys = () => { const k = []; for (let i = 0; i < env.ls.length; i++) { const n = env.ls.key(i); if (n && n.indexOf(WIPE_LS) === 0) k.push(n); } return k; };
  const removed = lsKeys(); removed.forEach(n => env.ls.removeItem(n));
  if (env.afterLs) env.afterLs(); // the sync key is gone now, so a tab told to stop here can't sync again after its reload
  let names = [STORAGE.idbName];
  if (env.idb && env.idb.databases) { try { (await env.idb.databases()).forEach(d => { if (d && d.name && d.name.indexOf(WIPE_IDB) === 0 && WIPE_KEEP.indexOf(d.name) < 0 && names.indexOf(d.name) < 0) names.push(d.name); }); } catch (e) { /* the known name is enough */ } }
  const blocked = [];
  if (env.idb) await Promise.all(names.map(n => new Promise(res => {
    let r; try { r = env.idb.deleteDatabase(n); } catch (e) { return res(); }
    const t = setTimeout(() => { blocked.push(n); res(); }, env.waitMs || 3000);
    r.onsuccess = r.onerror = () => { clearTimeout(t); res(); };
  })));
  lsKeys().forEach(n => env.ls.removeItem(n)); // anything another tab wrote back while the databases went
  return { ls: removed, idb: names, blocked };
}

const api = {
  VERSION, APP_NAME, STORAGE, wipeLocal, logOnly, logRuleDone, finishNeeds, oneGoal, COLLS, CATS, CAT_LABEL, TYPES, TYPE_LABEL, DELETED_KEEP_DAYS, TOMBSTONE_RULE,
  esc, rid, iso, clone, looksLikeKey, redact, sortedJson, mergeRec, mergePlan, mergeRecords, dataCounts, syncCheck, sharedOf, setShared, mergeShared, validTz, tzDay, tzMoment, normTime, remindersDue, reminderLog, reminderDiagnostics, reminderMove, reminderOffPast, hashId, shardPath, shardFiles, fromShards, adoptRemote, startEpoch,
  dayKey, parseDay, addDays, daysBetween, weekday, weekStart, calStart, monthLead, weekLetters, periodStart, periodEnd, daysInMonth, dayFor, nextResetMoment, fromFakeZ, restoreViewDay,
  fmtDay, fmtMonthDay, pickerLabel, relDay, fmtMinutes, fmtSecs, pcts100, MONTH_LONG,
  newDb, live, touch, update, transact, undo, softDelete, restore, recentlyDeleted, purgeOld,
  takeUnsaved, putBackUnsaved, allRows, fromRows, serialize, deserialize, headerRow,
  groupKey, ensureGroup, groupInfo, groupsList,
  normTask, currentGoal, goalFor, withGoal, addTask, editTask, orderBetween, reorder, setGroup, sortedBy,
  pointsFor, hasPoints, makeEntry, contributions, valueOf, lifetimePoints, tasksDoneOn, index,
  hasMark, doneOnDay, taskState, dueAtStart, stats, fmtValue, goalText, goalProgress, streak, lastInfo, lastLabel, pickLine, rowGoalMet, groupSortKey, moveGroup, tasksTabOrder, migrateOneTimeOrder, placeTask, placeGroup, renumber, remFreq, remDefaultFreq, parseTaskList, addTasksFromList, sleepOn, sleepTask, wakeTask, sleepCap, oneTimeAsleep, recentValues, investedMinutes,
  logTask, quickLog, setMark, dayChange, cleanNote, setEntryNote, editEntry, EDIT_REASONS, recentEntries,
  FACES, FACE_WORDS, metricsList, convertMetrics, addMetric, renameMetric, moveMetric, archiveMetric, unarchiveMetric, deleteMetric, metricsOn, ratingOf, setRating, clearRating, dayRatings,
  metricStats, faceOf, trend, metricMonth, pairsFor, pearson, strengthOf, linkSentence, strongestLinks,
  insRule, insightsAverage, byWeekday, byCategory, localHour, isBackdated, byTimeBlock, BLOCKS, convertTechs, techsList, addTechUse, addTech, deleteTech, deleteTechUse,
  backupFile, EXPORT_COLS, exportRows, toCsv, REPORT_PARTS, reportModel, HABIT_STATES, habitBox, habitTracker,
  THEMES, CAT_COLORS_BY_THEME, THEME_LABELS, seasonalTheme, resolveTheme, themeVars,
  awayOn, awaySched, toggleAwayDay, activeAway, nextAway, startAway, changeAway, endAway, cancelAway, awayCounts, welcomeDue, markWelcomed, taskStreak,
  DAILY_ACH, dailyAchievements, dailyCounts, BADGES, badgeStatus, newBadges, HS_LABELS, highScores, beatenRecord, levelOf, levelUp, seedBadges, seedDec2Badges, quietSeen, timerEarnsWhenDone, timerAsksDone, autoTodayOf, autoTodayDefault, BADGES_DEC2, needsSeed, afterChange, softDelete,
  entrySeconds, fmtDuration, childrenOf, historyDay, historyMonth, historySearch, completeStreak, deleteEntry, restoreEntry,
  recurInfo, stepCycleStart, stepsState, toggleStep, addStep, renameStep, removeStep, moveStep,
  BACKUPS_KEPT, backupOf, backupBefore, backupDue, pruneBackups, backupToDropForSpace, restoreBackup,
  applyChip, matchTask, buildTasksView,
  gestureStart, gestureMove, gestureHold, gestureEnd, HOLD_MS,
  isOldMarker, convertOld, previewImport, topLevelEntries,
  plansList, planActiveOn, planWeekly, nextActiveDay, addPlan, renamePlan, setPlanRepeat, deletePlan, planRowsOf, addToPlan, removeFromPlan, setPlanGoal, movePlanRow, movePlan, listsOrder, tomorrowView, resetDayList,
  todayList, todayAdd, todayRemove, todayHide, setTodayGoal, lastCompletionIn, todayMove, alsoMove, moveToPlan, copyToPlan, inList, recentlyCleared, putBack, todayView,
  timerStart, taskWorth, doneBonus, timerAutoPoints, timerPoints, timerSetPoints, planTimerSetPoints, timerPause, timerResume, timerTotals, timerPhase, timerPhases, overrunOffer, shortenOffer, timerSwitch, planTimerMove, timerRatePoints, timerFinish, fmtClock, fmtLong,
  setLive, liveFromTimer, planTimerStart, planCurSec, planItem, planItemPoints, planTimerDone, planTimerSkip, planTimerUp, planTimerFinish, planView, planWindowStart, isCompleteDay, completeDayState, listMust, setListMust, clearPlan, dayDone
};
root.DoneCore = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
