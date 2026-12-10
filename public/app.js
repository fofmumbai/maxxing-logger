/* Mumbai Maxxing — team app */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

const MAX_ITEMS = 12;
const STATUS_LABEL = { todo: 'To do', pending: 'In review', approved: 'Approved', rejected: 'Rejected' };
const svg = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const STATUS_ICON = {
  todo: '',
  pending: svg('<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 2"/>'),
  approved: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  rejected: svg('<path d="M12 7v6M12 17h.01"/>'),
};
const ICON_X = icon('x');
// Static markup marks icon spots with data-icon; swap in the SVGs once.
document.querySelectorAll('[data-icon]').forEach(e => { e.outerHTML = icon(e.dataset.icon); });

// Styled confirmation popup (resolves true/false).
function confirmBox(title, body, okLabel, danger = false) {
  return new Promise(resolve => {
    const el = document.createElement('div');
    el.className = 'dlg-scrim';
    el.innerHTML = `<div class="dlg" role="alertdialog" aria-modal="true" aria-label="${esc(title)}"><h3>${esc(title)}</h3><p>${body}</p>
      <div class="dlg-actions"><button class="btn ghost" data-v="0">Cancel</button><button class="btn ${danger ? 'coral' : ''}" data-v="1">${esc(okLabel)}</button></div></div>`;
    el.onclick = e => { const b = e.target.closest('[data-v]'); if (b || e.target === el) { el.remove(); resolve(b?.dataset.v === '1'); } };
    document.body.appendChild(el);
  });
}

function updateChipFade() {
  const c = $('#filterChips');
  c.classList.toggle('at-end', c.scrollLeft + c.clientWidth >= c.scrollWidth - 4);
}
const AVATAR_COLORS = ['var(--lime)', 'var(--coral)', 'var(--green)', '#C9C8FF'];

let token = store.get('mm_token');
let state = null;
let filter = 'all';
let taskQuery = '';
const fold = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// Task order: 'num' (task number) or 'points' (most points first). Remembered per phone.
let taskSort = store.get('mm_task_sort') === 'points' ? 'points' : 'num';
let tab = 'tasks';
let es = null;
let openTaskId = null;
let draft = []; // [{file, url, kind}]

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// ---------- API ----------
async function api(path, opts = {}) {
  const sentWith = token;
  // opts.timeout: give up on a hanging request (a weak signal) instead of waiting forever.
  const ctl = opts.timeout ? new AbortController() : null;
  if (ctl) setTimeout(() => ctl.abort(), opts.timeout);
  const res = await fetch(path, {
    ...opts,
    ...(ctl ? { signal: ctl.signal } : {}),
    headers: { ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...opts.headers },
  });
  const data = await res.json().catch(() => ({}));
  // Only sign out if this device is still on the session that was rejected: a slow request from an
  // older session finishing after a new join must not sign the new one out.
  if (res.status === 401 && token && token === sentWith) { logout(); throw new Error(data.error || 'Please join again'); }
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}

const TOAST_MAX = 3;
function toast(title, body = '', kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.innerHTML = `<b>${esc(title)}</b>${body ? `<span>${esc(body)}</span>` : ''}<button class="toast-x" aria-label="Dismiss">${icon('x')}</button>`;
  el.onclick = () => el.remove(); // the ✕, or a tap anywhere on it
  const host = $('#toasts');
  host.appendChild(el);
  // Busy moments (many submissions at once) shouldn't cover the screen: keep only the newest few.
  while (host.children.length > TOAST_MAX) host.firstElementChild.remove();
  setTimeout(() => el.remove(), kind ? 7000 : 3500);
}

// Popup with several labelled choices; resolves to the chosen value, or null for the last (cancel) button / tap outside.
// buttons: [{ label, value, kind: 'primary' | 'danger' | 'ghost' }]
function chooseBox(title, body, buttons) {
  return new Promise(resolve => {
    const el = document.createElement('div');
    el.className = 'dlg-scrim';
    el.innerHTML = `<div class="dlg" role="alertdialog" aria-modal="true" aria-label="${esc(title)}"><h3>${esc(title)}</h3><p>${body}</p>
      <div class="dlg-actions stack">${buttons.map((b, i) => `<button class="btn ${b.kind === 'danger' ? 'coral' : b.kind === 'ghost' ? 'ghost' : 'blue'}" data-i="${i}">${esc(b.label)}</button>`).join('')}</div></div>`;
    el.onclick = e => { const b = e.target.closest('[data-i]'); if (b || e.target === el) { el.remove(); resolve(b ? buttons[+b.dataset.i].value : null); } };
    document.body.appendChild(el);
  });
}

// ---------- Join ----------
$('#filterChips').addEventListener('scroll', updateChipFade, { passive: true });
$('#codeInput').value = new URLSearchParams(location.search).get('code') || '';
$('#joinForm').onsubmit = async e => {
  e.preventDefault();
  const btn = $('#joinBtn');
  btn.disabled = true;
  $('#joinErr').classList.add('hidden');
  try {
    const r = await api('/api/join', { method: 'POST', body: JSON.stringify({ code: $('#codeInput').value, name: $('#nameInput').value }) });
    token = r.token;
    store.set('mm_token', token);
    history.replaceState(null, '', '/');
    await boot();
  } catch (err) {
    $('#joinErr').textContent = err.message;
    $('#joinErr').classList.remove('hidden');
  } finally { btn.disabled = false; }
};

// Exactly one of the three screens (join, permissions/onboarding, app) is ever on the page.
function showScreen(name) {
  for (const s of ['join', 'perms', 'app']) $('#' + s).classList.toggle('hidden', s !== name);
  window.scrollTo(0, 0);
}

function logout() {
  token = null; state = null;
  store.del('mm_token');
  es?.close(); es = null;
  // Close anything open over the app (camera, scanner, task sheet) before going back to the join page.
  try { if (!$('#cam').classList.contains('hidden')) { stopStream(); stopGeo(); $('#cam').classList.add('hidden'); } } catch {}
  try { stopScanner(); $('#scan').classList.add('hidden'); } catch {}
  try { stopSelfie(); } catch {}
  $('#sheetHost').innerHTML = '';
  openTaskId = null;
  document.body.style.overflow = '';
  showScreen('join');
}

// ---------- Derived state ----------
function taskStatus(taskId) {
  const subs = state.submissions.filter(s => s.task_id === taskId); // newest first
  if (!subs.length) return { status: 'todo', sub: null, history: [] };
  const approved = subs.find(s => s.status === 'approved');
  const sub = approved || subs[0];
  return { status: sub.status, sub, history: subs };
}

function lastSeen() { return +(store.get('mm_seen_' + state.me.id) || 0); }
function unreadCount() {
  const t = lastSeen(), c = checkinUpdate();
  return state.submissions.filter(s => s.reviewed_at && s.reviewed_at > t).length + (c && c.at > t ? 1 : 0);
}
// The team's end-of-day check-in as an entry in Updates (at = unix seconds, like submissions).
function checkinUpdate() {
  const c = state?.checkin;
  if (!c?.started) return null;
  if (c.arrivedAt) return { at: Math.floor(c.arrivedAt / 1000), by: c.arrivedBy, time: c.arrivedAt };
  return null;
}

// ---------- Render ----------
function render() {
  if (!state) return;
  const { team, tasks } = state;
  $('#teamName').textContent = team.name;
  $('#teamPoints').textContent = team.points;
  $('#progressBar').style.width = (tasks.length ? (team.approved / tasks.length) * 100 : 0) + '%';
  $('#progressLabel').textContent = `${team.approved}/${tasks.length} done`;
  $('#boardBtn').classList.toggle('hidden', !state.showLeaderboard);
  if (!state.showLeaderboard && tab === 'board') setTab('tasks');
  renderCheckinBar();
  // Submissions closed, or closing on a timer the organisers set.
  $('#subsNotice').innerHTML = !state.submissionsOpen
    ? `<div class="sched-bar closed subs-notice">${icon('lock')}<b>Submissions are closed</b></div>`
    : state.submissionsCloseAt ? `<div class="sched-bar ${state.submissionsCloseAt - now() < 15 * 60000 ? 'soon' : ''} subs-notice">${icon('timer')}<b>${cd(state.submissionsCloseAt, 'clock')}</b> left · submissions close at ${whenIST(state.submissionsCloseAt)}</div>` : '';

  const n = unreadCount();
  $('#unreadDot').textContent = n;
  $('#unreadDot').classList.toggle('hidden', !n);

  const statuses = tasks.map(t => ({ t, ...taskStatus(t.id) }));
  const counts = { all: tasks.length, todo: 0, pending: 0, approved: 0, rejected: 0 };
  statuses.forEach(s => counts[s.status]++);
  // Rejected first after To do: those need the team's attention. Empty filters are hidden (except All / To do).
  document.querySelectorAll('[data-sort]').forEach(b => { b.classList.toggle('on', b.dataset.sort === taskSort); b.setAttribute('aria-pressed', b.dataset.sort === taskSort); });
  $('#filterChips').innerHTML = ['all', 'todo', 'rejected', 'pending', 'approved'].filter(f => f === 'all' || f === 'todo' || counts[f] || filter === f).map(f =>
    `<button class="chip ${filter === f ? 'on' : ''}" data-f="${f}">${f === 'all' ? 'All' : STATUS_LABEL[f]}<span class="n">${counts[f]}</span></button>`).join('');
  $('#filterChips').classList.toggle('hidden', tab !== 'tasks');
  updateChipFade();

  // Search matches the task name (accents ignored, so "cafe" finds "café") or its number ("12" / "#12").
  const q = fold(taskQuery.trim());
  const qNum = /^#?\d+$/.test(q) ? +q.replace('#', '') : 0;
  const list = statuses.filter(s => (filter === 'all' || s.status === filter)
    && (!q || fold(s.t.title).includes(q) || tasks.indexOf(s.t) + 1 === qNum));
  if (taskSort === 'points') list.sort((a, b) => b.t.points - a.t.points || tasks.indexOf(a.t) - tasks.indexOf(b.t));
  $('#taskList').innerHTML = list.length ? list.map(({ t, status }) => `
    <button class="task card ${status} ${(status === 'todo' || status === 'rejected') && ['upcoming', 'closed'].includes(taskWindow(t).state) ? 'w-' + taskWindow(t).state : ''}" data-task="${t.id}" aria-label="${esc(t.title)}, ${STATUS_LABEL[status]}, ${t.points} points">
      <span class="ic ${status}">${(status === 'todo' || status === 'rejected') && taskWindow(t).state === 'upcoming' ? icon('lock') : STATUS_ICON[status]}</span>
      <div>
        <h3>${specialBadge(t)}${esc(t.title)}</h3>
        <div class="sub ${status}">#${tasks.indexOf(t) + 1}${status === 'todo' ? '' : ' · ' + STATUS_LABEL[status]}<span class="req-chips">${reqChips(t)}</span>${status === 'todo' || status === 'rejected' ? localCounts[t.id] ? `<span class="draft-chip warn">${icon('note')}${localCounts[t.id]} not uploaded</span>` : savedDraft(t.id) ? `<span class="draft-chip">${icon('note')}Draft saved</span>` : '' : ''}</div>
        ${schedLine(t, status)}
      </div>
      <span class="pill pts">+${t.points}</span>
    </button>`).join('') : `<div class="empty">${q ? `No ${filter === 'all' ? '' : STATUS_LABEL[filter].toLowerCase() + ' '}tasks match “${esc(taskQuery.trim())}”.` : filter === 'all' ? 'No tasks yet.' : `No ${STATUS_LABEL[filter].toLowerCase()} tasks.`}</div>`;

  renderUpdates();
  renderTeam();
  if (openTaskId) renderSheet();
}

