const path = require('path');
const fs = require('fs');

// Load settings from a .env file next to this script (KEY=value per line). Real env vars win.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { db, UPLOAD_DIR, MAX_MEMBERS, uniqueCode, getSetting, setSetting } = require('./db');
const QRCode = require('qrcode');
const drive = require('./drive');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme';
const SUPERADMIN_USERNAME = (process.env.SUPERADMIN_USERNAME || 'admin').trim().toLowerCase();
if (!process.env.ADMIN_PASSWORD) console.warn('⚠️  ADMIN_PASSWORD not set — using "changeme". Set it before the event!');

let secret = getSetting('secret', null);
if (!secret) { secret = crypto.randomBytes(32).toString('hex'); setSetting('secret', secret); }
const ADMIN_TOKEN = crypto.createHmac('sha256', secret).update('admin:' + ADMIN_PASSWORD).digest('hex');

const MAX_FILE_MB = parseInt(process.env.MAX_FILE_MB || '300', 10);
const MAX_FILES = 12;


const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));

// ---------- Realtime (Server-Sent Events) ----------
const teamClients = new Map(); // teamId -> Set<res>
const adminClients = new Map(); // res -> admin (super admin, or a reviewer limited to their teams)

function openStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => clearInterval(ping));
}
function send(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
function toTeam(teamId, event, data) { (teamClients.get(teamId) || []).forEach(r => send(r, event, data)); }
function toAllTeams(event, data) { teamClients.forEach(set => set.forEach(r => send(r, event, data))); }
// Reviewers only hear about their own teams (assignments are looked up fresh, so changes apply at once).
function toAdmins(event, data) {
  adminClients.forEach((a, r) => {
    if (a.super || data?.teamId == null || reviewerTeamIds(a.id).includes(data.teamId)) send(r, event, data);
  });
}
function toAdmin(adminId, event, data) { adminClients.forEach((a, r) => { if (a.id === adminId) send(r, event, data); }); }

// ---------- Auth helpers ----------
function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : (req.query.token || '');
}
function teamAuth(req, res, next) {
  const m = db.prepare(`SELECT m.id, m.name, m.team_id, m.selfie FROM members m WHERE m.token = ?`).get(bearer(req));
  if (!m) return res.status(401).json({ error: 'Session expired. Please join again with your room code.' });
  req.member = m;
  next();
}
// Passwords for reviewer accounts: scrypt with a per-account salt.
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function checkPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const a = crypto.scryptSync(pw, salt, 32), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const reviewerTeamIds = adminId => db.prepare('SELECT team_id FROM admin_teams WHERE admin_id = ? ORDER BY team_id').all(adminId).map(r => r.team_id);

// Super admin (ADMIN_PASSWORD) can do everything. Reviewers see and review only their assigned teams.
function adminAuth(req, res, next) {
  const t = bearer(req);
  if (t && safeEqual(t, ADMIN_TOKEN)) { req.admin = { super: true, id: 0, name: 'Super admin', username: SUPERADMIN_USERNAME }; return next(); }
  const a = t && db.prepare('SELECT id, name, username FROM admins WHERE token = ?').get(t);
  if (!a) return res.status(401).json({ error: 'Not authorised' });
  req.admin = { super: false, ...a, teamIds: reviewerTeamIds(a.id) };
  next();
}
function superOnly(req, res, next) {
  if (!req.admin?.super) return res.status(403).json({ error: 'Only the super admin can do that.' });
  next();
}
const canSeeTeam = (req, teamId) => req.admin.super || req.admin.teamIds.includes(+teamId);
// SQL fragment limiting a query to the teams this admin may see.
function teamScope(req, col) {
  if (req.admin.super) return { sql: '1', args: [] };
  const ids = req.admin.teamIds;
  return ids.length ? { sql: `${col} IN (${ids.map(() => '?').join(',')})`, args: ids } : { sql: '0', args: [] };
}

// ---------- Event switches ----------
// Team leaderboard ("Board" tab) is switched off for now. Flip to true to bring back the admin toggle's effect.
const TEAM_LEADERBOARD_AVAILABLE = false;
const leaderboardForTeams = () => TEAM_LEADERBOARD_AVAILABLE && getSetting('showLeaderboard', false);

// Submissions can be set to close automatically at a time (ms). When it passes, they're switched off
// and the timer is cleared, so an organiser can switch them back on by hand afterwards.
function autoCloseSubmissions() {
  const at = getSetting('submissionsCloseAt', null);
  if (!at || Date.now() < at) return;
  setSetting('submissionsCloseAt', null);
  if (getSetting('submissionsOpen', true)) {
    setSetting('submissionsOpen', false);
    setSetting('submissionsAutoClosedAt', at);
    console.log(`Submissions closed automatically at ${new Date(at).toISOString()}`);
    toAllTeams('refresh', {});
    toAdmins('teams', {});
  }
}
setInterval(autoCloseSubmissions, 5000);

// ---------- Queries ----------
const scoreSql = `
  SELECT t.id, t.name, t.code,
    COALESCE((SELECT SUM(k.points) FROM submissions s JOIN tasks k ON k.id = s.task_id
              WHERE s.team_id = t.id AND s.status = 'approved'), 0) AS points,
    (SELECT COUNT(*) FROM submissions s WHERE s.team_id = t.id AND s.status = 'approved') AS approved,
    (SELECT COUNT(*) FROM submissions s WHERE s.team_id = t.id AND s.status = 'pending') AS pending,
    (SELECT COUNT(*) FROM members m WHERE m.team_id = t.id) AS member_count,
    (SELECT MAX(s.reviewed_at) FROM submissions s WHERE s.team_id = t.id AND s.status = 'approved') AS last_approved
  FROM teams t`;
function leaderboard() {
  return withPenalties(db.prepare(`${scoreSql} ORDER BY t.id`).all())
    .sort((a, b) => b.points - a.points || (a.last_approved ?? Infinity) - (b.last_approved ?? Infinity) || a.id - b.id)
    .map(({ code, ...r }) => r);
}

