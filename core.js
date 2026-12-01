/* Done! Beta - core rules and data model. No DOM in this file.
 * Loaded by index.html as a classic script (global DoneCore) and by the tests in Node.
 * See TECH-DESIGN.md for the why behind every rule here. */
(function (root) {
'use strict';

const VERSION = '0.1.3'; // +1 patch for each GitHub upload copy only (Isabella, Dec 1)
const APP_NAME = 'Done! Beta';
// Every storage name Beta uses. All carry the Beta-only prefix; none starts with the old app's prefix.
const STORAGE = {
  idbName: 'dbeta-db',          // IndexedDB database
  idbStore: 'dbeta-records',        // one object per record, key 'collection:id'
  lsFallback: 'dbeta.db',       // whole-database copy, only when IndexedDB is unavailable
  lsDevice: 'dbeta.device',     // this device's own settings (never synced)
  idbBackups: 'dbeta-backups',  // separate IndexedDB database for the daily on-device backups (BAK-*)
  idbBackupMeta: 'dbeta-bak-meta', // its small list rows (day, counts)
  idbBackupData: 'dbeta-bak-data', // its full copies, read only when restoring
  cachePrefix: 'dbeta-cache-'   // reserved for the offline-cache slice
};
const CATS = ['growth', 'home', 'work'];
const CAT_LABEL = { growth: 'Growth', home: 'Home', work: 'Work' };
const TYPES = ['one-time', 'recurring', 'daily', 'evergreen'];
const TYPE_LABEL = { 'one-time': 'One-time', recurring: 'Recurring', daily: 'Daily', evergreen: 'Evergreen' };
const COLLS = ['tasks', 'entries', 'groups', 'marks', 'snaps', 'plans', 'planRows', 'dayEdits'];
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
function weekStart(k) { return addDays(k, -((weekday(k) + 6) % 7)); } // Monday
function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
function periodStart(period, k) {
  if (period === 'week') return weekStart(k);
  if (period === 'month') return k.slice(0, 8) + '01';
  if (period === 'year') return k.slice(0, 5) + '01-01';
  return k;
}
function periodEnd(period, k) {
  const s = periodStart(period, k), p = parseDay(s);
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

// ---------------------------------------------------------------- database and records
function newDb(deviceId) {
  return {
    schema: 1, epoch: rid('ep'), deviceId: deviceId || rid('dev'),
    tasks: {}, entries: {}, groups: {}, marks: {}, snaps: {}, plans: {}, planRows: {}, dayEdits: {},
    settings: { id: 'settings', resetHour: 4, lastCategory: 'growth', rev: 0 },
    legacy: {},
    meta: { clock: 0, lastDay: '', dirty: {}, importedAt: null },
    _unsaved: {}, _tx: null
  };
}
const live = r => !!r && !r.deletedAt;
function getRec(db, coll, id) { return coll === 'settings' ? db.settings : db[coll][id]; }
/** The only way records are written. Stamps a Lamport-style rev, remembers the before-copy for undo,
 *  and marks the record for saving (persistence) and for sync (meta.dirty). */
function touch(db, coll, rec, now) {
  const key = coll + ':' + rec.id, prev = getRec(db, coll, rec.id), t = iso(now);
  if (db._tx && !(key in db._tx.before)) db._tx.before[key] = prev ? clone(prev) : null;
  db.meta.clock = Math.max(db.meta.clock, prev && prev.rev || 0) + 1;
  rec.rev = db.meta.clock;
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
  const cut = (now || new Date()).getTime() - DELETED_KEEP_DAYS * 86400000, out = { tasks: [], entries: [] };
  ['tasks', 'entries'].forEach(c => Object.values(db[c]).forEach(r => {
    if (r.deletedAt && !r.undone && !r.purged && Date.parse(r.deletedAt) >= cut) out[c].push(r);
  }));
  Object.values(out).forEach(l => l.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1)));
  return out;
}
/** After 7 days a deleted record keeps only its marker, so sync still knows it was deleted. */
function purgeOld(db, now) {
  const cut = (now || new Date()).getTime() - DELETED_KEEP_DAYS * 86400000;
  let n = 0;
  COLLS.forEach(c => Object.values(db[c]).forEach(r => {
    if (r.deletedAt && !r.purged && Date.parse(r.deletedAt) < cut) {
      touch(db, c, { id: r.id, deletedAt: r.deletedAt, purged: true, createdAt: r.createdAt }, now); n++;
    }
  }));
  return n;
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
function headerRow(db) { return { key: 'head:db', value: { schema: db.schema, epoch: db.epoch, deviceId: db.deviceId, legacy: db.legacy, meta: db.meta } }; }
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
    if (coll === 'head') { Object.assign(db, { schema: value.schema, epoch: value.epoch, deviceId: value.deviceId || db.deviceId, legacy: value.legacy || {}, meta: Object.assign(db.meta, value.meta) }); }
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
function groupsList(db, type) {
  const seen = {};
  Object.values(db.tasks).forEach(t => {
    if (!live(t) || t.archived || !t.group || (type && t.type !== type)) return;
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
  if (t.type !== 'one-time') { t.sleepUntil = ''; t.dueDate = ''; }
  t.steps = (t.steps || []).filter(s => s && String(s.text || '').trim()).map(s => ({ id: s.id || rid('st'), text: String(s.text).trim() }));
  if (t.log !== 'count') t.unit = '';
  if (t.log === 'done' && t.points.mode === 'rate') t.points = { mode: 'none', fixed: 0, amount: 0, per: 0 };
  const g = currentGoal(t);
  if (g && t.type === 'one-time' && g.period !== 'total') t.goals = [];
  return t;
}
function currentGoal(t) { return t.goals && t.goals.length ? t.goals[t.goals.length - 1] : null; }
function goalFor(t, day) { // the goal version in force on a day (DET-24)
  let v = null;
  (t.goals || []).forEach(g => { if (!g.from || g.from <= day) v = g; });
  return v;
}
/** A goal change starts a new version from the current period, so old periods keep their old target. */
function withGoal(t, goal, viewDay) {
  const cur = currentGoal(t);
  if (!goal || !(goal.target > 0)) return { goals: [], goalBank: 0 };
  if (cur && cur.target === goal.target && cur.period === goal.period) return { goals: t.goals, goalBank: t.goalBank };
  if (!cur) return { goals: [{ target: goal.target, period: goal.period, from: '' }], goalBank: t.goalBank || 0 };
  const from = periodStart(goal.period, viewDay), goals = t.goals.filter(g => !g.from || g.from < from);
  goals.push({ target: goal.target, period: goal.period, from });
  return { goals, goalBank: t.goalBank || 0 };
}
function maxOrder(db, field) { let m = 0; Object.values(db.tasks).forEach(t => { if (live(t) && t[field] > m) m = t[field]; }); return m; }
function addTask(db, fields, now) {
  const t = normTask(Object.assign({}, fields, { id: rid('t') }, fields.goal !== undefined ? withGoal({ goals: [] }, fields.goal, '') : {}));
  delete t.goal;
  if (currentGoal(t) && t.type === 'one-time' && currentGoal(t).period !== 'total') t.goals = [];
  if (t.group) t.group = ensureGroup(db, t.group, now);
  if (t.group) { // land right after the group's last member so it shows inside the folder
    const mem = Object.values(db.tasks).filter(x => live(x) && x.type === t.type && groupKey(x.group) === groupKey(t.group));
    t.order = mem.length ? orderAfterGroup(db, mem) : maxOrder(db, 'order') + 1000;
  } else t.order = maxOrder(db, 'order') + 1000;
  t.pinOrder = maxOrder(db, 'pinOrder') + 1000;
  touch(db, 'tasks', t, now);
  update(db, 'settings', 'settings', { lastCategory: t.category }, now);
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
  if ('goal' in fields) Object.assign(next, withGoal(cur, fields.goal, viewDay));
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
function renumber(db, field, now) { sortedBy(db, field).forEach((t, i) => update(db, 'tasks', t.id, { [field]: (i + 1) * 1000 }, now)); }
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
  ['taskId', 'sessionId', 'name', 'category', 'taskType', 'minutes', 'seconds', 'count', 'unit', 'points', 'done', 'originalDay', 'source', 'note', 'fin', 'rate', 'pomo', 'workSeconds', 'breakSeconds']
    .forEach(k => { if (f[k] != null && f[k] !== '') e[k] = f[k]; });
  if (e.points == null) e.points = 0;
  if (e.done == null) e.done = 0;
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
    (byTask[e.taskId] = byTask[e.taskId] || []).push({ taskId: e.taskId, day: e.day, at: e.at, minutes: e.minutes || 0, seconds: e.seconds || 0, count: e.count || 0, points: e.points || 0, done: e.done || 0, fin: e.fin || 0, entryId: e.id });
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
  const out = st.plan ? Object.keys(st.plan.items).map(id => { const it = planItem(st, id, nowMs); return one(id, it.sec, it.count, it.done); })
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
    s.sleeping = !!task.sleepUntil && task.sleepUntil > viewDay;
    if (task.dueDate) s.dueDateIn = daysBetween(viewDay, task.dueDate); // DUE-2: 0 = due today, < 0 = overdue
  } else if (task.type === 'recurring') {
    const r = recurInfo(task, cs, viewDay, createdDayOf(db, task));
    s.never = r.never; s.dueIn = r.dueIn;
    s.resting = !r.due && !early;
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
function recurInfo(task, cs, day, created) { // created: the day the task was made, by the day-reset rule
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
function dueAtStart(db, task, day) { // for the day snapshot: was it on that day's list when the day began?
  if (task.archived || !live(task) || hasMark(db, task.id, day, 'skip') || hasMark(db, task.id, day, 'hide')) return false;
  if (task.type === 'daily') return true;
  const before = contributions(db, task.id, addDays(day, -1));
  if (task.type === 'one-time') // DUE-3: due tomorrow, due today and overdue join the main list
    return !!task.dueDate && daysBetween(day, task.dueDate) <= 1 && !oneTimeFinished(task, before) && !(task.sleepUntil && task.sleepUntil > day);
  if (task.type !== 'recurring') return false;
  if (task.dueEarlyDay === day) return true;
  return recurInfo(task, before, day, createdDayOf(db, task)).due;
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
    week: valueOf(task, inRange(weekStart(viewDay), viewDay)),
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
  else { cs = contributions(db, task.id, viewDay, periodStart(g.period, viewDay)); label = { day: 'Today', week: 'This week', month: 'This month', year: 'This year' }[g.period]; }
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
  const stepped = (a, b) => { for (let d = a; d <= b; d = addDays(d, 1)) if (hasMark(db, task.id, d, 'skip') || away(d)) return true; return false; };
  let p = periodStart(P, viewDay), n = 0, first = true, guard = 1000;
  while (guard--) {
    const end = periodEnd(P, p) < viewDay ? periodEnd(P, p) : viewDay;
    let met;
    if (g) { const v = goalFor(task, p); if (!v || v.period !== P) break; met = valueOf(task, rangeCs(p, end)) >= v.target; }
    else met = doneOnDay(task, days[p] || []);
    if (met) n++;
    else if (!first && !stepped(p, end)) break;
    first = false;
    if (!met && created && end < created) break;
    p = periodStart(P, addDays(p, -1));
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
// HIST-12/HIST-19, MR-43: the shared entry-edit popup. o = { minutes | count, day, time ('HH:MM' local), note }.
// The entry counts on `day`; `at` gets that date and time. Points follow a new amount unless they had been set by hand.
// A line inside a plan session keeps the session's date and time (the session is moved as a whole, HIST-11/16).
function editEntry(db, entryId, o, now) {
  const e = db.entries[entryId]; if (!e || !live(e)) return { ok: false, reason: 'gone' };
  const task = e.taskId ? db.tasks[e.taskId] : null, next = clone(e), d = now || new Date();
  const day = !e.sessionId && /^\d{4}-\d{2}-\d{2}$/.test(o.day || '') ? o.day : e.day;
  const tm = e.sessionId ? null : /^(\d{1,2}):(\d{2})$/.exec(o.time || '');
  const p = parseDay(day), old = new Date(e.at);
  const at = tm ? new Date(p.y, p.m - 1, p.d, +tm[1], +tm[2]) : new Date(p.y, p.m - 1, p.d, old.getHours(), old.getMinutes(), old.getSeconds());
  if (day > dayFor(d, db.settings.resetHour) || at > d) return { ok: false, reason: "Can't move an entry into the future" };
  next.day = day; next.at = iso(at); next.tz = -at.getTimezoneOffset();
  if (day !== e.day && !e.originalDay) next.originalDay = e.day; // HIST-13
  if (next.originalDay === day) delete next.originalDay;
  if (o.minutes != null && o.minutes !== '') {
    const m = Math.max(0, Math.round(+o.minutes) || 0);
    if (m !== (e.minutes || 0)) { next.minutes = m || null; next.seconds = null; if (e.workSeconds != null && !e.sessionId) next.workSeconds = m * 60; } // `seconds` is the part past whole minutes
  }
  if (o.count != null && o.count !== '') { const c = Math.max(0, Math.round(+o.count) || 0); if (c !== (e.count || 0)) next.count = c; }
  if (!next.done && !(next.minutes > 0) && !(next.count > 0)) return { ok: false, reason: 'Nothing left to count: delete the entry instead' };
  if (task && ((next.minutes || 0) !== (e.minutes || 0) || (next.count || 0) !== (e.count || 0)) && (e.points || 0) === pointsFor(task, { minutes: e.minutes || 0, count: e.count || 0 }))
    next.points = pointsFor(task, { minutes: next.minutes || 0, count: next.count || 0 });
  if (o.note !== undefined) { const n = cleanNote(o.note); if (n) next.note = n; else delete next.note; }
  return { ok: true, entry: touch(db, 'entries', next, now) };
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
function dayChange(db, now) {
  const today = dayFor(now, db.settings.resetHour);
  if (db.meta.lastDay === today) return { ran: false, today };
  const prev = db.meta.lastDay;
  if (prev && prev < today) { // record the finished day's list; deterministic id so two devices agree
    const members = todayList(db, prev).main.slice().sort(); // PLAN-35: the day's "What's on today", hand edits included
    const id = 'daysnap:' + prev;
    if (!db.snaps[id]) touch(db, 'snaps', { id, day: prev, members, deletedAt: null }, now);
  }
  const wd = weekday(today);
  if (wd === 6 || wd === 0) {
    Object.values(db.tasks).forEach(t => {
      if (!live(t) || t.archived || t.category !== 'work') return;
      if (t.type === 'one-time' && taskState(db, t, today).finished) return;
      const kind = t.type === 'daily' || currentGoal(t) ? 'skip' : 'hide';
      const id = t.id + '|' + today + '|' + kind;
      if (!db.marks[id]) setMark(db, t.id, today, kind, true, now, true);
    });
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
  const recurSort = (opts && opts.recurSort) || 'due';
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
    if (type === 'one-time') act.sort((a, b) => { // DUE-2: tasks with a due date first, soonest first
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
    items.forEach(it => {
      if (it.kind !== 'group') return;
      const mem = all.filter(x => !x.task.archived && x.task.type === type && groupKey(x.task.group) === it.key && !x.state.finished);
      it.left = it.members.length;
      it.allSkipped = mem.length > 0 && mem.every(x => x.state.skipped);
      it.allHidden = mem.length > 0 && mem.every(x => x.state.hidden);
      it.memberIds = mem.map(x => x.task.id);
    });
    const sec = { type, label: TYPE_LABEL[type], items, resting: null };
    if (type === 'recurring' || type === 'daily') sec.resting = restList(shown.filter(x => !x.task.pinned && x.task.type === type && x.state.list), type === 'recurring' ? '💤 Recurring - Upcoming' : '💤 Daily - Upcoming');
    view.sections.push(sec);
  });
  const nt = shown.filter(x => !x.task.pinned && (x.task.type === 'one-time' || x.task.type === 'evergreen') && x.state.list && types.indexOf(x.task.type) >= 0);
  view.notToday = nt.length ? restList(nt, '🚫 Not Today') : null;
  return view;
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
function nextActiveDay(plan, day) { for (let i = 0; i <= 7; i++) { const d = addDays(day, i); if (planActiveOn(plan, d)) return d; } return day; }
function addPlan(db, f, day, now) { // PLAN-14
  const name = String((f && f.name) || '').trim();
  if (!name) return null;
  const last = plansList(db).slice(-1)[0], oneoff = f.kind === 'oneoff';
  return touch(db, 'plans', { id: rid('pl'), name, kind: oneoff ? 'oneoff' : 'repeat', days: oneoff ? [] : normDays(f.days), order: orderBetween(last ? last.order : null, null), createdDay: day, deletedAt: null }, now);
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
      const hidden = !!r.clearedDay && r.clearedDay >= planWindowStart(plan, r, d) && r.clearedDay <= d;
      update(db, 'planRows', r.id, hidden ? { addedDay: d, clearedDay: '', clearedAt: '', deletedAt: iso(now), undone: false, cleared: true } : { addedDay: d, clearedDay: '', clearedAt: '' }, now);
    });
  }
  return update(db, 'plans', planId, { kind: oneoff ? 'oneoff' : 'repeat', days: oneoff ? [] : normDays(days) }, now);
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
function movePlan(db, planId, beforePlanId, now) { // MR-46: drag a plan's tab before another plan's tab, or to the end when beforePlanId is empty
  if (!live(db.plans[planId]) || planId === beforePlanId) return null;
  const list = plansList(db).filter(p => p.id !== planId);
  const i = beforePlanId ? list.findIndex(p => p.id === beforePlanId) : list.length;
  if (i < 0) return null;
  const a = list[i - 1], b = list[i], v = orderBetween(a ? a.order : null, b ? b.order : null);
  const squeezed = (a && Math.abs(v - a.order) < 1e-6) || (b && Math.abs(b.order - v) < 1e-6);
  if (squeezed) { // the gap is used up: space the plans out once
    list.forEach((p, k) => update(db, 'plans', p.id, { order: (k + 1) * 1000 }, now));
    return movePlan(db, planId, beforePlanId, now);
  }
  return update(db, 'plans', planId, { order: v }, now);
}

// ---------------------------------------------------------------- plans (slice 2, step 2.2): which rows are done, "What's on today", complete days
// PLAN-SLICE-2.md section 2. Nothing is cached or stored about ticks: everything below reads entries and marks,
// so undo, past-day ticks and History edits are always reflected.
function createdDayOf(db, task) { const d = task.createdAt ? new Date(task.createdAt) : null; return d && !isNaN(d) ? dayFor(d, db.settings.resetHour) : ''; }
function dayDone(db, task, day) { // done on that day, by the same rules as the Tasks tab
  const cs = contributions(db, task.id, day, day);
  return task.type === 'one-time' ? completions(cs) >= 1 : doneOnDay(task, cs);
}
function dayEditOf(db, day, taskId) { const e = db.dayEdits[day + '|' + taskId]; return live(e) ? e : null; }
/** "What's on today" for a day (PLAN-9..11, PLAN-39..41, DUE-3): main list and "Also available". */
function todayList(db, day) {
  const tasks = Object.values(db.tasks).filter(t => live(t) && !t.archived && (!createdDayOf(db, t) || createdDayOf(db, t) <= day))
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  const main = [], also = [], hand = {}, edits = {};
  Object.values(db.dayEdits).forEach(x => { if (live(x) && x.day <= day && (x.op === 'add' || x.op === 'remove')) (edits[x.taskId] = edits[x.taskId] || []).push(x); });
  tasks.forEach(t => {
    const e = dayEditOf(db, day, t.id), due = dueAtStart(db, t, day);
    if (e && e.op === 'remove') { if (due) also.push(t.id); return; } // MR-37: an autofilled task taken out moves to "Also available" for the day; a hand-added one leaves
    const c = e && e.op === 'add' ? e : !due && carriedAdd(db, t, day, edits[t.id]);
    if (c) hand[t.id] = c.at;
    if (due || c) { main.push(t.id); return; }
    if (t.type !== 'one-time') return;
    const before = contributions(db, t.id, addDays(day, -1));
    if (oneTimeFinished(t, before) || (t.sleepUntil && t.sleepUntil > day) || hasMark(db, t.id, day, 'skip') || hasMark(db, t.id, day, 'hide')) return;
    also.push(t.id); // PLAN-39
  });
  // hand-added tasks go after the automatic ones, in the order they were added
  const auto = main.filter(id => !hand[id]), added = main.filter(id => hand[id]).sort((a, b) => (hand[a] < hand[b] ? -1 : 1));
  const out = auto.concat(added), ord = id => (dayEditOf(db, day, id) || {}).order;
  if (out.some(id => ord(id) != null)) { // PLAN-26: a hand reorder of the day's list; tasks it doesn't cover keep their place after it
    const placed = out.filter(id => ord(id) != null).sort((a, b) => ord(a) - ord(b));
    return { main: placed.concat(out.filter(id => ord(id) == null)), also };
  }
  return { main: out, also };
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
/** PLAN-26 on "What's on today": move a task before another (or to the end). Stored as that day's order on its dayEdits records,
 *  so the automatic list for other days is untouched. Writes only the records whose position changed. */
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
  return { ok: true };
}
/** PLAN-27 "Move to": from one list to another. 'today' is "What's on today" (for that day only), 'also' its Also-available list
 *  (nothing to take it out of). A plan goal travels with the task between your own plans. */
function moveToPlan(db, fromId, toId, taskId, day, now) {
  if (fromId === toId || toId === 'also' || !live(db.tasks[taskId])) return null;
  if (toId !== 'today' && !live(db.plans[toId])) return null;
  const old = fromId !== 'today' && fromId !== 'also' ? db.planRows[planRowId(fromId, taskId)] : null, goal = live(old) ? old.planGoal : null;
  const r = toId === 'today' ? todayAdd(db, day, taskId, now) : addToPlan(db, toId, taskId, day, now);
  if (!r) return null;
  if (goal && toId !== 'today' && !r.already) setPlanGoal(db, toId, taskId, goal.target, now);
  if (fromId === 'today') todayRemove(db, day, taskId, now);
  else if (fromId !== 'also') removeFromPlan(db, fromId, taskId, now);
  return { already: !!r.already };
}
/** PLAN-33..36: complete when everything in that day's main list is done that day; an empty list never is.
 *  A finished day's list comes from its snapshot (PLAN-35), plus any hand edits made to it afterwards. */
function isCompleteDay(db, day) {
  const snap = db.snaps['daysnap:' + day];
  let ids = snap && live(snap) ? snap.members.slice() : todayList(db, day).main;
  if (snap && live(snap)) Object.values(db.dayEdits).forEach(e => {
    if (!live(e) || e.day !== day) return;
    if (e.op === 'add' && ids.indexOf(e.taskId) < 0) ids.push(e.taskId);
    if (e.op === 'remove') ids = ids.filter(id => id !== e.taskId);
  });
  ids = ids.filter(id => live(db.tasks[id]));
  return ids.length > 0 && ids.every(id => todayRow(db, day, id).done); // a day's goal on a row counts (morning round)
}
/** Where a plan row's window starts (PLD-2, PLD-3): today for an every-day plan; the latest repeat day for a
 *  plan with chosen days (so its off days keep the last ticks); the day it was added for a one-off plan. */
// MR-47 (replaces PLD-2): on a day a plan with chosen days doesn't run, its window is its NEXT run day, which is after the day
// being viewed, so nothing in it is ticked yet: the plan shows how that day will start. Its own run days show their own ticks.
function planWindowStart(plan, row, day) {
  if (plan.kind === 'oneoff') return row.addedDay || day;
  if (!plan.days || !plan.days.length) return day;
  return nextActiveDay(plan, day);
}
/** One plan on one day: its rows with done / plan-goal progress (PLAN-6, PLAN-7, PLAN-20..23). */
function planView(db, planId, day) {
  const plan = db.plans[planId];
  if (!live(plan)) return null;
  const rows = [];
  planRowsOf(db, planId).forEach(r => {
    const t = db.tasks[r.taskId];
    if (!live(t) || t.archived) return; // DET-22 / MN-8: a deleted task is in no plan; Undo brings its rows back as they were
    const start = planWindowStart(plan, r, day);
    if (r.clearedDay && r.clearedDay >= start && r.clearedDay <= day) return; // PLAN-16: cleared until the next refill
    if (plan.kind === 'repeat' && t.type === 'one-time' && oneTimeFinished(t, contributions(db, t.id, addDays(start, -1)))) return; // PLAN-19
    const cs = contributions(db, t.id, day, start);
    let done, current = null;
    if (r.planGoal) { current = valueOf(t, cs); done = current >= r.planGoal.target; } // PLAN-21/22: this plan only
    else { done = false; for (let d = start; d <= day && !done; d = addDays(d, 1)) done = dayDone(db, t, d); }
    rows.push({ taskId: t.id, done, goal: r.planGoal, current, start });
  });
  return { plan, rows, done: rows.filter(x => x.done).length, total: rows.length };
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
  if (!g) return { taskId: id, done: dayDone(db, t, day), goal: null, current: null, start: day };
  const current = valueOf(t, contributions(db, id, day, day));
  return { taskId: id, done: current >= g.target, goal: g, current, start: day };
}
function todayView(db, day) { // "What's on today" in the same shape, plus "Also available"
  const L = todayList(db, day), row = id => todayRow(db, day, id);
  const rows = L.main.map(row).filter(r => !(r.done && (dayEditOf(db, day, r.taskId) || {}).hidden)); // PLD-5: cleared done rows are not drawn
  return { rows, also: L.also.map(row), done: rows.filter(x => x.done).length, total: rows.length };
}
/** PLAN-29: Clear done / Clear all. Repeating plans hide the rows until the next refill; one-off plans remove them
 *  (kept 7 days in Recently cleared, PLAN-30); "What's on today" takes them out for that day. */
function clearPlan(db, planId, mode, day, now, cat) { // cat: the category filter on screen, so only visible rows are cleared (review SF5)
  const v = planId === 'today' ? todayView(db, day) : planView(db, planId, day);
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
      if (plan.kind === 'repeat' && live(r) && r.clearedDay && r.clearedDay >= planWindowStart(plan, r, day) && r.clearedDay <= day) out.push({ taskId: r.taskId, at: r.clearedAt || '' });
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
  return { v: 1, mode, taskId: f.taskId || null, name: String(f.name || '').trim(), rate, startedAt: nowMs, paused: false,
    segs: [{ start: nowMs, end: null, phase: 'work' }],
    pomo: mode === 'pomo' ? { work, brk, phase: 'work', len: work, phaseStart: nowMs } : null };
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
function timerSwitch(st, nowMs, nextLen) { // Skip to Break / Skip Break / Start break / Let's go! (TMR-13..15); also resumes
  if (!st.pomo) return st;
  const s = clone(st);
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
function timerFinish(db, st, o, now) {
  o = o || {};
  const nowMs = +now, t = timerTotals(st, nowMs), task = st.taskId && live(db.tasks[st.taskId]) ? db.tasks[st.taskId] : null;
  const done = task && task.type !== 'evergreen' && o.done ? 1 : 0;
  const count = task && task.log === 'count' ? Math.max(0, Math.floor(+o.count || 0)) : 0;
  if (t.workSec < 1 && !done && !count) return { ok: false, reason: 'empty', workSec: t.workSec };
  const carry = st.rate ? (db.meta.pointsCarry || 0) + timerRatePoints(st, nowMs) : 0, ratePts = Math.floor(carry + 1e-9);
  if (st.rate) db.meta.pointsCarry = Math.round((carry - ratePts) * 1e6) / 1e6;
  const fixed = done && task.points && task.points.mode === 'fixed' ? +task.points.fixed || 0 : 0;
  const countPts = count && task.points && task.points.mode === 'rate' ? pointsFor(task, { count }) : 0;
  const e = makeEntry(db, {
    kind: 'timer', day: dayFor(new Date(st.startedAt), db.settings.resetHour), taskId: task ? task.id : null,
    name: task ? task.name : st.name || 'Timer', category: task ? task.category : null, taskType: task ? task.type : null,
    minutes: Math.floor(t.workSec / 60) || null, seconds: t.workSec % 60 || null, count: count || null, unit: count ? task.unit : null,
    points: ratePts + fixed + countPts, done, rate: st.rate ? st.rate.amount + '/' + st.rate.per : null,
    pomo: st.pomo ? st.pomo.work + '/' + st.pomo.brk : null, workSeconds: st.pomo ? t.workSec : null, breakSeconds: st.pomo ? t.breakSec : null
  }, now);
  return { ok: true, entry: e, workSec: t.workSec, breakSec: t.breakSec, points: e.points };
}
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
  const v = listId === 'today' ? todayView(db, day) : planView(db, listId, day);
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
  const p = task.points || {};
  if (p.mode === 'fixed') return it.done ? +p.fixed || 0 : 0;
  return Math.floor(planItemRaw(task, it) + 1e-9);
}
function planBank(st, nowMs) { // the current task's time goes onto its own row
  const s = clone(st), w = timerTotals(st, nowMs).workSec;
  if (s.plan.cur) s.plan.items[s.plan.cur].sec += Math.max(0, w - s.plan.curFrom);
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
    pomo: s.pomo ? s.pomo.work + '/' + s.pomo.brk : null, workSeconds: t.workSec, breakSeconds: s.pomo ? t.breakSec : null, points: 0 }, now);
  let carry = db.meta.pointsCarry || 0, rated = false; // PTS-7: fractions carry over, row by row and to the next session
  const out = rows.map(x => {
    let pts = 0;
    if ((x.task.points || {}).mode === 'rate') { const v = planItemRaw(x.task, x.it) + carry; pts = Math.floor(v + 1e-9); carry = v - pts; rated = true; }
    else pts = planItemPoints(x.task, x.it);
    makeEntry(db, { kind: 'task', day, sessionId: sess.id, taskId: x.id, name: x.task.name, category: x.task.category, taskType: x.task.type,
      minutes: Math.floor(x.it.sec / 60) || null, seconds: x.it.sec % 60 || null, count: x.it.count || null, unit: x.it.count ? x.task.unit : null, points: pts, done: x.it.done }, now);
    return { taskId: x.id, name: x.task.name, sec: x.it.sec, count: x.it.count, done: x.it.done, points: pts };
  });
  if (rated) db.meta.pointsCarry = Math.round(carry * 1e6) / 1e6;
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
  if (!old || typeof old !== 'object' || !Array.isArray(old.tasks) || !Array.isArray(old.pointsHistory)) return { ok: false, error: "❌ This file can't be read" };
  let db;
  try { db = convertOld(old, opts); } catch (e) { return { ok: false, error: "❌ This file can't be read" }; }
  const rows = topLevelEntries(db);
  let firstDay = '', lastDay = '', lastAt = '';
  rows.forEach(e => { if (!firstDay || e.day < firstDay) firstDay = e.day; if (e.day > lastDay) lastDay = e.day; if (e.at > lastAt) lastAt = e.at; });
  return { ok: true, db, preview: { tasks: Object.values(db.tasks).filter(live).length, entries: rows.length, metrics: db.legacy.pending.metrics.length, plans: Object.values(db.plans).filter(live).length, firstDay, lastDay, lastUsed: lastAt } };
}

const api = {
  VERSION, APP_NAME, STORAGE, CATS, CAT_LABEL, TYPES, TYPE_LABEL, DELETED_KEEP_DAYS, TOMBSTONE_RULE,
  esc, rid, iso, clone,
  dayKey, parseDay, addDays, daysBetween, weekday, weekStart, periodStart, periodEnd, daysInMonth, dayFor, nextResetMoment, fromFakeZ, restoreViewDay,
  fmtDay, fmtMonthDay, pickerLabel, relDay, fmtMinutes, MONTH_LONG,
  newDb, live, touch, update, transact, undo, softDelete, restore, recentlyDeleted, purgeOld,
  takeUnsaved, putBackUnsaved, allRows, fromRows, serialize, deserialize, headerRow,
  groupKey, ensureGroup, groupInfo, groupsList,
  normTask, currentGoal, goalFor, withGoal, addTask, editTask, orderBetween, reorder, setGroup, sortedBy,
  pointsFor, hasPoints, makeEntry, contributions, valueOf, lifetimePoints, tasksDoneOn, index,
  hasMark, doneOnDay, taskState, dueAtStart, stats, fmtValue, goalText, goalProgress, streak, lastInfo, lastLabel, recentValues, investedMinutes,
  logTask, quickLog, setMark, dayChange, cleanNote, setEntryNote, editEntry, recentEntries,
  recurInfo, stepCycleStart, stepsState, toggleStep, addStep, renameStep, removeStep, moveStep,
  BACKUPS_KEPT, backupOf, backupBefore, backupDue, pruneBackups, backupToDropForSpace, restoreBackup,
  applyChip, matchTask, buildTasksView,
  gestureStart, gestureMove, gestureHold, gestureEnd, HOLD_MS,
  isOldMarker, convertOld, previewImport, topLevelEntries,
  plansList, planActiveOn, nextActiveDay, addPlan, renamePlan, setPlanRepeat, deletePlan, planRowsOf, addToPlan, removeFromPlan, setPlanGoal, movePlanRow, movePlan,
  todayList, todayAdd, todayRemove, todayHide, setTodayGoal, lastCompletionIn, todayMove, moveToPlan, recentlyCleared, putBack, todayView,
  timerStart, timerPause, timerResume, timerTotals, timerPhase, overrunOffer, shortenOffer, timerSwitch, planTimerMove, timerRatePoints, timerFinish, fmtClock, fmtLong,
  setLive, liveFromTimer, planTimerStart, planCurSec, planItem, planItemPoints, planTimerDone, planTimerSkip, planTimerUp, planTimerFinish, planView, planWindowStart, isCompleteDay, clearPlan, dayDone
};
root.DoneCore = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