function renderUpdates() {
  const seen = lastSeen();
  const items = state.submissions.map(s => ({ at: s.reviewed_at || s.created_at, html: `
    <div class="update card ${s.reviewed_at && s.reviewed_at > seen ? 'unread' : ''}" data-task="${s.task_id}">
      <div class="meta"><b>${esc(s.task_title)}</b><span class="pill st-${s.status}">${STATUS_LABEL[s.status]}${s.status === 'approved' ? ' · +' + s.points : ''}</span></div>
      ${s.comment ? `<div>“${esc(s.comment)}”</div>` : ''}
      <div class="muted small">${s.status === 'pending' ? 'Sent' : 'Reviewed'} ${ago(s.reviewed_at || s.created_at)} · by ${esc(s.member_name || 'a member')} · ${s.media.length} file${s.media.length === 1 ? '' : 's'}</div>
    </div>` }));
  const c = checkinUpdate();
  if (c) items.push({ at: c.at, html: `
    <div class="update card ci-update ${c.at > seen ? 'unread' : ''}">
      <div class="meta"><b>${icon('pin')}End-of-day check-in</b><span class="pill st-approved">Checked in</span></div>
      <div>Checked in at <b>${fmtClock(c.time)}</b> by ${esc(c.by || 'a teammate')}.</div>
      <div class="muted small">${ago(c.at)}</div>
    </div>` });
  items.sort((a, b) => b.at - a.at);
  $('#updateList').innerHTML = items.length ? items.map(i => i.html).join('') : `<div class="empty">No submissions yet. Pick a task and capture it!</div>`;
}

function renderTeam() {
  const { team, members, maxMembers, me } = state;
  $('#teamView').innerHTML = `
    <div class="card codebox"><span class="small" style="opacity:.7">ROOM CODE</span><b>${esc(team.code)}</b><span class="small" style="opacity:.7">${members.length}/${maxMembers} members joined</span></div>
    <div class="card">${members.map((m, i) => `
      <div class="member">${m.selfie ? `<img class="avatar" src="${esc(m.selfie)}" alt="">` : `<div class="avatar" style="background:${AVATAR_COLORS[i % 4]}">${esc(m.name[0].toUpperCase())}</div>`}
      <div style="flex:1"><b>${esc(m.name)}</b>${m.id === me.id ? ' <span class="muted small">(you)</span>' : ''}</div></div>`).join('')}
    </div>
    <div class="card" style="padding:16px; display:grid; gap:4px">
      <b>${team.points} points · ${team.approved}/${state.tasks.length} tasks approved</b>
      <span class="muted small">${team.pending} waiting for review</span>
    </div>
    <button class="card perm-link" id="permLink"><span class="perm-ics">${icon('camera')}${icon('pin')}${icon('bell')}</span><b>Phone permissions</b><span class="muted small perm-go">Camera, location, alerts${icon('chevron-right')}</span></button>
    <button class="linkbtn" id="leaveBtn">Sign out on this device</button>`;
  $('#permLink').onclick = openPerms;
  $('#leaveBtn').onclick = async () => { if (await confirmBox('Sign out on this device?', 'You can rejoin any time with the same room code and <b>the same name</b>.', 'Sign out')) logout(); };
}