// ---------- End-of-day check-in ----------
// Organisers show a QR code at the venue that changes every 5 seconds. Each member scans it in the app.
// A team has arrived as soon as any one member scans; each started minute after the deadline costs points.
const CHECKIN_SLOT_MS = 5000;
const CHECKIN_GRACE_SLOTS = 2; // the previous two codes still work (a scan right at the change, slow networks)
function checkinSecret() {
  let s = getSetting('checkinSecret', null);
  if (!s) { s = crypto.randomBytes(32).toString('hex'); setSetting('checkinSecret', s); }
  return s;
}
const checkinSig = slot => crypto.createHmac('sha256', checkinSecret()).update('checkin:' + slot).digest('hex').slice(0, 12);
const checkinCode = slot => `MMCHK-${slot}-${checkinSig(slot)}`;
function checkinCodeValid(code) {
  const m = /^MMCHK-(\d+)-([0-9a-f]{12})$/.exec(String(code || '').trim());
  if (!m) return 'wrong';
  const slot = +m[1], cur = Math.floor(Date.now() / CHECKIN_SLOT_MS);
  const a = Buffer.from(m[2]), b = Buffer.from(checkinSig(slot));
  if (!crypto.timingSafeEqual(a, b)) return 'wrong';
  return slot <= cur && slot >= cur - CHECKIN_GRACE_SLOTS ? 'ok' : 'expired';
}
// Default deadline: 5:00 pm IST today.
function defaultDeadline() {
  const ist = new Date(Date.now() + 330 * 60000);
  return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 17, 0) - 330 * 60000;
}
function checkinConfig() {
  return {
    open: getSetting('checkinOpen', false),
    deadline: getSetting('checkinDeadline', null) ?? defaultDeadline(),
    perMinute: getSetting('checkinPenalty', 5),
    openedAt: getSetting('checkinOpenedAt', null), // first time it was turned on; no penalties before that
    closedAt: getSetting('checkinClosedAt', null), // when it was turned off; teams still out stop losing points
    openAt: getSetting('checkinOpenAt', null), // scheduled: check-in turns itself on at this time
    closeAt: getSetting('checkinCloseAt', null), // scheduled: check-in turns itself off at this time (QR screen goes blank)
  };
}
// Per team: who has checked in, when the team arrived, minutes late and the points lost.
function checkinTeams(cfg = checkinConfig()) {
  const members = db.prepare('SELECT id, team_id, name FROM members ORDER BY id').all();
  const scans = new Map(db.prepare('SELECT * FROM checkins').all().map(c => [c.member_id, c]));
  const out = new Map();
  for (const m of members) {
    const t = out.get(m.team_id) || { members: [], total: 0, done: 0 };
    const c = scans.get(m.id);
    t.members.push({ id: m.id, name: m.name, at: c?.at ?? null, method: c?.method ?? null, markedBy: c?.marked_by ?? '' });
    t.total++; if (c) t.done++;
    out.set(m.team_id, t);
  }
  const now = Date.now();
  for (const t of out.values()) {
    const first = t.members.filter(m => m.at).sort((a, b) => a.at - b.at)[0];
    t.arrivedAt = first?.at ?? null;
    t.arrivedBy = first?.name ?? null;
    const until = t.arrivedAt ?? (cfg.closedAt ?? now);
    t.lateMin = cfg.openedAt && t.total && until > cfg.deadline ? Math.ceil((until - cfg.deadline) / 60000) : 0;
    t.penalty = t.lateMin * cfg.perMinute;
    t.final = !!t.arrivedAt || !!cfg.closedAt; // still counting up while the team is out and check-in is open
  }
  return out;
}
// Subtract late penalties from team rows produced by scoreSql.
function withPenalties(rows) {
  const ct = checkinTeams();
  return rows.map(r => { const p = ct.get(r.id)?.penalty || 0; return { ...r, task_points: r.points, penalty: p, points: r.points - p }; });
}
function checkinForTeam(teamId, memberId) {
  const cfg = checkinConfig();
  const t = checkinTeams(cfg).get(teamId) || { members: [], total: 0, done: 0, arrivedAt: null, lateMin: 0, penalty: 0 };
  return {
    open: cfg.open, deadline: cfg.deadline, perMinute: cfg.perMinute, started: !!cfg.openedAt, closedAt: cfg.closedAt,
    meAt: memberId ? t.members.find(m => m.id === memberId)?.at ?? null : null,
    done: t.done, total: t.total, arrivedAt: t.arrivedAt, arrivedBy: t.arrivedBy ?? null, lateMin: t.lateMin, penalty: t.penalty,
    members: t.members.map(m => ({ id: m.id, at: m.at })),
  };
}
function mediaFor(subIds) {
  if (!subIds.length) return {};
  const rows = db.prepare(`SELECT * FROM media WHERE submission_id IN (${subIds.map(() => '?').join(',')}) ORDER BY id`).all(...subIds);
  const out = {};
  rows.forEach(m => (out[m.submission_id] ||= []).push({
    id: m.id, url: '/media/' + m.filename, kind: m.kind, mime: m.mime, size: m.size,
    driveUrl: m.drive_id ? `https://drive.google.com/file/d/${m.drive_id}/view` : null,
    capturedAt: m.captured_at, uploadedAt: m.uploaded_at,
    lat: m.lat, lng: m.lng, accuracy: m.accuracy, source: m.source || 'camera',
  }));
  return out;
}
// Members as sent to the apps: the selfie becomes a /media URL plus when and where it was taken.
const MEMBER_COLS = 'id, team_id, name, created_at, selfie, selfie_captured_at, selfie_lat, selfie_lng, selfie_accuracy, selfie_uploaded_at';
function memberOut(m) {
  return {
    id: m.id, team_id: m.team_id, name: m.name, created_at: m.created_at,
    selfie: m.selfie ? '/media/' + m.selfie : null,
    selfieAt: m.selfie_captured_at, selfieUploadedAt: m.selfie_uploaded_at,
    selfieLat: m.selfie_lat, selfieLng: m.selfie_lng, selfieAccuracy: m.selfie_accuracy,
  };
}
function teamState(teamId) {
  const team = withPenalties(db.prepare(`${scoreSql} WHERE t.id = ?`).all(teamId))[0];
  const members = db.prepare(`SELECT ${MEMBER_COLS} FROM members WHERE team_id = ? ORDER BY id`).all(teamId).map(memberOut);
  const tasks = db.prepare('SELECT id, title, description, points, min_photos, min_videos, needs_link, link_label, allow_gallery, opens_at, closes_at FROM tasks ORDER BY sort, id').all();
  const subs = db.prepare(`
    SELECT s.*, m.name AS member_name, k.title AS task_title, k.points
    FROM submissions s LEFT JOIN members m ON m.id = s.member_id JOIN tasks k ON k.id = s.task_id
    WHERE s.team_id = ? ORDER BY s.id DESC`).all(teamId);
  const media = mediaFor(subs.map(s => s.id));
  subs.forEach(s => (s.media = media[s.id] || []));
  return {
    team, members, tasks, submissions: subs, maxMembers: MAX_MEMBERS,
    showLeaderboard: leaderboardForTeams(),
    submissionsOpen: getSetting('submissionsOpen', true),
    submissionsCloseAt: getSetting('submissionsCloseAt', null),
  };
}

// ---------- Team API ----------
app.post('/api/join', (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase().replace(/\s+/g, '');
  const name = String(req.body.name || '').trim().slice(0, 40);
  if (!code || !name) return res.status(400).json({ error: 'Enter your room code and your name.' });
  const team = db.prepare('SELECT id, name FROM teams WHERE code = ?').get(code);
  if (!team) return res.status(404).json({ error: 'That room code doesn\'t exist. Check with your organiser.' });

  // Same name re-joining (new phone, cleared browser) gets the existing seat back.
  const existing = db.prepare('SELECT * FROM members WHERE team_id = ? AND lower(name) = lower(?)').get(team.id, name);
  let token;
  if (existing) {
    token = existing.token;
  } else {
    const count = db.prepare('SELECT COUNT(*) n FROM members WHERE team_id = ?').get(team.id).n;
    if (count >= MAX_MEMBERS) return res.status(409).json({ error: `${team.name} already has ${MAX_MEMBERS} members. If this is you, use the exact same name you joined with.` });
    token = crypto.randomBytes(24).toString('hex');
    db.prepare('INSERT INTO members (team_id, name, token) VALUES (?, ?, ?)').run(team.id, name, token);
    toTeam(team.id, 'refresh', {});
    toAdmins('teams', {});
  }
  res.json({ token });
});

app.get('/api/me', teamAuth, (req, res) => {
  res.json({ me: { id: req.member.id, name: req.member.name, selfie: req.member.selfie ? '/media/' + req.member.selfie : null }, serverNow: Date.now(),
    ...teamState(req.member.team_id), checkin: checkinForTeam(req.member.team_id, req.member.id), drafts: draftsFor(req.member.id) });
});

