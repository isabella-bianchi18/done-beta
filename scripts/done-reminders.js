// Done! reminder sender (SYNC-PLAN-0.1.9 R5; REM-1, 2, 8, 13; old bugs B8, B9, B16). Runs in the done-beta repository's
// GitHub Actions, started every 5 minutes by an outside timer, with GitHub's own schedule as a backup; it only does
// anything once Isabella sets the variable REMINDERS_ON to "yes".
// It reads her data from the private done-beta-data repository, works out what is due with the app's OWN rules (core.js
// sits next to this folder in done-beta, so there is one set of rules), sends each reminder to the reminder device with
// web-push, and remembers what it sent in reminders/state.json on a separate branch ("reminders"), so her devices,
// which watch "main", are never woken by it. Its log is public: counts and hashed ids only, never a task name or a key.
'use strict';
const path = require('path');
const API = 'https://api.github.com';
const STATE_BRANCH = 'reminders', STATE_PATH = 'reminders/state.json', KEEP_SENT_MS = 4 * 86400000;
const TTL_S = 6 * 3600; // REM-8: kept up to 6 hours while the phone sleeps
// Never early (Isabella, Dec 7; the 5-minute early window sent a 9:45 reminder at 9:40): a run sends what is due at or before
// now; late and skipped runs still catch up from lastRun. "Already sent" is the sent list ('taskId|day'), so no run resends.

function gh(fetchFn, token, repo) {
  const base = API + '/repos/' + repo;
  return async (method, p, body, accept) => {
    const r = await fetchFn(base + p, { method, headers: Object.assign({ Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28', Accept: accept || 'application/vnd.github+json', 'User-Agent': 'done-reminders' }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
    return r;
  };
}
const unb64 = s => Buffer.from(String(s || '').replace(/\s/g, ''), 'base64').toString('utf8');

async function readData(call, C) { // the same shards the app writes (core.fromShards)
  const h = await call('GET', '/commits/main', null, 'application/vnd.github.sha');
  if (h.status === 409) return null; // nothing stored yet
  if (!h.ok) throw new Error('data head ' + h.status);
  const head = String(await h.text()).trim();
  const t = await call('GET', '/git/trees/' + head + '?recursive=1'); if (!t.ok) throw new Error('data tree ' + t.status);
  const files = {};
  for (const e of (await t.json()).tree || []) {
    if (e.type !== 'blob' || !/^data\/[^/]+\.json$/.test(e.path)) continue;
    const b = await call('GET', '/git/blobs/' + e.sha); if (!b.ok) throw new Error('data blob ' + b.status);
    files[e.path] = unb64((await b.json()).content);
  }
  return { head, db: C.adoptRemote(C.fromShards(files, 'sender'), 'sender') };
}
async function readState(call) {
  const r = await call('GET', '/contents/' + STATE_PATH + '?ref=' + STATE_BRANCH);
  if (r.status === 404) return { sha: null, state: { lastRun: null, sent: {} } };
  if (!r.ok) throw new Error('state ' + r.status);
  const j = await r.json();
  let state = { lastRun: null, sent: {} }; try { state = Object.assign(state, JSON.parse(unb64(j.content))); } catch (e) { /* start again */ }
  return { sha: j.sha, state };
}
async function writeState(call, head, prev, state) {
  if (!prev.sha) { // first run: make the branch from main's current commit
    const b = await call('GET', '/git/ref/heads/' + STATE_BRANCH);
    if (b.status === 404) { const c = await call('POST', '/git/refs', { ref: 'refs/heads/' + STATE_BRANCH, sha: head }); if (!c.ok && c.status !== 422) throw new Error('state branch ' + c.status); }
  }
  const body = { message: 'Done! reminders: state', branch: STATE_BRANCH, content: Buffer.from(JSON.stringify(state, null, 1) + '\n', 'utf8').toString('base64') };
  if (prev.sha) body.sha = prev.sha;
  const r = await call('PUT', '/contents/' + STATE_PATH, body);
  if (!r.ok) throw new Error('state write ' + r.status);
}

/** One run. Everything outside is passed in, so the test can use a fake GitHub and a fake web-push. */
async function run(o) {
  const C = o.core || require(path.join(__dirname, '..', 'core.js')), env = o.env, log = o.log || (l => console.log(l)), now = o.now ? o.now() : Date.now();
  for (const k of ['DONE_DATA_TOKEN', 'DATA_REPO', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']) if (!env[k]) { log('missing setting: ' + k); return { ok: false, reason: 'setup' }; }
  const call = gh(o.fetch, env.DONE_DATA_TOKEN, env.DATA_REPO);
  const data = await readData(call, C);
  if (!data) { log('no data stored yet'); return { ok: true, sent: 0 }; }
  const prev = await readState(call), st = prev.state, db = data.db, sh = C.sharedOf(db);
  const upTo = now; // never early: due at or before now; lastRun is the real time, so late and skipped runs still catch up
  const due = C.remindersDue(db, upTo, st.lastRun, st.sent), checked = Object.values(db.tasks).filter(t => C.live(t) && t.reminder && t.reminder.on).length + (db.settings.remindPlan && db.settings.remindPlan.on ? 1 : 0);
  C.reminderLog(due, checked).forEach(l => log(l));
  const sub = sh.reminderDevice ? sh.pushSubs[sh.reminderDevice] : null;
  let sent = 0, failed = 0, expired = 0;
  if (due.length && !sub) log('no reminder device subscription: nothing sent');
  if (due.length && sub) {
    o.webpush.setVapidDetails(env.VAPID_SUBJECT, env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
    for (const x of due) {
      try {
        await o.webpush.sendNotification(sub, JSON.stringify({ title: x.title, body: x.body, tag: x.taskId }), { TTL: TTL_S, urgency: 'high' });
        st.sent[x.taskId + '|' + x.occurrence] = now; sent++;
      } catch (e) {
        const code = e && e.statusCode;
        if (code === 404 || code === 410) { expired++; st.sent[x.taskId + '|' + x.occurrence] = now; } // the phone shows "subscription expired" (REM-12)
        else failed++; // tried again next run
        log('send failed #' + C.hashId(x.taskId) + ' status ' + (code || 'none'));
      }
    }
  }
  Object.keys(st.sent).forEach(k => { if (now - st.sent[k] > KEEP_SENT_MS) delete st.sent[k]; });
  st.lastRun = failed ? Math.min(...due.filter(x => !st.sent[x.taskId + '|' + x.occurrence]).map(x => x.at)) - 1 : now; // a failed one is looked at again next run
  await writeState(call, data.head, prev, st);
  log('sent ' + sent + ', failed ' + failed + ', expired ' + expired);
  return { ok: true, sent, failed, expired, due: due.length };
}
/** The public log line for a run that stopped. Only this script's own "<step> <HTTP status>" messages are shown; for anything
 * else only the error's type (e.g. SyntaxError), because other messages can quote her data (a bad shard's first characters). */
function failLine(e) {
  const m = String(e && e.message || '');
  if (/^(data|state)( [a-z]+)* \d{3}$/.test(m)) return 'run failed: ' + m;
  const n = String(e && e.name || '');
  return 'run failed: ' + (/^\w{1,40}$/.test(n) ? n : 'error');
}
module.exports = { run, failLine };

if (require.main === module) {
  run({ fetch: globalThis.fetch, webpush: require('web-push'), env: process.env })
    .then(r => { if (!r.ok) process.exitCode = 1; })
    .catch(e => { console.log(failLine(e)); process.exitCode = 1; });
}