async function renderBoard() {
  try {
    const { teams: rows, checkinOpen, checkinStarted } = await api('/api/leaderboard');
    // Once check-in has opened, teams that didn't check in can't win: listed last, unranked.
    const firstOut = rows.findIndex(r => !r.eligible);
    const sep = i => i !== firstOut ? '' : `<div class="lb-sep">${checkinOpen ? (i ? 'Not checked in yet' : 'No team has checked in yet') : "Didn't check in · can't win"}</div>`;
    $('#boardList').innerHTML = `<p class="muted small lb-note">${checkinStarted
        ? (checkinOpen ? 'Only teams that check in can win. Teams move up as they check in.' : 'Final standings. Only teams that checked in could win.')
        : 'Live scores from approved tasks. Only teams that check in at the end can win.'}</p>` +
      rows.map((r, i) => `${sep(i)}
      <div class="lb card ${r.id === state.team.id ? 'me' : ''} ${r.eligible ? '' : 'out'}"><span class="rank ${r.eligible && i < 3 && r.points > 0 ? 'top' + (i + 1) : ''}">${r.eligible ? i + 1 : '–'}</span><span class="name"><span>${esc(r.name)}${r.id === state.team.id ? ' <span class="you">You</span>' : ''}</span>${r.arrivedAt ? `<span class="lb-ci">${icon('check')}Checked in ${fmtClock(r.arrivedAt)}</span>` : ''}</span><span class="pill pts">${r.points}</span></div>`).join('');
  } catch (e) { $('#boardList').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

function ago(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  return new Date(ts * 1000).toLocaleDateString();
}

function setTab(t) {
  tab = t;
  document.querySelectorAll('nav.bottom button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  ['tasks', 'updates', 'team', 'board'].forEach(x => $('#tab-' + x).classList.toggle('hidden', x !== t));
  $('#filterChips').classList.toggle('hidden', t !== 'tasks');
  if (t === 'updates' && state) { store.set('mm_seen_' + state.me.id, String(Math.floor(Date.now() / 1000))); setTimeout(render, 1500); }
  if (t === 'board') renderBoard();
  window.scrollTo(0, 0);
}

// ---------- Task sheet ----------
const savedDraft = taskId => state?.drafts?.find(d => d.taskId === taskId);
// A draft only matters while the team can still send this task (not in review or approved).
const canDraft = taskId => ['todo', 'rejected'].includes(taskStatus(taskId).status);

function openTask(id) {
  let restore = null;
  if (openTaskId !== id) {
    clearDraft();
    // Bring back captures saved for later on this task (already uploaded, so nothing to redo).
    restore = canDraft(id) ? savedDraft(id) : null;
    if (restore) draft = restore.items.map(it => ({
      key: ++keySeq, file: { size: it.size, name: '' }, url: it.url, kind: it.kind, duration: it.duration,
      meta: { capturedAt: it.capturedAt, lat: it.lat, lng: it.lng, acc: it.accuracy }, source: it.source,
      state: 'done', progress: 1, uploadId: it.id, saved: true,
    }));
  }
  const fresh = openTaskId !== id;
  openTaskId = id;
  renderSheet();
  if (restore) {
    if ($('#noteInput')) $('#noteInput').value = restore.note;
    if ($('#linkInput')) { $('#linkInput').value = restore.link; refreshReq(); }
    updateSendBtn();
  }
  // Plus anything that never made it to the server (kept on this phone).
  if (fresh && canDraft(id)) restoreLocal(id, !!restore);
}
async function closeSheet(force = false) {
  if (sending && !force) return;
  const taskId = openTaskId;
  const hadSaved = !!savedDraft(taskId);
  const note = $('#noteInput')?.value.trim() || '', link = $('#linkInput')?.value.trim() || '';
  // Everything removed from a saved draft: drop it quietly.
  if (!force && hadSaved && !draft.length && !note && !link) {
    api('/api/drafts/' + taskId, { method: 'DELETE' }).catch(() => {});
    state.drafts = state.drafts.filter(d => d.taskId !== taskId);
  } else if (!force && canDraft(taskId) && (draft.length || note || link)) {
    const n = draft.length;
    const what = n ? `<b>${n} photo${n === 1 ? '' : 's'}/video${n === 1 ? '' : 's'}</b>` : 'a note or link';
    const choice = await chooseBox('Save for later?', `You have ${what} on this task that ${n === 1 || !n ? "hasn't" : "haven't"} been sent. Save ${n === 1 || !n ? 'it' : 'them'} here to finish later, or discard.`, [
      { label: 'Save for later', value: 'save', kind: 'primary' },
      { label: 'Discard', value: 'discard', kind: 'danger' },
      { label: 'Keep editing', value: null, kind: 'ghost' },
    ]);
    if (!choice) return;
    if (choice === 'save') return saveDraft(taskId);
    if (hadSaved) api('/api/drafts/' + taskId, { method: 'DELETE' }).catch(() => {});
    state.drafts = (state.drafts || []).filter(d => d.taskId !== taskId);
    // Discarded: forget what this phone kept for the task too.
    localNote.del(taskId);
    localMine(taskId).then(rs => Promise.all(rs.map(r => localDel(r.id)))).then(refreshLocal);
  }
  clearDraft();
  shutSheet();
}
function shutSheet() {
  openTaskId = null;
  $('#sheetHost').innerHTML = '';
  document.body.style.overflow = '';
  if (state) { render(); refreshLocal(); }
}

// Save for later never waits on the network. Files already uploaded go into the server draft; the rest
// stay on this phone (IndexedDB) and upload when the task is opened again. Works offline too.
async function saveDraft(taskId) {
  const note = $('#noteInput')?.value || '', link = $('#linkInput')?.value || '';
  const up = draft.filter(d => d.state === 'done');
  const onPhone = draft.length - up.length;
  const hadSaved = !!savedDraft(taskId);
  let serverOk = true;
  if (up.length || note.trim() || link.trim() || hadSaved) {
    sending = true; lockSheet(true);
    try {
      const r = await api('/api/drafts/' + taskId, { method: 'PUT', timeout: 10000, body: JSON.stringify({ upload_ids: up.map(d => d.uploadId), note, link }) });
      state.drafts = r.drafts;
    } catch { serverOk = false; }
    sending = false;
  }
  if (serverOk) { up.forEach(d => localDel(d.localId)); localNote.del(taskId); }
  else localNote.set(taskId, { note, link }); // offline: everything, note included, stays on the phone
  clearDraft(false, true);
  shutSheet();
  toast('Saved for later', !serverOk ? "You're offline, so it's saved on this phone. Open the task again when you're back online to finish."
    : onPhone ? `${onPhone} ${onPhone === 1 ? "item hasn't" : "items haven't"} uploaded yet. Saved on this phone: open the task again to finish uploading.`
    : 'Open the task again to finish and send it.');
}
// discardOnServer=false after a successful send (files now belong to the submission).
// keepLocal=true when saving for later: unsent files stay in the phone's store.
function clearDraft(discardOnServer = true, keepLocal = false) {
  draft.forEach(d => {
    d.removed = true;
    d.xhr?.abort();
    if (discardOnServer && d.uploadId) api('/api/uploads/' + d.uploadId, { method: 'DELETE' }).catch(() => {});
    if (!keepLocal) localDel(d.localId);
    if (d.url.startsWith('blob:')) URL.revokeObjectURL(d.url);
  });
  draft = [];
}

// ---------- Captures kept on this phone ----------
// Every capture is written to IndexedDB the moment it's taken and removed once it's sent, saved to the
// server draft, removed or discarded. So a dropped connection, Save for later while offline, or the app
// being closed never loses a photo: it uploads the next time the task is opened.
let localDbP = null;
const localDb = () => localDbP ||= new Promise((res, rej) => {
  const r = indexedDB.open('mm-captures', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id' });
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function localTx(mode, fn) {
  const db = await localDb();
  return new Promise((res, rej) => {
    const tx = db.transaction('items', mode);
    const req = fn(tx.objectStore('items'));
    tx.oncomplete = () => res(req?.result);
    tx.onerror = () => rej(tx.error);
  });
}
const localPut = rec => localTx('readwrite', s => s.put(rec)).catch(() => {});
const localDel = id => id ? localTx('readwrite', s => s.delete(id)).catch(() => {}) : Promise.resolve();
const localAll = () => localTx('readonly', s => s.getAll()).catch(() => []);
const localMine = async taskId => (await localAll()).filter(r => r.memberId === state?.me?.id && (taskId == null || r.taskId === taskId));
// Note and link typed on a task whose server save failed (offline).
const localNote = {
  key: taskId => `mm_note_${state?.me?.id}_${taskId}`,
  get(taskId) { try { return JSON.parse(localStorage.getItem(this.key(taskId))); } catch { return null; } },
  set(taskId, v) { try { localStorage.setItem(this.key(taskId), JSON.stringify(v)); } catch {} },
  del(taskId) { try { localStorage.removeItem(this.key(taskId)); } catch {} },
};
// How many unsent captures each task has on this phone (for the task list).
let localCounts = {};
async function refreshLocal() {
  if (!state?.me) return;
  const all = await localAll();
  const counts = {};
  for (const r of all) {
    // Tidy up: other members' leftovers after 3 days, and tasks that can no longer be sent.
    if (r.memberId !== state.me.id) { if (Date.now() - r.at > 3 * 864e5) localDel(r.id); continue; }
    if (!state.tasks.some(t => t.id === r.taskId) || !canDraft(r.taskId)) { localDel(r.id); continue; }
    counts[r.taskId] = (counts[r.taskId] || 0) + 1;
  }
  const changed = JSON.stringify(counts) !== JSON.stringify(localCounts);
  localCounts = counts;
  if (changed && !openTaskId) render();
}
// Put this task's unsent captures (and any note saved offline) back in the open sheet, then upload them.
async function restoreLocal(taskId, hasServerDraft) {
  const recs = (await localMine(taskId)).sort((a, b) => a.at - b.at);
  if (openTaskId !== taskId) return;
  const ln = !hasServerDraft && localNote.get(taskId);
  if (ln) {
    if ($('#noteInput') && !$('#noteInput').value) $('#noteInput').value = ln.note || '';
    if ($('#linkInput') && !$('#linkInput').value) { $('#linkInput').value = ln.link || ''; refreshReq(); }
  }
  const fresh = recs.filter(r => r.file && !draft.some(d => d.localId === r.id)).slice(0, Math.max(0, MAX_ITEMS - draft.length));
  if (!fresh.length) return updateSendBtn();
  fresh.forEach(r => draft.push({ key: ++keySeq, localId: r.id, file: r.file, url: URL.createObjectURL(r.file), kind: r.kind,
    duration: r.duration, meta: r.meta, source: r.source, state: 'queued', progress: 0 }));
  renderSheet();
  pump();
}

// ---------- Background uploads ----------
// Each capture starts uploading immediately (2 at a time), so most of the work is done before Send.
const MAX_PARALLEL = 2;
let keySeq = 0;
let sending = false;
const fmtMB = b => b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const fmtDur = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

// On a moving phone the connection often drops silently: the request neither fails nor finishes.
// So an upload with no bytes moving for STALL_MS is treated as dead, and network failures are
// retried on their own a few times before the item turns red and asks for a tap.
const STALL_MS = 30000;
const RETRY_DELAYS = [2000, 5000, 10000, 20000];

function pump() {
  if ($('#reqList')) { const t = state?.tasks.find(x => x.id === openTaskId); if (t) $('#reqList').outerHTML = reqListHtml(t); }
  const active = draft.filter(d => d.state === 'uploading').length;
  const ready = draft.filter(d => d.state === 'queued' && !(d.retryAt > Date.now()));
  ready.slice(0, Math.max(0, MAX_PARALLEL - active)).forEach(uploadItem);
  updateSendBtn();
}
// Fresh start for an item (manual retry, Send, Save): reset the automatic retry count.
function requeue(d) { d.state = 'queued'; d.progress = 0; d.tries = 0; d.retryAt = 0; paintItem(d); }
// Back online, or back in the app: retry right away instead of waiting out the backoff.
function resumeUploads() {
  if (!draft.length) return;
  draft.forEach(d => {
    if (d.state === 'queued') { d.retryAt = 0; d.offline = false; paintItem(d); }
    else if (d.state === 'error' && d.retryable) requeue(d);
  });
  pump();
}
window.addEventListener('online', resumeUploads);
window.addEventListener('offline', () => updateSendBtn());
document.addEventListener('visibilitychange', () => { if (!document.hidden) resumeUploads(); });
// No internet: park the item without using up a retry; the 'online' event starts it again.
function waitForNet(d) { d.state = 'queued'; d.progress = 0; d.offline = true; d.retryAt = Infinity; paintItem(d); updateSendBtn(); }

function uploadItem(d) {
  if (!navigator.onLine) return waitForNet(d);
  d.offline = false;
  d.state = 'uploading'; d.progress = 0; d.error = ''; d.retryAt = 0;
  paintItem(d);
  const fd = new FormData();
  // Capture details go before the file so the server has them when the upload lands.
  const m = d.meta || {};
  fd.append('captured_at', m.capturedAt ?? '');
  if (d.source === 'gallery') fd.append('source', 'gallery');
  if (d.duration) fd.append('duration', d.duration);
  if (m.lat != null) { fd.append('lat', m.lat); fd.append('lng', m.lng); fd.append('accuracy', m.acc ?? ''); }
  fd.append('media', d.file, d.file.name);
  const xhr = d.xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/uploads');
  xhr.setRequestHeader('Authorization', 'Bearer ' + token);
  let lastMove = Date.now(), settled = false;
  xhr.upload.onprogress = e => { lastMove = Date.now(); if (e.lengthComputable && !d.removed) { d.progress = e.loaded / e.total; paintItem(d); updateSendBtn(); } };
  // retryable: the network failed (not the server saying no), so trying again can work.
  const finish = (ok, data = {}, retryable = false) => {
    if (settled) return;
    settled = true;
    clearInterval(watchdog);
    d.xhr = null;
    if (d.removed) { if (ok && data.id) api('/api/uploads/' + data.id, { method: 'DELETE' }).catch(() => {}); return; }
    d.retryable = retryable;
    if (ok) { d.state = 'done'; d.uploadId = data.id; d.progress = 1; d.tries = 0; }
    else if (retryable && !navigator.onLine) { waitForNet(d); return pump(); }
    else if (retryable && (d.tries = (d.tries || 0) + 1) <= RETRY_DELAYS.length) {
      const wait = RETRY_DELAYS[d.tries - 1];
      d.state = 'queued'; d.progress = 0; d.retryAt = Date.now() + wait;
      setTimeout(pump, wait);
    }
    else { d.state = 'error'; d.error = data.error || 'Upload failed'; }
    paintItem(d);
    pump();
  };
  const watchdog = setInterval(() => {
    if (Date.now() - lastMove > STALL_MS) { finish(false, { error: 'Connection stalled' }, true); xhr.abort(); }
  }, 5000);
  xhr.onload = () => {
    let data = {};
    try { data = JSON.parse(xhr.responseText); } catch {}
    const s = xhr.status;
    finish(s >= 200 && s < 300, data, s === 0 || s >= 500 || s === 408 || s === 429);
  };
  xhr.onerror = () => finish(false, { error: 'No connection' }, true);
  xhr.onabort = () => finish(false, { error: 'Upload stopped' }, true);
  xhr.send(fd);
}

function overlayHtml(d) {
  if (d.state === 'done') return `<span class="ok" aria-label="Uploaded">${icon('check')}</span>`;
  if (d.state === 'error') return `<button class="up err" data-retry="${d.key}"><b>!</b><span>Tap to retry</span></button>`;
  const pct = Math.round((d.progress || 0) * 100);
  const waiting = d.offline ? 'No internet' : d.retryAt ? 'Retrying…' : 'Waiting…';
  return `<div class="up"><b>${d.state === 'queued' ? waiting : pct >= 100 ? 'Saving…' : pct + '%'}</b><span class="upline"><i style="width:${pct}%"></i></span></div>`;
}
function paintItem(d) {
  const el = document.querySelector(`.thumb[data-key="${d.key}"] .ov`);
  if (el) el.innerHTML = overlayHtml(d);
}

function updateSendBtn() {
  const btn = $('#sendBtn');
  if (!btn) return;
  const n = draft.length;
  const done = draft.filter(d => d.state === 'done').length;
  const failed = draft.filter(d => d.state === 'error').length;
  const total = draft.reduce((a, d) => a + d.file.size, 0) || 1;
  const pct = Math.round(draft.reduce((a, d) => a + d.file.size * (d.progress || 0), 0) / total * 100);
  const t = state?.tasks.find(x => x.id === openTaskId);
  const rq = t ? reqStatus(t) : { ok: n > 0, missing: [] };
  btn.disabled = !rq.ok || sending;
  if (!rq.ok && !sending) { btn.innerHTML = `<span style="display:grid; gap:4px; justify-items:center">Send for review<span class="small" style="font-weight:400">Still needed: ${esc(rq.missing.join(' · '))}</span></span>`; return; }
  if (!n) { btn.innerHTML = 'Send for review'; return; }
  const label = sending ? (done < n ? `Finishing uploads… ${pct}%` : 'Submitting…') : `Send ${n} item${n > 1 ? 's' : ''} for review`;
  const retrying = draft.some(d => d.state === 'queued' && d.retryAt);
  const offline = done < n && (!navigator.onLine || draft.some(d => d.offline));
  const sub = offline ? "No internet · uploads continue when you're back online" : failed ? `${failed} failed, tap to retry` : retrying ? 'Connection dropped, retrying…' : done < n ? `Uploading ${done}/${n} · ${pct}%` : `All ${n} uploaded`;
  btn.innerHTML = `<span style="display:grid; gap:6px; width:100%; justify-items:center">${label}<span class="small" style="font-weight:400">${sub}</span>${done < n ? `<span class="upbar"><i style="width:${pct}%"></i></span>` : ''}</span>`;
}

function lockSheet(locked) {
  document.querySelectorAll('[data-slot], [data-rm], [data-retry], #closeSheet, #noteInput, #linkInput').forEach(b => (b.disabled = locked));
}

// ---------- Task schedule ----------
// Countdowns use the server's clock (offset measured on every refresh), so a wrong phone clock can't skew them.
let clockOffset = 0;
const now = () => Date.now() + clockOffset;
const IST_TZ = { timeZone: 'Asia/Kolkata' };
const fmtClock = ms => new Date(ms).toLocaleTimeString('en-IN', { ...IST_TZ, hour: 'numeric', minute: '2-digit' });
const fmtDay = ms => new Date(ms).toLocaleDateString('en-IN', { ...IST_TZ, weekday: 'short', day: 'numeric', month: 'short' });
const sameISTDay = (a, b) => fmtDay(a) === fmtDay(b);
const whenIST = ms => `${fmtClock(ms)} IST${sameISTDay(ms, now()) ? '' : ', ' + fmtDay(ms)}`;
const SOON_MS = 10 * 60 * 1000;
function taskWindow(t) {
  const n = now();
  if (!t.opens_at && !t.closes_at) return { state: 'always' };
  if (t.opens_at && n < t.opens_at) return { state: 'upcoming', at: t.opens_at };
  if (t.closes_at && n >= t.closes_at) return { state: 'closed', at: t.closes_at };
  return t.closes_at ? { state: 'open', at: t.closes_at, soon: t.closes_at - n <= SOON_MS } : { state: 'always' };
}
// "1h 20m", "4m 10s", "45s" (short) or "01:20:15" / "2d 03:20:15" (clock).
function fmtLeft(ms, style) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  if (style === 'clock') { const p = n => String(n).padStart(2, '0'); return (d ? `${d}d ` : '') + `${p(h)}:${p(m)}:${p(sec)}`; }
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}
const cd = (at, style = 'short') => `<span data-cd="${at}" data-cd-style="${style}">${fmtLeft(at - now(), style)}</span>`;
function schedLine(t, status) {
  if (status === 'approved' || status === 'pending') return '';
  const w = taskWindow(t);
  if (w.state === 'upcoming') return `<div class="sched up">${icon('lock')} Opens ${whenIST(w.at)} · in ${cd(w.at)}</div>`;
  if (w.state === 'open') return `<div class="sched open ${w.soon ? 'soon' : ''}">${icon('timer')} ${cd(w.at)} left · closes ${fmtClock(w.at)} IST</div>`;
  if (w.state === 'closed') return `<div class="sched closed">Closed at ${whenIST(w.at)}</div>`;
  return '';
}
// Tick every second: refresh countdown text; re-render when any task opens, closes or enters its last 10 minutes.
let schedSig = '';
setInterval(() => {
  if (!state) return;
  document.querySelectorAll('[data-cd]').forEach(el => { el.textContent = fmtLeft(+el.dataset.cd - now(), el.dataset.cdStyle); });
  const sig = state.tasks.map(t => { const w = taskWindow(t); return w.state + (w.soon ? '!' : ''); }).join(',');
  if (schedSig && sig !== schedSig) render();
  schedSig = sig;
}, 1000);

// ---------- Task requirements ----------
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function reqChips(t) {
  return [t.min_photos ? `<span>${icon('camera')}${t.min_photos}</span>` : '', t.min_videos ? `<span>${icon('video')}${t.min_videos}</span>` : '', t.needs_link ? `<span>${icon('link')}</span>` : '',
    t.allow_gallery && (t.min_photos || t.min_videos) ? `<span title="Gallery uploads allowed">${icon('image')}</span>` : ''].filter(Boolean).join('');
}
function validLink(v) {
  const s = String(v || '').trim();
  if (!s) return false;
  try { const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s); return /^https?:$/.test(u.protocol) && u.hostname.includes('.'); } catch { return false; }
}
// Checklist rows + whether everything required is in place.
function reqStatus(t) {
  const photos = draft.filter(d => d.kind === 'image').length, videos = draft.filter(d => d.kind === 'video').length;
  const link = $('#linkInput')?.value || '';
  const rows = [];
  if (t.min_photos) rows.push({ label: plural(t.min_photos, 'photo'), have: photos, need: t.min_photos, noun: 'photo' });
  if (t.min_videos) rows.push({ label: plural(t.min_videos, 'video'), have: videos, need: t.min_videos, noun: 'video' });
  if (t.needs_link) rows.push({ label: t.link_label || 'A link', have: validLink(link) ? 1 : 0, need: 1, isLink: true });
  const missing = rows.filter(r => r.have < r.need).map(r => r.isLink ? 'a link' : plural(r.need - r.have, 'more ' + r.noun));
  return { rows, ok: rows.every(r => r.have >= r.need), missing };
}
function reqListHtml(t) {
  // Photos and videos are shown as slots (see slotsHtml); this box only appears when nothing is asked for.
  if (t.min_photos || t.min_videos || t.needs_link) return '';
  return `<div class="req" id="reqList"><b class="req-h">Nothing to upload</b><span class="muted small">Add a note if you like, then send.</span></div>`;
}

// One dashed slot per required photo/video. Filled slots show the capture; tap an empty one to add.
function draftThumb(d) {
  return `<div class="thumb" data-key="${d.key}">${d.kind === 'video' ? `<video src="${d.url}#t=0.1" muted playsinline preload="metadata"></video>` : `<img src="${d.url}" alt="">`}
    <span class="tag">${d.source === 'gallery' ? icon('image') : ''}${d.meta?.lat != null ? icon('pin') : ''}${d.kind === 'video' ? `${icon('play')}${fmtDur(d.duration || 0)} · ` : ''}${fmtMB(d.file.size)}</span>
    <div class="ov">${overlayHtml(d)}</div>
    <button class="x" data-rm="${d.key}" aria-label="Remove">${icon('x')}</button></div>`;
}
function slotGroupHtml(kind, need) {
  const items = draft.filter(d => d.kind === (kind === 'photo' ? 'image' : 'video'));
  const noun = kind === 'photo' ? 'Photo' : 'Video';
  const done = items.length >= need;
  const empty = Array.from({ length: Math.max(0, need - items.length) }, (_, i) =>
    `<button class="slot" data-slot="${kind}">${kind === 'photo' ? ICON_CAM : ICON_VID}<span>${noun} ${items.length + i + 1}</span></button>`).join('');
  const extra = done && draft.length < MAX_ITEMS ? `<button class="slot extra" data-slot="${kind}"><b>+</b><span>Add more</span></button>` : '';
  return `<div class="slot-sec">
    <div class="slot-h"><span>${noun}s</span><span class="slot-n ${done ? 'ok' : ''}">${done ? icon('check') : ''}${Math.min(items.length, need)}/${need}</span></div>
    <div class="thumbs">${items.map(draftThumb).join('')}${empty}${extra}</div></div>`;
}
function slotsHtml(t) {
  return (t.min_photos ? slotGroupHtml('photo', t.min_photos) : '') + (t.min_videos ? slotGroupHtml('video', t.min_videos) : '');
}
// Empty slot tapped: straight to the camera, or ask camera vs gallery when the task allows the gallery.
function chooseSource(kind) {
  const t = state?.tasks.find(x => x.id === openTaskId);
  if (draft.length >= MAX_ITEMS) return toast(`Max ${MAX_ITEMS} items per submission`);
  if (!t?.allow_gallery) return capture(kind);
  const el = document.createElement('div');
  el.className = 'dlg-scrim';
  el.innerHTML = `<div class="dlg src-pick" role="dialog" aria-modal="true" aria-label="Add a ${kind}"><h3>Add a ${kind}</h3>
    <button class="btn block" data-src="cam">${kind === 'photo' ? ICON_CAM + 'Take photo' : ICON_VID + 'Record video'}</button>
    <button class="btn ghost block" data-src="gal">${ICON_GAL}Choose from gallery</button>
    <button class="btn ghost block" data-src="">Cancel</button></div>`;
  el.onclick = e => {
    const b = e.target.closest('[data-src]');
    if (!b && e.target !== el) return;
    el.remove();
    if (b?.dataset.src === 'cam') capture(kind);
    if (b?.dataset.src === 'gal') { const inp = $('#galleryInput'); inp.accept = kind === 'photo' ? 'image/*' : 'video/*'; inp.click(); }
  };
  document.body.appendChild(el);
}
function refreshReq() {
  const t = state?.tasks.find(x => x.id === openTaskId);
  const el = $('#reqList');
  if (t && el) el.outerHTML = reqListHtml(t);
  updateSendBtn();
}

function linkHtml(sub) {
  if (!sub?.link) return '';
  return `<a class="sub-link" href="${esc(sub.link)}" target="_blank" rel="noopener">${icon('link')}${esc(sub.link.replace(/^https?:\/\//, '').slice(0, 60))}</a>`;
}
function mediaHtml(list) {
  return `<div class="thumbs fixed">${list.map(m => `
    <div class="thumb" data-view="${esc(m.url)}" data-kind="${m.kind}" data-taken="${m.capturedAt || ''}" data-uploaded="${m.uploadedAt || ''}">
      ${m.kind === 'video' ? `<video src="${esc(m.url)}#t=0.1" muted playsinline preload="metadata"></video><span class="tag">${icon('play')}Video</span>` : `<img src="${esc(m.url)}" loading="lazy" alt="">`}
    </div>`).join('')}</div>`;
}

const ICON_CAM = icon('camera'), ICON_GAL = icon('image'), ICON_VID = icon('video');

function renderSheet() {
  const t = state.tasks.find(x => x.id === openTaskId);
  if (!t) { openTaskId = null; $('#sheetHost').innerHTML = ''; return; }
  const { status, sub, history } = taskStatus(t.id);
  const win = taskWindow(t);
  const canSubmit = state.submissionsOpen && (status === 'todo' || status === 'rejected') && (win.state === 'open' || win.state === 'always');
  const prevScroll = $('#sheetHost .sheet')?.scrollTop || 0;

  let body = '';
  if (status === 'approved') {
    body = `<div class="feedback approved"><b>${icon('sparkle')}+${t.points} points earned</b>${sub.comment ? `<span>Organisers: “${esc(sub.comment)}”</span>` : ''}</div>${linkHtml(sub)}${mediaHtml(sub.media)}`;
  } else if (status === 'pending') {
    body = `<div class="feedback pending"><b>Waiting for review</b><span>Sent by ${esc(sub.member_name || 'your team')} ${ago(sub.created_at)}. You'll be notified when organisers review it.</span></div>${linkHtml(sub)}${mediaHtml(sub.media)}`;
  } else {
    if (status === 'rejected') body += `<div class="feedback rejected"><b>Not accepted. Try again below</b><span>Organisers: “${esc(sub.comment)}”</span></div>`;
    if ((status === 'todo' || status === 'rejected') && win.state === 'upcoming') {
      body += `<div class="sched-card up"><span class="muted small">Submissions open at</span><b class="sched-when">${fmtClock(win.at)} IST</b><span class="muted small">${fmtDay(win.at)}</span>
        <div class="sched-big">${cd(win.at, 'clock')}</div></div>`;
    } else if ((status === 'todo' || status === 'rejected') && win.state === 'closed') {
      body += `<div class="sched-card closed"><b>Submissions closed</b><span class="small">This task closed at ${whenIST(win.at)}.</span></div>`;
    }
    if (canSubmit && win.state === 'open') {
      body += `<div class="sched-bar ${win.soon ? 'soon' : ''}">${icon('timer')}<b>${cd(win.at, 'clock')}</b> left · closes ${whenIST(win.at)}</div>`;
    }
    if (canSubmit) {
      body += reqListHtml(t) + slotsHtml(t) + `
        ${t.allow_gallery ? `<input type="file" id="galleryInput" class="hidden" multiple>` : ''}
        ${t.needs_link ? `<div class="field"><label for="linkInput">${esc(t.link_label || 'Link')}</label>
          <input id="linkInput" class="input" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://" maxlength="500"></div>` : ''}
        <textarea id="noteInput" class="input" placeholder="Add a note for the organisers (optional)" maxlength="500"></textarea>
        <button class="btn lime block" id="sendBtn" disabled>Send for review</button>`;
    } else if (!state.submissionsOpen) {
      body += `<div class="feedback pending"><b>Submissions are closed</b></div>`;
    }
  }
  const older = history.filter(h => h !== sub);
  if (older.length) body += `<details><summary class="muted small" style="cursor:pointer">Earlier attempts (${older.length})</summary>${older.map(h => `
    <div style="margin-top:10px; display:grid; gap:6px"><span class="pill st-${h.status}" style="justify-self:start">${STATUS_LABEL[h.status]}</span>${h.comment ? `<span class="small">“${esc(h.comment)}”</span>` : ''}${mediaHtml(h.media)}</div>`).join('')}</details>`;

  const note = $('#noteInput')?.value || '';
  const linkVal = $('#linkInput')?.value || '';
  $('#sheetHost').innerHTML = `
    <div class="scrim" id="scrim"></div>
    <div class="sheet" role="dialog" aria-modal="true"><div class="inner">
      <div class="grab"></div>
      <div class="head">
        <div class="pills"><span class="pill st-${status}">${STATUS_LABEL[status]}</span><span class="pill pts">+${t.points} pts</span></div>
        <button class="x-btn" id="closeSheet" aria-label="Close">${ICON_X}</button>
      </div>
      <h2>${specialBadge(t)}${esc(t.title)}</h2>
      ${t.description ? `<p class="desc">${esc(t.description)}</p>` : ''}
      ${body}
    </div></div>`;
  document.body.style.overflow = 'hidden';
  $('#sheetHost .sheet').scrollTop = prevScroll;
  if ($('#noteInput')) $('#noteInput').value = note;
  if ($('#linkInput')) { $('#linkInput').value = linkVal; $('#linkInput').oninput = refreshReq; refreshReq(); }

  // Wrap in arrows: passing closeSheet directly would hand it the click event as "force" and skip the discard prompt.
  $('#scrim').onclick = () => closeSheet();
  $('#closeSheet').onclick = () => closeSheet();
  document.querySelectorAll('[data-slot]').forEach(b => b.onclick = () => chooseSource(b.dataset.slot));
  if ($('#galleryInput')) $('#galleryInput').onchange = e => { const files = [...e.target.files]; e.target.value = ''; addFromGallery(files); };
  $('#sendBtn') && ($('#sendBtn').onclick = send);
  document.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => {
    const i = draft.findIndex(d => d.key === +b.dataset.rm);
    if (i < 0) return;
    const [d] = draft.splice(i, 1);
    d.removed = true; d.xhr?.abort();
    localDel(d.localId);
    if (d.uploadId) api('/api/uploads/' + d.uploadId, { method: 'DELETE' }).catch(() => {});
    URL.revokeObjectURL(d.url);
    renderSheet(); pump();
  });
  document.querySelectorAll('[data-retry]').forEach(b => b.onclick = () => {
    const d = draft.find(x => x.key === +b.dataset.retry);
    if (d) { requeue(d); pump(); }
  });
  updateSendBtn();
  if (sending) lockSheet(true);
}

// ---------- In-app camera ----------
// Captures come live from getUserMedia. Picking from the gallery is only offered
// on tasks where the organisers turned on "Allow uploads from gallery".
const MAX_VIDEO_SEC = 120;
const cam = { stream: null, mode: 'photo', facing: 'environment', recorder: null, chunks: [], timer: null, started: 0, startMeta: null };

// ---------- Location (where + when each capture was taken) ----------
// GPS is watched only while the camera is open. Captures still work without it; organisers then see "No location".
const GEO_MAX_AGE = 5 * 60 * 1000; // a fix older than this isn't attached
const geo = { watch: null, last: null, status: 'idle' };

function startGeo() {
  if (!('geolocation' in navigator)) { geo.status = 'unavailable'; return updateGeoPill(); }
  if (geo.watch != null) return;
  if (!geo.last) { geo.status = 'finding'; updateGeoPill(); }
  geo.watch = navigator.geolocation.watchPosition(
    p => { geo.last = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, at: Date.now() }; geo.status = 'on'; updateGeoPill(); },
    err => { geo.status = err.code === 1 ? 'denied' : (geo.last ? 'on' : 'weak'); updateGeoPill(); },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
}
function stopGeo() {
  if (geo.watch != null) { navigator.geolocation.clearWatch(geo.watch); geo.watch = null; }
}
function captureMeta() {
  const l = geo.last && Date.now() - geo.last.at < GEO_MAX_AGE ? geo.last : null;
  return { capturedAt: Date.now(), lat: l?.lat ?? null, lng: l?.lng ?? null, acc: l?.acc ?? null };
}
function updateGeoPill() {
  updateSelfieGeo();
  const el = $('#geoPill');
  if (!el) return;
  const fresh = geo.last && Date.now() - geo.last.at < GEO_MAX_AGE;
  const st = geo.status === 'on' && fresh ? 'on' : geo.status === 'on' ? 'weak' : geo.status;
  el.className = 'geo-pill ' + st;
  const txt = { on: `Location on · ±${Math.round(geo.last?.acc || 0)} m`, finding: 'Finding location…', weak: 'Weak GPS signal…', denied: 'Location off', unavailable: 'No location on this device', idle: '' }[st] || '';
  el.innerHTML = txt ? icon('pin') + esc(txt) : '';
}


function capture(mode) {
  if (draft.length >= MAX_ITEMS) return toast(`Max ${MAX_ITEMS} items per submission`);
  cam.mode = mode === 'video' ? 'video' : 'photo';
  // Only offer the camera modes this task asks for.
  const t = state?.tasks.find(x => x.id === openTaskId);
  document.querySelectorAll('.cam-modes button').forEach(b => b.classList.toggle('hidden', !!t && !(b.dataset.mode === 'video' ? t.min_videos : t.min_photos)));
  $('.cam-modes').classList.toggle('hidden', !!t && !(t.min_photos && t.min_videos));
  $('#cam').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  updateCamUi();
  startStream();
  startGeo();
}

function camMsg(html) {
  $('#camMsg').innerHTML = html;
  $('#camMsg').classList.toggle('hidden', !html);
}

async function startStream() {
  stopStream();
  camMsg('');
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    return camMsg(`<b>Camera unavailable</b><span>The camera only works on a secure (https://) link. Ask an organiser for the right link.</span>`);
  }
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({
      // Video is recorded at 720p (photos still use the full sensor stream for a sharper frame).
      video: cam.mode === 'video'
        ? { facingMode: { ideal: cam.facing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } }
        : { facingMode: { ideal: cam.facing }, width: { ideal: 3840 }, height: { ideal: 2160 } },
      audio: cam.mode === 'video',
    });
    // A fresh <video> for every stream: iPhone Safari keeps the previous camera's size and
    // orientation when srcObject is swapped, so after flipping to the rear camera the picture
    // shrank into a letterboxed box instead of filling the screen.
    const old = $('#camView');
    const v = old.cloneNode(false);
    old.replaceWith(v);
    v.muted = true;
    v.playsInline = true;
    v.srcObject = cam.stream;
    v.classList.toggle('mirror', cam.facing === 'user');
    await v.play().catch(() => {});
    setupZoom();
  } catch (err) {
    const denied = err.name === 'NotAllowedError' || err.name === 'SecurityError';
    camMsg(denied
      ? `<b>Allow camera access</b><span>Mumbai Maxxing needs your camera${cam.mode === 'video' ? ' and microphone' : ''} to log tasks. Enable it in your browser's site settings, then try again.</span><button class="btn lime" id="camRetry">Try again</button>`
      : `<b>Couldn't start the camera</b><span>${esc(err.message || err.name)}</span><button class="btn lime" id="camRetry">Try again</button>`);
    $('#camRetry').onclick = startStream;
  }
}

function stopStream() {
  cam.stream?.getTracks().forEach(t => t.stop());
  cam.stream = null;
}

function closeCam() {
  if (cam.recorder?.state === 'recording') stopRecording();
  stopStream();
  stopGeo();
  $('#cam').classList.add('hidden');
  if (cam.onShot) { // back to the onboarding task
    cam.onShot = null;
    cam.facing = 'environment';
    $('.cam-modes').classList.remove('hidden');
    document.body.style.overflow = '';
    return renderSelfie();
  }
  renderSheet();
}

function updateCamUi() {
  const recording = cam.recorder?.state === 'recording';
  $('#cam').classList.toggle('video', cam.mode === 'video');
  $('#cam').classList.toggle('recording', recording);
  document.querySelectorAll('.cam-modes button').forEach(b => { b.classList.toggle('on', b.dataset.mode === cam.mode); b.disabled = recording; });
  $('#camRec').classList.toggle('hidden', !recording);
  $('#camFlip').disabled = recording;
  $('#camDone').disabled = recording;
  $('#camClose').disabled = recording;
  const last = draft[draft.length - 1];
  $('#camLast').innerHTML = last ? `<span class="media">${last.kind === 'video' ? `<video src="${last.url}#t=0.1" muted playsinline></video>` : `<img src="${last.url}" alt="">`}</span><b>${draft.length}</b>` : '';
}

function addCapture(blob, kind, ext, duration = 0, meta = captureMeta(), source = 'camera') {
  const file = new File([blob], `${kind}-${Date.now()}.${ext}`, { type: blob.type, lastModified: Date.now() });
  const localId = `${state.me.id}-${Date.now()}-${++keySeq}`;
  draft.push({ key: ++keySeq, localId, file, url: URL.createObjectURL(file), kind, duration, meta, source, state: 'queued', progress: 0 });
  if (openTaskId) localPut({ id: localId, memberId: state.me.id, taskId: openTaskId, file, kind, duration, meta, source, at: Date.now() });
  pump();
  navigator.vibrate?.(30);
  updateCamUi();
  if (draft.length >= MAX_ITEMS) { toast(`That's the max of ${MAX_ITEMS} items`); closeCam(); }
}

// Photos target 500 KB – 1 MB: saved at up to 2560px and high quality, then
// stepped down until the file is at or under the 1 MB hard limit.
const PHOTO_MAX_BYTES = 1024 * 1024;
const PHOTO_MAX_EDGE = 2560;
const PHOTO_STEPS = [[1, 0.88], [1, 0.82], [1, 0.76], [1, 0.7], [0.85, 0.72], [0.75, 0.7], [0.6, 0.7]]; // [scale, quality]

async function takePhoto() {
  const v = $('#camView');
  if (!v.videoWidth) return;
  $('#camFlash').classList.add('on');
  setTimeout(() => $('#camFlash').classList.remove('on'), 60);
  // Grab the frame once at full size; every re-encode below starts from this.
  // Digital zoom (phones without camera zoom): keep the centre, as the enlarged preview shows.
  const z = zoom.hw ? 1 : zoom.level;
  const cw = v.videoWidth / z, ch = v.videoHeight / z;
  const base = Math.min(1, PHOTO_MAX_EDGE / Math.max(cw, ch));
  const src = document.createElement('canvas');
  src.width = Math.round(cw * base);
  src.height = Math.round(ch * base);
  const sctx = src.getContext('2d');
  if (cam.facing === 'user') { sctx.translate(src.width, 0); sctx.scale(-1, 1); }
  sctx.drawImage(v, (v.videoWidth - cw) / 2, (v.videoHeight - ch) / 2, cw, ch, 0, 0, src.width, src.height);
  const blob = await encodeJpeg(src);
  if (!blob) return;
  if (cam.onShot) cam.onShot(blob); // onboarding selfie
  else addCapture(blob, 'image', 'jpg');
}

async function encodeJpeg(src) {
  let blob = null;
  for (const [scale, q] of PHOTO_STEPS) {
    let c = src;
    if (scale < 1) {
      c = document.createElement('canvas');
      c.width = Math.round(src.width * scale);
      c.height = Math.round(src.height * scale);
      c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    }
    blob = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
    if (blob && blob.size <= PHOTO_MAX_BYTES) break;
  }
  return blob;
}

// ---------- Gallery picks (only on tasks that allow them) ----------
// Photos are re-encoded like camera shots (≤ 2560px, ≤ 1 MB JPEG). Videos go up as they are.
// They carry no GPS; the file's own date is sent as the capture time.
async function decodeImage(file) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch {}
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { URL.revokeObjectURL(url); }
}
function videoDuration(file) {
  return new Promise(resolve => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    const done = d => { URL.revokeObjectURL(url); resolve(Number.isFinite(d) ? d : 0); };
    v.preload = 'metadata';
    v.onloadedmetadata = () => done(v.duration);
    v.onerror = () => done(0);
    setTimeout(() => done(0), 5000);
    v.src = url;
  });
}
async function addFromGallery(files) {
  const t = state?.tasks.find(x => x.id === openTaskId);
  if (!t?.allow_gallery) return;
  const wantPhoto = t.min_photos > 0, wantVideo = t.min_videos > 0;
  let skipped = 0;
  for (let f of files) {
    if (draft.length >= MAX_ITEMS) break; // addCapture already said so
    const type = f.type || ({ mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4', '3gp': 'video/3gpp', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp' })[f.name.split('.').pop().toLowerCase()] || '';
    if (type && !f.type) f = new File([f], f.name, { type, lastModified: f.lastModified });
    const kind = type.startsWith('video/') ? 'video' : type.startsWith('image/') ? 'image' : '';
    if (!kind || (kind === 'image' && !wantPhoto) || (kind === 'video' && !wantVideo)) { skipped++; continue; }
    const meta = { capturedAt: f.lastModified || null, lat: null, lng: null, acc: null };
    if (kind === 'video') {
      addCapture(f, 'video', (f.name.split('.').pop() || 'mp4').toLowerCase().slice(0, 5), await videoDuration(f), meta, 'gallery');
      continue;
    }
    let blob = null;
    try {
      const img = await decodeImage(f);
      const w = img.width, h = img.height, scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(w, h));
      const c = document.createElement('canvas');
      c.width = Math.round(w * scale); c.height = Math.round(h * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      img.close?.();
      blob = await encodeJpeg(c);
    } catch {}
    // Couldn't decode it here (e.g. HEIC on some browsers): send the original file.
    if (blob) addCapture(blob, 'image', 'jpg', 0, meta, 'gallery');
    else addCapture(f, 'image', (f.name.split('.').pop() || 'jpg').toLowerCase().slice(0, 5), 0, meta, 'gallery');
  }
  if (skipped) toast(`${skipped} file${skipped === 1 ? '' : 's'} skipped`, wantPhoto ? 'This task only takes photos.' : 'This task only takes videos.');
  renderSheet();
}

function pickVideoType() {
  const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return types.find(t => window.MediaRecorder?.isTypeSupported?.(t)) || '';
}

function startRecording() {
  if (!window.MediaRecorder) return toast('Video recording isn\'t supported in this browser', 'Try Chrome or Safari.', 'rejected');
  const type = pickVideoType();
  cam.chunks = [];
  cam.recorder = new MediaRecorder(cam.stream, { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: 1_200_000, audioBitsPerSecond: 64_000 }); // ≈ 9 MB per minute
  cam.recorder.ondataavailable = e => e.data.size && cam.chunks.push(e.data);
  cam.recorder.onstop = () => {
    const mime = (cam.recorder.mimeType || type || 'video/webm').split(';')[0];
    const blob = new Blob(cam.chunks, { type: mime });
    if (blob.size) addCapture(blob, 'video', mime.includes('mp4') ? 'mp4' : 'webm', (Date.now() - cam.started) / 1000, cam.startMeta || captureMeta());
    updateCamUi();
    if ($('#cam').classList.contains('hidden')) renderSheet();
  };
  cam.recorder.start(1000);
  cam.started = Date.now();
  cam.startMeta = captureMeta();
  $('#camTime').textContent = '0:00';
  cam.timer = setInterval(() => {
    const s = Math.floor((Date.now() - cam.started) / 1000);
    $('#camTime').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    if (s >= MAX_VIDEO_SEC) { stopRecording(); toast(`Videos are limited to ${MAX_VIDEO_SEC / 60} minutes`); }
  }, 250);
  updateCamUi();
}

function stopRecording() {
  clearInterval(cam.timer);
  if (cam.recorder?.state === 'recording') cam.recorder.stop();
  updateCamUi();
}

// ---------- Camera zoom (pinch) ----------
// Pinching on the camera screen zooms the camera, never the page (page zoom pushed the shutter off screen).
// Uses the camera's own zoom where the phone offers it (most Android phones), so photos and videos are
// both zoomed. Otherwise a digital zoom: the preview is enlarged and photos are cropped to match.
// Video can't be cropped live, so without camera zoom it stays at 1×.
const zoom = { level: 1, min: 1, max: 1, hw: false, pinch: null, raf: 0 };
function setupZoom() {
  const track = cam.stream?.getVideoTracks()[0];
  const caps = track?.getCapabilities?.() || {};
  zoom.hw = !!(caps.zoom && caps.zoom.max > caps.zoom.min);
  zoom.min = zoom.hw ? caps.zoom.min : 1;
  zoom.max = zoom.hw ? Math.min(caps.zoom.max, 10) : cam.mode === 'photo' ? 4 : 1;
  zoom.level = zoom.hw ? Math.max(zoom.min, Math.min(1, zoom.max)) : 1;
  applyZoom();
}
function applyZoom() {
  zoom.level = Math.min(zoom.max, Math.max(zoom.min, zoom.level));
  const v = $('#camView'), pill = $('#camZoom');
  if (zoom.hw) {
    v.style.scale = '';
    // One camera update per frame; pinch events come faster than the camera can follow.
    if (!zoom.raf) zoom.raf = requestAnimationFrame(() => {
      zoom.raf = 0;
      cam.stream?.getVideoTracks()[0]?.applyConstraints({ advanced: [{ zoom: zoom.level }] }).catch(() => {});
    });
  } else v.style.scale = zoom.level > 1 ? String(zoom.level) : '';
  pill.classList.toggle('hidden', zoom.max <= zoom.min);
  pill.textContent = (Math.round(zoom.level * 10) / 10) + '×';
}
$('#camZoom').onclick = () => { zoom.level = Math.max(zoom.min, Math.min(1, zoom.max)); applyZoom(); };
{
  const camEl = $('#cam');
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  camEl.addEventListener('touchstart', e => {
    if (e.touches.length === 2) { e.preventDefault(); zoom.pinch = { d: dist(e.touches) || 1, z: zoom.level }; }
  }, { passive: false });
  camEl.addEventListener('touchmove', e => {
    if (e.touches.length < 2) return;
    e.preventDefault(); // no page zoom or scroll
    if (zoom.pinch) { zoom.level = zoom.pinch.z * dist(e.touches) / zoom.pinch.d; applyZoom(); }
  }, { passive: false });
  camEl.addEventListener('touchend', e => { if (e.touches.length < 2) zoom.pinch = null; });
  // iPhone Safari zooms the page with its own gesture events: block them while the camera is open.
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(t => document.addEventListener(t, e => {
    if (!camEl.classList.contains('hidden')) e.preventDefault();
  }, { passive: false }));
}

$('#camShutter').onclick = () => {
  if (!cam.stream) return;
  if (cam.mode === 'photo') return takePhoto();
  if (cam.recorder?.state === 'recording') stopRecording(); else startRecording();
};
$('#camClose').onclick = closeCam;
$('#geoPill').onclick = () => {
  if (geo.status === 'denied') toast('Location is off', 'Allow location for this site in your browser settings so organisers can see where photos were taken. You can still submit without it.');
};
$('#camDone').onclick = closeCam;
$('#camFlip').onclick = () => { cam.facing = cam.facing === 'environment' ? 'user' : 'environment'; startStream(); };
document.querySelectorAll('.cam-modes button').forEach(b => b.onclick = () => {
  if (cam.mode === b.dataset.mode) return;
  cam.mode = b.dataset.mode;
  updateCamUi();
  startStream(); // video mode also needs the microphone
});
// Release the camera if the app is backgrounded mid-capture.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && cam.stream) { if (cam.recorder?.state === 'recording') stopRecording(); stopStream(); stopGeo(); }
  else if (!document.hidden && !$('#cam').classList.contains('hidden') && !cam.stream) { startStream(); startGeo(); }
});

async function send() {
  const task = state.tasks.find(x => x.id === openTaskId);
  if (sending || !task || !reqStatus(task).ok) return;
  const offlineMsg = () => toast("You're offline", "Your photos and videos are safe here. They'll upload when you're back online, then tap Send. Or close the task and Save for later.", 'rejected');
  if (!navigator.onLine) return offlineMsg();
  draft.filter(d => d.state === 'error').forEach(requeue);
  sending = true;
  lockSheet(true);
  pump();
  // Wait for background uploads to finish (but not for a connection that's gone).
  while (draft.some(d => (d.state === 'queued' && !d.offline) || d.state === 'uploading')) await new Promise(r => setTimeout(r, 250));
  if (draft.some(d => d.offline)) { sending = false; lockSheet(false); updateSendBtn(); return offlineMsg(); }
  if (draft.some(d => d.state === 'error')) {
    sending = false; lockSheet(false); updateSendBtn();
    return toast('Some uploads failed', 'Check your connection, then tap the red items to retry.', 'rejected');
  }
  updateSendBtn();
  const taskId = openTaskId;
  const items = draft.length;
  try {
    await api('/api/submissions', { method: 'POST', body: JSON.stringify({ task_id: taskId, note: $('#noteInput')?.value || '', link: $('#linkInput')?.value || '', upload_ids: draft.map(d => d.uploadId) }) });
    sending = false;
    clearDraft(false);
    localNote.del(taskId);
    showDone(taskId, items);
    load();
  } catch (err) {
    sending = false; lockSheet(false); updateSendBtn();
    toast('Couldn\'t submit', err.message, 'rejected');
  }
}

function showDone(taskId, items) {
  const t = state.tasks.find(x => x.id === taskId);
  navigator.vibrate?.([60, 40, 120]);
  const el = document.createElement('div');
  el.className = 'done-pop';
  el.innerHTML = `
    <div class="done-card" role="alertdialog" aria-label="Submitted">
      <div class="truck-band" aria-hidden="true"></div>
      <div class="done-check">${icon('check')}</div>
      <h2 class="sticker green">Submitted!</h2>
      <p><b>${esc(t ? t.title : 'Task')}</b>${items ? ` · ${items} item${items > 1 ? 's' : ''} uploaded` : ''}.<br>Organisers will review it soon, and you'll get a notification here.</p>
      <button class="btn block" id="doneOk">Back to tasks</button>
    </div>`;
  document.body.appendChild(el);
  el.querySelector('#doneOk').onclick = () => { el.remove(); closeSheet(true); };
}

// ---------- Lightbox ----------
document.addEventListener('click', e => {
  const v = e.target.closest('[data-view]');
  if (v) {
    const url = v.dataset.view;
    const lb = document.createElement('div');
    lb.className = 'lightbox';
    // When this photo/video was taken and when it reached the organisers.
    const fmtWhen = ms => new Date(ms).toLocaleString('en-IN', { ...IST_TZ, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) + ' IST';
    const taken = +v.dataset.taken, uploaded = +v.dataset.uploaded;
    const cap = [taken ? `<span>${icon('clock')}Taken ${fmtWhen(taken)}</span>` : '', uploaded ? `<span>${icon('check')}Uploaded ${fmtWhen(uploaded)}</span>` : ''].join('');
    if (cap) lb.style.gridTemplateRows = 'auto 1fr';
    lb.innerHTML = (cap ? `<div class="lb-cap">${cap}</div>` : '') + (v.dataset.kind === 'video' ? `<video src="${esc(url)}" controls autoplay playsinline></video>` : `<img src="${esc(url)}" alt="">`) + `<button class="btn sm close">Close</button>`;
    lb.onclick = ev => { if (ev.target === lb || ev.target.classList.contains('close')) lb.remove(); };
    document.body.appendChild(lb);
    return;
  }
  const task = e.target.closest('[data-task]');
  if (task) return openTask(+task.dataset.task);
  const sortBtn = e.target.closest('[data-sort]');
  if (sortBtn) {
    taskSort = sortBtn.dataset.sort;
    store.set('mm_task_sort', taskSort);
    render();
    return;
  }
  const chip = e.target.closest('[data-f]');
  if (chip) { filter = chip.dataset.f; render(); return; }
  const nav = e.target.closest('nav.bottom [data-tab]');
  if (nav) setTab(nav.dataset.tab);
});
// The field sits outside #taskList, so re-rendering the list keeps focus and the keyboard open.
document.getElementById('taskSearch').addEventListener('input', e => { taskQuery = e.target.value; render(); });

// ---------- Realtime ----------
function connect() {
  es?.close();
  es = new EventSource('/api/events?token=' + encodeURIComponent(token));
  es.addEventListener('refresh', () => load());
  es.addEventListener('leaderboard', () => tab === 'board' && renderBoard());
  es.addEventListener('review', ev => {
    const d = JSON.parse(ev.data);
    const ok = d.status === 'approved';
    const title = ok ? `Approved: ${d.task} (+${d.points})` : `Rejected: ${d.task}`;
    toast(title, d.comment, d.status);
    navigator.vibrate?.(ok ? [80, 40, 80] : [200]);
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      // Plain, factual wording: Chrome on Android runs an on-device spam filter over notification
      // text, and short "+N" / reward-style titles from a new domain got flagged as "Possible spam".
      const body = `Your team's "${d.task}" submission was ${ok ? `approved by the organisers (${d.points} points)` : 'sent back by the organisers'}.${d.comment ? ' Note: ' + d.comment : ''}`;
      navigator.serviceWorker?.ready.then(r => r.showNotification(ok ? 'Submission approved' : 'Submission needs changes', { body, icon: '/img/icon-192.png', badge: '/img/icon-192.png', tag: 'review-' + d.submissionId }));
    }
    load();
  });
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && token) { load(); if (!es || es.readyState === 2) connect(); } });