// Player scanned the venue QR code.
app.post('/api/checkin', teamAuth, (req, res) => {
  if (!getSetting('checkinOpen', false)) return res.status(403).json({ error: "Check-in isn't open right now." });
  const v = checkinCodeValid(req.body.code);
  if (v === 'wrong') return res.status(400).json({ error: "That's not the check-in code. Scan the QR on the organisers' screen." });
  if (v === 'expired') return res.status(400).json({ error: 'That code just expired. Scan the screen again.' });
  // One scan checks in the whole team; a teammate scanning later doesn't change the arrival time.
  const already = db.prepare('SELECT 1 FROM checkins WHERE team_id = ?').get(req.member.team_id);
  if (!already) db.prepare('INSERT INTO checkins (member_id, team_id, at, method) VALUES (?, ?, ?, ?)').run(req.member.id, req.member.team_id, Date.now(), 'qr');
  toTeam(req.member.team_id, 'refresh', {});
  toAdmins('checkin', { teamId: req.member.team_id });
  if (leaderboardForTeams()) toAllTeams('leaderboard', {});
  res.json({ ok: true, checkin: checkinForTeam(req.member.team_id, req.member.id) });
});

app.get('/api/leaderboard', teamAuth, (req, res) => {
  if (!leaderboardForTeams()) return res.status(403).json({ error: 'Leaderboard is hidden right now.' });
  res.json(leaderboard());
});

app.get('/api/events', teamAuth, (req, res) => {
  const id = req.member.team_id;
  openStream(req, res);
  if (!teamClients.has(id)) teamClients.set(id, new Set());
  teamClients.get(id).add(res);
  req.on('close', () => teamClients.get(id)?.delete(res));
});

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname || '').toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || [''])[0]
        || (file.mimetype.startsWith('video/') ? '.mp4' : '.jpg');
      const name = crypto.randomBytes(16).toString('hex') + ext;
      // multer 1.x leaves the half-written file behind when the phone drops the connection mid-upload.
      // Nothing references it, so delete it if the response never completes.
      const res = req.res; // Express links each request to its response
      res.on('close', () => { if (!res.writableFinished) fs.unlink(path.join(UPLOAD_DIR, name), () => {}); });
      cb(null, name);
    },
  }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: MAX_FILES },
  fileFilter: (req, file, cb) => cb(null, /^(image|video)\//.test(file.mimetype)),
});

// Time and GPS position the phone recorded when the photo/video was taken (all optional, validated).
function captureMeta(body) {
  const num = (v, min, max) => { const n = parseFloat(v); return Number.isFinite(n) && n >= min && n <= max ? n : null; };
  const lat = num(body.lat, -90, 90), lng = num(body.lng, -180, 180);
  const hasPos = lat !== null && lng !== null && !(lat === 0 && lng === 0);
  return {
    captured_at: num(body.captured_at, 1.5e12, 4e12), // ms since epoch
    lat: hasPos ? lat : null,
    lng: hasPos ? lng : null,
    accuracy: hasPos ? num(body.accuracy, 0, 1e6) : null, // metres
    source: body.source === 'gallery' ? 'gallery' : 'camera',
  };
}

// Step 1: each photo/video is uploaded on its own as soon as it's captured.
app.post('/api/uploads', teamAuth, (req, res) => {
  upload.single('media')(req, res, err => {
    const f = req.file;
    if (err) {
      if (f) fs.unlink(f.path, () => {});
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `File is larger than ${MAX_FILE_MB} MB. Record a shorter video.` : err.message;
      return res.status(400).json({ error: msg });
    }
    if (!f) return res.status(400).json({ error: 'Only photos and videos can be uploaded.' });
    const g = captureMeta(req.body);
    const dur = parseFloat(req.body.duration);
    const r = db.prepare('INSERT INTO uploads (member_id, team_id, filename, mime, kind, size, captured_at, lat, lng, accuracy, uploaded_at, source, duration) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(req.member.id, req.member.team_id, f.filename, f.mimetype, f.mimetype.startsWith('video/') ? 'video' : 'image', f.size,
        g.captured_at, g.lat, g.lng, g.accuracy, Date.now(), g.source, Number.isFinite(dur) && dur > 0 && dur < 36000 ? dur : null);
    res.json({ id: r.lastInsertRowid, size: f.size });
  });
});

// Onboarding selfie: one live photo per member. Taking a new one replaces the old file.
app.post('/api/me/selfie', teamAuth, (req, res) => {
  upload.single('media')(req, res, err => {
    const f = req.file;
    if (err || !f || !f.mimetype.startsWith('image/')) {
      if (f) fs.unlink(f.path, () => {});
      return res.status(400).json({ error: err?.code === 'LIMIT_FILE_SIZE' ? `Photo is larger than ${MAX_FILE_MB} MB.` : err?.message || 'Send a photo.' });
    }
    const g = captureMeta(req.body);
    const old = db.prepare('SELECT selfie, selfie_drive_id FROM members WHERE id = ?').get(req.member.id);
    db.prepare(`UPDATE members SET selfie = ?, selfie_size = ?, selfie_captured_at = ?, selfie_lat = ?, selfie_lng = ?, selfie_accuracy = ?, selfie_uploaded_at = ?,
      selfie_drive_id = NULL, selfie_drive_error = NULL, selfie_drive_attempts = 0, selfie_drive_next_try = 0 WHERE id = ?`)
      .run(f.filename, f.size, g.captured_at, g.lat, g.lng, g.accuracy, Date.now(), req.member.id);
    if (old?.selfie) fs.unlink(path.join(UPLOAD_DIR, old.selfie), () => {});
    if (old?.selfie_drive_id) drive.trash([old.selfie_drive_id]); // a retake replaces the Drive copy too
    drive.kick();
    toTeam(req.member.team_id, 'refresh', {});
    toAdmins('reviewed', { teamId: req.member.team_id }); // refreshes the team list and that team's page
    res.json({ selfie: '/media/' + f.filename });
  });
});

