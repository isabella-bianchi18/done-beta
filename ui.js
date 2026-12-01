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
function saveDevice() { try { localStorage.setItem(C.STORAGE.lsDevice, JSON.stringify(Object.assign({}, S.device, { timer: storedDevice().timer || null }))); } catch (e) { /* tiny; ignore */ } }

const S = {
  db: null, device: loadDevice(), tab: 'plan', pcat: 'all', ptab: 'today', more: 'menu', // PLAN-1: the app opens on Plan
  F: { cats: [], types: [], archived: false }, q: '', viewDay: '', expanded: {},
  saveError: '', detail: null, importPreview: null, openSteps: {}, backups: [], backupNote: '', restorePreview: null
};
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

function save() { if (S.db._needFullSave) return saveAll(); Store.write([C.headerRow(S.db)].concat(C.takeUnsaved(S.db))); }
function saveAll() { S.db._needFullSave = false; C.takeUnsaved(S.db); Store.write(C.allRows(S.db), true); }
function saveOk() { if (S.saveError) { S.saveError = ''; renderBanners(); } }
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
  try { out = C.transact(S.db, label, fn); } catch (e) { toast('Something went wrong, nothing was changed'); console.error(e); render(); return null; }
  save(); render();
  if (toastMsg) toast(typeof toastMsg === 'function' ? toastMsg(out.result) : toastMsg, Object.assign({ undo: () => doUndo(out.tx) }, opts || {}));
  return out;
}
function doUndo(tx) {
  const r = C.undo(S.db, tx);
  if (!r.ok) { toast(r.message || 'Nothing to undo'); return; }
  save(); render(); refreshDetail(); toast('↩️ Undone');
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
function buzz() { if (navigator.vibrate) navigator.vibrate(15); }
function celebrate() { buzz(); /* theme confetti and sound arrive with the themes slice (THM-*) */ }

// ---------------------------------------------------------------- sheets and menus
function openSheet(html, onClose) {
  const sh = $('sheet'); sh.onclick = sh.oninput = sh.onchange = null; sh.className = 'sheet'; // a popup's own layout class (MR-54 picker) never carries over
  document.body.classList.add('sheet-open'); // QA-1: toasts move to the top so they never cover the popup's buttons
  sh.innerHTML = html; sh.style.display = 'block'; $('sheet-bg').style.display = 'block';
  $('sheet').scrollTop = 0; S.onSheetClose = onClose || null;
}
function closeSheetReal() { closeSheet(); }
function closeSheet() {
  $('sheet').style.display = 'none'; $('sheet-bg').style.display = 'none'; $('sheet').innerHTML = ''; $('sheet').className = 'sheet';
  document.body.classList.remove('sheet-open');
  S.detail = null; if (S.onSheetClose) { const f = S.onSheetClose; S.onSheetClose = null; f(); }
}
function hideCtx() { $('ctx').style.display = 'none'; }

// ---------------------------------------------------------------- header, banners, day picker, nav
function renderHeader() {
  $('pts').textContent = '✨ ' + C.lifetimePoints(S.db);
  const t = today(), d = S.viewDay;
  $('daypicker').innerHTML = '<button data-day="-1" aria-label="Previous day">◀</button><span>' + esc(C.pickerLabel(d, t)) + '</span><button data-day="1" aria-label="Next day" ' + (d >= t ? 'disabled' : '') + '>▶</button>';
}
function renderBanners() {
  let h = '';
  if (S.saveError) h += '<div class="banner err">' + S.saveError + '</div>';
  if (S.viewDay !== today()) h += '<div class="banner past">Viewing ' + esc(C.fmtDay(S.viewDay, today())) + ' · <button data-back-today>Back to today</button></div>';
  $('banners').innerHTML = h;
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
  else $('pane-' + S.tab).innerHTML = '<div class="later"><b>📅 History</b><p>Coming in a later slice.</p></div>';
  renderTimerBar();
}

// ---------------------------------------------------------------- Plan tab (slice 2, step 2.3: read-only view + ticking; PLAN-1..8, PLAN-24, PLAN-39)
// PLAN-SLICE-2.md section 3. Rows come from core.todayView / core.planView; nothing about ticks is stored.
function planLabel(p) { // PLAN-5: what kind of plan it is
  if (!p) return 'Refills at ' + (resetHour() === 0 ? 'midnight' : resetHour() + 'am');
  if (p.kind === 'oneoff') return 'One-off';
  if (!p.days || !p.days.length) return 'Repeats every day';
  return 'Repeats ' + [1, 2, 3, 4, 5, 6, 0].filter(d => p.days.indexOf(d) >= 0).map(d => WDS[d]).join(', ');
}
function planRowsShown(v) { // PLAN-2: the category filter applies to every plan and to the counts
  const cat = S.pcat || 'all', keep = r => cat === 'all' || (S.db.tasks[r.taskId] || {}).category === cat;
  return { rows: v.rows.filter(keep), also: (v.also || []).filter(keep) };
}
const PERIOD_WORDS = { hour: 'this hour', day: 'today', week: 'this week', month: 'this month', year: 'this year', total: 'total' }; // the card's goal-bar words, shared with plan rows
function planRowHtml(r, pid) {
  const t = S.db.tasks[r.taskId], unit = t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times';
  // MR-25 (old app's planGoalLine / goalLine): the plan goal when the row has one, otherwise the task's own goal as on its card; never both
  const g = r.goal ? null : C.goalProgress(S.db, t, S.viewDay, new Date(), S.viewDay);
  const pill = r.goal ? '<span class="ppill">' + esc((r.current || 0) + '/' + r.goal.target + ' ' + unit) + ((r.current || 0) >= r.goal.target ? ' ✓' : '') + '</span>'
    : g ? '<span class="ppill own">' + esc(g.current + '/' + g.target + ' ' + unit + ' ' + PERIOD_WORDS[g.period]) + (g.current >= g.target ? ' ✓' : '') + '</span>' : ''; // MR-42: the card's period words ("total", not "so far")
  // MR-38: "☑ 2/5 steps" on the row opens the same checklist as the task card, ticked right there (CHK-2: steps never finish the task)
  const ss = C.stepsState(S.db, t, S.viewDay), sk = 'p:' + pid + ':' + t.id, open = !!S.openSteps[sk];
  const steps = ss.length ? '<button class="stepsbtn" data-steps="' + esc(sk) + '">☑ ' + ss.filter(x => x.done).length + '/' + ss.length + ' steps ' + (open ? '▾' : '▸') + '</button>' + (open ? checklistHtml(t, 'plan') : '') : '';
  const rs = t.type === 'recurring' ? recurringStatus(t, C.taskState(S.db, t, S.viewDay)) : ''; // MR-41: the card's own wording, smaller beside a goal
  const due = rs ? '<span class="pdue' + (pill ? ' small' : '') + '">' + rs + '</span>' : '';
  return '<div class="prow' + (r.done ? ' done' : '') + '" data-prow="' + esc(t.id) + '" data-plan="' + esc(pid) + '">' +
    '<button class="ck" data-ck="' + esc(t.id) + '" aria-label="' + (r.done ? 'Done' : 'Tick') + '">✓</button>' +
    '<span class="dot cat-' + t.category + '"></span><span class="nm">' + esc(t.name) + '</span>' + pill + due + steps + '</div>';
}
function renderPlan() {
  const p = $('pane-plan'), day = S.viewDay, plans = C.plansList(S.db);
  if (S.ptab !== 'today' && !plans.some(x => x.id === S.ptab)) S.ptab = 'today';
  const viewOf = id => (id === 'today' ? C.todayView(S.db, day) : C.planView(S.db, id, day));
  const left = id => planRowsShown(viewOf(id)).rows.filter(r => !r.done).length;
  const cats = [['all', 'All', ''], ...C.CATS.map(k => [k, C.CAT_LABEL[k], CAT_ICON[k] + ' '])];
  let h = '<div class="prow4">' + cats.map(([k, l, i]) => '<button class="chip' + ((S.pcat || 'all') === k ? ' on' : '') + (k !== 'all' ? ' c-' + k : '') + '" data-pcat="' + k + '"><b>' + i + esc(l) + '</b></button>').join('') + '</div>';
  // MR-45: plans that don't run on this day are tucked behind "💤 N more" at the end of the tab row; tapping it shows them there
  const onPlans = plans.filter(x => C.planActiveOn(x, day)), offPlans = plans.filter(x => !C.planActiveOn(x, day));
  const offOpen = offPlans.length > 0 && (!!S.offPlans || offPlans.some(x => x.id === S.ptab));
  const tabBtn = (x, sm, cls) => '<button class="ptab' + (cls || '') + (x.id === S.ptab ? ' on' : '') + '" role="tab" data-ptab="' + esc(x.id) + '">' + esc(x.name) + '<small>' + sm + '</small></button>';
  h += '<div class="ptabs" role="tablist">' + [{ id: 'today', name: "What's on today" }].concat(onPlans).map(x => tabBtn(x, left(x.id))).join('') +
    (offPlans.length ? '<button class="ptab pmore" data-poff aria-expanded="' + offOpen + '">' + (offOpen ? '💤 Hide' : '💤 ' + offPlans.length + ' more') + '<small>not today</small></button>' +
      (offOpen ? offPlans.map(x => tabBtn(x, 'next ' + WDS[C.weekday(C.nextActiveDay(x, day))], ' off')).join('') : '') : '') +
    '<button class="ptab pnew" data-pnew aria-label="New plan">＋</button></div>';
  const v = viewOf(S.ptab), shown = planRowsShown(v), plan = S.ptab === 'today' ? null : S.db.plans[S.ptab];
  const n = shown.rows.filter(r => r.done).length, pct = shown.rows.length ? Math.round(n / shown.rows.length * 100) : 0;
  h += '<section class="pcard" id="planlist" data-plan="' + esc(S.ptab) + '"><div class="phead"><h3>' + esc(plan ? plan.name : "What's on today") + '</h3>' +
    '<button class="pmenu" data-pmenu aria-label="Plan menu">⋯</button>' + (v.rows.some(r => !r.done) ? '<button class="prun" data-prun aria-label="Run this plan in a timer">▶</button>' : '') +
    '<div class="pmeta">' + esc(planLabel(plan)) + ' · ' + n + '/' + shown.rows.length + ' done' +
      (plan && !C.planActiveOn(plan, day) ? '<span class="poffnote"> · next run ' + WDS[C.weekday(C.nextActiveDay(plan, day))] + ', nothing ticked yet</span>' : '') + '</div></div>' + // MR-47
    '<div class="pbar big' + (shown.rows.length && n === shown.rows.length ? ' met' : '') + '"><i style="width:' + pct + '%"></i></div>' +
    (shown.rows.length ? shown.rows.map(r => planRowHtml(r, S.ptab)).join('') : '<div class="empty">Nothing here. Drag a task in.</div>') +
    '<button class="add padd" data-padd>+ Add tasks</button>';
  if (shown.also.length) h += '<h4 class="also">Also available</h4>' + shown.also.map(r => planRowHtml(r, 'also')).join(''); // PLAN-39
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
function planRowTap(prw) { const pid = prw.dataset.plan; return pid === 'today' || pid === 'also' ? openPlanRowSheet(prw.dataset.prow, pid) : openPlanGoalSheet(prw.dataset.prow, pid); }
function openPlanRowSheet(taskId, pid) { // tap a row (not its ✓) or right-click it
  const t = S.db.tasks[taskId]; if (!t) return;
  const also = pid === 'also', today = pid === 'today';
  const btn = (k, l, cls) => '<button class="' + (cls || 'sec') + ' wide" data-pr="' + k + '">' + l + '</button>';
  openSheet('<h3>' + esc(t.name) + '</h3>' +
    (also ? btn('commit', '➕ Add to today\'s list', 'pri') + '<div class="hint">Then it counts toward a complete day.</div>' : '') +
    (today ? (() => { const r = C.todayView(S.db, S.viewDay).rows.find(x => x.taskId === taskId), unit = t.log === 'time' ? 'minutes' : t.log === 'count' ? (t.unit || 'units') : 'times';
      return '<label>Goal for today (optional)</label><div class="inl"><input id="tg_t" type="number" min="1" inputmode="numeric" placeholder="none" value="' + (r && r.goal ? r.goal.target : '') + '"><span>' + esc(unit) + '</span></div>' +
        '<div class="btns"><button class="sec" data-pr="goal-clear">Remove goal</button><button class="pri" data-pr="goal">Save goal</button></div>'; })() + btn('remove', '➖ Remove from today') : '') +
    btn('moveto', also ? '📋 Add to a plan…' : '↪️ Move to…') + btn('detail', 'ℹ️ Task details') + '<div class="btns"><button class="sec" data-pr="close">Close</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pr]'); if (!b) return;
    const k = b.dataset.pr, gv = $('tg_t') ? $('tg_t').value : ''; closeSheet();
    if (k === 'goal') act('today-goal', () => C.setTodayGoal(S.db, S.viewDay, taskId, gv, new Date()), +gv > 0 ? '🎯 Goal for today: ' + (+gv) : 'Goal removed');
    if (k === 'goal-clear') act('today-goal', () => C.setTodayGoal(S.db, S.viewDay, taskId, null, new Date()), 'Goal removed');
    if (k === 'commit') act('today-add', () => C.todayAdd(S.db, S.viewDay, taskId, new Date()), '➕ Added "' + t.name + '" to today\'s list'); // PLAN-41
    if (k === 'remove') act('today-remove', () => C.todayRemove(S.db, S.viewDay, taskId, new Date()), '➖ Removed "' + t.name + '" from today'); // PLAN-11
    if (k === 'moveto') openMoveTo(taskId, pid); // PLAN-27
    if (k === 'detail') openDetail(taskId);
  };
}
function openDoneSheet(taskId, pid) { // PLAN-25: tapping the ✓ of a task that's already done
  const t = S.db.tasks[taskId]; if (!t) return;
  const pv = pid && pid !== 'today' && pid !== 'also' ? C.planView(S.db, pid, S.viewDay) : null, row = pv && pv.rows.find(r => r.taskId === taskId);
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
  return '<label>Repeats</label><div class="opts">' + o('every', 'Every day') + o('days', 'On these days') + o('oneoff', 'One-off') + '</div>' +
    (st.rep === 'days' ? '<div class="opts wd">' + [1, 2, 3, 4, 5, 6, 0].map(d => '<button type="button" class="opt' + (st.days.indexOf(d) >= 0 ? ' on' : '') + '" data-pday="' + d + '">' + WDS[d] + '</button>').join('') + '</div>' : '') +
    '<div class="hint">' + (st.rep === 'oneoff' ? 'Stays as it is until you clear it.' : 'Refills at the day reset' + (st.rep === 'days' ? ' on the days you pick.' : ', every day.')) + '</div>';
}
function openPlanForm(planId) { // "+" tab (new) or ⋯ → Rename / Repeat days (edit)
  const p = planId ? S.db.plans[planId] : null;
  const st = { name: p ? p.name : '', rep: !p ? 'every' : p.kind === 'oneoff' ? 'oneoff' : p.days.length ? 'days' : 'every', days: p ? p.days.slice() : [1, 2, 3, 4, 5] };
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
    const kind = st.rep === 'oneoff' ? 'oneoff' : 'repeat', days = st.rep === 'days' ? st.days : [];
    closeSheet();
    if (p) act('plan-edit', () => { C.renamePlan(S.db, p.id, name, new Date()); C.setPlanRepeat(S.db, p.id, kind, days, new Date(), today()); }, 'Saved');
    else { const out = act('plan-add', () => C.addPlan(S.db, { name, kind, days }, S.viewDay, new Date()), 'Created "' + name + '"'); if (out && out.result) { S.ptab = out.result.id; renderPlan(); } }
  };
}
// MR-52 "Share plan with AI": one-way, no connection. The plan on screen as plain text with a short starter prompt; the
// phone's share sheet (navigator.share) on a touch screen, else copied to the clipboard, else shown in a box to copy by hand.
function planShareText(pid) {
  const day = S.viewDay, now = new Date(), p = pid === 'today' ? null : S.db.plans[pid];
  const v = pid === 'today' ? C.todayView(S.db, day) : C.planView(S.db, pid, day); if (!v) return '';
  const tag = s => String(s).replace(/<[^>]*>/g, '');
  const lines = v.rows.map((r, i) => {
    const t = S.db.tasks[r.taskId], unit = t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times', bits = [];
    const g = r.goal ? null : C.goalProgress(S.db, t, day, now, day);
    if (r.goal) bits.push('goal ' + (r.current || 0) + '/' + r.goal.target + ' ' + unit + (p ? ' in this plan' : ' today'));
    else if (g) bits.push('goal ' + g.current + '/' + g.target + ' ' + unit + ' ' + PERIOD_WORDS[g.period]);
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
  const box = () => { openSheet('<h3>Share plan with AI</h3><div class="hint">Copy this and paste it into your AI chat.</div><textarea id="sh_txt" rows="10" readonly>' + esc(text) + '</textarea><div class="btns"><button class="pri" data-sh="ok">Done</button></div>'); $('sh_txt').select(); $('sheet').onclick = e => { if (e.target.closest('[data-sh]')) closeSheet(); }; };
  const copy = () => navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(text).then(() => toast('📋 Plan copied: paste it into your AI chat'), box) : box();
  if (navigator.share && matchMedia('(hover: none)').matches) navigator.share({ title, text }).catch(e => { if (!e || e.name !== 'AbortError') copy(); }); // closing the share sheet isn't an error
  else copy();
}
function openPlanMenu(planId) { // PLAN-18 (your plans), PLAN-29 and PLAN-30 (every list)
  const p = planId === 'today' ? null : S.db.plans[planId]; if (planId !== 'today' && !p) return;
  openSheet('<h3>' + esc(p ? p.name : "What's on today") + '</h3>' +
    '<button class="sec wide" data-pm="share">🤖 Share plan with AI</button>' + // MR-52
    '<button class="sec wide" data-pm="clear-done">✔️ Clear done</button><button class="sec wide" data-pm="clear-all">🧹 Clear all</button>' +
    '<button class="sec wide" data-pm="cleared">🕘 Recently cleared</button>' +
    (p ? '<button class="sec wide" data-pm="edit">✏️ Rename or change repeat</button><button class="sec wide" data-pm="add">➕ Add tasks</button>' +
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
    if (k === 'delete') { S.ptab = 'today'; act('plan-delete', () => C.deletePlan(S.db, planId, new Date()), 'Deleted "' + p.name + '"'); }
  };
}
function clearList(pid, mode) { // PLAN-29: at once, with a toast and Undo
  const name = pid === 'today' ? "What's on today" : S.db.plans[pid].name;
  const cat = S.pcat || 'all', shown = planRowsShown(pid === 'today' ? C.todayView(S.db, S.viewDay) : C.planView(S.db, pid, S.viewDay)).rows; // review SF5: only what's on screen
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
function planComplete(name) { // PLAN-31/32: a short toast (confetti waits for the themes slice); it keeps the Undo of the tick that finished the list
  celebrate();
  setTimeout(() => { const sp = $('toasts').querySelector('.toast span'), msg = '🎉 ' + name + ' complete!'; if (sp) sp.textContent = msg + ' ' + sp.textContent; else toast(msg); }, 0);
}
function pickInfo(t, inPlan) { // MR-54: one short line per picker row, so similar names are easy to tell apart
  const vd = S.viewDay, s = C.taskState(S.db, t, vd);
  if (inPlan) return 'already in this plan';
  if (C.contributions(S.db, t.id, vd, vd).some(c => c.done > 0)) return 'done today';
  if (t.type === 'recurring') return recurringStatus(t, s).replace(/<[^>]*>/g, '');
  if (t.type === 'one-time' && t.dueDate) { const n = C.daysBetween(vd, t.dueDate); return n < 0 ? -n + 'd overdue' : n === 0 ? 'due today' : n === 1 ? 'due tomorrow' : 'due in ' + n + ' days'; }
  if (t.type === 'daily') { const k = C.streak(S.db, t, vd); if (k) return '🔥 ' + k; }
  if (t.log === 'time') { const m = C.investedMinutes(S.db, t, vd); if (m) return C.fmtMinutes(m) + ' invested'; }
  return C.CAT_LABEL[t.category];
}
function openPlanPicker(pid) { // "+ Add tasks" (MR-54, design-prep mock): tap a row to select or unselect it; applied together on Done (one Undo)
  const inPlan = new Set(pid === 'today' ? C.todayList(S.db, S.viewDay).main : C.planView(S.db, pid, S.viewDay).rows.map(r => r.taskId));
  const chosen = new Set(inPlan);
  const tasks = Object.values(S.db.tasks).filter(t => C.live(t) && !t.archived && (inPlan.has(t.id) || !(t.type === 'one-time' && C.taskState(S.db, t, S.viewDay).finished))) // finished one-time tasks are left out (one already in the plan stays, so it can be taken out)
    .sort((a, b) => a.name.localeCompare(b.name));
  const info = {}; tasks.forEach(t => { info[t.id] = pickInfo(t, inPlan.has(t.id)); });
  let q = '';
  const shown = k => tasks.filter(t => t.type === k && (!q || t.name.toLowerCase().indexOf(q.toLowerCase()) >= 0));
  const row = t => '<button type="button" class="pkrow tint-' + t.category + (chosen.has(t.id) ? ' sel' : '') + '" data-pick="' + esc(t.id) + '" aria-pressed="' + chosen.has(t.id) + '">' +
    '<span class="pkn"><b>' + esc(t.name) + '</b><span>' + esc(info[t.id]) + '</span></span><span class="pkck" aria-hidden="true">' + (chosen.has(t.id) ? '✓' : '') + '</span></button>';
  const chips = () => C.TYPES.map(k => '<button type="button" class="pkchip" data-pksec="' + k + '"><i>' + TYPE_ICON[k] + '</i><b>' + esc(C.TYPE_LABEL[k]) + '</b><span>' + shown(k).length + '</span></button>').join('');
  const list = () => C.TYPES.map(k => { const r = shown(k); return '<div class="pksec" id="pks-' + k + '"><div class="pksh">' + TYPE_ICON[k] + ' ' + esc(C.TYPE_LABEL[k]) + '<span>' + r.length + '</span></div>' + (r.length ? r.map(row).join('') : '<div class="empty small">Nothing here.</div>') + '</div>'; }).join('');
  const foot = () => {
    const add = [...chosen].filter(id => !inPlan.has(id)).length, rem = [...inPlan].filter(id => !chosen.has(id)).length;
    return '<b>' + chosen.size + ' selected</b>' + (add || rem ? ' · ' + [add ? 'adds ' + add : '', rem ? 'removes ' + rem : ''].filter(Boolean).join(', ') : '');
  };
  const pname = pid === 'today' ? "What's on today" : S.db.plans[pid].name;
  openSheet('<h3>Add to ' + esc(pname) + '</h3><input id="pk_q" type="search" placeholder="Search tasks" autocomplete="off" aria-label="Search tasks">' +
    '<div class="pkchips" id="pk_chips">' + chips() + '</div><div id="pk_list" class="pklist">' + list() + '</div>' +
    '<div class="pkfoot"><span class="pkcnt" id="pk_cnt">' + foot() + '</span><button class="sec" data-pk="cancel">Cancel</button><button class="pri" data-pk="done">Done</button></div>');
  const sh = $('sheet'); sh.classList.add('pksheet'); sh.style.display = 'flex'; // MR-54: only the list scrolls; the footer stays on screen
  $('pk_q').oninput = e => { q = e.target.value; $('pk_list').innerHTML = list(); $('pk_chips').innerHTML = chips(); };
  sh.onclick = e => {
    const pr = e.target.closest('[data-pick]');
    if (pr) { const id = pr.dataset.pick; if (chosen.has(id)) chosen.delete(id); else chosen.add(id); pr.outerHTML = row(S.db.tasks[id]); $('pk_cnt').innerHTML = foot(); return; }
    const ch = e.target.closest('[data-pksec]');
    if (ch) { // MR-54: a chip jumps to its section (the list box scrolls, never the page)
      const L = $('pk_list'), sec = $('pks-' + ch.dataset.pksec);
      L.scrollTop = sec.offsetTop - L.offsetTop;
      sh.querySelectorAll('.pkchip').forEach(c => c.classList.toggle('on', c === ch)); return;
    }
    const b = e.target.closest('[data-pk]'); if (!b) return;
    closeSheet(); if (b.dataset.pk !== 'done') return;
    const add = [...chosen].filter(id => !inPlan.has(id)), rem = [...inPlan].filter(id => !chosen.has(id));
    if (!add.length && !rem.length) return;
    const now = new Date();
    act('plan-pick', () => {
      add.forEach(id => pid === 'today' ? C.todayAdd(S.db, S.viewDay, id, now) : C.addToPlan(S.db, pid, id, S.viewDay, now));
      rem.forEach(id => pid === 'today' ? C.todayRemove(S.db, S.viewDay, id, now) : C.removeFromPlan(S.db, pid, id, now));
    }, (add.length ? 'Added ' + add.length : '') + (add.length && rem.length ? ', ' : '') + (rem.length ? 'removed ' + rem.length : ''));
  };
}
function openPlanGoalSheet(taskId, pid) { // PLAN-21: "Goal for this plan" (own plans), plus remove and details
  const t = S.db.tasks[taskId], row = S.db.planRows[pid + '|' + taskId]; if (!t || !row) return;
  const unit = t.log === 'time' ? 'minutes' : t.log === 'count' ? (t.unit || 'units') : 'times';
  openSheet('<h3>' + esc(t.name) + '</h3><label>Goal for this plan (optional)</label><div class="inl"><input id="pg_t" type="number" min="1" inputmode="numeric" placeholder="none" value="' + (row.planGoal ? row.planGoal.target : '') + '"><span>' + esc(unit) + '</span></div>' +
    '<div class="hint">Finishes the task in this plan only.</div>' +
    '<div class="btns"><button class="sec" data-pg="clear">Remove goal</button><button class="pri" data-pg="save">Save</button></div>' +
    '<button class="sec wide" data-pg="moveto">↪️ Move to…</button><button class="sec wide" data-pg="remove">➖ Remove from this plan</button><button class="sec wide" data-pg="detail">ℹ️ Task details</button>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pg]'); if (!b) return;
    const k = b.dataset.pg, v = $('pg_t').value; closeSheet();
    if (k === 'save') act('plan-goal', () => C.setPlanGoal(S.db, pid, taskId, v, new Date()), +v > 0 ? '🎯 Goal for this plan: ' + (+v) + ' ' + unit : 'Goal removed');
    if (k === 'clear') act('plan-goal', () => C.setPlanGoal(S.db, pid, taskId, null, new Date()), 'Goal removed');
    if (k === 'moveto') openMoveTo(taskId, pid); // PLAN-27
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
  Object.assign(PG, { clone: cl, ph, offX: PG.g.x0 - r.left, offY: PG.g.y0 - r.top, tab: null, into: PG.from === 'also' ? null : PG.from });
  buzz(); // feedback that the drag has started
  try { row.setPointerCapture(PG.pid); } catch (err) { /* ignore */ }
}
function planDragMove(x, y) {
  PG.clone.style.left = (x - PG.offX) + 'px'; PG.clone.style.top = (y - PG.offY) + 'px';
  document.querySelectorAll('.ptab.drop').forEach(b => b.classList.remove('drop')); PG.tab = null;
  const el = document.elementFromPoint(x, y), tab = el && el.closest('.ptab[data-ptab]');
  if (tab && tab.dataset.ptab !== S.ptab) { tab.classList.add('drop'); PG.tab = tab.dataset.ptab; PG.ph.style.display = 'none'; return; } // PLAN-27
  PG.ph.style.display = '';
  const h4 = document.querySelector('#planlist h4.also');
  if (PG.from === 'also' && !(h4 && y < h4.getBoundingClientRect().top)) { PG.row.before(PG.ph); PG.into = null; return; } // still in Also available: no change
  const list = PG.from === 'also' ? 'today' : PG.from; PG.into = list;
  const items = planRowsIn(list).filter(c => c !== PG.row);
  const next = items.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
  if (next) { if (PG.ph.nextElementSibling !== next) next.before(PG.ph); return; }
  const last = items[items.length - 1];
  if (last) { if (last.nextElementSibling !== PG.ph) last.after(PG.ph); } else if (PG.from === 'also') h4.before(PG.ph);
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
  return { cur, drop };
}
function planPointerUp() {
  const action = C.gestureEnd(PG.g), { cur, drop } = planGestureEnd();
  if (action === 'drop') { dragJustEnded = Date.now(); if (drop) planDrop(cur, drop); return; }
  if (action === 'swipe-left' || action === 'swipe-right') { dragJustEnded = Date.now(); buzz(); planRowTap(cur.row); } // PLAN-27 on a phone
  // a tap is handled by the click that follows
}
function planDrop(cur, d) {
  const t = S.db.tasks[cur.id]; if (!t) return;
  const now = new Date(), day = S.viewDay;
  if (d.tab) {
    const name = d.tab === 'today' ? "What's on today" : (S.db.plans[d.tab] || {}).name;
    return act('plan-move', () => C.moveToPlan(S.db, cur.from, d.tab, t.id, day, now), (cur.from === 'also' ? '📋 Added to "' : '↪️ Moved to "') + name + '"');
  }
  if (cur.from === 'also') return act('today-add', () => { C.todayAdd(S.db, day, t.id, now); C.todayMove(S.db, day, t.id, d.before, now); }, '➕ Added "' + t.name + '" to today\'s list'); // PLAN-41
  const was = planRowsIn(d.list).map(r => r.dataset.prow), want = was.filter(id => id !== t.id);
  want.splice(d.before ? want.indexOf(d.before) : want.length, 0, t.id);
  if (want.join() === was.join()) return; // put back where it was
  if (d.list === 'today') act('today-move', () => C.todayMove(S.db, day, t.id, d.before, now)); // PLAN-26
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
function tabPointerUp() {
  const cur = tabGestureEnd();
  if (!cur.drag) return; // a tap: the click that follows opens the tab
  dragJustEnded = Date.now();
  if (cur.before === undefined) return;
  const ids = C.plansList(S.db).map(p => p.id), want = ids.filter(id => id !== cur.id);
  want.splice(cur.before ? want.indexOf(cur.before) : want.length, 0, cur.id);
  if (want.join() === ids.join()) return; // dropped where it was
  act('plan-order', () => C.movePlan(S.db, cur.id, cur.before, new Date()), '↔️ Moved "' + S.db.plans[cur.id].name + '"');
}
function openMoveTo(taskId, from) { // PLAN-27 "Move to…", the way without dragging
  const t = S.db.tasks[taskId]; if (!t) return;
  const opts = [{ id: 'today', name: "What's on today" }].concat(C.plansList(S.db)).filter(p => p.id !== from && !(from === 'also' && p.id === 'today'));
  openSheet('<h3>' + (from === 'also' ? 'Add' : 'Move') + ' "' + esc(t.name) + '" to</h3>' +
    (opts.length ? opts.map(p => '<button class="sec wide" data-mv="' + esc(p.id) + '">' + esc(p.name) + '</button>').join('') : '<div class="hint">No other plans yet.</div>') +
    '<div class="btns"><button class="sec" data-mv="">Cancel</button></div>');
  $('sheet').onclick = e => { const b = e.target.closest('[data-mv]'); if (!b) return; closeSheet(); if (b.dataset.mv) planDrop({ id: taskId, from }, { tab: b.dataset.mv }); };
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
function timerSave(st) { S.device.timer = st || null; try { localStorage.setItem(C.STORAGE.lsDevice, JSON.stringify(S.device)); } catch (e) { /* tiny; ignore */ } }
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
function timerPtsText(st) { // TMR-6 / TMR-12; during a Pomodoro overrun also the overtime points (TMR-14)
  const now = Date.now(), n = Math.floor(C.timerRatePoints(st, now) + 1e-9);
  if (!st.pomo) return plural(n, 'point') + ' so far';
  const ph = C.timerPhase(st, now), ot = ph.phase === 'work' && ph.ended ? Math.floor(ph.over / 60 * st.rate.amount / st.rate.per + 1e-9) : 0;
  return plural(n, 'point') + ' this session' + (ot ? ' · +' + ot + ' pts overtime' : '');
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
function renderTimerScreen(p, mode) {
  const st = S.device.timer, pomo = mode === 'pomo';
  const head = '<button class="back" data-tback="1">← Back</button><h3>' + (pomo ? '🍅 Pomodoro' : '⏱️ Stopwatch') + '</h3>'; // MR-19: Back returns where the timer screen was opened from
  const smode = st ? (st.plan ? 'plan' : st.mode) : null;
  if (mode === 'plan') { if (st && st.plan) return renderPlanTimer(p, st, '<button class="back" data-tback="1">← Back</button>'); S.more = 'menu'; S.tab = 'plan'; return render(); } // MR-23: a plan timer that ended some other way (another window) also lands on the Plan tab // MR-19: no "Plan timer" heading
  if (st && smode !== mode) { p.innerHTML = head + '<div class="fcard"><p>Stop timer first.</p><button class="pri wide" data-more="' + timerScreen(st) + '">Open the running timer</button></div>'; return; } // TMR-1
  if (st) { // TMR-6 / TMR-12: the running display
    const ph = st.pomo ? C.timerPhase(st, Date.now()) : null, work = !ph || ph.phase === 'work';
    p.innerHTML = head + '<div class="fcard trun">' +
      (ph ? '<div class="tphase">' + (work ? '🍅 Work' : '☕ Break') + '</div>' : '') +
      '<div class="tclock" id="t_clock">' + timerClock(st) + '</div>' +
      (ph ? '<div class="hint ttot" id="t_tot">' + pomoTotalsText(st) + '</div>' : '') +
      (ph && ph.ended ? '<button class="pri wide" data-sw="next">' + (work ? '☕ Break time! Tap to start' : '🍅 Back to work! Tap to start') + '</button>' : '') +
      (st.rate && work ? '<div class="tpts" id="t_pts">' + timerPtsText(st) + '</div>' : '') +
      '<div class="twork">Working on: <b>' + esc(timerName(st)) + '</b></div>' + '<div class="hint tpaused"' + (st.paused ? '' : ' style="visibility:hidden"') + '>Paused</div>' +
      '<div class="btns"><button class="sec" data-sw="' + (st.paused ? 'resume">▶ Resume' : 'pause">⏸ Pause') + '</button>' +
      (ph && !ph.ended ? '<button class="sec" data-sw="skip">' + (work ? '⏭ Skip to Break' : '⏭ Skip Break') + '</button>' : '') + // TMR-13
      '<button class="pri" data-sw="stop">⏹ Stop</button></div></div>';
    S.timerEnded = !!(ph && ph.ended);
    return;
  }
  const lens = S.device.pomoLens || { work: 25, brk: 5 }; // TMR-11: defaults 25 and 5, then the last ones used
  const d = S.tdraft = S.tdraft && S.tdraft.mode === mode ? S.tdraft : { mode, taskId: '', text: '', amount: '', per: '', work: String(lens.work), brk: String(lens.brk) };
  const opts = timerTasks().map(t => '<option value="' + esc(t.id) + '"' + (d.taskId === t.id ? ' selected' : '') + '>' + esc(t.name + ' (' + TYPE_LABEL[t.type] + ', ' + C.CAT_LABEL[t.category] + ')') + '</option>').join('');
  p.innerHTML = head + '<div class="fcard">' +
    (pomo ? '<div class="inl"><label>Work</label><input id="pm_w" type="number" min="1" inputmode="numeric" value="' + esc(d.work) + '"><span>min</span><label>Break</label><input id="pm_b" type="number" min="1" inputmode="numeric" value="' + esc(d.brk) + '"><span>min</span></div>' : '') +
    '<div id="sw_pick"><label>Task</label><select id="sw_task"><option value="">Choose a task…</option>' + opts + '</select></div>' +
    '<div id="sw_free"><label>Or type what you\'re working on</label><input id="sw_text" maxlength="80" autocomplete="off" value="' + esc(d.text) + '"><div id="sw_sug" class="sugs"></div></div>' +
    '<label>Points (optional)</label><div class="inl"><input id="sw_amt" type="number" min="0" inputmode="numeric" placeholder="pts" value="' + esc(d.amount) + '"><span>pts per</span>' +
    '<input id="sw_per" type="number" min="1" inputmode="numeric" placeholder="min" value="' + esc(d.per) + '"><span>min</span></div>' +
    '<div class="problems" id="sw_prob"></div><button class="pri wide" data-sw="start">▶ Start</button><div class="hint" id="sw_need">Select a task or describe activity</div></div>';
  const sync = () => { // TMR-2: choosing one hides the other; TMR-5: Start waits for one of them
    $('sw_pick').style.display = d.text.trim() ? 'none' : '';
    $('sw_free').style.display = d.taskId ? 'none' : '';
    const ready = !!(d.taskId || d.text.trim());
    p.querySelector('[data-sw="start"]').disabled = !ready; $('sw_need').style.display = ready ? 'none' : '';
    const q = d.text.trim().toLowerCase(); // TMR-3: up to 5 matching tasks
    $('sw_sug').innerHTML = q ? timerTasks().filter(t => t.name.toLowerCase().indexOf(q) >= 0).slice(0, 5).map(t => '<button type="button" class="sug" data-swsug="' + esc(t.id) + '">' + esc(t.name) + '</button>').join('') : '';
  };
  const pick = id => { // TMR-4: a time task's own rate fills the rate
    d.taskId = id; d.text = ''; $('sw_text').value = '';
    const t = S.db.tasks[id], r = t && t.log === 'time' && t.points && t.points.mode === 'rate' ? t.points : null;
    d.amount = r ? String(r.amount) : ''; d.per = r ? String(r.per) : ''; $('sw_amt').value = d.amount; $('sw_per').value = d.per;
    $('sw_task').value = id; sync();
  };
  $('sw_task').onchange = e => pick(e.target.value);
  $('sw_text').oninput = e => { d.text = e.target.value; sync(); };
  $('sw_amt').oninput = e => { d.amount = e.target.value; };
  $('sw_per').oninput = e => { d.per = e.target.value; };
  if (pomo) { $('pm_w').oninput = e => { d.work = e.target.value; }; $('pm_b').oninput = e => { d.brk = e.target.value; }; }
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
function timerAction(k) {
  if (syncTimer()) return timerChangedElsewhere(k === 'start');
  const st = S.device.timer, now = Date.now();
  if (k === 'start') {
    if (st) return toast('Stop timer first'); // TMR-1
    const d = S.tdraft || {}, a = String(d.amount || '').trim(), per = String(d.per || '').trim(), pomo = d.mode === 'pomo';
    if (!d.taskId && !String(d.text || '').trim()) return;
    if ((a !== '') !== (per !== '') || (a !== '' && !(+a > 0 && +per > 0))) { $('sw_prob').textContent = 'Fill in both points boxes, or neither'; return; } // TMR-4
    if (pomo && !(+d.work >= 1 && +d.brk >= 1)) { $('sw_prob').textContent = 'Work and break need at least 1 minute'; return; }
    if (pomo) S.device.pomoLens = { work: Math.round(+d.work), brk: Math.round(+d.brk) };
    timerSave(C.timerStart({ mode: pomo ? 'pomo' : 'stopwatch', taskId: d.taskId || null, name: d.taskId ? (S.db.tasks[d.taskId] || {}).name || '' : d.text, rate: a !== '' ? { amount: +a, per: +per } : null, work: d.work, brk: d.brk }, now));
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
  if (k === 'next') { const o = C.overrunOffer(st, now); if (o && !pomoAuto()) return openPhaseSheet(); return nextPhase(o ? o.minutes : null); } // "Tap to start" offers the longer phase too
  if (k === 'stop') { timerSave(C.timerPause(st, now)); render(); return st.plan ? finishTimer({}) : openStopQuestions(); } // a plan session's tasks were finished with Done
}
function openPhaseSheet() { // TMR-14 / TMR-15 / TMR-16: the end of a phase, with the overtime counter and the overrun offer
  const st = S.device.timer; if (!st || !st.pomo) return;
  S.phaseAsked = st.pomo.phaseStart;
  const work = st.pomo.phase === 'work';
  if (work) celebrate();
  openSheet('<h3>' + (work ? 'Time for a break! ' + C.fmtLong(Math.round(st.pomo.len * 60)) + ' of work done.' : 'Break\'s over! Ready to get back to work?') + '</h3>' +
    '<div class="tover" id="ph_over"></div>' + (work && st.rate ? '<div class="tpts" id="ph_pts"></div>' : '') + '<div id="ph_offer"></div>' +
    '<div class="btns"><button class="pri" data-ph="go">' + (work ? 'Start break' : 'Let\'s go!') + '</button></div>');
  phaseSheetTick();
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-ph]'); if (!b) return;
    const o = C.overrunOffer(S.device.timer, Date.now()); closeSheet();
    nextPhase(b.dataset.ph === 'long' || (b.dataset.ph === 'go' && pomoAuto()) ? (o ? o.minutes : null) : null);
  };
}
function phaseSheetTick() { // the overtime counter keeps counting until she starts the next phase
  const st = S.device.timer, ov = $('ph_over'); if (!st || !st.pomo || !ov) return;
  const now = Date.now(), ph = C.timerPhase(st, now), work = ph.phase === 'work', o = C.overrunOffer(st, now);
  ov.textContent = '+' + C.fmtClock(ph.over);
  const pp = $('ph_pts'); if (pp) { const n = Math.floor(ph.over / 60 * st.rate.amount / st.rate.per + 1e-9); pp.textContent = n ? '+' + n + ' pts overtime' : ''; }
  const key = o ? o.sec + '|' + pomoAuto() : '', box = $('ph_offer');
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.innerHTML = !o ? '' : pomoAuto() ? '<div class="hint">The next ' + (work ? 'break' : 'work time') + ' is ' + C.fmtLong(o.sec) + ' (adjusted automatically).</div>'
    : '<button class="sec wide" data-ph="long">Make the ' + (work ? 'break' : 'work time') + ' ' + C.fmtLong(o.sec) + ' (instead of ' + C.fmtLong(o.normal * 60) + ')</button>';
}
function openStopQuestions() { // TMR-7, TMR-8, TMR-17: a count, and "Mark … as complete?" (never for evergreen tasks)
  const st = S.device.timer, t = st.taskId && C.live(S.db.tasks[st.taskId]) ? S.db.tasks[st.taskId] : null;
  const count = !!t && t.log === 'count', ask = !!t && t.type !== 'evergreen';
  if (!count && !ask) return finishTimer({});
  const q = count ? 'How many ' + esc(t.unit || 'units') + ' did you complete on ' + esc(t.name) + '?' : '';
  const box = count ? '<input id="tq_n" type="number" min="1" inputmode="numeric" placeholder="' + esc(t.unit || 'units') + '">' : '';
  openSheet(ask ? '<h3>Mark ' + esc(t.name) + ' as complete?</h3>' + (count ? '<label>' + q + '</label>' + box : '') + '<div class="problems" id="tq_prob"></div>' +
      '<div class="btns"><button class="sec" data-tq="no">Not yet</button><button class="pri" data-tq="yes">Yes, done!</button></div>'
    : '<h3>' + q + '</h3>' + box + '<div class="problems" id="tq_prob"></div><div class="btns"><button class="sec" data-tq="none">None</button><button class="pri" data-tq="save">Save</button></div>');
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-tq]'); if (!b) return;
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
    openSheet('<h3>🎉 Great work!</h3><p class="tsum">You worked on ' + esc(name) + ' for ' + C.fmtLong(r.workSec) + (r.points ? ', earning ' + plural(r.points, 'point') : '') + '.</p>' +
      (st.pomo ? '<p class="tsum">🍅 ' + Math.floor(r.workSec / 60) + 'm working · ☕ ' + Math.floor(r.breakSec / 60) + 'm resting</p>' : '') +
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
  }
  const txt = timerClock(st);
  ['t_clock', 'tb_time'].forEach(id => { const el = $(id); if (el && el.textContent !== txt) el.textContent = txt; });
  const pt = $('t_pts'); if (pt) pt.textContent = timerPtsText(st);
  const tt = $('t_tot'); if (tt) { const s = pomoTotalsText(st); if (tt.textContent !== s) tt.textContent = s; }
}

// ---------------------------------------------------------------- timers (slice 3, step 3.4): the plan timer screen (PTMR-1..11)
const fmtShort = sec => { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60); return h ? h + 'h ' + m + 'm' : m ? m + 'm' : sec + 's'; };
function startPlanTimer(listId) { // PTMR-1 / MR-16: ▶ asks "Stopwatch or Pomodoro?" every time; nothing is remembered
  if (syncTimer()) return timerChangedElsewhere(true);
  if (S.device.timer) return toast('Stop timer first'); // TMR-1
  openSheet('<h3>Stopwatch or Pomodoro?</h3>' +
    '<button class="sec wide" data-pq="stopwatch">⏱️ Stopwatch</button>' +
    '<button class="sec wide" data-pq="pomo">🍅 Pomodoro</button>' +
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
  openSheet('<h3>🍅 Pomodoro</h3><div class="inl"><label>Work</label><input id="pq_w" type="number" min="1" inputmode="numeric" value="' + esc(lens.work) + '"><span>min</span>' +
    '<label>Break</label><input id="pq_b" type="number" min="1" inputmode="numeric" value="' + esc(lens.brk) + '"><span>min</span></div>' +
    '<div class="problems" id="pq_prob"></div><div class="btns"><button class="sec" data-pl="cancel">Cancel</button><button class="pri" data-pl="start">▶ Start</button></div>');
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
  if (p.mode === 'rate') parts.push('+' + C.planItemPoints(t, it) + ' pts');
  if (p.mode === 'fixed' && p.fixed > 0) parts.push('+' + p.fixed + ' pts when done');
  const unit = t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times', pr = planGoalRow(st, t.id, now);
  if (pr) parts.push('🎯 ' + pr.current + '/' + pr.goal.target + ' ' + unit + ' in this plan' + (pr.current >= pr.goal.target ? ' ✓' : '')); // MR-20: the plan goal wins
  else {
    const g = C.goalProgress(S.db, t, today(), new Date(), today());
    if (g) parts.push('🎯 ' + g.current + '/' + g.target + ' ' + unit + ' ' + PERIOD_WORDS[g.period] + (g.current >= g.target ? ' ✓' : ''));
  }
  return parts.join(' · ');
}
function planGoalRow(st, taskId, now) { // MR-20: the plan row (or today's row) with its own goal, its progress counting this session live
  C.setLive(C.liveFromTimer(S.db, st, now));
  const v = st.plan.listId === 'today' ? C.todayView(S.db, today()) : C.planView(S.db, st.plan.listId, today());
  const r = v && v.rows.concat(v.also || []).find(x => x.taskId === taskId);
  return r && r.goal ? r : null;
}
function planDoneShown(st) { // MR-18 (replaces PTMR-4's wait): Done is always there; it finishes the task even below its goal
  return !!S.db.tasks[st.plan.cur];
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
  let h = head + '<div class="fcard trun"><div class="twork">📋 <b>' + esc(P.name) + '</b></div>' +
    (ph ? '<div class="tphase">' + (work ? '🍅 Work' : '☕ Break') + '</div>' : '') +
    '<div class="tclock" id="t_clock">' + timerClock(st) + '</div>' +
    (ph ? '<div class="hint ttot" id="t_tot">' + pomoTotalsText(st) + '</div>' : '') + // MR-12 on the plan timer too
    (ph && ph.ended ? '<button class="pri wide" data-sw="next">' + (work ? '☕ Break time! Tap to start' : '🍅 Back to work! Tap to start') + '</button>' : '') +
    '<div class="hint tpaused"' + (st.paused ? '' : ' style="visibility:hidden"') + '>Paused</div>' +
    // MR-15: Pause / Stop right under the clock, as in the old app, so Stop is never below a long On deck list
    '<div class="btns ptctl"><button class="sec" data-sw="' + (st.paused ? 'resume">▶ Resume' : 'pause">⏸ Pause') + '</button>' +
    (ph && !ph.ended ? '<button class="sec" data-sw="skip">' + (work ? '⏭ Skip to Break' : '⏭ Skip Break') + '</button>' : '') +
    '<button class="pri" data-sw="stop">⏹ Stop</button></div>';
  if (cur) {
    const it = C.planItem(st, cur.id, now), done = planDoneShown(st, now);
    h += '<div class="ptcur"><div class="pt-name"><span class="dot cat-' + cur.category + '"></span>' + esc(cur.name) + '</div>' +
      '<div class="pt-clock" id="ptm_cur">' + C.fmtClock(it.sec) + '</div><div class="pt-meta" id="ptm_meta">' + esc(planCurMeta(st, now)) + '</div>' +
      '<div class="btns">' + (done ? '<button class="pri" data-pt="done">✅ Done</button>' : '') + (P.queue.length > 1 ? '<button class="sec" data-pt="skip">⏭ Skip</button>' : '') + '</div></div>';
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
  openSheet('<h3>How many ' + esc(t.unit || 'units') + ' did you complete on ' + esc(t.name) + '?</h3><input id="ptm_n" type="number" min="1" inputmode="numeric">' + // PTMR-5: a number is required
    '<div class="problems" id="ptm_prob"></div><div class="btns"><button class="sec" data-pn="cancel">Cancel</button><button class="pri" data-pn="save">Done</button></div>');
  $('ptm_n').focus();
  $('sheet').onclick = e => {
    const b = e.target.closest('[data-pn]'); if (!b) return;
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
      (st.pomo ? '<p class="tsum">🍅 ' + Math.floor(r.workSec / 60) + 'm working · ☕ ' + Math.floor(r.breakSec / 60) + 'm resting</p>' : '') +
      r.rows.map(x => { const t = S.db.tasks[x.taskId]; return '<div class="drow"><div><b>' + (x.done ? '✓ ' : '') + esc(x.name) + '</b><span>' + esc(t ? planItemLine(t, x) : '') + '</span></div></div>'; }).join('') +
      '<div class="btns"><button class="pri" data-ts="ok">Done</button></div>');
  }
  $('sheet').onclick = e => { if (e.target.closest('[data-ts]')) closeSheet(); };
}

// ---------------------------------------------------------------- Tasks tab
function ensureTasksShell() {
  const p = $('pane-tasks');
  if (p.dataset.ready) return;
  p.innerHTML = '<div id="chips"></div>' +
    '<input class="search" id="search" type="search" placeholder="Search tasks" autocomplete="off"><div id="tasklist"></div>';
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
  const F = S.F, v = C.buildTasksView(S.db, F, S.q, S.viewDay, { recurSort: S.device.recurSort });
  $('chips').innerHTML =
    '<div class="row">' + chip('cats', 'all', 'All', null, !F.cats.length && !F.archived) + C.CATS.map(k => chip('cats', k, CAT_ICON[k] + ' ' + C.CAT_LABEL[k], v.counts.cats[k], F.cats.indexOf(k) >= 0, 'c-' + k)).join('') + chip('archived', 'archived', ARCH_ICON + ' Archived', v.counts.archived, F.archived, 'arch') + '</div>' +
    '<div class="row">' + chip('types', 'all', 'All', null, !F.types.length) + C.TYPES.map(k => chip('types', k, TYPE_ICON[k] + ' ' + C.TYPE_LABEL[k], v.counts.types[k], F.types.indexOf(k) >= 0)).join('') + '</div>';
  let h = '';
  if (!F.archived) h += '<div class="topbtns"><button class="add" data-act="add">+ Add task</button><button class="quick" data-act="quick">⚡ Quick Log</button></div>';
  if (v.empty) { $('tasklist').innerHTML = h + '<div class="empty">No tasks match these filters.</div>'; return; }
  if (F.archived) { $('tasklist').innerHTML = h + v.list.map(x => card(x.task, x.state, { noSwipe: true })).join(''); return; }
  if (v.pinned.length) h += '<h4>📌 Pinned</h4><div class="bucket" data-bucket="pinned">' + v.pinned.map(x => card(x.task, x.state, { pinned: true })).join('') + '</div>';
  v.sections.forEach(sec => {
    if (v.showHeads) h += '<h4>' + TYPE_ICON[sec.type] + ' ' + esc(sec.label) + (sec.type === 'recurring' ? ' <button class="sortsw" data-act="sort">↕️ ' + (S.device.recurSort === 'due' ? 'by due' : 'custom') + '</button>' : '') + '</h4>';
    else if (sec.type === 'recurring') h += '<div class="sortline"><button class="sortsw" data-act="sort">↕️ ' + (S.device.recurSort === 'due' ? 'by due' : 'custom') + '</button></div>';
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
  if (r.items.length > 3) h += '<button class="more" data-expand="' + key + '">' + (open ? '▼ Show fewer' : '▶ ' + (r.items.length - 3) + ' more (' + r.skipped + ' skipped)') + '</button>';
  return h + '</div>';
}
function restWhy(t, s) {
  if (s.skipped) return '⏭️ skipped';
  if (s.hidden) return '🚫 not today';
  if (s.sleeping) return '💤 until ' + C.fmtMonthDay(t.sleepUntil);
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
  const n = s.sleeping ? dayN(t.sleepUntil) : t.type === 'daily' ? 1 : t.type === 'recurring' ? s.dueIn : null;
  return n == null || !(n > 0) ? restWhy(t, s) : '↻ ' + n + 'd';
}
function restCard(t, s) { // MR-32: one line like the old app: name (cut with …) and 🔥N on the left, the ↻ marker on the right, never cut
  const st = C.streak(S.db, t, S.viewDay);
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
  if (s.never) return '<span class="over">never completed</span>'; // LOOK-2: red, as the old app's --danger-dark
  if (!s.resting && (s.dueIn === 0 || (t.dueEarlyDay === vd && s.dueIn > 0))) return '<span class="due">Due today</span>'; // MORNING-TEST: "Due early" said "Due in 3 days"
  if (!s.resting && s.dueIn < 0) return '<span class="over">' + -s.dueIn + 'd overdue</span>';
  if (s.dueIn > 0) return 'Due in ' + s.dueIn + ' day' + (s.dueIn === 1 ? '' : 's');
  return '';
}
function infoLine(t, s, hasBar) {
  const out = [], td = today(), vd = S.viewDay;
  if (t.type === 'recurring') { const rs = recurringStatus(t, s); if (rs) out.push(rs); }
  if (s.dueDateIn != null && !s.finished) { // DUE-2
    const n = s.dueDateIn;
    out.push(n > 0 ? 'due in ' + n + ' day' + (n === 1 ? '' : 's') : n === 0 ? '<span class="due">due today</span>' : '<span class="over">overdue ' + -n + ' day' + (n === -1 ? '' : 's') + '</span>');
  }
  if (s.sleeping) out.push('💤 Sleeping until ' + esc(C.fmtMonthDay(t.sleepUntil)));
  if (t.type === 'recurring') out.push(t.repeat === 'weekdays' ? 'On ' + [1, 2, 3, 4, 5, 6, 0].filter(d => t.weekdays.indexOf(d) >= 0).map(d => WDS[d]).join(', ') : 'Every ' + t.cadenceDays + ' day' + (t.cadenceDays === 1 ? '' : 's'));
  const g = C.currentGoal(t);
  if (g && !hasBar) out.push('🎯 ' + esc(C.goalText(t))); // with a goal bar, the goal is in the bar's label
  const st = C.streak(S.db, t, vd);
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
  const stk = gp ? C.streak(S.db, t, S.viewDay) : 0;
  const gunit = t.log === 'time' ? 'min' : t.log === 'count' ? (t.unit || 'units') : 'times';
  const bar = gp ? '<div class="gbar"><div class="glbl"><span>' + gp.current + '/' + gp.target + ' ' + esc(gunit) + ' ' + PERIOD_WORDS[gp.period] + (stk ? ' · 🔥' + stk : '') + '</span><span>' + gp.pct + '%</span></div>' +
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
  const out = C.transact(S.db, label, fn);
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
  const v = S.ptab === 'today' ? C.todayView(S.db, S.viewDay) : C.planView(S.db, S.ptab, S.viewDay);
  return !!v && v.rows.length > 0 && v.rows.every(r => r.done);
}
function logIt(t, o) {
  let res;
  const wasDone = planOnScreenDone();
  const out = act('log', () => (res = C.logTask(S.db, t.id, o, S.viewDay, new Date())), null);
  if (!out || !res.ok) return;
  if (res.done || res.entry.done) celebrate();
  if (wasDone === false && planOnScreenDone()) planComplete(S.ptab === 'today' ? "What's on today" : S.db.plans[S.ptab].name); // PLAN-31, only when her tick finishes it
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
// MR-43 / HIST-19: the shared entry-edit popup (task detail's Recent lines now, History lines later). Time or amount, date and
// time, note; Save, Delete (at once, with Undo, no confirm) or Cancel. `after` runs when it closes, however it closes.
function openEntryEdit(entryId, after) {
  const e = S.db.entries[entryId]; if (!e || !C.live(e)) return;
  const t = e.taskId ? S.db.tasks[e.taskId] : null, td = today(), at = new Date(e.at), p2 = n => String(n).padStart(2, '0');
  const isTime = e.minutes > 0 || e.kind === 'timer' || (t && t.log === 'time'), isCount = e.count != null || (t && t.log === 'count');
  let h = '<h3>Edit entry</h3><div class="hint">' + esc(e.name || (t && t.name) || '') + ' · ' + esc(C.fmtDay(e.day, td)) + ' at ' + esc(at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) + '</div>';
  if (isTime) h += '<label>Time</label><div class="inl"><input id="ee_min" type="number" min="0" inputmode="numeric" value="' + (e.minutes || 0) + '"> min' + (e.seconds ? ' <span class="hint">(+' + e.seconds + ' s)</span>' : '') + '</div>';
  if (isCount) h += '<label>Amount</label><div class="inl"><input id="ee_cnt" type="number" min="0" inputmode="numeric" value="' + (e.count || 0) + '"> ' + esc(e.unit || (t && t.unit) || '') + '</div>';
  if (e.sessionId) h += '<div class="hint">Part of a plan session: its date and time stay with the session.</div>';
  else h += '<label>Date and time</label><div class="inl"><input id="ee_day" type="date" max="' + td + '" value="' + esc(e.day) + '"><input id="ee_time" type="time" value="' + p2(at.getHours()) + ':' + p2(at.getMinutes()) + '"></div>';
  h += '<label>Note</label><input id="ee_note" maxlength="200" placeholder="e.g. finished chapter 3" value="' + esc(e.note || '') + '">';
  h += '<div class="problems" id="ee_err"></div><div class="btns"><button class="sec danger" data-ee="del">🗑 Delete</button><button class="sec" data-ee="cancel">Cancel</button><button class="pri" data-ee="save">Save</button></div>';
  openSheet(h, after || null); S.detail = null; // nothing redraws task detail over the popup; `after` brings it back
  const val = id => { const el = $(id); return el ? el.value : undefined; };
  $('sheet').onclick = ev => {
    const b = ev.target.closest('[data-ee]'); if (!b) return;
    const k = b.dataset.ee, now = new Date();
    if (k === 'cancel') return closeSheet();
    if (k === 'del') { // HIST-15: at once, Undo on the toast; totals, goals and plan rows are worked out from the entries
      act('entry-delete', () => C.softDelete(S.db, 'entries', entryId, now), '🗑 Entry deleted');
      return closeSheet();
    }
    let out;
    try { out = C.transact(S.db, 'entry-edit', () => C.editEntry(S.db, entryId, { minutes: val('ee_min'), count: val('ee_cnt'), day: val('ee_day'), time: val('ee_time'), note: val('ee_note') }, now)); }
    catch (err) { console.error(err); toast('Something went wrong, nothing was changed'); return; }
    if (!out.result.ok) { $('ee_err').textContent = out.result.reason === 'gone' ? 'This entry was already deleted' : out.result.reason; return; }
    save(); render(); closeSheet();
    toast('✏️ Entry saved', { undo: () => doUndo(out.tx) });
  };
}
function singleAction(t) { const g = C.currentGoal(t); return t.type === 'evergreen' || (t.type === 'one-time' && g && g.period === 'total'); }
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
  const first = div.querySelector('input'); if (first) first.focus({ preventScroll: true });
  return div;
}
function openLogSheet(t) {
  const isTime = t.log === 'time', isCount = t.log === 'count', single = singleAction(t);
  const chips = (isTime || isCount) ? C.recentValues(S.db, t).map(v => '<button class="opt" data-qf="' + v + '">' + esc(isTime ? C.fmtMinutes(v) : v + ' ' + t.unit) + '</button>').join('') : '';
  let f = '';
  if (chips) f += '<div class="opts qf">' + chips + '</div>';
  if (isCount) f += '<label>How many ' + esc(t.unit || 'units') + '? <span class="req">required</span></label><input id="l_n" type="number" inputmode="numeric" min="1">';
  if (isTime) f += '<label>Time spent (optional)</label><div class="inl"><input id="l_h" type="number" inputmode="numeric" min="0" placeholder="h"><input id="l_m" type="number" inputmode="numeric" min="0" placeholder="min"></div>';
  if (!C.hasPoints(t)) f += '<label>Points (optional)</label><input id="l_p" type="number" inputmode="numeric" min="0" placeholder="Leave blank for none">';
  else if (t.points.mode === 'rate') f += '<div class="hint" id="l_prev"></div>';
  f += '<label>Note (optional)</label><input id="l_note" maxlength="200" placeholder="e.g. finished chapter 3">'; // NOTE-1
  const btns = t.log === 'done' ? '<button class="sec" data-l="cancel">Cancel</button><button class="pri" data-l="done">Done</button>'
    : single && t.type === 'one-time' ? '<button class="sec" data-l="cancel">Cancel</button><button class="sec" data-l="log">Log</button><button class="pri" data-l="fingoal"><span class="nowrap">Finished! 🎉</span></button>'
    : single ? '<button class="sec" data-l="cancel">Cancel</button><button class="pri" data-l="log">Log</button>'
      : '<button class="sec" data-l="work">Worked on it</button><button class="pri" data-l="fin"><span class="nowrap">Finished! 🎉</span></button>';
  const body = f + '<div class="hint">Will be recorded on: ' + esc(C.fmtDay(S.viewDay, today())) + '</div><div class="btns">' + btns + '</div>';
  const sh = openInlineLog(t, body);
  const closeSheet = closeInlineLog; // the handlers below close whichever form is open
  const vals = () => ({ minutes: isTime ? (+($('l_h') && $('l_h').value) || 0) * 60 + (+($('l_m') && $('l_m').value) || 0) : 0, count: isCount ? +$('l_n').value || 0 : 0, points: $('l_p') && $('l_p').value !== '' ? +$('l_p').value : null, note: $('l_note') ? $('l_note').value : '' });
  const refresh = () => {
    const v = vals();
    if ($('l_prev')) $('l_prev').textContent = '= ' + C.pointsFor(t, v) + ' points'; // LOG-7
    sh.querySelectorAll('[data-l="done"],[data-l="log"],[data-l="work"],[data-l="fin"],[data-l="fingoal"]').forEach(b => { b.disabled = isCount && !(v.count >= 1); }); // LOG-4
    const w = sh.querySelector('[data-l="work"]'); if (w && isTime && !(v.minutes > 0)) w.disabled = true; // review: "Worked on it" needs a time
    const lg = sh.querySelector('[data-l="log"]'); if (lg && isTime && t.type === 'one-time' && !(v.minutes > 0)) lg.disabled = true; // the same for a one-time total goal's "Log"
  };
  sh.oninput = refresh; refresh();
  sh.onclick = e => {
    const q = e.target.closest('[data-qf]');
    if (q) { // LOG-6
      const n = +q.dataset.qf;
      if (single) { const note = $('l_note') ? $('l_note').value : ''; closeSheet(); logIt(t, isTime ? { minutes: n, finish: true, note } : { count: n, finish: true, note }); return; }
      if (isTime) { $('l_h').value = Math.floor(n / 60) || ''; $('l_m').value = n % 60 || ''; } else $('l_n').value = n;
      refresh(); return;
    }
    const b = e.target.closest('[data-l]'); if (!b || b.disabled) return;
    if (b.dataset.l === 'cancel') { closeSheet(); return; }
    const v = vals(); closeSheet();
    logIt(t, Object.assign(v, { finish: b.dataset.l !== 'work', finishGoal: b.dataset.l === 'fingoal' }));
  };
}

// ---------------------------------------------------------------- Quick Log (TASK-44..46)
function openQuickLog() {
  const st = { cat: S.db.settings.lastCategory || 'growth', what: 'none' };
  const draw = () => {
    const keep = id => esc(($(id) || {}).value || '');
    openSheet('<h3>⚡ Quick Log</h3><label>What did you do?</label><input id="q_n" autocapitalize="sentences" value="' + keep('q_n') + '">' +
      '<label>Category</label>' + opts('cat', C.CATS.map(k => [k, C.CAT_LABEL[k]]), st.cat) +
      '<label>Log an amount (optional)</label>' + opts('what', [['none', 'No'], ['time', 'Time'], ['count', 'Count']], st.what) +
      (st.what === 'time' ? '<div class="inl"><input id="q_h" type="number" min="0" placeholder="h" value="' + keep('q_h') + '"><input id="q_m" type="number" min="0" placeholder="min" value="' + keep('q_m') + '"></div>' : '') +
      (st.what === 'count' ? '<div class="inl"><input id="q_c" type="number" min="1" placeholder="how many" value="' + keep('q_c') + '"><input id="q_u" placeholder="unit, e.g. pages" value="' + keep('q_u') + '"></div>' : '') +
      '<label>Points (optional)</label><input id="q_p" type="number" min="0" placeholder="Leave blank for none" value="' + keep('q_p') + '">' +
      '<label>Note (optional)</label><input id="q_note" maxlength="200" value="' + keep('q_note') + '">' +
      '<div class="hint">Will be recorded on: ' + esc(C.fmtDay(S.viewDay, today())) + '</div>' +
      '<div class="btns"><button class="sec" data-q="cancel">Cancel</button><button class="pri" data-q="go">Log it!</button></div>');
    const sh = $('sheet');
    const valid = () => { $('sheet').querySelector('[data-q="go"]').disabled = !$('q_n').value.trim(); };
    sh.oninput = valid; valid();
    sh.onclick = e => {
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
  const extra = t ? { repeat: t.repeat || 'interval', weekdays: (t.weekdays || []).slice(), dueDate: t.dueDate || '', steps: (t.steps || []).map(s => ({ id: s.id, text: s.text })), away: t.awayMode || 'keep', tab: 'basics' }
    : { repeat: 'interval', weekdays: [], dueDate: '', steps: [], away: 'keep', tab: 'basics' };
  return Object.assign(extra, formState0(t, g));
}
function formState0(t, g) {
  return t ? {
    name: t.name, cat: t.category, type: t.type, every: t.cadenceDays || 3, sleep: t.sleepUntil, group: t.group || '', newGroup: '', log: t.log, unit: t.unit,
    ptsMode: ptsModeFor(t.log, t.points.mode), fixed: t.points.fixed || '', amount: t.points.amount || '', per: t.points.per || '', goalOn: !!g, goalT: g ? g.target : '', goalP: g ? g.period : 'day',
    rem: t.reminder ? C.clone(t.reminder) : { on: false, time: '21:00', freq: t.type === 'recurring' ? 'recurring-due' : 'daily', days: [1, 2, 3, 4, 5], weekday: 1, dayOfMonth: 1, date: '' },
    showRem: !!(t.reminder && t.reminder.on), calcOpen: false
  } : {
    name: '', cat: S.db.settings.lastCategory || 'growth', type: 'one-time', every: 3, sleep: '', group: '', newGroup: '', log: 'done', unit: '', ptsMode: 'fixed', fixed: '', amount: '', per: '',
    goalOn: false, goalT: '', goalP: 'day', rem: { on: false, time: '21:00', freq: 'daily', days: [1, 2, 3, 4, 5], weekday: 1, dayOfMonth: 1, date: '' }, showRem: false, calcOpen: false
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
    if (v('r_freq') !== undefined) st.rem.freq = v('r_freq');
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
  let a = '';
  a += '<label>Group (optional)</label><select name="group" data-rerender="1"><option value="">No group</option>' + groups.map(g => '<option value="' + esc(g) + '"' + (g === st.group ? ' selected' : '') + '>' + esc(g) + '</option>').join('') + '<option value="__new"' + (st.group === '__new' ? ' selected' : '') + '>＋ New group…</option></select>';
  if (st.group === '__new') a += '<input name="newGroup" placeholder="New group name" value="' + esc(st.newGroup) + '">';
  if (st.type === 'one-time') a += '<label>Due date (optional)</label><input name="dueDate" type="date" value="' + esc(st.dueDate) + '">'; // DUE-1
  const periods = st.type === 'one-time' ? [['total', 'total']] : PERIODS;
  if (st.type === 'one-time' && st.goalP !== 'total') st.goalP = 'total';
  const gm = +st.goalT || 0;
  a += '<label>Goal (optional)</label><div class="inl">' + (st.log === 'time'
    ? '<input name="goalH" type="number" min="0" placeholder="h" value="' + (gm ? Math.floor(gm / 60) || '' : '') + '"><span>h</span><input name="goalM" type="number" min="0" max="59" placeholder="min" value="' + (gm ? gm % 60 || '' : '') + '"><span>min</span>'
    : '<input name="goalT" type="number" min="0" placeholder="' + (st.log === 'count' ? st.unit || 'amount' : 'times') + '" value="' + esc(st.goalT) + '">') + '<select name="goalP">' + periods.map(([v, l]) => '<option value="' + v + '"' + (v === st.goalP ? ' selected' : '') + '>' + l + '</option>').join('') + '</select></div>';
  if (st.type === 'one-time') a += '<label>Sleep until (optional)</label><input name="sleep" type="date" value="' + esc(st.sleep) + '">';
  if (st.type === 'recurring') a += '<label>While I\'m away</label><select name="away"><option value="keep"' + (st.away !== 'pause' ? ' selected' : '') + '>Keeps its schedule</option><option value="pause"' + (st.away === 'pause' ? ' selected' : '') + '>Pauses while I\'m away</option></select>'; // AWAY-3
  a += reminderHtml(st);
  // MR-43: in task detail the live checklist (tick, rename, ✕, ⋮⋮, + Add step) sits in Advanced; it is the detail's only checklist
  const dt = mode === 'edit' && st.taskId ? S.db.tasks[st.taskId] : null;
  if (dt) { const ss = C.stepsState(S.db, dt, S.viewDay); a += '<h4>Steps' + (ss.length ? ' · ' + ss.filter(x => x.done).length + '/' + ss.length : '') + '</h4>' + checklistHtml(dt, 'detail'); }
  if (mode !== 'edit') a += '<label>Checklist (optional)</label><div class="steps-ed">' + st.steps.map((s, i) => '<div class="steprow" data-si="' + i + '"><span class="shandle" aria-label="Drag to reorder">⋮⋮</span><input name="step_' + i + '" value="' + esc(s.text) + '" placeholder="Step"><button type="button" class="opt" data-sdel="' + i + '" aria-label="Remove step">✕</button></div>').join('') +
    '</div><button type="button" class="link" data-f="addstep">+ Add step</button>'; // CHK-1
  h += '<label>What do you log?</label>' + opts('log', [['done', 'Just done'], ['time', 'Time'], ['count', 'Count']], st.log);
  if (st.log === 'count') h += '<label>Count unit</label><input name="unit" placeholder="e.g. pages" value="' + esc(st.unit) + '">';
  st.ptsMode = ptsModeFor(st.log, st.ptsMode);
  h += '<label>Points (optional)</label>' + (st.log === 'done' ? '' : opts('ptsMode', [['fixed', 'Fixed'], ['rate', 'Per ' + (st.log === 'time' ? 'time' : 'count')]], st.ptsMode)); // PTF-1: there is no "None" option; empty boxes mean no points
  if (st.ptsMode === 'fixed') h += '<div class="inl"><input name="fixed" type="number" min="0" placeholder="10" value="' + esc(st.fixed) + '"> pts</div>';
  if (st.ptsMode === 'rate') h += '<div class="inl"><input name="amount" type="number" min="0" placeholder="5" value="' + esc(st.amount) + '"> pts per <input name="per" type="number" min="1" placeholder="' + (st.log === 'time' ? 15 : 10) + '" value="' + esc(st.per) + '"> ' + esc(unit) + '</div>';
  {
    h += '<div class="hint" data-prev="1">' + esc(pointsPreview(st)) + '</div>';
    h += '<button type="button" class="link" data-f="calc">💡 ' + (st.calcOpen ? 'Hide calculator' : 'Suggest points') + '</button>';
    if (st.calcOpen) h += '<div class="calc"><div class="inl"><input name="c_min" type="number" min="0" placeholder="minutes" value="30"> min</div>' +
      // MR-26: the old app's labels and order exactly ("3 – Moderate"), 3 selected by default
      '<label>Annoyance</label><select name="c_ann">' + ['Breeze', 'Mild', 'Moderate', 'Draining', 'Agonizing'].map((l, i) => '<option value="' + (i + 1) + '"' + (i === 2 ? ' selected' : '') + '>' + (i + 1) + ' – ' + l + '</option>').join('') + '</select>' +
      '<label>Importance</label><select name="c_imp">' + ['Nice-to-have', 'Helpful', 'Important', 'Urgent', 'Critical'].map((l, i) => '<option value="' + (i + 1) + '"' + (i === 2 ? ' selected' : '') + '>' + (i + 1) + ' – ' + l + '</option>').join('') + '</select>' +
      '<div class="inl"><span class="hint" data-sugg="1"></span><button type="button" class="opt" data-f="usecalc">Use it</button></div></div>';
  }
  // ADV-1: every pane is always in the page and a tab switch only shows/hides them, so nothing typed is lost.
  // MR-43: task detail adds a third tab, Recent, with the latest entries (tap one to edit or delete it).
  const tab = st.tab === 'adv' || (st.tab === 'recent' && dt) ? st.tab : 'basics';
  const probs = formProblems(st);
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
// PTF-1: "Just done" tasks only have Fixed; time and count tasks default to Per time / Per count
function ptsModeFor(log, mode) { return log === 'done' ? 'fixed' : mode === 'fixed' ? 'fixed' : 'rate'; }
function pointsPreview(st) { // ADD-10; empty boxes mean no points (PTF-1)
  if (st.ptsMode === 'fixed') return +st.fixed > 0 ? 'So each time = ' + (+st.fixed) + ' pts' : 'No points';
  if (!(+st.amount > 0) && !(+st.per > 0)) return 'No points';
  if (!(+st.per > 0)) return '';
  const r = +st.amount / +st.per;
  return st.log === 'time' ? 'So 1 hour = ' + Math.floor(r * 60) + ' pts' : 'So 20 ' + (st.unit || 'units') + ' = ' + Math.floor(r * 20) + ' pts';
}
function reminderHtml(st) { // ADD-12: stored now, sent in the reminders slice
  const r = st.rem, [hh, mm] = (r.time || '21:00').split(':'), h24 = +hh, h12 = h24 % 12 || 12;
  let h = '<label><input type="checkbox" data-f="remon"' + (r.on ? ' checked' : '') + '> 🔔 Reminder (optional)</label>';
  if (!r.on) return h;
  h += '<div class="rem">' + (st.type === 'recurring' ? '<div class="hint">Remind me when this becomes due again, at:</div>' : '') +
    '<div class="inl"><select name="r_time_h">' + [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(x => '<option' + (x === h12 ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>' +
    '<select name="r_time_m">' + ['00', '15', '30', '45'].map(x => '<option' + (x === mm ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>' +
    '<select name="r_time_ap"><option' + (h24 < 12 ? ' selected' : '') + '>AM</option><option' + (h24 >= 12 ? ' selected' : '') + '>PM</option></select></div>';
  if (st.type !== 'recurring') {
    h += '<select name="r_freq" data-rerender="1">' + [['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['once', 'One-time']].map(([v, l]) => '<option value="' + v + '"' + (r.freq === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>';
    if (r.freq === 'daily') h += '<div class="opts wd">' + ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((l, i) => '<button type="button" class="opt' + (r.days.indexOf(i) >= 0 ? ' on' : '') + '" data-wd="' + i + '">' + l + '</button>').join('') + '</div>';
    if (r.freq === 'weekly') h += '<select name="r_weekday">' + ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((l, i) => '<option value="' + i + '"' + (r.weekday === i ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>';
    if (r.freq === 'monthly') { const o = [['1', 'First day']]; for (let d = 2; d <= 31; d++) o.push([String(d), 'Day ' + d]); o.push(['last', 'Last day']); h += '<select name="r_dom">' + o.map(([v, l]) => '<option value="' + v + '"' + (String(r.dayOfMonth) === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>'; }
    if (r.freq === 'once') h += '<input name="r_date" type="date" value="' + esc(r.date) + '">';
  }
  return h + '</div>';
}
function bindForm(box, st, mode, onChange) {
  // redraw(false) after a handler has just changed st itself: re-reading the old inputs first would overwrite that change
  const redraw = read => { if (read !== false) readForm(st, box); box.innerHTML = formHtml(st, mode); after(); };
  const after = () => {
    const probs = formProblems(st);
    if (onChange) onChange(probs);
    const sugg = box.querySelector('[data-sugg]');
    if (sugg) { const m = +box.querySelector('[name="c_min"]').value || 0, a = +box.querySelector('[name="c_ann"]').value, i = +box.querySelector('[name="c_imp"]').value; sugg.textContent = 'Suggested: ' + Math.round(m / 15 * a + i) + ' pts'; sugg.dataset.val = Math.round(m / 15 * a + i); } // ADD-9
  };
  box.oninput = e => {
    readForm(st, box);
    const prev = box.querySelector('[data-prev]'); if (prev) prev.textContent = pointsPreview(st);
    const pr = box.querySelector('.problems'); const probs = formProblems(st); if (pr) pr.textContent = probs[0] || '';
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
      const k = o.parentNode.dataset.key; st[k] = o.dataset.v;
      if (k === 'log') st.ptsMode = st.log === 'done' ? 'fixed' : 'rate'; // PTF-1 defaults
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
    sleepUntil: st.type === 'one-time' ? st.sleep || '' : '', awayMode: st.type === 'recurring' && st.away === 'pause' ? 'pause' : 'keep', group, log: st.log, unit: st.log === 'count' ? String(st.unit).trim() : '', points, goal,
    reminder: st.rem.on ? Object.assign({}, st.rem, { freq: st.type === 'recurring' ? 'recurring-due' : st.rem.freq }) : (st.rem.on === false && st.hadRem ? Object.assign({}, st.rem, { on: false }) : null)
  };
}
function openAdd(cat) {
  const st = formState(null); if (cat) st.cat = cat;
  openSheet('<h3>New task</h3><div id="f_box"></div><div class="btns"><button class="sec" data-a="cancel">Cancel</button><button class="pri" data-a="add">Add</button></div>');
  const box = $('f_box');
  const ctl = bindForm(box, st, 'add', probs => { $('sheet').querySelector('[data-a="add"]').disabled = probs.length > 0; });
  $('sheet').querySelector('.btns').onclick = e => {
    const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
    if (b.dataset.a === 'cancel') return closeSheet(); // ADD-15
    ctl.read(); if (formProblems(st).length) return;
    const f = fieldsFrom(st); closeSheet();
    act('add', () => C.addTask(S.db, f, new Date()), 'Added "' + f.name + '"'); // ADD-14, ADD-X1: the form just closes; no "Add another"
  };
}

// ---------------------------------------------------------------- Task detail (DET-1..24)
function refreshDetail() { if (S.detail && S.db.tasks[S.detail.id] && C.live(S.db.tasks[S.detail.id])) drawDetail(); }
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
    const sk = C.streak(S.db, t, vd);
    if (g) h += '<div class="kv">🎯 Goal: ' + esc(C.goalText(t)) + (['day', 'week', 'month', 'year'].indexOf(g.period) >= 0 ? ' · 🔥 ' + sk + ' streak' : '') + '</div>';
    else if (t.type === 'daily') h += '<div class="kv">🔥 ' + sk + ' day streak</div>';
    const gp = C.goalProgress(S.db, t, vd, new Date(), td);
    if (gp) h += '<div class="pbar big' + (gp.met ? ' met' : '') + '"><i style="width:' + gp.pct + '%"></i></div><div class="hint">' + esc(gp.label) + ': ' + esc(t.log === 'time' ? C.fmtMinutes(gp.current) + ' of ' + C.fmtMinutes(gp.target) : t.log === 'count' ? gp.current + ' of ' + gp.target + ' ' + t.unit : gp.current + ' of ' + gp.target + ' times') + ' (' + gp.pct + '%)' + (gp.met ? ' ✓' : '') + '</div>';
    h += '<div class="kv">Last: ' + esc(C.lastLabel(C.lastInfo(S.db, t, vd), td)) + '</div>';
  }
  // MR-43 order: stat boxes → goal and Last → Skip / Not today → graph or calendar → Edit (Basics / Advanced with Steps / Recent) → action row
  if (t.type === 'daily' || g) h += '<button class="sec wide" data-d="skip">' + (s.skipped ? '⏭️ Skipped today (tap to undo)' : '⏭️ Skip today (keeps streak)') + '</button>'; // DET-10
  if (!(t.type === 'recurring' && s.resting && !s.hidden)) h += '<button class="sec wide" data-d="hide">' + (s.hidden ? '🚫 Hidden today (tap to undo)' : '🚫 Not today') + '</button>'; // DET-11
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
      if (t.type === 'one-time') act('early', () => C.update(S.db, 'tasks', t.id, { sleepUntil: '' }, now), '📅 Awake today');
      else act('early', () => C.update(S.db, 'tasks', t.id, { dueEarlyDay: vd }, now), '📅 Due today!');
      return closeSheet();
    }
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
function ib(k, icon, on, label, danger) { return '<button data-d="' + k + '" aria-label="' + label + '" title="' + label + '" class="ib' + (on ? ' on' : '') + (danger ? ' danger' : '') + '">' + icon + '</button>'; }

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
    let cal = ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(w => '<div class="cw">' + w + '</div>').join('');
    for (let i = 0; i < (C.weekday(days[0]) + 6) % 7; i++) cal += '<div></div>';
    days.forEach((k, i) => { cal += '<div class="cd' + (done.has(k) ? ' on' : '') + (k === vd ? ' view' : '') + '">' + (i + 1) + '</div>'; });
    return h + '<div class="cal">' + cal + '</div>';
  }
  const val = cs => (t.log === 'done' ? cs.reduce((s, c) => s + c.done, 0) : C.valueOf(t, cs));
  const bars = days.map(k => val(on(k)));
  const gp = g ? g.period : '', gN = g ? g.target : 0, dayGoal = gp === 'day', runGoal = gp === 'week' || gp === 'month';
  let cum = null;
  if (runGoal) { // running total per period; weeks restart on Monday and include days from the previous month
    cum = []; let sum = gp === 'week' ? val(all.filter(c => c.day >= C.weekStart(days[0]) && c.day < days[0])) : 0;
    days.forEach((k, i) => { if (gp === 'week' && i > 0 && C.weekday(k) === 1) sum = 0; sum += bars[i]; cum.push(sum); });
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
    days.forEach((k, i) => { if (gp === 'week' && i > 0 && C.weekday(k) === 1) { segs.push(seg); seg = []; } seg.push(i); });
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
  if (S.more === 'settings') return renderSettings(p);
  if (S.more === 'deleted') return renderDeleted(p);
  if (S.more === 'stopwatch') return renderTimerScreen(p, 'stopwatch');
  if (S.more === 'pomodoro') return renderTimerScreen(p, 'pomo');
  if (S.more === 'plantimer') return renderTimerScreen(p, 'plan');
  const later = [ 'Techniques', 'Metrics', 'Insights', 'Achievements'];
  p.innerHTML = '<div class="menu">' +
    [['stopwatch', 'stopwatch', '⏱️ Stopwatch', 'Time a task or anything else'], ['pomo', 'pomodoro', '🍅 Pomodoro', 'Work and break in turns']].map(([m, k, n, d]) => { // TMR-1
      const st = S.device.timer;
      return st && (st.plan || st.mode !== m) ? '<div class="mi off"><b>' + n + '</b><span>Stop timer first</span></div>'
        : '<button class="mi" data-more="' + k + '"><b>' + n + '</b><span>' + (st ? 'Running…' : d) + '</span></button>';
    }).join('') +
    '<button class="mi" data-more="deleted"><b>🗑 Recently deleted</b><span>Deleted things, kept for 7 days</span></button>' +
    '<button class="mi" data-more="settings"><b>⚙️ Settings</b><span>Day reset hour, import from the old app, version</span></button>' +
    later.map(n => '<div class="mi off"><b>' + n + '</b><span>Coming in a later slice</span></div>').join('') + '</div>';
}
function renderSettings(p) {
  const rh = S.db.settings.resetHour, hours = []; for (let i = 0; i <= 11; i++) hours.push(i);
  const lbl = i => (i === 0 ? '12am (midnight)' : i + 'am');
  let h = '<button class="back" data-more="menu">← Back</button><h3>Settings</h3>' +
    '<div class="fcard"><b>Timers</b><label class="chk"><input type="checkbox" id="s_pauto"' + (S.db.settings.pomoAutoExtend ? ' checked' : '') + '> Always adjust the next phase automatically</label><div class="hint">Pomodoro: running over lengthens the next phase, skipping early shortens it, without asking.</div></div>' + // SET-9
    '<div class="fcard"><b>Day</b><label>A new day starts at</label><select id="s_reset">' + hours.map(i => '<option value="' + i + '"' + (i === rh ? ' selected' : '') + '>' + lbl(i) + '</option>').join('') + '</select>' +'</div>' +
    '<div class="fcard"><b>Data</b><label>Import a backup from the old app</label><input type="file" id="s_file" accept=".json,application/json">' +'<div id="s_prev"></div></div>' +
    '<div class="fcard"><b>Backups</b>' +
    (S.backupNote ? '<div class="banner err">' + esc(S.backupNote) + '</div>' : '') +
    (!Backups.idb ? '<div class="hint">Backups aren\'t available in this browser.</div>'
      : S.backups.length ? S.backups.map(b => '<div class="drow"><div><b>' + esc(C.fmtDay(b.day, today())) + '</b><span>' + (b.reason ? 'Before ' + (b.reason === 'import' ? 'an import' : 'a restore') + ' · ' : '') + b.tasks + ' tasks · ' + b.entries + ' entries</span></div><button class="opt" data-bak="' + esc(b.id) + '">Restore</button></div>').join('')
        : '<div class="hint">No backups yet.</div>') + '<div id="s_rest"></div></div>' +
    '<div class="fcard"><div class="hint">Storage: ' + (Store.mode === 'idb' ? 'this device (IndexedDB)' : Store.mode === 'ls' ? 'this device (fallback storage, smaller)' : 'not saving') + '</div><div class="hint">' + esc(C.APP_NAME) + ' version ' + esc(C.VERSION) + '</div></div>';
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
  box.innerHTML = '<div class="preview"><b>This backup has:</b><ul><li>' + v.tasks + ' tasks</li><li>' + v.entries + ' history entries</li><li>' + v.metrics + ' metrics, ' + v.plans + ' saved plans</li>' +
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
  C.dayChange(S.db, new Date());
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
  C.dayChange(S.db, new Date()); saveAll(); S.viewDay = today(); render();
  toast('🗄 Restored the backup from ' + C.fmtDay(P.meta.day, today()), { undo: () => { S.db = prev; saveAll(); render(); toast('↩️ Restore undone'); } });
}
function renderDeleted(p) {
  const r = C.recentlyDeleted(S.db, new Date());
  const row = (kind, x) => '<div class="drow"><div><b>' + esc(x.name || '(entry)') + '</b><span>' + esc(kind === 'tasks' ? 'Task' : 'History entry · ' + C.fmtDay(x.day, today())) + '</span></div><button class="opt" data-restore="' + kind + ':' + esc(x.id) + '">Restore</button></div>';
  p.innerHTML = '<button class="back" data-more="menu">← Back</button><h3>Recently deleted</h3>' +
    (r.tasks.length ? '<h4>Tasks</h4>' + r.tasks.map(x => row('tasks', x)).join('') : '') +
    (r.entries.length ? '<h4>History entries</h4>' + r.entries.map(x => row('entries', x)).join('') : '') +
    (!r.tasks.length && !r.entries.length ? '<div class="empty">Nothing deleted in the last 7 days.</div>' : '');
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
  lastPointerType = e.pointerType || 'mouse';
  if (e.button === 2) return;
  const chipEl = e.target.closest('.chip');
  if (chipEl) { chipDown(chipEl); return; }
  const sd = e.target.closest('[data-sdrag]');
  if (sd) { stepDragStart(e, sd.dataset.sdrag); return; }
  const pd = e.target.closest('[data-pdrag]');
  if (pd) { stepDragStart(e, pd.dataset.pdrag, true); return; }
  if (e.target.closest('.steplist, .inlog')) return; // the checklist and the log form never start a card gesture
  const ptabEl = e.target.closest('#pane-plan .ptab[data-ptab]');
  if (ptabEl) { if (e.button === 0 && ptabEl.dataset.ptab !== 'today') tabDown(e, ptabEl); return; } // MR-46
  const prw0 = e.target.closest('#planlist .prow');
  if (prw0) { if (e.button === 0 && !e.target.closest('button,input,select,a,label,.steplist')) planDown(e, prw0); return; } // PLD-1; MR-38: the row's checklist is not a row gesture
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
  } else box = el && G.bucket.contains(el) ? G.bucket : G.box; // off the list: keep the gap where it was going, like the old app
  G.box = box; G.ph.style.display = '';
  const inGroup = box !== G.bucket;
  const items = [...box.children].filter(c => c !== G.sw && c !== G.ph && dragItem(c, inGroup));
  const next = items.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
  if (next) { if (G.ph.nextElementSibling !== next) box.insertBefore(G.ph, next); return; }
  const last = items[items.length - 1];
  if (last) last.after(G.ph); else if (inGroup) box.querySelector(':scope > .gh').after(G.ph); else box.appendChild(G.ph);
}
function onPointerMove(e) {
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
function onTouchMove(e) { if ((G && G.g.mode === 'drag') || (PG && PG.g.mode === 'drag') || (TG && TG.drag)) e.preventDefault(); }
function endGesture() {
  const cur = G; G = null;
  clearTimeout(cur.timer);
  if (cur.clone) cur.clone.remove();
  if (cur.ph) cur.ph.remove();
  cur.sw.style.display = '';
  clearMarks();
  if (cur.cardEl) { cur.cardEl.style.transition = 'transform .2s'; cur.cardEl.style.transform = ''; }
  cur.sw.querySelectorAll('.lay').forEach(l => { l.style.opacity = 0; });
  return cur;
}
function onPointerUp(e) {
  if (SD) return stepDragEnd(e);
  if (TG) return tabPointerUp(e);
  if (PG) return planPointerUp(e);
  if (!G) return;
  const action = C.gestureEnd(G.g);
  const dropAt = action === 'drop' && G.clone ? placeholderTarget() : null;
  const cur = endGesture();
  const t = S.db.tasks[cur.id];
  if (action === 'drop') { dragJustEnded = Date.now(); if (dropAt) doDrop(t, dropAt); return; }
  if (action === 'tap') { if (Date.now() - dragJustEnded > AFTER_DROP_MS) openDetail(cur.id); return; } // TASK-28, MN-5, C10
  if (cur.sw.dataset.noswipe || cur.sw.dataset.resting) return;
  if (action === 'swipe-right') { buzz(); addToPlan(t); } // TASK-30
  if (action === 'swipe-left') { buzz(); togglePin(t); } // TASK-31
}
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
  if (tgt.kind === 'grp') { act('group', () => C.setGroup(S.db, me.id, tgt.name, new Date()), 'Moved to group "' + tgt.name + '"'); return; }
  act('move', () => {
    if (tgt.group !== null && C.groupKey(me.group) !== C.groupKey(tgt.group)) C.update(S.db, 'tasks', me.id, { group: tgt.group || '' }); // TASK-35
    C.reorder(S.db, me.id, tgt.t.id, tgt.after, tgt.pinned, new Date()); // writes the moved task only (TASK-36, no C11)
  }, null);
}
// chips: tap switches, long-press adds (TASK-4)
let lp = null, lpFired = false;
function chipDown(el) { lpFired = false; clearTimeout(lp); if (el.dataset.pcat || el.dataset.key === 'all' || el.dataset.row === 'archived') return; lp = setTimeout(() => { lpFired = true; buzz(); chipAct(el, true); }, 500); }
function chipAct(el, multi) { S.F = C.applyChip(S.F, el.dataset.row, el.dataset.key, multi); renderTasksBody(); }

// ---------------------------------------------------------------- one delegated click handler
function onClick(e) {
  if (!e.target.closest('#ctx')) hideCtx();
  const t = e.target;
  if (t.closest('#sheet-bg')) return closeSheet(); // NAV-7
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
  const chipEl = t.closest('.chip');
  if (chipEl) { clearTimeout(lp); if (lpFired) { lpFired = false; return; } chipAct(chipEl, e.ctrlKey || e.metaKey); return; }
  const nav = t.closest('#nav button');
  if (nav) {
    if (nav.dataset.tab === S.tab) { window.scrollTo(0, 0); if (S.tab === 'more') S.more = 'menu'; } // NAV-5
    S.tab = nav.dataset.tab; render(); return;
  }
  const day = t.closest('[data-day]');
  if (day && !day.disabled) return setViewDay(C.addDays(S.viewDay, +day.dataset.day));
  if (t.closest('[data-back-today]')) return setViewDay(today());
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
  const swb = t.closest('[data-sw]'); if (swb) return timerAction(swb.dataset.sw);
  const ptb = t.closest('[data-pt]'); if (ptb) return planTimerAction(ptb.dataset.pt, ptb.dataset.id);
  if (t.closest('[data-prun]')) return startPlanTimer(S.ptab); // PTMR-1 (PLD-4 ends: ▶ is shown now)
  if (t.closest('#tbar')) { S.timerFrom = { tab: S.tab, more: S.more }; S.tab = 'more'; S.more = timerScreen(S.device.timer); return render(); } // TBAR-3
  if (t.closest('[data-tback]')) { const f = S.timerFrom || { tab: 'more', more: 'menu' }; S.timerFrom = null; S.tab = f.tab; S.more = f.tab === 'more' && f.more && !/^(stopwatch|pomodoro|plantimer)$/.test(f.more) ? f.more : 'menu'; return render(); } // MR-19: More reopens on its menu later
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
    if (a.dataset.act === 'sort') { S.device.recurSort = S.device.recurSort === 'due' ? 'custom' : 'due'; saveDevice(); return renderTasksBody(); } // TASK-17
  }
  const gs = t.closest('[data-gskip]'); if (gs) return groupMarks(gs.dataset.gskip, 'skip');
  const ghd = t.closest('[data-ghide]'); if (ghd) return groupMarks(ghd.dataset.ghide, 'hide');
  const gh = t.closest('[data-gh]');
  if (gh && Date.now() - dragJustEnded > 150) { const k = gh.dataset.gh; if (S.device.collapsed[k]) delete S.device.collapsed[k]; else S.device.collapsed[k] = 1; saveDevice(); return renderTasksBody(); } // TASK-38
  const ex = t.closest('[data-expand]'); if (ex) { S.expanded[ex.dataset.expand] = !S.expanded[ex.dataset.expand]; return renderTasksBody(); }
  const mo = t.closest('[data-more]'); if (mo) { if (/^(stopwatch|pomodoro|plantimer)$/.test(mo.dataset.more)) S.timerFrom = { tab: 'more', more: S.more }; S.more = mo.dataset.more; renderMore(); return renderTimerBar(); } // MR-19: the bar follows too
  const rs = t.closest('[data-restore]');
  if (rs) { const [coll, id] = rs.dataset.restore.split(':'); const out = act('restore', () => C.restore(S.db, coll, id, new Date()), 'Restored'); void out; return; }
  const bk = t.closest('[data-bak]');
  if (bk) { showRestorePreview(bk.dataset.bak); return; }
  const rp = t.closest('[data-rest]');
  if (rp) { if (rp.dataset.rest === 'go') doRestore(); else { S.restorePreview = null; $('s_rest').innerHTML = ''; } return; }
  const imp = t.closest('[data-imp]');
  if (imp) { if (imp.dataset.imp === 'go') doImport(); else { S.importPreview = null; showImportPreview(); } }
}
function onChange(e) {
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
  const chipEl = e.target.closest('.chip'); if (chipEl) { e.preventDefault(); return; }
  const sw = e.target.closest('.sw[data-id]');
  if (!sw) return;
  if (lastPointerType !== 'mouse' || G) { e.preventDefault(); return; } // a touch long-press is a drag, not a menu
  if (sw.dataset.noswipe || sw.dataset.resting) return;
  e.preventDefault(); showCtx(S.db.tasks[sw.dataset.id], e.clientX, e.clientY);
}

// ---------------------------------------------------------------- day reset and coming back (DAY-5, DAY-8, DAY-12)
function checkDay() {
  if (!S.db) return;
  const now = new Date(), r = C.dayChange(S.db, now);
  if (r.ran) { save(); S.viewDay = today(); render(); maybeBackup(); }
  // MR-44: hourly-goal tasks come back at the start of each hour, so the screen is redrawn when the hour turns,
  // but never in the middle of a drag or an open log form
  const hr = now.getHours();
  if (S.lastHour !== undefined && S.lastHour !== hr && !r.ran && !G && !PG && !inlineLog && S.viewDay === today()) render();
  if (!G && !PG && !inlineLog) S.lastHour = hr;
}
function onVisibility() {
  if (!S.db) return;
  if (document.hidden) { S.device.view = { day: S.viewDay, lastSeen: Date.now() }; saveDevice(); return; }
  S.viewDay = C.restoreViewDay(S.device.view, new Date(), resetHour());
  checkDay(); render();
}

// ---------------------------------------------------------------- boot
async function boot() {
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointercancel', () => { if (TG) tabGestureEnd(); if (PG) planGestureEnd(); if (G) { endGesture(); clearMarks(); } clearTimeout(lp); });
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
  C.dayChange(S.db, new Date()); save();
  S.viewDay = C.restoreViewDay(S.device.view, new Date(), resetHour());
  saveDevice();
  render();
  if (S.device.lastVersion && S.device.lastVersion !== C.VERSION) toast('🆕 Updated to v' + C.VERSION); // APP-6
  S.device.lastVersion = C.VERSION; saveDevice();
  setInterval(checkDay, 30000);
  setInterval(timerTickUI, 250); // 4 times a second, so the shown second never skips (a 1 s timer drifts and jumps 2 s now and then); only changed text is written
  if (await Backups.open()) maybeBackup();
  if (location.hash === '#smoke') window.__smoke = { S, render, doImport, openDetail, tick, timerTickUI }; // used only by the headless smoke check
}
boot();
})();