// ---------- Permission setup (shown right after joining) ----------
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const perm = { cam: 'unknown', geo: 'unknown', notif: 'unknown' };

async function queryPerm(name) {
  try { return (await navigator.permissions.query({ name })).state; } catch { return 'unknown'; } // granted | denied | prompt
}
async function refreshPerms() {
  const [c, m, g] = await Promise.all([queryPerm('camera'), queryPerm('microphone'), queryPerm('geolocation')]);
  // The camera row covers camera + microphone (videos need both): blocked if either is blocked.
  if (c !== 'unknown') perm.cam = c === 'denied' || m === 'denied' ? 'denied' : c === 'granted' && (m === 'granted' || m === 'unknown') ? 'granted' : 'prompt';
  if (g !== 'unknown') perm.geo = g;
  perm.notif = !('Notification' in window) ? 'unsupported' : Notification.permission === 'default' ? 'prompt' : Notification.permission;
}

function askCamera() {
  if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) { perm.cam = 'unsupported'; return Promise.resolve(); }
  return navigator.mediaDevices.getUserMedia({ video: true, audio: true })
    .then(s => { s.getTracks().forEach(t => t.stop()); perm.cam = 'granted'; })
    .catch(e => { perm.cam = e.name === 'NotAllowedError' || e.name === 'SecurityError' ? 'denied' : 'error'; });
}
function askLocation() {
  if (!('geolocation' in navigator)) { perm.geo = 'unsupported'; return Promise.resolve(); }
  return new Promise(resolve => navigator.geolocation.getCurrentPosition(
    () => { perm.geo = 'granted'; resolve(); },
    e => { perm.geo = e.code === 1 ? 'denied' : 'granted-weak'; resolve(); }, // timeout/no fix: allowed, just no signal yet
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }));
}
async function askNotifications() {
  if (!('Notification' in window)) { perm.notif = 'unsupported'; return; }
  try { perm.notif = await Notification.requestPermission(); } catch { perm.notif = Notification.permission; }
}