// ---------- Saved drafts ----------
function draftsFor(memberId) {
  const rows = db.prepare('SELECT task_id, note, link, saved_at FROM drafts WHERE member_id = ?').all(memberId);
  const ups = db.prepare('SELECT * FROM uploads WHERE member_id = ? AND task_id IS NOT NULL ORDER BY id').all(memberId);
  return rows.map(d => ({
    taskId: d.task_id, note: d.note, link: d.link, savedAt: d.saved_at,
    items: ups.filter(u => u.task_id === d.task_id).map(u => ({
      id: u.id, url: '/media/' + u.filename, kind: u.kind, size: u.size, duration: u.duration || 0,
      capturedAt: u.captured_at, lat: u.lat, lng: u.lng, accuracy: u.accuracy, source: u.source || 'camera',
    })),
  }));
}
function dropDraft(memberId, taskId) {
  const ups = db.prepare('SELECT id, filename FROM uploads WHERE member_id = ? AND task_id = ?').all(memberId, taskId);
  db.prepare('DELETE FROM uploads WHERE member_id = ? AND task_id = ?').run(memberId, taskId);
  ups.forEach(u => fs.unlink(path.join(UPLOAD_DIR, u.filename), () => {}));
  db.prepare('DELETE FROM drafts WHERE member_id = ? AND task_id = ?').run(memberId, taskId);
}
// Save (or replace) this player's draft for a task: which uploads, plus the note and link typed so far.
app.put('/api/drafts/:taskId', teamAuth, (req, res) => {
  const taskId = +req.params.taskId;
  if (!db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(taskId)) return res.status(404).json({ error: 'Task not found.' });
  const ids = [...new Set((Array.isArray(req.body.upload_ids) ? req.body.upload_ids : []).map(Number).filter(Boolean))].slice(0, MAX_FILES);
  const mine = ids.length ? db.prepare(`SELECT id FROM uploads WHERE member_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(req.member.id, ...ids) : [];
  if (mine.length !== ids.length) return res.status(400).json({ error: 'Some files are missing. Please capture them again.' });
  const note = String(req.body.note || '').slice(0, 500), link = String(req.body.link || '').slice(0, 500);
  db.transaction(() => {
    // Files dropped from this draft since the last save are deleted.
    const gone = db.prepare(`SELECT id, filename FROM uploads WHERE member_id = ? AND task_id = ? ${ids.length ? `AND id NOT IN (${ids.map(() => '?').join(',')})` : ''}`).all(req.member.id, taskId, ...ids);
    gone.forEach(u => { db.prepare('DELETE FROM uploads WHERE id = ?').run(u.id); fs.unlink(path.join(UPLOAD_DIR, u.filename), () => {}); });
    if (ids.length) db.prepare(`UPDATE uploads SET task_id = ? WHERE id IN (${ids.map(() => '?').join(',')})`).run(taskId, ...ids);
    if (!ids.length && !note.trim() && !link.trim()) db.prepare('DELETE FROM drafts WHERE member_id = ? AND task_id = ?').run(req.member.id, taskId);
    else db.prepare('INSERT INTO drafts (member_id, task_id, note, link, saved_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(member_id, task_id) DO UPDATE SET note = excluded.note, link = excluded.link, saved_at = excluded.saved_at')
      .run(req.member.id, taskId, note, link, Date.now());
  })();
  res.json({ ok: true, drafts: draftsFor(req.member.id) });
});
app.delete('/api/drafts/:taskId', teamAuth, (req, res) => {
  dropDraft(req.member.id, +req.params.taskId);
  res.json({ ok: true });
});

// Player removed a captured item before sending.
app.delete('/api/uploads/:id', teamAuth, (req, res) => {
  const u = db.prepare('SELECT * FROM uploads WHERE id = ? AND team_id = ?').get(req.params.id, req.member.team_id);
  if (u) { db.prepare('DELETE FROM uploads WHERE id = ?').run(u.id); fs.unlink(path.join(UPLOAD_DIR, u.filename), () => {}); }
  res.json({ ok: true });
});

// ---------- Task schedule (times stored as ms since epoch; shown in IST) ----------
const CLOSE_GRACE_MS = 60 * 1000; // uploads already in flight when the timer hits zero still count
const fmtIST = ms => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) + ' IST';
function windowError(task, now = Date.now()) {
  if (task.opens_at && now < task.opens_at) return `This task opens at ${fmtIST(task.opens_at)}.`;
  if (task.closes_at && now > task.closes_at + CLOSE_GRACE_MS) return `Submissions for this task closed at ${fmtIST(task.closes_at)}.`;
  return '';
}

// ---------- Task requirements ----------
function cleanLink(v) {
  const s = String(v || '').trim().slice(0, 500);
  if (!s) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s);
    return ['http:', 'https:'].includes(u.protocol) && u.hostname.includes('.') ? u.href : '';
  } catch { return ''; }
}
// Returns a human list of what's missing ("1 photo, a link"), or '' when the task's requirements are met.
function missingRequirements(task, ups, link) {
  const photos = ups.filter(u => u.kind === 'image').length, videos = ups.filter(u => u.kind === 'video').length;
  const out = [];
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (photos < task.min_photos) out.push(plural(task.min_photos - photos, 'more photo'));
  if (videos < task.min_videos) out.push(plural(task.min_videos - videos, 'more video'));
  if (task.needs_link && !link) out.push('a link');
  return out.join(', ');
}

// Step 2: Send attaches the already-uploaded files to a new submission.
app.post('/api/submissions', teamAuth, (req, res) => {
  autoCloseSubmissions(); // don't accept a send that lands just after the timer, before the next check
  if (!getSetting('submissionsOpen', true)) return res.status(403).json({ error: 'Submissions are closed.' });
  const taskId = parseInt(req.body.task_id, 10);
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return res.status(404).json({ error: 'Task not found.' });
  const ids = [...new Set((Array.isArray(req.body.upload_ids) ? req.body.upload_ids : []).map(Number).filter(Boolean))].slice(0, MAX_FILES);
  const teamId = req.member.team_id;
  const ups = ids.length ? db.prepare(`SELECT * FROM uploads WHERE team_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(teamId, ...ids) : [];
  if (ups.length !== ids.length) return res.status(400).json({ error: 'Some files are missing. Please capture them again.' });
  if (!task.allow_gallery && ups.some(u => u.source === 'gallery')) return res.status(400).json({ error: 'This task only accepts photos and videos taken with the in-app camera.' });
  const link = cleanLink(req.body.link);
  if (req.body.link && String(req.body.link).trim() && !link) return res.status(400).json({ error: 'That link doesn\'t look right. Paste a full link starting with https://' });
  const win = windowError(task);
  if (win) return res.status(403).json({ error: win });
  const missing = missingRequirements(task, ups, link);
  if (missing) return res.status(400).json({ error: `Still needed: ${missing}.` });

  const blocking = db.prepare(`SELECT status FROM submissions WHERE team_id = ? AND task_id = ? AND status IN ('pending','approved') LIMIT 1`).get(teamId, taskId);
  if (blocking) return res.status(409).json({ error: blocking.status === 'approved' ? 'This task is already approved for your team.' : 'Your team already has a submission waiting for review on this task.' });

  const subId = db.transaction(() => {
    const r = db.prepare('INSERT INTO submissions (team_id, task_id, member_id, note, link) VALUES (?, ?, ?, ?, ?)')
      .run(teamId, taskId, req.member.id, String(req.body.note || '').slice(0, 500), link);
    const ins = db.prepare('INSERT INTO media (submission_id, filename, mime, kind, size, captured_at, lat, lng, accuracy, uploaded_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const del = db.prepare('DELETE FROM uploads WHERE id = ?');
    // Keep the order the player captured them in.
    ids.map(id => ups.find(u => u.id === id)).forEach(u => {
      ins.run(r.lastInsertRowid, u.filename, u.mime, u.kind, u.size, u.captured_at, u.lat, u.lng, u.accuracy, u.uploaded_at, u.source || 'camera');
      del.run(u.id);
    });
    db.prepare('DELETE FROM drafts WHERE member_id = ? AND task_id = ?').run(req.member.id, taskId);
    return r.lastInsertRowid;
  })();

  toTeam(teamId, 'refresh', {});
  toAdmins('submission', { id: subId, teamId });
  drive.kick(); // copy the new files to Google Drive in the background
  res.json({ ok: true, id: subId });
});

// Remove uploads that were never sent (abandoned captures) after 12 hours. Saved drafts are kept.
setInterval(() => {
  const old = db.prepare(`SELECT * FROM uploads WHERE created_at < unixepoch() - 43200
    AND (task_id IS NULL OR NOT EXISTS (SELECT 1 FROM drafts d WHERE d.member_id = uploads.member_id AND d.task_id = uploads.task_id))`).all();
  old.forEach(u => { db.prepare('DELETE FROM uploads WHERE id = ?').run(u.id); fs.unlink(path.join(UPLOAD_DIR, u.filename), () => {}); });
}, 60 * 60 * 1000);

// ---------- Admin API ----------
app.post('/api/admin/login', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!username || !password) return res.status(400).json({ error: 'Enter your username and password.' });
  if (username === SUPERADMIN_USERNAME) {
    if (!safeEqual(crypto.createHash('sha256').update(password).digest('hex'), crypto.createHash('sha256').update(ADMIN_PASSWORD).digest('hex')))
      return res.status(401).json({ error: 'Wrong username or password.' });
    return res.json({ token: ADMIN_TOKEN });
  }
  const a = db.prepare('SELECT * FROM admins WHERE username = ?').get(username);
  if (!a || !checkPassword(password, a.pass_hash)) return res.status(401).json({ error: 'Wrong username or password.' });
  res.json({ token: a.token });
});

