// Load test against a running server: 25 teams x 4 players + 3 reviewers, all at once.
//
// It works only on its own teams, named "LOADTEST 01" … "LOADTEST 25", which it creates first and
// always deletes at the end (with their players, submissions and files; Drive copies go to the Drive trash).
// If submissions are closed it opens them for the test and puts the setting back afterwards.
//
//   BASE=https://mumbaimaxxing.fofmumbai.com ADMIN_USER=admin ADMIN_PW=… node loadtest/live.js
//
// Options: TEAMS (25), TASKS_PER_TEAM (12), VIDEO_MB (8), CLEANUP_ONLY=1 (just delete leftover test teams).
// Needs Node 18+, no packages.

const BASE = (process.env.BASE || 'http://127.0.0.1:3000').replace(/\/$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PW = process.env.ADMIN_PW;
const TEAMS = +process.env.TEAMS || 25;
const TASKS_PER_TEAM = +process.env.TASKS_PER_TEAM || 12;
const VIDEO_MB = +process.env.VIDEO_MB || 8;
const PREFIX = 'LOADTEST ';
if (!ADMIN_PW) { console.error('Set ADMIN_PW.'); process.exit(2); }

const PHOTO = new Uint8Array(1024 * 1024).fill(1);              // 1 MB, the app's photo cap
const VIDEO = new Uint8Array(VIDEO_MB * 1024 * 1024).fill(2);   // in-app video is ~9 MB a minute
const SELFIE = new Uint8Array(300 * 1024).fill(3);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);

// ---------- Stats ----------
const stats = {};
function rec(key, status, ms) {
  const s = stats[key] ||= { n: 0, fail: {}, ms: [] };
  s.n++; s.ms.push(ms);
  if (!(status >= 200 && status < 300)) s.fail[status] = (s.fail[status] || 0) + 1;
}
let inflight = 0, maxInflight = 0;
const counters = { submitted: 0, dupBlocked: 0, dropped: 0, reviews: 0, sse: 0, sseDrops: 0, mediaViews: 0, refreshLoads: 0 };

async function call(key, path, opts = {}, token) {
  const t0 = Date.now();
  let status = 0, body = null;
  try {
    const res = await fetch(BASE + path, {
      ...opts,
      headers: { ...(typeof opts.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...opts.headers },
      signal: opts.signal || AbortSignal.timeout(300000),
    });
    status = res.status;
    const txt = await res.text();
    try { body = JSON.parse(txt); } catch { body = txt; }
  } catch (e) { status = e.name === 'AbortError' && opts.signal ? 'dropped' : 'neterr:' + (e.cause?.code || e.name); }
  if (key) rec(key, status, Date.now() - t0);
  return { status, body };
}

function sse(path, token, onEvent, stop) {
  (async () => {
    while (!stop.aborted) {
      try {
        const res = await fetch(BASE + path + '?token=' + encodeURIComponent(token), { signal: stop });
        if (res.status !== 200) { rec('SSE connect', res.status, 0); await sleep(3000); continue; }
        counters.sse++;
        const dec = new TextDecoder(); let buf = '';
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true });
          let i; while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(block)?.[1];
            if (ev) onEvent(ev);
          }
        }
        if (!stop.aborted) counters.sseDrops++;
      } catch { if (!stop.aborted) { counters.sseDrops++; await sleep(3000); } }
    }
  })();
}