const SEP = icon('chevron-right', 'sep'); // breadcrumb separator in settings paths
const FIX = {
  cam: IS_IOS
    ? 'iPhone: open <b>Settings ' + SEP + ' Safari ' + SEP + ' Camera</b> and <b>Microphone</b> ' + SEP + ' <b>Allow</b> (or tap <b>aA</b> in the address bar ' + SEP + ' Website Settings), then tap Check again.'
    : 'Tap the icon left of the address bar ' + SEP + ' <b>Permissions</b> ' + SEP + ' turn on <b>Camera</b> and <b>Microphone</b>, then tap Check again.',
  geo: IS_IOS
    ? 'iPhone: <b>Settings ' + SEP + ' Privacy & Security ' + SEP + ' Location Services</b> (on) ' + SEP + ' <b>Safari Websites ' + SEP + ' While Using</b>. Then tap Check again.'
    : 'Tap the icon left of the address bar ' + SEP + ' <b>Permissions</b> ' + SEP + ' <b>Location ' + SEP + ' Allow</b>. Make sure location is on in your phone settings too.',
  notif: IS_IOS
    ? 'On iPhone, alerts only work after <b>Share ' + SEP + ' Add to Home Screen</b>, opening the app from there. Optional: you\'ll still see updates inside the app.'
    : 'Tap the icon left of the address bar ' + SEP + ' <b>Permissions ' + SEP + ' Notifications ' + SEP + ' Allow</b>. Optional.',
};