app.get('/api/admin/me', adminAuth, (req, res) => {
  const { super: isSuper, id, name, username, teamIds = [] } = req.admin;
  res.json({ super: isSuper, id, name, username, teamIds });
});

app.get('/api/admin/events', adminAuth, (req, res) => {
  openStream(req, res);
  adminClients.set(res, { super: req.admin.super, id: req.admin.id });
  req.on('close', () => adminClients.delete(res));
});

// ---------- Reviewer accounts (super admin only) ----------
function cleanAdmin(b, creating) {
  const a = {
    name: String(b.name || '').trim().slice(0, 60),
    username: String(b.username || '').trim().toLowerCase().slice(0, 40),
    password: String(b.password || ''),
    teamIds: [...new Set((Array.isArray(b.teamIds) ? b.teamIds : []).map(Number).filter(Number.isInteger))],
  };
  if (!a.name) return { error: 'Enter a name.' };
  if (!/^[a-z0-9._-]{3,40}$/.test(a.username)) return { error: 'Username needs 3–40 letters, numbers, dots, dashes or underscores (no spaces).' };
  if (a.username === SUPERADMIN_USERNAME) return { error: 'That username is taken by the super admin.' };
  if ((creating || a.password) && a.password.length < 6) return { error: 'Password must be at least 6 characters.' };
  return a;
}
function setAdminTeams(adminId, teamIds) {
  db.prepare('DELETE FROM admin_teams WHERE admin_id = ?').run(adminId);
  const ins = db.prepare('INSERT OR IGNORE INTO admin_teams (admin_id, team_id) SELECT ?, id FROM teams WHERE id = ?');
  teamIds.forEach(t => ins.run(adminId, t));
}
app.get('/api/admin/admins', adminAuth, superOnly, (req, res) => {
  const admins = db.prepare('SELECT id, name, username, created_at FROM admins ORDER BY name COLLATE NOCASE').all();
  admins.forEach(a => (a.teamIds = reviewerTeamIds(a.id)));
  res.json({ admins, superUsername: SUPERADMIN_USERNAME });
});
app.post('/api/admin/admins', adminAuth, superOnly, (req, res) => {
  const a = cleanAdmin(req.body, true);
  if (a.error) return res.status(400).json(a);
  if (db.prepare('SELECT 1 FROM admins WHERE username = ?').get(a.username)) return res.status(409).json({ error: 'That username is already in use.' });
  db.transaction(() => {
    const r = db.prepare('INSERT INTO admins (name, username, pass_hash, token) VALUES (?, ?, ?, ?)')
      .run(a.name, a.username, hashPassword(a.password), crypto.randomBytes(24).toString('hex'));
    setAdminTeams(r.lastInsertRowid, a.teamIds);
  })();
  res.json({ ok: true });
});
app.put('/api/admin/admins/:id', adminAuth, superOnly, (req, res) => {
  const id = +req.params.id;
  if (!db.prepare('SELECT 1 FROM admins WHERE id = ?').get(id)) return res.status(404).json({ error: 'Reviewer not found' });
  const a = cleanAdmin(req.body, false);
  if (a.error) return res.status(400).json(a);
  if (db.prepare('SELECT 1 FROM admins WHERE username = ? AND id != ?').get(a.username, id)) return res.status(409).json({ error: 'That username is already in use.' });
  db.transaction(() => {
    db.prepare('UPDATE admins SET name = ?, username = ? WHERE id = ?').run(a.name, a.username, id);
    // A new password signs them out everywhere.
    if (a.password) db.prepare('UPDATE admins SET pass_hash = ?, token = ? WHERE id = ?').run(hashPassword(a.password), crypto.randomBytes(24).toString('hex'), id);
    setAdminTeams(id, a.teamIds);
  })();
  if (a.password) toAdmin(id, 'signout', {});
  else toAdmin(id, 'teams', {});
  res.json({ ok: true });
});
app.delete('/api/admin/admins/:id', adminAuth, superOnly, (req, res) => {
  const id = +req.params.id;
  toAdmin(id, 'signout', {});
  db.prepare('DELETE FROM admins WHERE id = ?').run(id);
  res.json({ ok: true });
});

app.get('/api/admin/summary', adminAuth, (req, res) => {
  const sc = teamScope(req, 'team_id');
  const c = db.prepare(`SELECT status, COUNT(*) n FROM submissions WHERE ${sc.sql} GROUP BY status`).all(...sc.args);
  const counts = { pending: 0, approved: 0, rejected: 0 };
  c.forEach(r => (counts[r.status] = r.n));
  res.json({
    counts,
    showLeaderboard: leaderboardForTeams(),
    submissionsOpen: getSetting('submissionsOpen', true),
    submissionsCloseAt: getSetting('submissionsCloseAt', null),
    submissionsAutoClosedAt: getSetting('submissionsAutoClosedAt', null),
    teamLeaderboardAvailable: TEAM_LEADERBOARD_AVAILABLE,
  });
});

app.get('/api/admin/submissions', adminAuth, (req, res) => {
  const sc = teamScope(req, 's.team_id');
  const where = [sc.sql], args = [...sc.args];
  if (['pending', 'approved', 'rejected'].includes(req.query.status)) { where.push('s.status = ?'); args.push(req.query.status); }
  if (req.query.team) { where.push('s.team_id = ?'); args.push(+req.query.team); }
  if (req.query.task) { where.push('s.task_id = ?'); args.push(+req.query.task); }
  // Pending queue is oldest-first (fair review order); everything else newest-first.
  const order = req.query.status === 'pending' ? 's.id ASC' : 's.id DESC';
  const rows = db.prepare(`
    SELECT s.*, t.name AS team_name, k.title AS task_title, k.points, k.description AS task_description, m.name AS member_name
    FROM submissions s JOIN teams t ON t.id = s.team_id JOIN tasks k ON k.id = s.task_id
    LEFT JOIN members m ON m.id = s.member_id
    WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 300`).all(...args);
  const media = mediaFor(rows.map(r => r.id));
  rows.forEach(r => (r.media = media[r.id] || []));
  res.json(rows);
});

app.post('/api/admin/submissions/:id/review', adminAuth, (req, res) => {
  const status = req.body.status;
  const comment = String(req.body.comment || '').trim().slice(0, 1000);
  if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
  if (status === 'rejected' && !comment) return res.status(400).json({ error: 'Add a comment so the team knows why it was rejected.' });
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(req.params.id);
  if (!sub || !canSeeTeam(req, sub.team_id)) return res.status(404).json({ error: 'Not found' });
  if (status === 'approved') {
    const other = db.prepare(`SELECT id FROM submissions WHERE team_id = ? AND task_id = ? AND status = 'approved' AND id != ?`).get(sub.team_id, sub.task_id, sub.id);
    if (other) return res.status(409).json({ error: 'This team already has an approved submission for this task.' });
  }
  db.prepare('UPDATE submissions SET status = ?, comment = ?, reviewed_at = unixepoch(), reviewed_by = ? WHERE id = ?').run(status, comment, req.admin.name, sub.id);
  const task = db.prepare('SELECT title, points FROM tasks WHERE id = ?').get(sub.task_id);
  toTeam(sub.team_id, 'review', { submissionId: sub.id, status, comment, task: task.title, points: task.points });
  toAdmins('reviewed', { id: sub.id, teamId: sub.team_id });
  if (leaderboardForTeams()) toAllTeams('leaderboard', {});
  res.json({ ok: true });
});

