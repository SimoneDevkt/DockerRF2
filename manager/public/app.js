// rF2 Server Manager UI. All the text coming from the game server (driver names, chat…) is
// inserted with textContent to avoid XSS. UI texts: t() (i18n.js).

import { initEvents, loadEvents } from './events-ui.js';
import { LANGS, applyStatic, getLang, loc, locale, onLangChange, setLang, t } from './i18n.js';

const $ = sel => document.querySelector(sel);
const state = { instances: new Map(), selected: null, live: new Map(), meta: null, tab: 'overview', mods: [], update: null };

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) el.append(c instanceof Node ? c : String(c));
  return el;
}

// API error: the server sends the text in Italian (error) and in English (errorEn)
const apiError = (data, status) => new Error(loc(data, 'error') || `HTTP ${status}`);

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw apiError(data, res.status);
  return data;
}

let toastTimer;
function toast(msg, bad = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = bad ? 'bad' : '';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4000);
}

const run = fn => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

// ---------- formatting ----------

function lapTime(s) {
  if (!(s > 0)) return '—';
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(3).padStart(6, '0')}`;
}
function clock(s) {
  if (!(s >= 0)) return '—';
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = Math.floor(s % 60);
  return (hh ? `${hh}:` : '') + `${String(mm).padStart(hh ? 2 : 1, '0')}:${String(ss).padStart(2, '0')}`;
}
function gap(v) {
  if (v.position === 1) return t('live.leader');
  if (v.lapsBehindLeader > 0) return t('live.lapsBehind', { n: v.lapsBehindLeader });
  return v.timeBehindLeader > 0 ? `+${v.timeBehindLeader.toFixed(3)}` : '—';
}
const statusLabel = s => (['stopped', 'starting', 'running', 'stopping', 'crashed'].includes(s) ? t(`status.${s}`) : s);
const time = ts => new Date(ts).toLocaleTimeString(locale());
const date = sec => new Date(sec * 1000).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' });
const fmtSize = b => b == null ? '' : b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)} GB` : b >= 2 ** 20 ? `${Math.round(b / 2 ** 20)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
const kindLabel = k => t(k === 'track' ? 'kind.track' : k === 'vehicle' ? 'kind.vehicle' : 'kind.other');
const isRunning = inst => inst.status !== 'stopped' && inst.status !== 'crashed';

// ---------- settings fields ----------

const FIELDS = [
  { key: 'name', type: 'text' },
  { key: 'serverName', type: 'text' },
  { key: 'installDir', type: 'text', full: true, hint: true },
  { key: 'profile', type: 'text' },
  { key: 'mod', type: 'mod' },
  { key: 'joinPassword', type: 'text' },
  { key: 'adminPassword', type: 'password' },
  { key: 'maxPlayers', type: 'number' },
  { key: 'simPort', type: 'number' },
  { key: 'httpPort', type: 'number' },
  { key: 'webuiPort', type: 'number' },
  { key: 'extraArgs', type: 'args', full: true, hint: true },
  { key: 'autoRestart', type: 'checkbox', full: true },
  { key: 'stripGraphics', type: 'checkbox', full: true },
  { key: 'traceChat', type: 'checkbox', full: true },
];

function buildForm(form, values, { submitLabel, onSubmit, onCancel, disabled }) {
  form.replaceChildren();
  const modHint = h('span', { class: 'hint' });
  const modSelect = h('select', { name: 'mod', disabled });

  const fillMods = mods => {
    modSelect.replaceChildren(h('option', { value: '' }, t('cfg.selectMod')),
      ...mods.map(m => h('option', { value: m.name, selected: m.name === values.mod }, `${m.name} v${m.version}`)));
    if (values.mod && !mods.some(m => m.name === values.mod)) modSelect.append(h('option', { value: values.mod, selected: true }, values.mod));
  };

  const checkInstall = async dir => {
    if (!dir) { fillMods([]); return; }
    const r = await api('POST', '/api/validate-install', { installDir: dir });
    modHint.textContent = r.ok ? t('cfg.modsFound', { n: r.mods.length }) : loc(r, 'error');
    modHint.className = `hint ${r.ok ? 'good' : 'bad'}`;
    fillMods(r.ok ? r.mods : []);
  };

  for (const f of FIELDS) {
    const v = values[f.key];
    const label = t(`cfg.${f.key}`);
    let input;
    if (f.type === 'mod') input = modSelect;
    else if (f.type === 'checkbox') input = h('input', { type: 'checkbox', name: f.key, checked: !!v, disabled });
    else input = h('input', {
      type: f.type === 'args' ? 'text' : f.type, name: f.key, disabled,
      value: f.type === 'args' ? (v ?? []).join(' ') : (v ?? ''),
      autocomplete: f.type === 'password' ? 'new-password' : 'off',
    });
    if (f.key === 'installDir') input.addEventListener('change', run(() => checkInstall(input.value.trim())));
    const hint = f.type === 'mod' ? modHint : f.hint ? h('span', { class: 'hint' }, t(`cfg.${f.key}.hint`)) : null;
    form.append(h('label', { class: [f.full && 'full', f.type === 'checkbox' && 'check'].filter(Boolean).join(' ') }, f.type === 'checkbox' ? [input, label] : [label, input, hint]));
  }

  form.append(h('div', { class: 'form-actions' },
    onCancel && h('button', { type: 'button', class: 'btn', onclick: onCancel }, t('common.cancel')),
    h('button', { type: 'submit', class: 'btn primary', disabled }, submitLabel)));

  form.onsubmit = run(async ev => {
    ev.preventDefault();
    const out = {};
    for (const f of FIELDS) {
      const el = form.elements[f.key];
      if (f.type === 'checkbox') out[f.key] = el.checked;
      else if (f.type === 'number') out[f.key] = Number(el.value);
      else if (f.type === 'args') out[f.key] = el.value.split(/\s+/).filter(Boolean);
      else out[f.key] = el.value.trim();
    }
    await onSubmit(out);
  });

  checkInstall(values.installDir).catch(() => {});
}

// ---------- instance list ----------

function renderList() {
  const ul = $('#instance-list');
  ul.replaceChildren(...[...state.instances.values()].map(i =>
    h('li', { class: i.id === state.selected ? 'active' : '', onclick: () => select(i.id) },
      h('span', {}, i.name), h('span', { class: `dot ${i.status}`, title: statusLabel(i.status) }))));
}

function select(id) {
  state.selected = id;
  renderList();
  renderDetail();
  loadTab();
}

function current() { return state.instances.get(state.selected); }

// ---------- detail ----------

function renderDetail() {
  const inst = current();
  $('#empty').hidden = !!inst;
  $('#detail').hidden = !inst;
  if (!inst) return;
  $('#d-name').textContent = inst.name;
  const st = $('#d-status');
  st.textContent = statusLabel(inst.status);
  st.className = `status ${inst.status}`;
  $('#d-error').textContent = loc(inst, 'lastError');
  const alive = ['starting', 'running', 'stopping'].includes(inst.status);
  document.querySelector('[data-action=start]').disabled = alive;
  document.querySelector('[data-action=stop]').disabled = !alive;
  document.querySelector('[data-action=restart]').disabled = inst.status !== 'running';
  for (const b of document.querySelectorAll('[data-cmd], #chat-form button')) b.disabled = inst.status !== 'running';
  renderLive();
  renderUploadOptions();
}

function renderLive() {
  const live = state.live.get(state.selected) ?? {};
  const si = live.sessionInfo;
  const stat = (k, v) => h('div', { class: 'stat' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v));
  const temp = v => v?.toFixed?.(1) ?? '—';
  const u = live.usage;
  const usage = u ? [
    h('div', { class: 'stat', title: t('sys.cpuHint') }, h('div', { class: 'k' }, t('live.cpu')), h('div', { class: 'v' }, u.cpu == null ? '—' : `${u.cpu}%`)),
    stat(t('live.ram'), fmtSize(u.rss)),
  ] : [];
  $('#session-cards').replaceChildren(...(si ? [
    stat(t('live.track'), si.trackName ?? '—'),
    stat(t('live.session'), si.session ?? '—'),
    stat(t('live.time'), `${clock(si.currentEventTime)} / ${clock(si.endEventTime)}`),
    stat(t('live.drivers'), `${si.numberOfVehicles ?? 0} / ${si.maxPlayers ?? '—'}`),
    stat(t('live.temperature'), t('live.tempValue', { air: temp(si.ambientTemp), track: temp(si.trackTemp) })),
    stat(t('live.rain'), si.raining != null ? `${Math.round(si.raining * 100)}%` : '—'),
    ...usage,
  ] : [stat(t('live.session'), current()?.status === 'running' ? t('live.waitingData') : t('live.notActive')), ...usage]));

  const rows = (live.standings ?? []).slice().sort((a, b) => a.position - b.position);
  $('#standings tbody').replaceChildren(...rows.map(v => h('tr', { class: v.pitting ? 'pitting' : '' },
    h('td', {}, v.position), h('td', {}, v.driverName), h('td', {}, v.vehicleName), h('td', {}, v.carClass),
    h('td', {}, v.lapsCompleted), h('td', {}, lapTime(v.bestLapTime)), h('td', {}, lapTime(v.lastLapTime)),
    h('td', {}, gap(v)), h('td', {}, v.pitstops), h('td', {}, v.penalties),
    h('td', {},
      h('button', { class: 'btn small', onclick: run(() => confirmCmd('VOTE_MECH_KICK', [v.driverName], t('live.confirmKick', { name: v.driverName }))) }, 'Kick'),
      ' ',
      h('button', { class: 'btn small', onclick: run(() => confirmCmd('VOTE_MECH_BAN', [v.driverName], t('live.confirmBan', { name: v.driverName }))) }, 'Ban')))));

  const log = $('#chat-log');
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 5;
  log.replaceChildren(...(live.chat ?? []).map(m => h('div', { class: m.source === 'manager' ? 'me' : m.source === 'player' ? 'player' : 'sys' },
    h('span', { class: 't' }, m.timestamp ? time(m.timestamp) : ''),
    m.source === 'manager' ? h('span', { class: 'who' }, `${t('live.serverAuthor')}: `)
      : m.source === 'player' && m.author ? h('span', { class: 'who' }, `${m.author}: `) : null,
    m.message)));
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// Native confirmation dialogs are blocked in some contexts: an "armed" double click is used instead.
const armed = new Map();
async function confirmCmd(command, args, question) {
  const key = command + args.join();
  if (!armed.has(key)) {
    armed.set(key, setTimeout(() => armed.delete(key), 3000));
    toast(`${question} ${t('common.clickAgain')}`);
    return;
  }
  clearTimeout(armed.get(key));
  armed.delete(key);
  await sendCommand(command, args);
}

async function sendCommand(command, args = []) {
  await api('POST', `/api/instances/${state.selected}/command`, { command, args });
  toast(t('live.commandSent', { command: t(`cmd.${command}`) }));
}

// ---------- tabs ----------

function setTab(tab) {
  state.tab = tab;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === tab);
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== tab;
  loadTab();
}

const loadTab = run(async () => {
  const inst = current();
  if (!inst) return;
  if (state.tab === 'config') {
    const running = isRunning(inst);
    buildForm($('#config-form'), inst, {
      submitLabel: running ? t('common.stopToEdit') : t('common.save'),
      disabled: running,
      onSubmit: async values => {
        const updated = await api('PUT', `/api/instances/${inst.id}`, values);
        state.instances.set(inst.id, updated);
        renderList(); renderDetail();
        toast(t('cfg.saved'));
      },
    });
    $('#config-form').append(h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn', disabled: running, onclick: run(importProfile) }, t('cfg.importProfile')),
      h('button', { type: 'button', class: 'btn danger', disabled: running, onclick: run(deleteInstance) }, t('cfg.delete'))));
    await loadUpdateCard();
  }
  if (state.tab === 'events') await loadEvents();
  if (state.tab === 'content') await loadContent();
  if (state.tab === 'getmod') await loadGetMod(inst);
  if (state.tab === 'plugins') await loadPlugins(inst);
  if (state.tab === 'advanced') await loadAdvanced();
  if (state.tab === 'results') await loadResults();
  if (state.tab === 'logs') {
    const logs = await api('GET', `/api/instances/${inst.id}/logs`);
    $('#logs').replaceChildren(...logs.map(logLine));
    $('#logs').scrollTop = $('#logs').scrollHeight;
  }
});

async function importProfile() {
  const inst = current();
  const values = await api('GET', `/api/instances/${inst.id}/profile-settings`);
  const clean = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined && v !== null));
  buildForm($('#config-form'), { ...inst, ...clean }, {
    submitLabel: t('cfg.saveImported'),
    onSubmit: async v => {
      state.instances.set(inst.id, await api('PUT', `/api/instances/${inst.id}`, v));
      renderList(); renderDetail(); toast(t('cfg.saved'));
    },
  });
  toast(t('cfg.imported'));
}

const pendingDelete = { id: null, timer: null };
async function deleteInstance() {
  const inst = current();
  if (pendingDelete.id !== inst.id) {
    pendingDelete.id = inst.id;
    clearTimeout(pendingDelete.timer);
    pendingDelete.timer = setTimeout(() => (pendingDelete.id = null), 3000);
    toast(`${t('cfg.confirmDelete', { name: inst.name })} ${t('common.clickAgain')}`);
    return;
  }
  await api('DELETE', `/api/instances/${inst.id}`);
  state.instances.delete(inst.id);
  state.selected = null;
  renderList(); renderDetail();
}

// ---------- server update (steamcmd) ----------

const STEAM_STATES = ['downloading', 'verifying update', 'verifying install', 'committing', 'preallocating', 'reconfiguring', 'starting'];
const steamState = s => (STEAM_STATES.includes(s) ? t(`upd.state.${s.replace(' ', '_')}`) : s);

async function loadUpdateCard() {
  const inst = current();
  state.update = { installDir: inst.installDir, ...(await api('GET', `/api/instances/${inst.id}/server-update`)) };
  renderUpdateCard();
}

function renderUpdateCard() {
  const inst = current();
  const u = state.update;
  const card = $('#update-card');
  if (!inst || !u || u.installDir !== inst.installDir) return;
  const job = u.job;
  const busy = job?.status === 'running';
  const others = [...state.instances.values()].filter(i => i.installDir === inst.installDir && isRunning(i));
  const exe = u.exe;
  const lines = [
    h('div', {}, t('upd.installed', { build: u.buildId ?? '—' }), u.lastUpdated ? ` · ${t('upd.updatedOn', { date: date(u.lastUpdated) })}` : ''),
    h('div', {}, exe
      ? (exe.supported ? h('span', { class: 'tag ok' }, t('upd.exeSupported', { build: exe.build })) : h('span', { class: 'tag bad' }, t('upd.exeUnsupported')))
      : h('span', { class: 'muted' }, t('upd.exeUnknown'))),
  ];
  if (u.remote) {
    lines.push(h('div', {}, u.updateAvailable
      ? h('span', { class: 'tag warn' }, t('upd.available', { build: u.remote.buildId }))
      : h('span', { class: 'tag ok' }, t('upd.upToDate'))));
  }
  const validate = h('input', { type: 'checkbox', id: 'upd-validate' });
  const check = h('button', { class: 'btn small', type: 'button', disabled: busy }, t('upd.check'));
  check.onclick = run(async () => {
    check.disabled = true; check.textContent = t('upd.checking');
    try {
      state.update = { installDir: inst.installDir, ...(await api('POST', `/api/instances/${inst.id}/server-update/check`)) };
      renderUpdateCard();
    } finally { check.disabled = false; check.textContent = t('upd.check'); }
  });
  const go = h('button', { class: 'btn small primary', type: 'button', disabled: busy || others.length > 0 }, t('upd.update'));
  go.onclick = run(async () => {
    go.disabled = true;
    const j = await api('POST', `/api/instances/${inst.id}/server-update`, { validate: validate.checked });
    state.update.job = j;
    renderUpdateCard();
  });
  let progress = null;
  if (busy) {
    const pct = Math.round(job.pct ?? 0);
    const label = job.total ? `${steamState(job.state)} ${pct}% (${fmtSize(job.done)} / ${fmtSize(job.total)})` : steamState(job.state);
    progress = h('div', { class: 'ws-progress' }, h('div', { class: 'bar', style: `width:${pct}%` }), h('span', {}, label));
  } else if (job?.status === 'done') {
    const changed = job.before && job.after && job.before !== job.after;
    progress = h('p', { class: job.exe && !job.exe.supported ? 'bad-text' : 'good-text' },
      changed ? t('upd.doneChanged', { from: job.before, to: job.after }) : job.upToDate ? t('upd.doneUpToDate') : t('upd.done'),
      job.exe && !job.exe.supported ? ` ${t('upd.doneUnsupported')}` : '');
  } else if (job?.status === 'error') {
    progress = h('p', { class: 'bad-text' }, t('upd.failed', { error: loc(job, 'error') }));
  }
  card.replaceChildren(...[
    h('h3', {}, t('upd.title')),
    h('p', { class: 'muted' }, t('upd.intro')),
    h('div', { class: 'upd-info' }, ...lines),
    h('p', { class: 'muted' }, t('upd.dllNote', { builds: (u.supportedBuilds ?? ['1134']).join(', ') })),
    others.length ? h('p', { class: 'warn-text' }, t('upd.stopFirst', { names: others.map(i => i.name).join(', ') })) : null,
    h('div', { class: 'btn-row upd-actions' }, check, go, h('label', { class: 'check' }, validate, t('upd.validate'))),
    progress].filter(Boolean));
}

function onServerUpdate(job) {
  if (!state.update || job.installDir !== state.update.installDir) return;
  state.update.job = job;
  if (job.status !== 'running') {
    toast(job.status === 'done' ? t('upd.toastDone') : t('upd.failed', { error: loc(job, 'error') }), job.status === 'error');
    if (state.tab === 'config') loadUpdateCard().catch(() => {});
    return;
  }
  if (state.tab === 'config') renderUpdateCard();
}

// ---------- file uploads from the PC ----------

const uploads = []; // { file, status: waiting|uploading|processing|done|error, pct, message }
let uploading = false;

function renderUploadOptions() {
  const inst = current();
  if (!inst) return;
  const box = $('#up-install');
  const running = isRunning(inst);
  box.disabled = running;
  if (running) box.checked = false;
  box.parentElement.title = running ? t('up.installDisabled') : '';
}

function renderUploads() {
  $('#up-queue').replaceChildren(...uploads.map(u => {
    const label = {
      waiting: t('up.waiting'),
      uploading: t('up.uploading', { pct: u.pct }),
      processing: t('up.processing'),
      done: u.message,
      error: u.message,
    }[u.status];
    return h('div', { class: `up-row ${u.status}` },
      h('div', { class: 'up-name' }, u.file.name, h('span', { class: 'sub' }, ` · ${fmtSize(u.file.size)}`)),
      ['uploading', 'processing'].includes(u.status)
        ? h('div', { class: 'ws-progress' }, h('div', { class: 'bar', style: `width:${u.status === 'processing' ? 100 : u.pct}%` }), h('span', {}, label))
        : h('div', { class: u.status === 'error' ? 'bad-text' : u.status === 'done' ? 'good-text' : 'sub' }, label));
  }));
}

// sent with XMLHttpRequest: unlike fetch it reports the upload progress
function sendFile(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.upload.onload = () => onProgress(1);
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* non-JSON answer */ }
      xhr.status >= 200 && xhr.status < 300 ? resolve(data) : reject(apiError(data, xhr.status));
    };
    xhr.onerror = () => reject(new Error(t('up.connectionLost')));
    xhr.send(file);
  });
}

async function processUploads() {
  if (uploading) return;
  uploading = true;
  try {
    for (const u of uploads) {
      if (u.status !== 'waiting') continue;
      const inst = current();
      const install = $('#up-install').checked && !isRunning(inst);
      try {
        const { name } = await api('POST', `/api/instances/${inst.id}/upload/check`, { name: u.file.name, size: u.file.size, install });
        u.status = 'uploading'; u.pct = 0; renderUploads();
        const q = new URLSearchParams({ name, install: install ? '1' : '0' });
        const r = await sendFile(`/api/instances/${inst.id}/upload?${q}`, u.file, p => {
          const pct = Math.floor(p * 100);
          if (pct !== u.pct) { u.pct = pct; if (pct === 100) u.status = 'processing'; renderUploads(); }
        });
        u.status = 'done';
        const comps = (r.components ?? []).map(c => `${c.name} v${c.version}`).join(', ');
        u.message = r.installed
          ? `${t('up.installed', { list: comps || r.files.join(', ') })}${r.regenerated ? ` ${t('up.regenerated')}` : ''}`
          : t('up.savedOnly', { list: r.files.join(', ') });
      } catch (e) {
        u.status = 'error';
        u.message = e.message;
      }
      renderUploads();
    }
  } finally {
    uploading = false;
  }
  if (state.tab === 'content') loadContent().catch(() => {});
}

function addUploads(files) {
  if (!current()) return;
  for (const file of files) uploads.push({ file, status: 'waiting', pct: 0 });
  // keep only the last 20 in view (finished ones go first)
  while (uploads.length > 20) {
    const i = uploads.findIndex(u => u.status === 'done' || u.status === 'error');
    if (i < 0) break;
    uploads.splice(i, 1);
  }
  renderUploads();
  processUploads();
}

function setupUpload() {
  const input = $('#up-file'), drop = $('#up-drop');
  input.addEventListener('change', () => { addUploads([...input.files]); input.value = ''; });
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); addUploads([...e.dataTransfer.files]); });
  // closing the page would interrupt the upload
  window.addEventListener('beforeunload', e => { if (uploading) { e.preventDefault(); e.returnValue = ''; } });
}

// ---------- content ----------

async function loadContent() {
  const inst = current();
  const running = isRunning(inst);
  const [mods, packages] = await Promise.all([
    api('GET', `/api/instances/${inst.id}/mods`),
    api('GET', `/api/instances/${inst.id}/packages`),
  ]);
  const compLabel = c => t(c.type === 'track' ? 'kind.trackItem' : c.type === 'vehicle' ? 'kind.vehicleItem' : 'kind.otherItem', { name: c.name, version: c.version });
  $('#mods-list').replaceChildren(...(mods.length ? mods.map(m => h('li', { class: 'rm-row' },
    h('div', { class: 'rm-main' },
      h('div', {}, `${m.name} v${m.version}`),
      h('div', { class: 'sub' }, m.components.map(compLabel).join(' · ') || '—')),
    m.usedBy
      ? h('span', { class: 'tag ok', title: t('rm.modInUseHint') }, t('rm.modInUse', { name: m.usedBy }))
      : removeButton(async () => {
        const pkg = $('#rm-mod-pkg').checked ? '?package=1' : '';
        const r = await api('DELETE', `/api/instances/${inst.id}/mods/${encodeURIComponent(m.file)}${pkg}`);
        toast(t('rm.done', { what: r.removed }));
      })))
    : [h('li', { class: 'muted' }, t('content.noMods'))]));
  await loadInstalled(inst, mods);

  const install = file => run(async ev => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = t('content.installing');
    try {
      const r = await api('POST', `/api/instances/${inst.id}/packages/install`, { file });
      const observed = r.installation === 'observed';
      const key = r.code !== 0 ? 'content.installFailedCode' : observed ? 'content.installObserved' : 'content.installUnverified';
      toast(t(key, { file, code: r.code }), r.code !== 0);
    } finally {
      await loadContent();
    }
  });
  $('#packages-list').replaceChildren(...(packages.length ? packages.map(p => h('li', {},
    h('div', {}, p.file),
    h('div', { class: 'sub' }, `${(p.size / 1048576).toFixed(1)} MB `,
      h('button', { class: 'btn small', disabled: running, onclick: install(p.file) }, t('content.install')))))
    : [h('li', { class: 'muted' }, t('content.noPackages'))]));

  renderUploadOptions();
  await Promise.all([loadServerModForm(inst, running), loadWorkshop(inst)]);

  const all = $('#btn-install-all');
  all.disabled = running || !packages.length;
  all.onclick = run(async () => {
    all.disabled = true;
    all.textContent = t('content.installingAll');
    try {
      const res = await api('POST', `/api/instances/${inst.id}/packages/install-all`);
      const errors = res.filter(r => r.error || r.code !== 0);
      const unconfirmed = res.filter(r => r.installation === 'unverified').length;
      const message = errors.length ? t('content.errors', { list: errors.map(e => e.error ? `${e.file}: ${e.error}` :
        t('content.installFailedCode', { file: e.file, code: e.code })).join('; ') }) :
        t('content.installSummary', { count: res.length, unconfirmed });
      toast(message, errors.length > 0);
    } finally {
      all.textContent = t('content.installAll');
      await loadContent();
    }
  });
}

// "Remove" button with a two-step confirmation (no browser dialog); then reloads the content
function removeButton(action) {
  const b = h('button', { class: 'btn small danger', type: 'button' }, t('rm.remove'));
  b.onclick = run(async () => {
    if (!b.dataset.confirm) {
      b.dataset.confirm = '1';
      b.textContent = t('rm.confirm');
      setTimeout(() => { delete b.dataset.confirm; b.textContent = t('rm.remove'); }, 4000);
      return;
    }
    b.disabled = true;
    try { await action(); } finally { await loadContent(); }
  });
  return b;
}

// Installed tracks and cars, with the mods using them (while a mod uses them they cannot be removed)
async function loadInstalled(inst, mods) {
  const comps = await api('GET', `/api/instances/${inst.id}/components`);
  const usedBy = c => mods.filter(m => m.components.some(x => x.name.toLowerCase() === c.name.toLowerCase() && x.version === c.version))
    .map(m => `${m.name} v${m.version}`);
  comps.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  $('#installed-list').replaceChildren(...(comps.length ? comps.map(c => {
    const users = usedBy(c);
    return h('li', { class: 'rm-row' },
      h('div', { class: 'rm-main' },
        h('div', {}, `${c.name.replace(/_/g, ' ')} v${c.version}`),
        h('div', { class: 'sub' }, kindLabel(c.kind), users.length ? ` · ${t('rm.usedBy', { list: users.join(', ') })}` : '')),
      users.length
        ? h('span', { class: 'tag', title: t('rm.usedHint') }, t('rm.inUse'))
        : removeButton(async () => {
          const pkg = $('#rm-comp-pkg').checked ? '?package=1' : '';
          const r = await api('DELETE', `/api/instances/${inst.id}/components/${c.kind}/${encodeURIComponent(c.name)}/${encodeURIComponent(c.version)}${pkg}`);
          toast(t('rm.done', { what: r.removed }) + (r.package ? ` ${t('rm.packageToo', { file: r.package })}` : ''));
        }));
  }) : [h('li', { class: 'muted' }, t('rm.none'))]));
}

// ---------- Steam Workshop ----------

const ACTIVE = ['queued', 'downloading', 'installing'];

function wsCard(item, inst, running) {
  const job = item.job;
  const busy = job && ACTIVE.includes(job.status);
  let status;
  if (busy) {
    const pct = job.size ? Math.min(100, Math.round(job.bytes / job.size * 100)) : 0;
    const label = { queued: t('ws.queued'), downloading: t('ws.downloading', { pct }), installing: t('ws.installing') }[job.status];
    status = h('div', { class: 'ws-progress' }, h('div', { class: 'bar', style: `width:${job.status === 'installing' ? 100 : pct}%` }), h('span', {}, label));
  } else {
    const add = h('button', { class: 'btn small primary', disabled: running }, t(item.updateAvailable ? 'ws.update' : item.installed ? 'ws.reinstall' : 'ws.add'));
    add.onclick = run(async () => {
      add.disabled = true;
      await api('POST', `/api/instances/${inst.id}/workshop`, { id: item.id });
    });
    status = h('div', { class: 'ws-status' },
      item.updateAvailable ? h('span', { class: 'tag warn' }, t('ws.updateAvailable'))
        : item.installed ? h('span', { class: 'tag ok' }, t('ws.installed', { versions: item.components.map(c => `v${c.version}`).join(' ') })) : null,
      job?.status === 'error' ? h('span', { class: 'tag bad', title: loc(job, 'error') }, t('ws.error')) : null,
      (!item.installed || item.updateAvailable || !item.tracked) ? add : null);
  }
  return h('div', { class: 'ws-card', 'data-id': item.id },
    item.preview ? h('img', { src: item.preview, alt: '', loading: 'lazy' }) : h('div', { class: 'ws-noimg' }),
    h('div', { class: 'ws-body' },
      h('div', { class: 'ws-title' }, item.title || item.id),
      h('div', { class: 'sub' }, `${kindLabel(item.kind)} · ${fmtSize(item.size)}${item.official ? '' : ` · ${t('ws.community')}`}`),
      status));
}

function renderWorkshop() {
  const inst = current();
  const data = state.workshop;
  if (!inst || !data) return;
  const running = isRunning(inst);
  const q = $('#ws-search').value.trim().toLowerCase();
  const f = $('#ws-filter').value;
  const items = data.items.filter(i =>
    (!q || i.title.toLowerCase().includes(q)) &&
    (f === 'all' || i.kind === f || (f === 'installed' && i.installed) || (f === 'updates' && i.updateAvailable)));
  // first the ones to update, then the not installed ones, then the installed ones
  items.sort((a, b) => (b.updateAvailable - a.updateAvailable) || (a.installed - b.installed) || a.title.localeCompare(b.title));
  $('#ws-grid').replaceChildren(...(items.length ? items.map(i => wsCard(i, inst, running)) : [h('p', { class: 'muted' }, t('ws.none'))]));
  $('#ws-error').hidden = !data.detailsError;
  $('#ws-error').textContent = data.detailsError ? t('ws.steamError', { error: data.detailsError }) : '';
}

async function loadWorkshop(inst, refresh = false) {
  state.workshop = await api('GET', `/api/instances/${inst.id}/workshop${refresh ? '?refresh=1' : ''}`);
  renderWorkshop();
}

function setupWorkshopControls() {
  $('#ws-search').addEventListener('input', renderWorkshop);
  $('#ws-filter').addEventListener('change', renderWorkshop);
  $('#ws-refresh').addEventListener('click', run(async ev => {
    const b = ev.currentTarget;
    b.disabled = true; b.textContent = t('ws.checking');
    try {
      await loadWorkshop(current(), true);
      const n = state.workshop.items.filter(i => i.updateAvailable).length;
      toast(n ? t('ws.toUpdate', { n }) : t('ws.allUpToDate'));
    } finally { b.disabled = false; b.textContent = t('ws.checkUpdates'); }
  }));
  $('#ws-add').addEventListener('submit', run(async ev => {
    ev.preventDefault();
    const input = ev.currentTarget.elements.namedItem('id');
    await api('POST', `/api/instances/${current().id}/workshop`, { id: input.value });
    input.value = '';
    toast(t('ws.queuedToast'));
  }));
}

// SSE event: progress of a download/installation
function onWorkshopJob(job) {
  const inst = current();
  if (!inst || job.installDir !== inst.installDir) return;
  if (!state.workshop) return;
  const item = state.workshop.items.find(i => i.id === job.id);
  if (item) item.job = job;
  if (state.tab !== 'content') return;
  if (job.status === 'done') {
    toast(t('ws.doneToast', { title: job.title }));
    loadContent().catch(() => {});
  } else {
    if (job.status === 'error') toast(`${job.title}: ${loc(job, 'error')}`, true);
    renderWorkshop();
  }
}

// Create server mod: installed tracks and cars, to be ticked
async function loadServerModForm(inst, running) {
  const comps = await api('GET', `/api/instances/${inst.id}/components`);
  const box = (kind, el) => {
    const list = comps.filter(c => c.kind === kind);
    $(el).replaceChildren(...(list.length
      ? list.map(c => h('label', { class: 'check' },
        h('input', { type: 'checkbox', name: kind, value: JSON.stringify({ name: c.name, version: c.version }) }),
        `${c.name} v${c.version}`))
      : [h('span', { class: 'muted' }, t(kind === 'track' ? 'sm.noTracks' : 'sm.noCars'))]));
  };
  box('track', '#servermod-tracks');
  box('vehicle', '#servermod-cars');
  const form = $('#servermod-form');
  const btn = $('#btn-servermod');
  btn.disabled = running;
  form.onsubmit = run(async ev => {
    ev.preventDefault();
    const picked = kind => [...form.querySelectorAll(`input[name="${kind}"]:checked`)].map(i => JSON.parse(i.value));
    const field = n => form.elements.namedItem(n).value.trim();
    const body = { name: field('name'), version: field('version'), tracks: picked('track'), cars: picked('vehicle') };
    if (!body.tracks.length || !body.cars.length) throw new Error(t('sm.pickBoth'));
    btn.disabled = true;
    btn.textContent = t('sm.creating');
    try {
      const r = await api('POST', `/api/instances/${inst.id}/servermod`, body);
      toast(t('sm.ready', { name: r.name, layouts: r.layouts.length, teams: r.teams.length }));
    } finally {
      btn.textContent = t('sm.create');
      await loadContent();
    }
  });
}

function logLine(e) {
  return h('div', { class: e.stream }, `${time(e.t)}  ${loc(e, 'line')}`);
}

async function loadGetMod(inst) {
  const panel = $('#getmod-panel');
  panel.textContent = t('tools.loading');
  const url = `/api/instances/${inst.id}/getmod`;
  const info = await api('GET', url).catch(error => ({ error }));
  if (current()?.id !== inst.id || state.tab !== 'getmod') return;
  if (info.error) { panel.textContent = info.error.message; return; }
  const tcp = { reachable: t('getmod.reachable'), unreachable: t('getmod.unreachable'),
    timeout: t('getmod.timeout'), unverified: t('tools.unverified') };
  panel.replaceChildren(h('h3', {}, 'GetMod'), h('p', {}, t('getmod.port', { actual: info.port ?? '—', configured: info.configuredPort })),
    h('p', {}, t('getmod.tcp', { state: tcp[info.localTcp] })),
    h('p', { class: 'muted' }, t('getmod.external')),
    h('button', { type: 'button', class: 'btn', onclick: run(() => loadGetMod(inst)) }, t('getmod.refresh')));
  if (info.enabled === null) panel.append(h('p', {}, t('getmod.unsupported')));
  else panel.append(h('p', {}, h('label', {}, h('input', { type: 'checkbox', checked: info.enabled,
    disabled: isRunning(inst), onchange: run(async ev => {
      try { await api('PATCH', url, { enabled: ev.target.checked }); }
      finally { if (current()?.id === inst.id) await loadGetMod(inst); }
    }) }), ` ${t('getmod.enable')}`)));
  panel.append(h('h4', {}, info.mod ? `${info.mod.name} v${info.mod.version}` : t('getmod.noMod')),
    h('details', {}, h('summary', {}, t('getmod.packages', { count: info.packages.length })),
      h('ul', {}, info.packages.map(file => h('li', {}, file)))));
  const packages = list => list.length ? t('getmod.observed', { files: list.map(p => p.workshopId
    ? `${p.file} (Workshop ${p.workshopId})` : p.file).join(', ') }) : t('getmod.packageUnknown');
  if (info.mod) panel.append(h('p', {}, packages(info.mod.packages)));
  const list = h('ul');
  for (const c of info.components) {
    const parts = [t(c.installedManifest ? 'getmod.manifest' : 'getmod.noManifest')];
    if (c.mas) parts.push(t('getmod.mas', c.mas));
    if (c.signatureMatches === false) parts.push(t('getmod.signatureMismatch'));
    if (c.base) {
      parts.push(c.base.version ? t('getmod.base', { version: c.base.version }) : t('getmod.missingBase'));
      if (c.base.mas) parts.push(t('getmod.baseMas', c.base.mas));
    }
    list.append(h('li', {}, `${c.name} v${c.version} · ${parts.join(' · ')}`, h('div', {}, packages(c.packages)),
      c.base ? h('div', {}, t('getmod.basePackage', { state: packages(c.base.packages) })) : null,
      ...getModWarnings(c, info).map(text => h('div', { class: 'warn-text' }, text))));
  }
  panel.append(list);
  if (info.components.length) {
    panel.append(h('p', { class: 'muted' }, t('getmod.hintClientPackage',
      { files: [...new Set(info.components.map(c => `${c.name}.rfcmp`))].join(', ') })));
  }
}

// Limits of rF2's automatic downloads (build 1134), see docs/technical-notes.md
function getModWarnings(c, info) {
  const out = [];
  if (c.downloadable === false) out.push(t('getmod.warnNotDownloadable'));
  if (c.base) out.push(t('getmod.warnUpdate', { version: c.base.version ?? '?' }));
  const mb = c.size ? Math.ceil(c.size.bytes / 1048576) : 0;
  if (mb > info.maxFileMB) {
    out.push(t('getmod.warnTooBig', { size: `${c.size.estimated ? '~' : ''}${mb.toLocaleString(locale())}`, max: info.maxFileMB }));
  }
  return out;
}

async function pluginApi(method, url, body) {
  const headers = { 'x-rf2-plugin-action': '1' };
  if (body && !(body instanceof File)) headers['content-type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body instanceof File ? body : body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw apiError(data, res.status);
}

async function loadPlugins(inst) {
  const panel = $('#plugins-panel');
  panel.textContent = t('tools.loading');
  const url = `/api/instances/${inst.id}/plugins`;
  const info = await api('GET', url).catch(error => ({ error }));
  if (current()?.id !== inst.id || state.tab !== 'plugins') return;
  if (info.error) { panel.textContent = info.error.message; return; }
  const disabled = !info.writable || isRunning(current());
  const refresh = async (method, endpoint, body) => {
    await pluginApi(method, endpoint, body);
    if (current()?.id === inst.id && state.tab === 'plugins') await loadPlugins(inst);
  };
  panel.replaceChildren(h('h3', {}, 'Plugin'), h('p', {}, t('plugins.scope', { profile: info.profile })),
    h('p', { class: 'muted' }, t(info.writable ? 'plugins.restart' : 'plugins.readOnly')));
  if (info.writable) {
    const picker = h('input', { type: 'file', accept: '.dll', required: true, disabled, 'aria-label': t('plugins.select') });
    panel.append(h('form', { class: 'form-actions', onsubmit: run(async ev => {
      ev.preventDefault();
      const file = picker.files[0];
      if (!file) return;
      const replace = info.plugins.some(p => p.name.toLowerCase() === file.name.toLowerCase());
      if (replace && !confirm(t('plugins.confirmReplace', { file: file.name }))) return;
      ev.submitter.disabled = true;
      try { await refresh('POST', `${url}/upload?${new URLSearchParams({ name: file.name, replace: Number(replace) })}`, file); }
      finally { ev.submitter.disabled = false; }
    }) }, picker, h('button', { class: 'btn primary', disabled }, t('plugins.upload'))));
  }
  if (!info.plugins.length) panel.append(h('p', {}, t('plugins.empty')));
  for (const plugin of info.plugins) {
    const endpoint = `${url}/${encodeURIComponent(plugin.name)}`;
    const status = plugin.enabled === null ? t('plugins.unconfigured') : t(plugin.enabled ? 'plugins.enabled' : 'plugins.disabled');
    const details = h('details', {}, h('summary', {}, `${plugin.name} · ${status}`),
      h('p', {}, `${plugin.size.toLocaleString(locale())} B · ${t(plugin.managed ? 'plugins.managed' : 'plugins.protected')}`),
      h('p', {}, h('code', {}, `SHA-256 ${plugin.sha256}`)));
    if (info.writable && plugin.configurable) {
      const settings = { ...plugin.config };
      delete settings[' Enabled'];
      const editor = h('textarea', { rows: 5, disabled, 'aria-label': t('plugins.settings') }, JSON.stringify(settings, null, 2));
      details.append(h('div', { class: 'form-actions' },
        h('button', { class: 'btn', disabled, onclick: run(() => refresh('PATCH', endpoint, { enabled: !plugin.enabled })) },
          t(plugin.enabled ? 'plugins.disable' : 'plugins.enable')),
        plugin.managed ? h('button', { class: 'btn danger', disabled, onclick: run(async () => {
          if (confirm(t('plugins.confirmRemove', { file: plugin.name }))) await refresh('DELETE', endpoint);
        }) }, t('plugins.remove')) : null,
        plugin.backup ? h('button', { class: 'btn', disabled, onclick: run(async () => {
          if (confirm(t('plugins.confirmRestore', { file: plugin.name }))) await refresh('POST', `${endpoint}/restore`);
        }) }, t('plugins.restore')) : null),
        h('label', {}, t('plugins.settings'), editor),
        h('div', { class: 'form-actions' },
          h('button', { class: 'btn', disabled, onclick: run(() => refresh('PATCH', endpoint, { settings: JSON.parse(editor.value) })) }, t('common.save')),
          plugin.settingsBackup ? h('button', { class: 'btn', disabled, onclick: run(() => refresh('PATCH', endpoint, { restore: true })) },
            t('plugins.restoreSettings')) : null));
      // <plugin>.ini next to the DLL: text settings (addresses, keys, coordinates) the JSON cannot hold
      const config = h('textarea', { rows: 12, class: 'mono', spellcheck: 'false', disabled,
        'aria-label': t('plugins.configFile', { file: plugin.configFile }) }, plugin.configText ?? '');
      details.append(h('label', {}, t('plugins.configFile', { file: plugin.configFile }), config),
        h('p', { class: 'muted' }, t(plugin.configExists ? 'plugins.configShared'
          : plugin.configTemplate ? 'plugins.configTemplate' : 'plugins.configMissing')),
        h('div', { class: 'form-actions' },
          h('button', { class: 'btn', disabled, onclick: run(async () => {
            if (!config.value.trim() && plugin.configExists && !confirm(t('plugins.confirmConfigDelete', { file: plugin.configFile }))) return;
            await refresh('PUT', `${endpoint}/config`, { text: config.value });
          }) }, t('common.save'))));
    }
    panel.append(details);
  }
}

async function loadAdvanced() {
  const inst = current();
  const doc = await api('GET', `/api/instances/${inst.id}/multiplayer`);
  const running = isRunning(inst);
  const form = $('#adv-form');
  form.replaceChildren();
  for (const [section, values] of Object.entries(doc)) {
    const sec = h('div', { class: 'adv-section' }, h('h4', {}, section));
    for (const [k, v] of Object.entries(values)) {
      if (k.endsWith('#')) continue;
      const attrs = { 'data-section': section, 'data-key': k, 'data-type': typeof v, disabled: running };
      const input = typeof v === 'boolean'
        ? h('input', { type: 'checkbox', checked: v, ...attrs })
        : h('input', { type: typeof v === 'number' ? 'number' : 'text', step: 'any', value: String(v), ...attrs });
      sec.append(h('div', { class: 'adv-row', 'data-search': `${k} ${values[k + '#'] ?? ''}`.toLowerCase() },
        h('span', {}, k), input, h('span', { class: 'desc' }, values[k + '#'] ?? '')));
    }
    form.append(sec);
  }
  form.append(h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', disabled: running }, running ? t('common.stopToEdit') : t('common.save'))));
  form.onsubmit = run(async ev => {
    ev.preventDefault();
    const patch = {};
    for (const el of form.querySelectorAll('[data-key]')) {
      const { section, key, type } = el.dataset;
      const val = type === 'boolean' ? el.checked : type === 'number' ? Number(el.value) : el.value;
      if (val !== doc[section][key]) (patch[section] ??= {})[key] = val;
    }
    if (!Object.keys(patch).length) return toast(t('adv.noChanges'));
    await api('PATCH', `/api/instances/${inst.id}/multiplayer`, patch);
    toast(t('adv.saved'));
    await loadAdvanced();
  });
  applyAdvFilter();
}

function applyAdvFilter() {
  const q = $('#adv-filter').value.trim().toLowerCase();
  for (const row of document.querySelectorAll('.adv-row')) row.hidden = q && !row.dataset.search.includes(q);
}

// With several servers on the same installation the results end up in the same folder: by default
// only those with this server's list name are shown.
state.resultsAll = false;

async function loadResults() {
  const inst = current();
  const all = await api('GET', `/api/instances/${inst.id}/results`);
  const shared = [...state.instances.values()].some(i => i.id !== inst.id && i.installDir === inst.installDir);
  const filterBox = $('#results-filter');
  filterBox.replaceChildren();
  let list = all;
  if (shared) {
    const cb = h('input', { type: 'checkbox', checked: !state.resultsAll });
    cb.onchange = () => { state.resultsAll = !cb.checked; loadResults().catch(e => toast(e.message, true)); };
    filterBox.append(h('label', { class: 'check results-filter' }, cb, t('results.onlyThis', { name: inst.serverName })));
    if (!state.resultsAll) list = all.filter(r => r.serverName === inst.serverName);
  }
  const ul = $('#results-list');
  ul.replaceChildren(...(list.length ? list.map(r => h('li', {
    onclick: run(async ev => {
      for (const li of ul.children) li.classList.remove('active');
      ev.currentTarget.classList.add('active');
      renderResult(await api('GET', `/api/instances/${inst.id}/results/${encodeURIComponent(r.file)}`));
    }),
  }, h('div', {}, `${r.track ?? '—'} · ${r.session ?? ''}`),
  h('div', { class: 'sub' }, [r.date ?? r.file, shared ? r.serverName : null, r.mod].filter(Boolean).join(' · '))))
    : [h('li', { class: 'muted' }, t('results.none'))]));
  $('#result-detail').replaceChildren(h('p', { class: 'muted' }, t('results.select')));
}

function renderResult(r) {
  const box = $('#result-detail');
  const cols = ['col.pos', 'col.driver', 'col.car', 'col.laps', 'col.bestLap', 'col.totalTime', 'col.pit', 'col.status'];
  box.replaceChildren(
    h('h3', {}, `${r.track} — ${r.date}`),
    h('p', { class: 'muted' }, `${r.serverName} · ${r.mod} · v${r.gameVersion}`),
    ...r.sessions.map(s => h('div', {},
      h('h4', {}, s.name),
      h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, cols.map(c => h('th', {}, t(c))))),
        h('tbody', {}, s.drivers.map(d => h('tr', {},
          h('td', {}, d.position), h('td', {}, d.name), h('td', {}, d.vehicle), h('td', {}, d.laps),
          h('td', {}, lapTime(d.bestLap)), h('td', {}, d.finishTime ? clock(d.finishTime) : '—'),
          h('td', {}, d.pitstops), h('td', {}, d.status ?? '')))))))));
}

// ---------- First start: dedicated server download ----------

function renderSetup() {
  const box = $('#setup-status');
  const s = state.setup;
  if (!s || state.instances.size || (!s.installing && !s.error)) { box.replaceChildren(); return; }
  const job = s.job;
  if (s.installing) {
    const pct = Math.round(job?.pct ?? 0);
    const label = job?.total ? `${steamState(job.state)} ${pct}% (${fmtSize(job.done)} / ${fmtSize(job.total)})` : steamState(job?.state ?? 'starting');
    box.replaceChildren(
      h('p', {}, t('setup.installing')),
      h('div', { class: 'ws-progress' }, h('div', { class: 'bar', style: `width:${pct}%` }), h('span', {}, label)));
    return;
  }
  const retry = h('button', { class: 'btn primary', type: 'button' }, t('setup.retry'));
  retry.onclick = run(async () => { state.setup = await api('POST', '/api/setup/install'); renderSetup(); });
  box.replaceChildren(h('p', { class: 'bad-text' }, t('setup.failed', { error: loc(s, 'error') })), retry);
}

// ---------- container and machine CPU and memory ----------

function renderSystem(s) {
  const box = $('#sys-stats');
  if (!s?.container && !s?.host) { box.hidden = true; return; }
  box.hidden = false;
  const c = s.container, m = s.host;
  box.replaceChildren(
    h('div', { class: 'k' }, t('sys.title')),
    c ? h('div', { title: t('sys.cpuHint') }, t('sys.container', { ram: fmtSize(c.memory), cpu: c.cpu == null ? '—' : `${c.cpu}%` })) : null,
    m ? h('div', { title: t('sys.hostHint') }, t('sys.host', { used: fmtSize(m.total - m.available), total: fmtSize(m.total), cores: s.cores })) : null);
  state.system = s;
}

// ---------- live events (SSE) ----------

function connectEvents() {
  const es = new EventSource('/api/events');
  const conn = $('#conn');
  const setConn = on => { conn.dataset.i18n = on ? 'conn.on' : 'conn.off'; conn.textContent = t(conn.dataset.i18n); conn.className = `pill${on ? ' on' : ''}`; };
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false);
  es.addEventListener('status', ev => {
    const s = JSON.parse(ev.data);
    const isNew = !state.instances.has(s.id);
    state.instances.set(s.id, s);
    renderList();
    if (s.id === state.selected) renderDetail();
    // first server created by the manager (first start): open it
    if (isNew && !state.selected) { renderSetup(); select(s.id); }
    if (state.tab === 'config' && state.update) renderUpdateCard();
  });
  es.addEventListener('live', ev => {
    const d = JSON.parse(ev.data);
    state.live.set(d.id, d);
    if (d.id === state.selected) renderLive();
  });
  es.addEventListener('workshop', ev => onWorkshopJob(JSON.parse(ev.data)));
  es.addEventListener('serverUpdate', ev => {
    const job = JSON.parse(ev.data);
    if (state.setup?.installing && job.installDir === state.setup.installDir) { state.setup.job = job; renderSetup(); }
    onServerUpdate(job);
  });
  es.addEventListener('setup', ev => { state.setup = JSON.parse(ev.data); renderSetup(); });
  es.addEventListener('system', ev => renderSystem(JSON.parse(ev.data)));
  es.addEventListener('log', ev => {
    const d = JSON.parse(ev.data);
    if (d.id !== state.selected || state.tab !== 'logs') return;
    const pre = $('#logs');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 5;
    pre.append(logLine(d));
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  });
}

// ---------- language ----------

function setupLanguage() {
  const sel = $('#lang-select');
  sel.replaceChildren(...Object.entries(LANGS).map(([k, label]) => h('option', { value: k, selected: k === getLang() }, label)));
  sel.onchange = () => setLang(sel.value);
  applyStatic();
  // language change: redraw everything generated by JS
  onLangChange(() => {
    renderList();
    renderDetail();
    renderUploads();
    renderSystem(state.system);
    renderSetup();
    if (state.workshop) renderWorkshop();
    loadTab();
  });
}

// ---------- init ----------

async function init() {
  setupLanguage();
  state.meta = await api('GET', '/api/meta');
  for (const i of await api('GET', '/api/instances')) state.instances.set(i.id, i);


  $('#chat-form').onsubmit = run(async ev => {
    ev.preventDefault();
    const message = $('#chat-input').value.trim();
    if (!message) return;
    await api('POST', `/api/instances/${state.selected}/chat`, { message });
    $('#chat-input').value = '';
  });
  for (const b of document.querySelectorAll('[data-cmd]')) b.onclick = run(() => sendCommand(b.dataset.cmd));
  for (const b of document.querySelectorAll('[data-action]')) {
    b.onclick = run(async () => {
      b.disabled = true;
      try {
        await api('POST', `/api/instances/${state.selected}/${b.dataset.action}`);
      } finally {
        renderDetail(); // re-enables the buttons if the action failed (the state did not change)
      }
    });
  }
  for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => setTab(b.dataset.tab);
  $('#adv-filter').oninput = applyAdvFilter;
  setupWorkshopControls();
  setupUpload();
  initEvents({ h, api, run, toast, $, current });

  $('#btn-new').onclick = () => {
    const dlg = $('#dlg-new');
    buildForm($('#new-form'), state.meta.defaults, {
      submitLabel: t('cfg.create'),
      onCancel: () => dlg.close(),
      onSubmit: async values => {
        const inst = await api('POST', '/api/instances', values);
        state.instances.set(inst.id, inst);
        dlg.close();
        select(inst.id);
        toast(t('cfg.created'));
      },
    });
    dlg.showModal();
  };

  renderList();
  renderSystem(await api('GET', '/api/system').catch(() => null));
  state.setup = await api('GET', '/api/setup').catch(() => null);
  renderSetup();
  const first = state.instances.keys().next().value;
  if (first) select(first);
  connectEvents();
}

init().catch(e => toast(e.message, true));