function permRow(key, title, why, required) {
  const s = perm[key];
  const ok = s === 'granted' || s === 'granted-weak';
  const bad = s === 'denied' || s === 'error';
  const na = s === 'unsupported';
  // Each row can be allowed on its own tap, so every prompt comes straight from a tap.
  const badge = ok ? `<span class="pr-st ok">${icon('check')}Allowed</span>` : bad ? `<span class="pr-st bad">${icon('x')}Blocked</span>` : na ? '<span class="pr-st na">Not available</span>'
    : `<button type="button" class="pr-st pr-ask" data-ask="${key}">Allow</button>`;
  const help = bad || (na && key === 'notif') ? `<div class="pr-help">${FIX[key]}</div>` : s === 'granted-weak' ? '<div class="pr-help">Allowed. GPS signal is weak here, but it will lock on outdoors.</div>' : '';
  return `<div class="pr ${ok ? 'ok' : bad ? 'bad' : ''}"><div class="pr-ic">${icon({ cam: 'camera', geo: 'pin', notif: 'bell' }[key])}</div>
    <div class="pr-body"><div class="pr-top"><b>${title}${required ? '' : ' <span class="pr-opt">optional</span>'}</b>${badge}</div><div class="muted small">${why}</div>${help}</div></div>`;
}