app.get('/api/admin/teams', adminAuth, (req, res) => {
  const sc = teamScope(req, 't.id');
  const teams = withPenalties(db.prepare(`${scoreSql} WHERE ${sc.sql} ORDER BY t.id`).all(...sc.args));
  const members = db.prepare(`SELECT ${MEMBER_COLS} FROM members ORDER BY id`).all().map(memberOut);
  const reviewers = req.admin.super ? db.prepare('SELECT at.team_id, a.name FROM admin_teams at JOIN admins a ON a.id = at.admin_id ORDER BY a.name').all() : [];
  teams.forEach(t => {
    t.members = members.filter(m => m.team_id === t.id);
    t.reviewers = reviewers.filter(r => r.team_id === t.id).map(r => r.name);
  });
  res.json({ teams, maxMembers: MAX_MEMBERS });
});
app.get('/api/admin/teams/:id', adminAuth, (req, res) => {
  const id = +req.params.id;
  if (!canSeeTeam(req, id) || !db.prepare('SELECT 1 FROM teams WHERE id = ?').get(id)) return res.status(404).json({ error: 'Team not found' });
  const st = teamState(id);
  st.team.rejected = db.prepare(`SELECT COUNT(*) n FROM submissions WHERE team_id = ? AND status = 'rejected'`).get(id).n;
  res.json(st);
});
// Super admin only: reviewers don't see other teams' scores.
app.get('/api/admin/leaderboard', adminAuth, superOnly, (req, res) => res.json(leaderboard()));

app.post('/api/admin/teams', adminAuth, superOnly, (req, res) => {
  const n = db.prepare('SELECT COUNT(*) n FROM teams').get().n;
  const name = String(req.body.name || '').trim() || `Team ${String(n + 1).padStart(2, '0')}`;
  db.prepare('INSERT INTO teams (name, code) VALUES (?, ?)').run(name.slice(0, 40), uniqueCode());
  res.json({ ok: true });
});
app.patch('/api/admin/teams/:id', adminAuth, superOnly, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'Name required' });
  db.prepare('UPDATE teams SET name = ? WHERE id = ?').run(name, req.params.id);
  toTeam(+req.params.id, 'refresh', {});
  res.json({ ok: true });
});
app.post('/api/admin/teams/:id/new-code', adminAuth, superOnly, (req, res) => {
  db.prepare('UPDATE teams SET code = ? WHERE id = ?').run(uniqueCode(), req.params.id);
  res.json({ ok: true });
});
// Delete media files everywhere: local copy (if still here) and the Drive copy (moved to trash).
function purgeMedia(rows) {
  rows.forEach(m => { if (!m.local_deleted) fs.unlink(path.join(UPLOAD_DIR, m.filename), () => {}); });
  drive.trash(rows.filter(m => m.drive_id).map(m => m.drive_id));
}
function deleteSubmissions(subIds) {
  if (!subIds.length) return 0;
  const q = subIds.map(() => '?').join(',');
  const media = db.prepare(`SELECT * FROM media WHERE submission_id IN (${q})`).all(...subIds);
  db.prepare(`DELETE FROM submissions WHERE id IN (${q})`).run(...subIds); // media rows cascade
  purgeMedia(media);
  return media.length;
}

// Remove a member. ?withMedia=1 also deletes every submission they sent (and its photos/videos).
app.delete('/api/admin/members/:id', adminAuth, superOnly, (req, res) => {
  const m = db.prepare('SELECT team_id, selfie, selfie_drive_id FROM members WHERE id = ?').get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Member not found' });
  if (m.selfie) fs.unlink(path.join(UPLOAD_DIR, m.selfie), () => {});
  if (m.selfie_drive_id) drive.trash([m.selfie_drive_id]);
  let files = 0;
  db.transaction(() => {
    if (req.query.withMedia === '1') {
      files = deleteSubmissions(db.prepare('SELECT id FROM submissions WHERE member_id = ?').all(req.params.id).map(r => r.id));
    }
    const staged = db.prepare('SELECT * FROM uploads WHERE member_id = ?').all(req.params.id);
    staged.forEach(u => fs.unlink(path.join(UPLOAD_DIR, u.filename), () => {}));
    db.prepare('DELETE FROM members WHERE id = ?').run(req.params.id); // their session ends: next request asks them to rejoin
  })();
  toTeam(m.team_id, 'refresh', {});
  toAdmins('reviewed', { teamId: m.team_id });
  res.json({ ok: true, deletedFiles: files });
});

// Delete a team with its members, submissions and media (media goes to the Drive trash).
app.delete('/api/admin/teams/:id', adminAuth, superOnly, (req, res) => {
  const t = db.prepare('SELECT id FROM teams WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Team not found' });
  let files = 0;
  db.transaction(() => {
    files = deleteSubmissions(db.prepare('SELECT id FROM submissions WHERE team_id = ?').all(t.id).map(r => r.id));
    db.prepare('SELECT filename FROM uploads WHERE team_id = ?').all(t.id).forEach(u => fs.unlink(path.join(UPLOAD_DIR, u.filename), () => {}));
    const selfies = db.prepare('SELECT selfie, selfie_drive_id FROM members WHERE team_id = ? AND selfie IS NOT NULL').all(t.id);
    selfies.forEach(m => fs.unlink(path.join(UPLOAD_DIR, m.selfie), () => {}));
    drive.trash(selfies.filter(m => m.selfie_drive_id).map(m => m.selfie_drive_id));
    // Forget its Drive folders so a future team that reuses this id gets fresh ones.
    db.prepare("DELETE FROM drive_folders WHERE key = ? OR key LIKE ?").run(`team:${t.id}`, `team:${t.id}:%`);
    db.prepare('DELETE FROM teams WHERE id = ?').run(t.id); // members, submissions and uploads cascade
  })();
  toTeam(t.id, 'refresh', {}); // its players get signed out
  toAdmins('teams', {});
  res.json({ ok: true, deletedFiles: files });
});

// Delete a whole submission with all its photos/videos. Points update automatically.
app.delete('/api/admin/submissions/:id', adminAuth, superOnly, (req, res) => {
  const sub = db.prepare('SELECT team_id FROM submissions WHERE id = ?').get(req.params.id);
  if (!sub) return res.status(404).json({ error: 'Submission not found' });
  const files = deleteSubmissions([+req.params.id]);
  toTeam(sub.team_id, 'refresh', {});
  toAdmins('reviewed', { teamId: sub.team_id });
  res.json({ ok: true, deletedFiles: files });
});

// Delete one photo/video. Deleting the last one removes the submission too.
app.delete('/api/admin/media/:id', adminAuth, superOnly, (req, res) => {
  const m = db.prepare('SELECT media.*, s.team_id FROM media JOIN submissions s ON s.id = media.submission_id WHERE media.id = ?').get(req.params.id);
  if (!m) return res.status(404).json({ error: 'File not found' });
  const left = db.prepare('SELECT COUNT(*) n FROM media WHERE submission_id = ?').get(m.submission_id).n;
  const hasLink = !!db.prepare("SELECT 1 FROM submissions WHERE id = ? AND link != ''").get(m.submission_id);
  const dropSub = left <= 1 && !hasLink;
  if (dropSub) deleteSubmissions([m.submission_id]);
  else { db.prepare('DELETE FROM media WHERE id = ?').run(m.id); purgeMedia([m]); }
  toTeam(m.team_id, 'refresh', {});
  toAdmins('reviewed', { teamId: m.team_id });
  res.json({ ok: true, submissionDeleted: dropSub });
});