// Multipart body that trickles out at a mobile uplink speed, like a phone on 4G in a moving car.
function slowBody(fields, file, mime, name, bps) {
  const B = '----lt' + Math.random().toString(16).slice(2);
  const enc = new TextEncoder();
  let head = '';
  for (const [k, v] of fields) head += `--${B}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  head += `--${B}\r\nContent-Disposition: form-data; name="media"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`;
  const parts = [enc.encode(head), file, enc.encode(`\r\n--${B}--\r\n`)];
  const total = parts.reduce((a, p) => a + p.length, 0);
  const all = new Uint8Array(total); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  const TICK = 100, per = Math.max(1024, Math.round(bps / 8 * TICK / 1000));
  let pos = 0;
  return { body: new ReadableStream({ async pull(c) { await sleep(TICK); if (pos >= total) return c.close(); c.enqueue(all.subarray(pos, pos += per)); } }), type: 'multipart/form-data; boundary=' + B };
}

// One photo/video upload, as the app does it. One in ten loses signal part-way and is retried.
async function uploadOne(token, kind) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const fields = [['captured_at', String(Date.now())], ['lat', '19.07'], ['lng', '72.87'], ['accuracy', '12']];
    if (kind === 'video') fields.push(['duration', '55']);
    const bps = rnd(0.5, 4) * 1e6;
    const file = kind === 'video' ? VIDEO : PHOTO;
    const { body, type } = slowBody(fields, file, kind === 'video' ? 'video/mp4' : 'image/jpeg', kind === 'video' ? 'v.mp4' : 'p.jpg', bps);
    const drop = Math.random() < 0.1;
    const ac = new AbortController();
    if (drop) setTimeout(() => ac.abort(), rnd(0.2, 0.9) * file.length * 8 / bps * 1000);
    inflight++; maxInflight = Math.max(maxInflight, inflight);
    const r = await call(drop ? 'POST /api/uploads (signal lost)' : 'POST /api/uploads', '/api/uploads', { method: 'POST', body, duplex: 'half', headers: { 'Content-Type': type }, signal: drop ? ac.signal : undefined }, token);
    inflight--;
    if (r.status === 200) return r.body.id;
    if (drop) { counters.dropped++; continue; }
    await sleep(2000);
  }
  return null;
}

const openNow = t => (!t.opens_at || Date.now() >= t.opens_at) && (!t.closes_at || Date.now() < t.closes_at - 5 * 60 * 1000);

async function player(team, idx, stop) {
  const j = await call('POST /api/join', '/api/join', { method: 'POST', body: JSON.stringify({ code: team.code, name: `Player ${idx + 1}` }) });
  if (j.status !== 200) return;
  const token = j.body.token;
  let state = (await call('GET /api/me', '/api/me', {}, token)).body;
  let loading = false;
  sse('/api/events', token, ev => { // the app reloads its state on these
    if ((ev === 'refresh' || ev === 'review') && !loading) {
      loading = true; counters.refreshLoads++;
      call('GET /api/me (after event)', '/api/me', {}, token).then(r => { if (r.status === 200) state = r.body; loading = false; });
    }
    if (ev === 'leaderboard' && Math.random() < 0.25) call('GET /api/leaderboard', '/api/leaderboard', {}, token);
  }, stop);

  const sfd = new FormData();
  sfd.append('captured_at', String(Date.now()));
  sfd.append('media', new Blob([SELFIE], { type: 'image/jpeg' }), 'selfie.jpg');
  await call('POST /api/me/selfie', '/api/me/selfie', { method: 'POST', body: sfd }, token);

  // Each player takes every 4th task on the team's list; now and then a teammate races them to the same one.
  const tasks = state.tasks.filter(t => !t.needs_link && openNow(t)).slice(team.offset, team.offset + TASKS_PER_TEAM);
  for (let i = 0; i < tasks.length; i++) {
    if (i % 4 !== idx && Math.random() >= 0.05) continue;
    const t = tasks[i];
    await sleep(rnd(500, 4000));
    const kinds = [...Array(t.min_photos + (Math.random() < 0.3 ? 1 : 0)).fill('image'), ...Array(t.min_videos).fill('video')];
    if (!kinds.length) kinds.push('image');
    const ids = [];
    for (let k = 0; k < kinds.length; k += 2) ids.push(...await Promise.all(kinds.slice(k, k + 2).map(kd => uploadOne(token, kd))));
    if (ids.some(x => !x)) continue;
    if (Math.random() < 0.15) {
      await call('PUT /api/drafts', '/api/drafts/' + t.id, { method: 'PUT', body: JSON.stringify({ upload_ids: ids, note: 'later', link: '' }) }, token);
      await sleep(rnd(500, 2000));
    }
    const s = await call('POST /api/submissions', '/api/submissions', { method: 'POST', body: JSON.stringify({ task_id: t.id, note: 'load test', link: '', upload_ids: ids }) }, token);
    if (s.status === 200) counters.submitted++;
    else if (s.status === 409) { counters.dupBlocked++; ids.forEach(id => call(null, '/api/uploads/' + id, { method: 'DELETE' }, token)); }
  }
}

async function reviewer(n, adminToken, stop) {
  sse('/api/admin/events', adminToken, () => {}, stop);
  while (!stop.aborted) {
    await sleep(rnd(800, 2000));
    await call('GET /api/admin/summary', '/api/admin/summary', {}, adminToken);
    const r = await call('GET /api/admin/submissions', '/api/admin/submissions?status=pending', {}, adminToken);
    const mine = (Array.isArray(r.body) ? r.body : []).filter(s => s.team_name?.startsWith(PREFIX) && s.id % 3 === n).slice(0, 3);
    for (const sub of mine) {
      for (const m of sub.media || []) {
        counters.mediaViews++;
        if (m.kind === 'video') { // like a <video> element: a few range reads, hanging up early
          for (const range of ['bytes=0-', 'bytes=0-', 'bytes=4000000-']) {
            const ac = new AbortController(), t0 = Date.now();
            try {
              const res = await fetch(BASE + m.url, { headers: { Range: range }, signal: ac.signal });
              await res.body.getReader().read(); ac.abort();
              rec('GET video (range, hang up)', res.status, Date.now() - t0);
            } catch (e) { if (e.name !== 'AbortError') rec('GET video (range, hang up)', 'neterr:' + (e.cause?.code || e.name), Date.now() - t0); }
          }
        } else await call('GET photo', m.url);
      }
      const ok = Math.random() < 0.85;
      const rv = await call('POST review', `/api/admin/submissions/${sub.id}/review`, { method: 'POST', body: JSON.stringify(ok ? { status: 'approved' } : { status: 'rejected', comment: 'Load test: retake' }) }, adminToken);
      if (rv.status === 200) counters.reviews++;
    }
  }
}

async function testTeams(adminToken) {
  const r = await call(null, '/api/admin/teams', {}, adminToken);
  return (r.body?.teams || []).filter(t => t.name.startsWith(PREFIX));
}
async function cleanup(adminToken) {
  const teams = await testTeams(adminToken);
  let files = 0;
  for (const t of teams) {
    const r = await call(null, '/api/admin/teams/' + t.id, { method: 'DELETE' }, adminToken);
    if (r.status === 200) files += r.body.deletedFiles || 0;
    else console.log(`  could not delete ${t.name}: ${r.status}`);
  }
  console.log(`Cleanup: deleted ${teams.length} test teams and ${files} submitted files.`);
}

(async () => {
  const login = await call(null, '/api/admin/login', { method: 'POST', body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PW }) });
  if (login.status !== 200) { console.error('Admin login failed:', login.status, login.body?.error || ''); process.exit(2); }
  const adminToken = login.body.token;
  if (process.env.CLEANUP_ONLY) { await cleanup(adminToken); return; }

  const before = (await call(null, '/api/admin/summary', {}, adminToken)).body;
  const restore = {};
  let failed = false;
  try {
    // ---------- Setup ----------
    if ((await testTeams(adminToken)).length) { console.log('Leftover test teams from an earlier run: removing them first.'); await cleanup(adminToken); }
    for (let i = 1; i <= TEAMS; i++) await call(null, '/api/admin/teams', { method: 'POST', body: JSON.stringify({ name: PREFIX + String(i).padStart(2, '0') }) }, adminToken);
    const teams = (await testTeams(adminToken)).map((t, i) => ({ ...t, offset: (i * 7) % 30 }));
    console.log(`Created ${teams.length} test teams.`);
    if (!before.submissionsOpen || before.submissionsCloseAt) {
      restore.submissionsOpen = before.submissionsOpen;
      restore.submissionsCloseAt = before.submissionsCloseAt;
      await call(null, '/api/admin/settings', { method: 'POST', body: JSON.stringify({ submissionsOpen: true, submissionsCloseAt: null }) }, adminToken);
      console.log('Submissions were closed or on a timer: opened them for the test.');
    }
    const tasks = (await call(null, '/api/admin/tasks', {}, adminToken)).body;
    const usable = (Array.isArray(tasks) ? tasks : tasks?.tasks || []).filter(t => !t.needs_link && openNow(t));
    console.log(`${usable.length} tasks are open right now and usable for the test.`);

    // ---------- Run ----------
    const stop = new AbortController();
    const t0 = Date.now();
    const reviewers = [0, 1, 2].map(n => reviewer(n, adminToken, stop.signal));
    await Promise.all(teams.flatMap(team => [0, 1, 2, 3].map(i => player(team, i, stop.signal))));
    const playMs = Date.now() - t0;
    for (let i = 0; i < 60; i++) { // let reviewers clear the test queue
      const p = await call(null, '/api/admin/submissions?status=pending', {}, adminToken);
      if (!(Array.isArray(p.body) ? p.body : []).some(s => s.team_name?.startsWith(PREFIX))) break;
      await sleep(2000);
    }
    stop.abort();

    // ---------- Drive sync ----------
    let drive = null;
    for (let i = 0; i < 60; i++) { // up to 5 minutes for Drive to catch up
      drive = (await call(null, '/api/admin/drive', {}, adminToken)).body;
      if (!drive?.enabled || !(drive.waiting > 0)) break;
      await sleep(5000);
    }

    // ---------- Report ----------
    const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0; };
    console.log(`\nPlayers finished in ${(playMs / 1000).toFixed(0)} s\n`);
    console.log('request'.padEnd(32), 'calls'.padStart(6), 'p50 ms'.padStart(8), 'p95 ms'.padStart(8), 'max ms'.padStart(8), '  failures (status: count)');
    for (const [k, s] of Object.entries(stats).sort()) {
      console.log(k.padEnd(32), String(s.n).padStart(6), String(pct(s.ms, .5)).padStart(8), String(pct(s.ms, .95)).padStart(8), String(Math.max(...s.ms)).padStart(8), '  ' + JSON.stringify(s.fail));
    }
    console.log('\n' + JSON.stringify({ ...counters, maxUploadsInFlightAtOnce: maxInflight }));
    if (drive?.enabled) console.log('Google Drive:', JSON.stringify({ waiting: drive.waiting, failed: drive.failed, lastError: drive.lastError || '' }));
    const bad = Object.entries(stats).filter(([k, s]) => !k.includes('signal lost')).some(([k, s]) => Object.keys(s.fail).some(c => c !== '409'));
    if (bad) { failed = true; console.log('\nSome requests failed (see the table above).'); }
  } catch (e) {
    failed = true;
    console.error('Load test error:', e);
  } finally {
    // ---------- Cleanup (always) ----------
    if (Object.keys(restore).length) {
      await call(null, '/api/admin/settings', { method: 'POST', body: JSON.stringify({ submissionsOpen: !!restore.submissionsOpen }) }, adminToken);
      if (restore.submissionsCloseAt && restore.submissionsCloseAt > Date.now()) await call(null, '/api/admin/settings', { method: 'POST', body: JSON.stringify({ submissionsCloseAt: restore.submissionsCloseAt }) }, adminToken);
      console.log('Submissions setting put back as it was.');
    }
    await cleanup(adminToken);
  }
  process.exit(failed ? 1 : 0);
})();