// New members (no selfie yet) must finish both steps: permissions, then a live selfie. No skipping.
const needsOnboarding = () => !!state && !state.me.selfie;

function renderPerms() {
  const camOk = perm.cam === 'granted';
  const allDone = ['cam', 'geo', 'notif'].every(k => perm[k] !== 'prompt' && perm[k] !== 'unknown');
  const onboarding = needsOnboarding();
  $('#perms').innerHTML = `
    <div class="pr-hero">${onboarding ? '<span class="ob-step">Step 1 of 2</span>' : ''}<h1>Get your phone <span class="sticker pink">ready</span></h1>
      <p class="muted">Allow these once now, so nothing interrupts you mid-task.</p></div>
    <div class="card pr-list">
      ${permRow('cam', 'Camera & microphone', 'To take photos and record videos for tasks.', true)}
      ${permRow('geo', 'Location', 'Proves where each photo was taken. Organisers may reject task submissions without it.', false)}
      ${permRow('notif', 'Notifications', 'Get alerted when organisers approve or reject.', false)}
    </div>
    ${onboarding && camOk && allDone ? '' : `<button class="btn blue block" id="permAllow">${allDone ? 'Check again' : 'Allow all'}</button>`}
    ${onboarding
      ? `<button class="btn ${camOk ? 'blue' : 'ghost'} block" id="permDone" ${camOk ? '' : 'disabled'}>Next: onboarding task${icon('arrow-right')}</button>
         ${camOk ? '' : '<p class="muted small" style="text-align:center; margin:0">Allow the camera and microphone to continue.</p>'}`
      : `<button class="btn ${camOk ? '' : 'ghost'} block" id="permDone">${camOk ? `Let's go${icon('arrow-right')}` : 'Skip for now'}</button>`}
    ${allDone ? '' : '<p class="muted small" style="text-align:center; margin:0">Your phone will show its own pop-ups. Tap <b>Allow</b> on each.</p>'}`;
  if ($('#permAllow')) $('#permAllow').onclick = async e => {
    e.target.disabled = true; e.target.textContent = 'Waiting for your phone…';
    // Notifications first: browsers only show that prompt right after a tap, and the
    // camera/location pop-ups take long enough that a later request gets auto-blocked.
    if (perm.notif === 'prompt' || perm.notif === 'unknown') await askNotifications();
    if (perm.cam !== 'granted') await askCamera();
    if (perm.geo !== 'granted' && perm.geo !== 'granted-weak') await askLocation();
    await refreshPerms().catch(() => {});
    renderPerms();
  };
  document.querySelectorAll('[data-ask]').forEach(b => b.onclick = async () => {
    b.disabled = true; b.textContent = 'Waiting…';
    await { cam: askCamera, geo: askLocation, notif: askNotifications }[b.dataset.ask]();
    await refreshPerms().catch(() => {});
    renderPerms();
  });
  $('#permDone').onclick = async () => {
    if (onboarding) return renderSelfie();
    if (!camOk && !await confirmBox('Skip camera setup?', "You won't be able to complete tasks until camera access is allowed. You can come back to this from the <b>Team</b> tab.", 'Skip')) return;
    store.set('mm_perms_' + (state?.me.id || ''), '1');
    closePerms();
  };
}