app.get('/api/admin/tasks', adminAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM tasks ORDER BY sort, id').all());
});
function cleanTask(b) {
  const int = (v, max) => Math.max(0, Math.min(max, parseInt(v, 10) || 0));
  const t = {
    title: String(b.title || '').trim().slice(0, 120),
    description: String(b.description || '').trim().slice(0, 1000),
    points: int(b.points, 10000),
    min_photos: int(b.min_photos, MAX_FILES),
    min_videos: int(b.min_videos, 5),
    needs_link: b.needs_link === true || b.needs_link === 1 || b.needs_link === '1' || b.needs_link === 'on' ? 1 : 0,
    link_label: String(b.link_label || '').trim().slice(0, 60),
    allow_gallery: b.allow_gallery === true || b.allow_gallery === 1 || b.allow_gallery === '1' || b.allow_gallery === 'on' ? 1 : 0,
  };
  if (t.min_photos + t.min_videos > MAX_FILES) t.min_photos = MAX_FILES - t.min_videos;
  const ms = v => { const n = Number(v); return Number.isFinite(n) && n > 1.5e12 && n < 4e12 ? Math.round(n) : null; };
  t.opens_at = ms(b.opens_at);
  t.closes_at = ms(b.closes_at);
  return t;
}
const taskError = t => !t.title ? 'Title required' : t.opens_at && t.closes_at && t.closes_at <= t.opens_at ? 'The closing time must be after the opening time.' : '';
app.post('/api/admin/tasks', adminAuth, superOnly, (req, res) => {
  const t = cleanTask(req.body);
  const bad = taskError(t);
  if (bad) return res.status(400).json({ error: bad });
  const sort = (db.prepare('SELECT MAX(sort) m FROM tasks').get().m || 0) + 1;
  db.prepare('INSERT INTO tasks (title, description, points, sort, min_photos, min_videos, needs_link, link_label, allow_gallery, opens_at, closes_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(t.title, t.description, t.points, sort, t.min_photos, t.min_videos, t.needs_link, t.link_label, t.allow_gallery, t.opens_at, t.closes_at);
  toAllTeams('refresh', {});
  res.json({ ok: true });
});
app.put('/api/admin/tasks/:id', adminAuth, superOnly, (req, res) => {
  const t = cleanTask(req.body);
  const bad = taskError(t);
  if (bad) return res.status(400).json({ error: bad });
  db.prepare('UPDATE tasks SET title = ?, description = ?, points = ?, min_photos = ?, min_videos = ?, needs_link = ?, link_label = ?, allow_gallery = ?, opens_at = ?, closes_at = ? WHERE id = ?')
    .run(t.title, t.description, t.points, t.min_photos, t.min_videos, t.needs_link, t.link_label, t.allow_gallery, t.opens_at, t.closes_at, req.params.id);
  toAllTeams('refresh', {});
  res.json({ ok: true });
});
// Reorder: swap with the neighbour above (dir = -1) or below (dir = 1).
app.post('/api/admin/tasks/:id/move', adminAuth, superOnly, (req, res) => {
  const dir = req.body.dir === -1 || req.body.dir === '-1' ? -1 : 1;
  db.transaction(() => {
    const all = db.prepare('SELECT id FROM tasks ORDER BY sort, id').all().map(r => r.id);
    const i = all.indexOf(+req.params.id), j = i + dir;
    if (i < 0 || j < 0 || j >= all.length) return;
    [all[i], all[j]] = [all[j], all[i]];
    const upd = db.prepare('UPDATE tasks SET sort = ? WHERE id = ?');
    all.forEach((id, k) => upd.run(k + 1, id));
  })();
  toAllTeams('refresh', {});
  res.json({ ok: true });
});
app.delete('/api/admin/tasks/:id', adminAuth, superOnly, (req, res) => {
  const n = db.prepare('SELECT COUNT(*) n FROM submissions WHERE task_id = ?').get(req.params.id).n;
  if (n && req.query.force !== '1') return res.status(409).json({ error: `This task has ${n} submission(s). Deleting it removes them and their points.`, needsForce: true });
  deleteSubmissions(db.prepare('SELECT id FROM submissions WHERE task_id = ?').all(req.params.id).map(r => r.id));
  db.prepare('DELETE FROM tasks WHERE id = ?').run(req.params.id);
  toAllTeams('refresh', {});
  res.json({ ok: true });
});

// ---------- Check-in (super admin) ----------
app.get('/api/admin/checkin', adminAuth, superOnly, (req, res) => {
  const cfg = checkinConfig();
  const ct = checkinTeams(cfg);
  const teams = db.prepare('SELECT id, name FROM teams ORDER BY id').all()
    .map(t => ({ ...t, ...(ct.get(t.id) || { members: [], total: 0, done: 0, arrivedAt: null, lateMin: 0, penalty: 0, final: false }) }));
  res.json({ ...cfg, serverNow: Date.now(), teams });
});
function setCheckinOpen(open, at = Date.now()) {
  setSetting(open ? 'checkinOpenAt' : 'checkinCloseAt', null); // that switch has happened: drop its timer
  if (open === getSetting('checkinOpen', false)) return;
  setSetting('checkinOpen', open);
  if (open) { if (!getSetting('checkinOpenedAt', null)) setSetting('checkinOpenedAt', at); setSetting('checkinClosedAt', null); }
  else setSetting('checkinClosedAt', at);
}
// Scheduled check-in: turn it on and off at set times, so nobody has to be at the switch.
// On: players get the scan banner. Off: the banner goes, the QR screen goes blank, teams still out stop losing points.
function checkinSchedule() {
  const now = Date.now();
  for (const [key, open] of [['checkinOpenAt', true], ['checkinCloseAt', false]]) {
    const at = getSetting(key, null);
    if (!at || now < at) continue;
    setCheckinOpen(open, at);
    console.log(`Check-in turned ${open ? 'on' : 'off'} automatically at ${new Date(at).toISOString()}`);
    toAllTeams('refresh', {});
    toAdmins('checkin', {});
  }
}
setInterval(checkinSchedule, 5000);

app.post('/api/admin/checkin/settings', adminAuth, superOnly, (req, res) => {
  const b = req.body;
  if (b.openAt !== undefined) {
    const at = b.openAt === null ? null : Number(b.openAt);
    if (at !== null && (!Number.isFinite(at) || at <= Date.now() || at > 4e12)) return res.status(400).json({ error: 'Pick a time in the future.' });
    if (at !== null && getSetting('checkinOpen', false)) return res.status(400).json({ error: 'Check-in is already open.' });
    setSetting('checkinOpenAt', at);
  }
  if (b.closeAt !== undefined) {
    const at = b.closeAt === null ? null : Number(b.closeAt);
    if (at !== null && (!Number.isFinite(at) || at <= Date.now() || at > 4e12)) return res.status(400).json({ error: 'Pick a time in the future.' });
    const openAt = getSetting('checkinOpenAt', null);
    if (at !== null && openAt && at <= openAt) return res.status(400).json({ error: 'The turn-off time must be after the turn-on time.' });
    setSetting('checkinCloseAt', at);
  }
  if (typeof b.open === 'boolean') setCheckinOpen(b.open);
  if (b.deadline !== undefined) {
    const d = Number(b.deadline);
    if (!Number.isFinite(d) || d < 1.5e12 || d > 4e12) return res.status(400).json({ error: 'Invalid deadline' });
    setSetting('checkinDeadline', d);
  }
  if (b.perMinute !== undefined) {
    const p = Math.round(Number(b.perMinute));
    if (!Number.isFinite(p) || p < 0 || p > 1000) return res.status(400).json({ error: 'Points per minute must be 0–1000.' });
    setSetting('checkinPenalty', p);
  }
  toAllTeams('refresh', {});
  toAdmins('checkin', {});
  res.json({ ok: true, ...checkinConfig() });
});
// The code for the venue screen. The page asks again when it expires.
app.get('/api/admin/checkin/qr', adminAuth, superOnly, async (req, res) => {
  const now = Date.now(), slot = Math.floor(now / CHECKIN_SLOT_MS);
  const svg = await QRCode.toString(checkinCode(slot), { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } });
  const open = getSetting('checkinOpen', false);
  // Closed: no code at all, so the screen stays blank and a photo of an old screen is useless.
  res.json({ svg: open ? svg : '', serverNow: now, expiresAt: (slot + 1) * CHECKIN_SLOT_MS, open, closeAt: getSetting('checkinCloseAt', null), closedAt: getSetting('checkinClosedAt', null) });
});
// Organiser marks a member in (dead phone etc.) or undoes a check-in.
app.post('/api/admin/checkin/members/:id', adminAuth, superOnly, (req, res) => {
  const m = db.prepare('SELECT id, team_id FROM members WHERE id = ?').get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Member not found' });
  if (req.body.checkedIn) {
    const at = Number(req.body.at) > 1.5e12 ? Number(req.body.at) : Date.now();
    db.prepare("INSERT INTO checkins (member_id, team_id, at, method, marked_by) VALUES (?, ?, ?, 'admin', ?) ON CONFLICT(member_id) DO UPDATE SET at = excluded.at, method = 'admin', marked_by = excluded.marked_by")
      .run(m.id, m.team_id, at, req.admin.name);
  } else db.prepare('DELETE FROM checkins WHERE member_id = ?').run(m.id);
  toTeam(m.team_id, 'refresh', {});
  toAdmins('checkin', { teamId: m.team_id });
  res.json({ ok: true });
});
app.post('/api/admin/checkin/reset', adminAuth, superOnly, (req, res) => {
  db.prepare('DELETE FROM checkins').run();
  for (const k of ['checkinOpenedAt', 'checkinClosedAt', 'checkinOpenAt', 'checkinCloseAt']) setSetting(k, null);
  setSetting('checkinOpen', false);
  toAllTeams('refresh', {});
  toAdmins('checkin', {});
  res.json({ ok: true });
});

app.post('/api/admin/settings', adminAuth, superOnly, (req, res) => {
  for (const k of ['showLeaderboard', 'submissionsOpen']) if (typeof req.body[k] === 'boolean') setSetting(k, req.body[k]);
  if (req.body.submissionsCloseAt !== undefined) {
    const at = req.body.submissionsCloseAt === null ? null : Number(req.body.submissionsCloseAt);
    if (at !== null && (!Number.isFinite(at) || at <= Date.now())) return res.status(400).json({ error: 'Pick a time in the future.' });
    setSetting('submissionsCloseAt', at);
  }
  if (req.body.submissionsOpen === true) setSetting('submissionsAutoClosedAt', null);
  toAllTeams('refresh', {});
  res.json({ ok: true });
});

app.get('/api/admin/drive', adminAuth, superOnly, (req, res) => res.json(drive.info()));
app.post('/api/admin/drive/retry', adminAuth, superOnly, (req, res) => { drive.retryFailed(); res.json({ ok: true }); });

// Connecting a personal Google account: Admin → Settings → "Connect Google Drive" → Google → back here.
// The redirect URL must be listed in the OAuth client in Cloud Console (see DRIVE_SETUP.md).
const publicUrl = req => (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
app.post('/api/admin/drive/connect', adminAuth, superOnly, (req, res) => {
  if (drive.mode !== 'oauth') return res.status(400).json({ error: 'Google Drive OAuth client is not configured on the server.' });
  res.json({ url: drive.authUrl(publicUrl(req) + '/oauth/google/callback') });
});
app.get('/oauth/google/callback', async (req, res) => {
  const back = msg => res.redirect('/admin?drive=' + encodeURIComponent(msg) + '#/settings');
  if (req.query.error) return back('error:' + (req.query.error === 'access_denied' ? 'You cancelled the Google sign-in.' : req.query.error));
  try { await drive.completeAuth(String(req.query.code || ''), String(req.query.state || '')); back('connected'); }
  catch (err) { console.error('Google Drive connect failed:', err.message); back('error:' + err.message); }
});
app.post('/api/admin/drive/disconnect', adminAuth, superOnly, async (req, res) => { await drive.disconnect(); res.json({ ok: true }); });
let driveNotify = null;
drive.onChange.add(() => { clearTimeout(driveNotify); driveNotify = setTimeout(() => toAdmins('drive', {}), 1500); });

app.get('/api/admin/export.csv', adminAuth, superOnly, (req, res) => {
  const rows = db.prepare(`
    SELECT t.name team, k.title task, k.points, s.status, s.comment, s.reviewed_by, m.name member, s.link,
      datetime(s.created_at, 'unixepoch', '+330 minutes') submitted_at_ist, datetime(s.reviewed_at, 'unixepoch', '+330 minutes') reviewed_at_ist,
      (SELECT group_concat(
         md.kind || CASE WHEN md.source = 'gallery' THEN ' (gallery)' ELSE '' END || ' ' || COALESCE(strftime('%Y-%m-%d %H:%M:%S', md.captured_at / 1000, 'unixepoch', '+330 minutes') || ' IST', 'time unknown') || ' @ ' ||
         CASE WHEN md.lat IS NULL THEN 'no location' ELSE printf('%.6f,%.6f (±%dm)', md.lat, md.lng, CAST(COALESCE(md.accuracy, 0) AS INTEGER)) END, ' | ')
       FROM media md WHERE md.submission_id = s.id) media_capture
    FROM submissions s JOIN teams t ON t.id = s.team_id JOIN tasks k ON k.id = s.task_id LEFT JOIN members m ON m.id = s.member_id ORDER BY s.id`).all();
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const cols = ['team', 'task', 'points', 'status', 'comment', 'reviewed_by', 'member', 'link', 'submitted_at_ist', 'reviewed_at_ist', 'media_capture'];
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="mumbai-maxxing-submissions.csv"');
  res.send([cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n'));
});

// ---------- Static ----------
app.use('/media', express.static(UPLOAD_DIR, { maxAge: '7d', immutable: true }));
// Not on this server any more? It was moved to Google Drive: stream it from there.
app.get('/media/:file', async (req, res) => {
  const m = db.prepare('SELECT drive_id FROM media WHERE filename = ?').get(req.params.file);
  if (!m?.drive_id || !drive.isReady()) return res.status(404).send('Not found');
  try { await drive.stream(m.drive_id, req, res); }
  catch (err) { console.error('Drive stream failed:', err.message); if (!res.headersSent) res.status(502).send('Could not load from Google Drive'); }
});
app.get('/vendor/jsQR.js', (req, res) => res.sendFile(require.resolve('jsqr/dist/jsQR.js'), { maxAge: '30d' }));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, p) => { if (/\.(html|js|webmanifest)$/.test(p)) res.setHeader('Cache-Control', 'no-cache'); },
}));

app.listen(PORT, () => {
  console.log(`Mumbai Maxxing running on http://localhost:${PORT}  (admin: /admin)`);
  drive.start();
});

// Optional HTTPS listener, for testing the camera on phones over local Wi-Fi.
// Phones only allow camera access on https. In production, terminate HTTPS at your host/proxy instead.
if (process.env.SSL_KEY && process.env.SSL_CERT) {
  const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
  require('https').createServer({ key: fs.readFileSync(process.env.SSL_KEY), cert: fs.readFileSync(process.env.SSL_CERT) }, app)
    .listen(HTTPS_PORT, () => console.log(`HTTPS on https://<this-computer-ip>:${HTTPS_PORT}`));
}