// ---------- End-of-day check-in ----------
// While organisers have check-in open, a banner floats at the top. Each member scans the QR code on the
// organisers' screen at the venue. It's not a task: it has its own banner and scanner.
function renderCheckinBar() {
  const el = $('#checkinBar');
  const c = state?.checkin;
  if (!el) return;
  if (!c?.open) {
    // Before check-in has ever opened: nothing. Once it has opened and been turned off: say it's closed.
    if (!c?.started || !c.closedAt) { el.className = 'ci-bar hidden'; el.innerHTML = ''; return; }
    el.className = 'ci-bar closed';
    el.innerHTML = `<div class="wrap ci-in"><span class="ci-ic">${icon(c.arrivedAt ? 'check' : 'pin')}</span>
      <div class="ci-txt"><b>Check-in is closed</b><span>${c.arrivedAt
        ? `Your team checked in at ${fmtClock(c.arrivedAt)}`
        : `Closed at ${fmtClock(c.closedAt)} · your team didn't check in`}</span></div></div>`;
    return;
  }
  if (!c.arrivedAt) {
    el.className = 'ci-bar todo';
    el.innerHTML = `<div class="wrap ci-in"><span class="ci-ic">${icon('pin')}</span>
      <div class="ci-txt"><b>Check-in is open</b><span>${c.closeAt ? `Until ${fmtClock(c.closeAt)} · ` : ''}one scan per team at the venue</span></div>
      <button class="btn sm ci-btn" id="ciScan">Scan QR</button></div>`;
    $('#ciScan').onclick = openScanner;
    return;
  }
  // Any one member's scan checks in the whole team.
  el.className = 'ci-bar done';
  const who = c.meAt && c.meAt === c.arrivedAt ? 'you' : esc(c.arrivedBy || 'a teammate');
  el.innerHTML = `<div class="wrap ci-in"><span class="ci-ic">${icon('check')}</span>
    <div class="ci-txt"><b>Your team is checked in · ${fmtClock(c.arrivedAt)}</b><span>Scanned by ${who}</span></div></div>`;
}

const scan = { stream: null, timer: null, busy: false, detector: null, paused: false };
function scanMsg(text, kind = '') {
  const el = $('#scanMsg');
  el.className = 'scan-msg ' + kind;
  el.textContent = text;
}
function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/jsQR.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error("Couldn't load the scanner. Check your connection."));
    document.head.appendChild(s);
  });
}
async function openScanner() {
  $('#scan').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  scanMsg("Point your camera at the QR code on the organisers' screen");
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return scanMsg('The camera only works on a secure (https://) link.', 'bad');
  try {
    scan.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (err) {
    return scanMsg(err.name === 'NotAllowedError' ? 'Camera is blocked. Allow it in your browser settings, then try again.' : "Couldn't start the camera: " + (err.message || err.name), 'bad');
  }
  if ($('#scan').classList.contains('hidden')) return stopScanner(); // closed while waiting
  const v = $('#scanView');
  v.srcObject = scan.stream;
  await v.play().catch(() => {});
  // Built-in detector where the phone has one (Android Chrome); jsQR everywhere else (iPhone).
  try {
    if (!scan.detector && 'BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats()).includes('qr_code')) scan.detector = new BarcodeDetector({ formats: ['qr_code'] });
  } catch {}
  if (!scan.detector) { try { await loadJsQR(); } catch (e) { return scanMsg(e.message, 'bad'); } }
  scan.paused = false;
  clearInterval(scan.timer);
  scan.timer = setInterval(scanFrame, 200);
}
const scanCanvas = document.createElement('canvas');
async function scanFrame() {
  const v = $('#scanView');
  if (scan.busy || scan.paused || !v.videoWidth) return;
  scan.busy = true;
  try {
    let data = null;
    if (scan.detector) data = (await scan.detector.detect(v))[0]?.rawValue || null;
    else {
      const k = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight));
      const w = scanCanvas.width = Math.round(v.videoWidth * k), h = scanCanvas.height = Math.round(v.videoHeight * k);
      const ctx = scanCanvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(v, 0, 0, w, h);
      data = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })?.data || null;
    }
    if (data) await submitCheckin(data);
  } catch {} finally { scan.busy = false; }
}
async function submitCheckin(code) {
  if (!code.startsWith('MMCHK-')) return scanMsg("That's a different QR code. Scan the one on the organisers' screen.", 'bad');
  scan.paused = true;
  scanMsg('Checking you in…', 'ok');
  try {
    const r = await api('/api/checkin', { method: 'POST', body: JSON.stringify({ code }) });
    state.checkin = r.checkin;
    closeScanner();
    navigator.vibrate?.([40, 60, 40]);
    renderCheckinBar();
    toast(`Team checked in at ${fmtClock(r.checkin.arrivedAt)}`, 'No one else on your team needs to scan.');
    load();
  } catch (e) {
    scanMsg(e.message, 'bad');
    setTimeout(() => { scan.paused = false; }, 1500); // keep scanning
  }
}
function stopScanner() {
  clearInterval(scan.timer); scan.timer = null;
  scan.stream?.getTracks().forEach(t => t.stop());
  scan.stream = null;
}
function closeScanner() {
  stopScanner();
  $('#scan').classList.add('hidden');
  document.body.style.overflow = openTaskId ? 'hidden' : '';
}
$('#scanClose').onclick = closeScanner;

// ---------- Onboarding task: a selfie, shown like any other task ----------
// The dashed slot opens the same full-screen camera players use for tasks (front camera, photo only).
const selfie = { blob: null, url: null, meta: null, busy: false };

function renderSelfie() {
  const shot = !!selfie.blob;
  $('#perms').innerHTML = `
    <div class="ob-top"><span class="ob-step">Step 2 of 2</span><button class="linkbtn" id="selfieBack">${icon('arrow-left')}Permissions</button></div>
    <div class="ob-task card">
      <div class="head"><div class="pills"><span class="pill st-todo">Onboarding task</span><span class="pill ob-req">Required</span></div></div>
      <h2>Take a picture</h2>
      <p class="desc">Your first task! Snap a picture of yourself, or one with your team. It's a quick test to make sure your camera and location work before the real tasks.</p>
      <div class="slot-sec">
        <div class="slot-h"><span>Photo</span><span class="slot-n ${shot ? 'ok' : ''}">${shot ? icon('check') : ''}${shot ? 1 : 0}/1</span></div>
        <div class="thumbs">${shot
          ? `<div class="thumb"><img src="${selfie.url}" alt="Your picture"><button class="x" id="selfieRetake" aria-label="Retake">${icon('x')}</button></div>`
          : `<button class="slot" id="selfieSlot">${icon('camera')}<span>Photo</span></button>`}</div>
      </div>
      <div id="selfieGeo" class="selfie-geo"></div>
      <button class="btn lime block" id="selfieUse" ${shot ? '' : 'disabled'}>Submit task</button>
    </div>`;
  updateSelfieGeo();
  startGeo();
  $('#selfieBack').onclick = () => { stopGeo(); openPerms(); };
  if (shot) $('#selfieRetake').onclick = () => { resetSelfieShot(); openSelfieCam(); };
  else $('#selfieSlot').onclick = openSelfieCam;
  $('#selfieUse').onclick = uploadSelfie;
}

function openSelfieCam() {
  cam.mode = 'photo';
  cam.facing = 'user';
  cam.onShot = blob => {
    selfie.meta = captureMeta();
    selfie.blob = blob;
    selfie.url = URL.createObjectURL(blob);
    navigator.vibrate?.(30);
    closeCam();
  };
  $('.cam-modes').classList.add('hidden');
  $('#cam').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  updateCamUi();
  startStream();
  startGeo();
}

function updateSelfieGeo() {
  const el = $('#selfieGeo');
  if (!el) return;
  const fresh = geo.last && Date.now() - geo.last.at < GEO_MAX_AGE;
  const [cls, txt] = fresh ? ['on', `Location on · ±${Math.round(geo.last.acc || 0)} m`]
    : geo.status === 'denied' ? ['bad', 'Location is off. You can still submit.']
      : geo.status === 'unavailable' ? ['', 'No location on this device']
        : ['', 'Finding your location…'];
  el.className = 'selfie-geo ' + cls;
  el.innerHTML = icon('pin') + esc(txt);
  const use = $('#selfieUse');
  if (use) use.disabled = !selfie.blob || selfie.busy;
}

function resetSelfieShot() {
  if (selfie.url) URL.revokeObjectURL(selfie.url);
  selfie.blob = selfie.url = selfie.meta = null;
}
function stopSelfie() { stopGeo(); }

async function uploadSelfie() {
  if (selfie.busy || !selfie.blob) return;
  selfie.busy = true;
  const btn = $('#selfieUse');
  btn.disabled = true; btn.textContent = 'Saving…';
  // Use a location fix that arrived after the shot if there wasn't one at the time.
  const m = selfie.meta?.lat != null ? selfie.meta : { ...captureMeta(), capturedAt: selfie.meta?.capturedAt ?? Date.now() };
  const fd = new FormData();
  fd.append('captured_at', m.capturedAt ?? '');
  if (m.lat != null) { fd.append('lat', m.lat); fd.append('lng', m.lng); fd.append('accuracy', m.acc ?? ''); }
  fd.append('media', selfie.blob, 'selfie.jpg');
  try {
    const r = await fetch('/api/me/selfie', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Upload failed');
    state.me.selfie = data.selfie;
    stopSelfie();
    resetSelfieShot();
    store.set('mm_perms_' + state.me.id, '1');
    closePerms();
    render();
    toast(`Onboarding task done, ${state.me.name.split(' ')[0]}!`, "You're in. Pick a task and go.");
  } catch (e) {
    toast("Couldn't save your picture", e.message === 'Failed to fetch' ? 'No connection. Try again.' : e.message, 'rejected');
    btn.disabled = false; btn.textContent = 'Submit task';
  } finally { selfie.busy = false; }
}

async function openPerms() {
  await refreshPerms();
  if (!token) return; // signed out while checking
  showScreen('perms');
  renderPerms();
}
function closePerms() {
  showScreen('app');
  renderTeam();
}

async function load() {
  try { const t0 = Date.now(); state = await api('/api/me'); clockOffset = state.serverNow ? state.serverNow - (t0 + Date.now()) / 2 : 0; render(); refreshLocal(); } catch (e) { if (token) toast('Couldn\'t refresh', e.message); }
}

async function boot() {
  if (!token) { showScreen('join'); return; }
  await load();
  if (!state) { if (token) setTimeout(boot, 4000); return; } // offline: retry
  // New members go straight to onboarding (no flash of the task list first).
  showScreen(needsOnboarding() || !store.get('mm_perms_' + state.me.id) ? 'perms' : 'app');
  connect();
  // New member: permissions, then a selfie, before the task list (once per member, on any device).
  // Already onboarded but first time on this device: just re-check permissions.
  if (needsOnboarding() || !store.get('mm_perms_' + state.me.id)) openPerms();
}
boot();
