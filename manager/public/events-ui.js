// "Events" tab: list of the saved events and "New event" wizard.
// Gets the helpers from app.js (h, api, run, toast, $, current) with initEvents().
import { t } from './i18n.js';

let ctx;
const st = { events: [], presets: [], defaults: null, draft: null, step: 0, components: null, layouts: new Map() };

// Values accepted by rF2 for practice/qualifying/warmup (same list as src/events.js)
const SESSION_MINUTES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 105, 120, 135, 150, 165];
const STEPS = ['ev.step.track', 'ev.step.cars', 'ev.step.sessions', 'ev.step.rules', 'ev.step.access'];
// Option labels: value -> translation key (computed on demand: they change with the language)
const labels = (prefix, values) => () => Object.fromEntries(values.map(v => [v, t(`${prefix}.${v}`)]));
const WEATHER = labels('ev.weather', ['default', 'sun', 'clouds', 'rain', 'random']);
const FINISH = labels('ev.finish', ['laps', 'time', 'both']);
const FLAGS = labels('ev.flags', [0, 1, 2, 3]);
const FORMATION = labels('ev.formation', [3, 0, 1, 2, 4]);
const MULT = labels('ev.mult', [0, 1, 2, 3]);
const FAILURES = labels('ev.failures', [0, 1, 2]);
const LIMITS = labels('ev.limits', [1, 3, 2, 0]);
const TIMESCALE = () => ({ 1: t('ev.timescale.1'), 2: '2x', 4: '4x', 10: '10x', 30: '30x', 0: t('ev.timescale.0') });

const clone = o => structuredClone(o);
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function merge(base, patch) {
  const out = clone(base);
  for (const [k, v] of Object.entries(patch ?? {})) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : clone(v);
  return out;
}
const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const running = inst => inst.status !== 'stopped' && inst.status !== 'crashed';
const presetName = p => t(`preset.${p.id}.name`) === `preset.${p.id}.name` ? p.name : t(`preset.${p.id}.name`);
const presetDesc = p => t(`preset.${p.id}.desc`) === `preset.${p.id}.desc` ? p.desc : t(`preset.${p.id}.desc`);

export function describeEvent(e) {
  const s = e.sessions;
  const parts = [];
  if (s.practice.enabled) parts.push(t('ev.desc.practice', { m: s.practice.minutes }));
  if (s.qualifying.enabled) parts.push(t('ev.desc.qualifying', { m: s.qualifying.minutes }));
  if (s.warmup.enabled) parts.push(t('ev.desc.warmup', { m: s.warmup.minutes }));
  const race = s.race.finish === 'laps' ? t('ev.desc.laps', { n: s.race.laps })
    : s.race.finish === 'time' ? `${s.race.minutes}′` : `${t('ev.desc.laps', { n: s.race.laps })} / ${s.race.minutes}′`;
  parts.push(s.race.count > 1 ? t('ev.desc.races', { n: s.race.count, race }) : t('ev.desc.race', { race }));
  return parts.join(' · ');
}

const trackLabel = e => e.tracks.map(tr => tr.layouts?.length ? tr.layouts.join(', ') : tr.name).join(' · ') || t('ev.noTrack');
const carLabel = e => e.cars.map(c => c.name.replace(/_/g, ' ')).join(', ') || t('ev.noCar');

export function initEvents(helpers) {
  ctx = helpers;
}

export async function loadEvents() {
  const { api, current } = ctx;
  const inst = current();
  if (!st.defaults) {
    const p = await api('GET', '/api/event-presets');
    st.defaults = p.defaults;
    st.presets = p.presets;
  }
  st.events = await api('GET', `/api/instances/${inst.id}/events`);
  if (st.draft) renderWizard(); else renderList();
}

// ---------- list ----------

function renderList() {
  const { h, $, current } = ctx;
  const inst = current();
  const box = $('#events-panel');
  const rows = st.events.length ? st.events.map(e => h('div', { class: 'ev-row' },
    h('div', { class: 'ev-main' },
      h('div', { class: 'ws-title' }, e.name),
      h('div', { class: 'sub' }, trackLabel(e)),
      h('div', { class: 'sub' }, `${carLabel(e)} — ${describeEvent(e)}`)),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn small primary', onclick: ctx.run(() => applyEvent(e, true)) }, running(inst) ? t('ev.restartWith') : t('action.start')),
      h('button', { class: 'btn small', disabled: running(inst), onclick: ctx.run(() => applyEvent(e, false)) }, t('ev.apply')),
      h('button', { class: 'btn small', onclick: () => openWizard(e) }, t('ev.edit')),
      h('button', { class: 'btn small', onclick: () => openWizard({ ...e, id: undefined, name: t('ev.copyName', { name: e.name }) }) }, t('ev.duplicate')),
      h('button', { class: 'btn small danger', onclick: ctx.run(ev => deleteEvent(e, ev.currentTarget)) }, t('ev.delete')))))
    : [h('p', { class: 'muted' }, t('ev.none'))];
  box.replaceChildren(
    h('div', { class: 'card' },
      h('div', { class: 'ws-head' }, h('h3', {}, t('ev.title')), h('button', { class: 'btn primary', onclick: () => openWizard(null) }, t('ev.new'))),
      ...rows));
}

async function deleteEvent(e, btn) {
  // two-step confirmation, without a browser dialog
  if (!btn.dataset.confirm) {
    btn.dataset.confirm = '1';
    btn.textContent = t('ev.confirmDelete');
    setTimeout(() => { delete btn.dataset.confirm; btn.textContent = t('ev.delete'); }, 4000);
    return;
  }
  await ctx.api('DELETE', `/api/instances/${ctx.current().id}/events/${e.id}`);
  await loadEvents();
}

async function applyEvent(e, start) {
  const { api, toast, current } = ctx;
  const inst = current();
  if (start && running(inst)) {
    toast(t('ev.stopping'));
    await api('POST', `/api/instances/${inst.id}/stop`);
  }
  toast(start ? t('ev.preparing', { name: e.name }) : t('ev.applying', { name: e.name }));
  const r = await api('POST', `/api/instances/${inst.id}/events/${e.id}/apply`, { start });
  const parts = [r.rebuilt ? t('ev.rebuilt') : null, start ? t('ev.starting') : t('ev.ready')].filter(Boolean).join(', ');
  toast(`${e.name}: ${parts}${r.missing?.length ? ` (${t('ev.missingKeys', { list: r.missing.join(', ') })})` : ''}`);
}

// ---------- wizard ----------

function openWizard(event) {
  st.draft = event ? merge(st.defaults, event) : merge(st.defaults, { name: '', access: { serverName: ctx.current().serverName ?? '' } });
  st.isNew = !event?.id;
  st.step = 0;
  st.components = null;
  renderWizard();
}

function closeWizard() {
  st.draft = null;
  renderList();
}

async function ensureComponents() {
  if (st.components) return;
  st.components = await ctx.api('GET', `/api/instances/${ctx.current().id}/components`);
}

// track layouts (EventName + ID) read from the .gdb files, cached
async function layoutsOf(track) {
  const key = `${track.name}@${track.version}`;
  if (!st.layouts.has(key)) {
    const r = await ctx.api('GET', `/api/instances/${ctx.current().id}/components/track/${encodeURIComponent(track.name)}/${encodeURIComponent(track.version)}`);
    st.layouts.set(key, r.layouts);
  }
  return st.layouts.get(key);
}

// track/car: a component appears only once (the server picks the newest version)
const uniqueByName = list => [...new Map(list.map(c => [c.name, c])).values()];

function field(label, input, hint) {
  const { h } = ctx;
  return h('label', {}, label, input, hint ? h('span', { class: 'hint' }, hint) : null);
}
function select(options, value, onchange) {
  const { h } = ctx;
  const s = h('select', {}, ...Object.entries(options).map(([v, l]) => h('option', { value: v, selected: String(value) === String(v) }, l)));
  s.onchange = () => onchange(s.value);
  return s;
}
function number(value, min, max, onchange) {
  const { h } = ctx;
  const i = h('input', { type: 'number', min, max, value });
  i.oninput = () => onchange(Number(i.value));
  return i;
}
function minutesSelect(value, onchange) {
  return select(Object.fromEntries(SESSION_MINUTES.map(m => [m, t('ev.minutes', { m })])), value, v => onchange(Number(v)));
}
function toggle(label, checked, onchange) {
  const { h } = ctx;
  const i = h('input', { type: 'checkbox', checked });
  i.onchange = () => onchange(i.checked);
  return h('label', { class: 'check' }, i, label);
}

async function stepTracks(body) {
  const { h } = ctx;
  await ensureComponents();
  const d = st.draft;
  const tracks = uniqueByName(st.components.filter(c => c.kind === 'track'));
  if (!tracks.length) {
    body.append(h('p', { class: 'muted' }, t('ev.noTracksInstalled')));
    return;
  }
  if (st.isNew && st.presets.length) {
    body.append(h('div', { class: 'ev-presets' }, h('div', { class: 'sub' }, t('ev.presetsIntro')),
      h('div', { class: 'btn-row' }, ...st.presets.map(p => {
        const b = h('button', { class: `btn small${d.preset === p.id ? ' primary' : ''}`, title: presetDesc(p), type: 'button' }, presetName(p));
        b.onclick = () => { st.draft = merge(merge(st.draft, { sessions: st.defaults.sessions, rules: st.defaults.rules }), p.patch); st.draft.preset = p.id; renderWizard(); };
        return b;
      }))));
  }
  body.append(h('p', { class: 'muted' }, t('ev.tracksIntro')));
  for (const tr of tracks) {
    const sel = d.tracks.find(x => x.name === tr.name);
    const box = h('div', { class: 'ev-pick' });
    const cb = h('input', { type: 'checkbox', checked: Boolean(sel) });
    box.append(h('label', { class: 'check strong' }, cb, tr.name.replace(/_/g, ' '), h('span', { class: 'sub' }, ` v${tr.version}`)));
    const lay = h('div', { class: 'ev-layouts' });
    box.append(lay);
    const showLayouts = async () => {
      lay.replaceChildren(h('span', { class: 'sub' }, t('ev.readingLayouts')));
      const layouts = await layoutsOf(tr);
      const cur = d.tracks.find(x => x.name === tr.name);
      if (!cur.layouts?.length) cur.layouts = [layouts[0]?.EventName].filter(Boolean);
      lay.replaceChildren(...layouts.map(l => {
        const c = h('input', { type: 'checkbox', checked: cur.layouts.includes(l.EventName) });
        c.onchange = () => {
          cur.layouts = c.checked ? [...new Set([...cur.layouts, l.EventName])] : cur.layouts.filter(x => x !== l.EventName);
        };
        return h('label', { class: 'check' }, c, l.EventName);
      }));
    };
    cb.onchange = ctx.run(async () => {
      if (cb.checked) { d.tracks.push({ name: tr.name, layouts: [] }); await showLayouts(); } else { d.tracks = d.tracks.filter(x => x.name !== tr.name); lay.replaceChildren(); }
    });
    if (sel) showLayouts().catch(e => ctx.toast(e.message, true));
    body.append(box);
  }
}

async function stepCars(body) {
  const { h } = ctx;
  await ensureComponents();
  const d = st.draft;
  const cars = uniqueByName(st.components.filter(c => c.kind === 'vehicle'));
  if (!cars.length) {
    body.append(h('p', { class: 'muted' }, t('ev.noCarsInstalled')));
    return;
  }
  body.append(h('p', { class: 'muted' }, t('ev.carsIntro')));
  const grid = h('div', { class: 'ev-cars' });
  for (const c of cars) {
    const cb = h('input', { type: 'checkbox', checked: d.cars.some(x => x.name === c.name) });
    cb.onchange = () => { d.cars = cb.checked ? [...d.cars, { name: c.name }] : d.cars.filter(x => x.name !== c.name); };
    grid.append(h('label', { class: 'check' }, cb, c.name.replace(/_/g, ' '), h('span', { class: 'sub' }, ` v${c.version}`)));
  }
  body.append(grid);
}

function stepSessions(body) {
  const { h } = ctx;
  const s = st.draft.sessions;
  const rerender = () => renderWizard();
  const startMode = s.startTime < 0 ? String(s.startTime) : 'fixed';
  const timeInput = h('input', { type: 'time', value: hhmm(s.startTime >= 0 ? s.startTime : 840) });
  timeInput.onchange = () => { const [hh, mm] = timeInput.value.split(':').map(Number); s.startTime = hh * 60 + mm; };
  body.append(h('div', { class: 'form-grid' },
    h('div', { class: 'ev-session' }, toggle(t('ev.practice'), s.practice.enabled, v => { s.practice.enabled = v; rerender(); }),
      s.practice.enabled ? field(t('ev.duration'), minutesSelect(s.practice.minutes, v => { s.practice.minutes = v; })) : null),
    h('div', { class: 'ev-session' }, toggle(t('ev.qualifying'), s.qualifying.enabled, v => { s.qualifying.enabled = v; rerender(); }),
      s.qualifying.enabled ? field(t('ev.duration'), minutesSelect(s.qualifying.minutes, v => { s.qualifying.minutes = v; })) : null,
      s.qualifying.enabled ? field(t('ev.maxLaps'), number(s.qualifying.laps, 0, 255, v => { s.qualifying.laps = v; }), t('ev.maxLapsHint')) : null),
    h('div', { class: 'ev-session' }, toggle(t('ev.warmup'), s.warmup.enabled, v => { s.warmup.enabled = v; rerender(); }),
      s.warmup.enabled ? field(t('ev.duration'), minutesSelect(s.warmup.minutes, v => { s.warmup.minutes = v; })) : null),
    h('div', { class: 'ev-session' }, h('div', { class: 'strong' }, t('ev.race')),
      field(t('ev.raceFinish'), select(FINISH(), s.race.finish, v => { s.race.finish = v; rerender(); })),
      s.race.finish !== 'time' ? field(t('ev.laps'), number(s.race.laps, 1, 999, v => { s.race.laps = v; })) : null,
      s.race.finish !== 'laps' ? field(t('ev.raceMinutes'), number(s.race.minutes, 1, 1440, v => { s.race.minutes = v; })) : null,
      field(t('ev.raceCount'), select({ 1: '1', 2: '2', 3: '3', 4: '4' }, s.race.count, v => { s.race.count = Number(v); }))),
    h('div', { class: 'ev-session' }, h('div', { class: 'strong' }, t('ev.timeOfDay')),
      field(t('ev.raceStart'), select({ '-1': t('ev.start.default'), '-2': t('ev.start.random'), fixed: t('ev.start.fixed') }, startMode,
        v => { s.startTime = v === 'fixed' ? 840 : Number(v); rerender(); })),
      s.startTime >= 0 ? field(t('ev.clock'), timeInput) : null,
      field(t('ev.timeScale'), select(TIMESCALE(), s.timeScale, v => { s.timeScale = Number(v); }), t('ev.timeScaleHint')))));
}

function stepRules(body) {
  const { h } = ctx;
  const r = st.draft.rules, c = st.draft.conditions;
  const dmg = h('input', { type: 'range', min: 0, max: 100, step: 5, value: r.damage });
  const dmgLabel = h('span', { class: 'sub' }, `${r.damage}%`);
  dmg.oninput = () => { r.damage = Number(dmg.value); dmgLabel.textContent = `${r.damage}%`; };
  body.append(h('div', { class: 'form-grid' },
    field(t('ev.weather'), select(WEATHER(), c.weather, v => { c.weather = v; })),
    field(t('ev.formationLabel'), select(FORMATION(), r.formation, v => { r.formation = Number(v); })),
    h('label', {}, t('ev.damage'), dmg, dmgLabel),
    field(t('ev.flagsLabel'), select(FLAGS(), r.flagRules, v => { r.flagRules = Number(v); })),
    field(t('ev.limitsLabel'), select(LIMITS(), r.trackLimits, v => { r.trackLimits = Number(v); })),
    field(t('ev.tireWear'), select(MULT(), r.tireWear, v => { r.tireWear = Number(v); })),
    field(t('ev.fuel'), select(MULT(), r.fuel, v => { r.fuel = Number(v); })),
    field(t('ev.failuresLabel'), select(FAILURES(), r.failures, v => { r.failures = Number(v); }))));
}

function stepAccess(body) {
  const { h } = ctx;
  const d = st.draft, a = d.access;
  const text = (value, onchange, attrs = {}) => { const i = h('input', { value, ...attrs }); i.oninput = () => onchange(i.value); return i; };
  body.append(h('div', { class: 'form-grid' },
    field(t('ev.name'), text(d.name, v => { d.name = v; }, { maxlength: 60, placeholder: t('ev.namePlaceholder') }), t('ev.nameHint')),
    field(t('ev.serverName'), text(a.serverName, v => { a.serverName = v; }, { maxlength: 60, placeholder: ctx.current().serverName }), t('ev.serverNameHint')),
    field(t('ev.joinPassword'), text(a.joinPassword, v => { a.joinPassword = v; }, { maxlength: 40, placeholder: t('ev.none_') })),
    field(t('ev.maxPlayers'), number(a.maxPlayers, 1, 104, v => { a.maxPlayers = v; }))));
  body.append(h('div', { class: 'ev-summary' },
    h('div', { class: 'strong' }, t('ev.summary')),
    h('div', {}, `${t('ev.sumTracks')}: ${trackLabel(d)}`),
    h('div', {}, `${t('ev.sumCars')}: ${carLabel(d)}`),
    h('div', {}, `${t('ev.sumSessions')}: ${describeEvent(d)}`),
    h('div', {}, t('ev.sumConditions', { weather: WEATHER()[d.conditions.weather], damage: d.rules.damage, flags: FLAGS()[d.rules.flagRules].toLowerCase() }))));
}

function stepError(step) {
  const d = st.draft;
  if (step === 0 && (!d.tracks.length || d.tracks.some(tr => !tr.layouts?.length))) return t('ev.err.tracks');
  if (step === 1 && !d.cars.length) return t('ev.err.cars');
  if (step === 4 && !d.name.trim()) return t('ev.err.name');
  return null;
}

async function save() {
  const { api, current } = ctx;
  const inst = current();
  const body = { ...st.draft };
  delete body.preset;
  const saved = st.draft.id
    ? await api('PUT', `/api/instances/${inst.id}/events/${st.draft.id}`, body)
    : await api('POST', `/api/instances/${inst.id}/events`, body);
  st.draft.id = saved.id;
  return saved;
}

function renderWizard() {
  const { h, $, run, toast, current } = ctx;
  const inst = current();
  const body = h('div', { class: 'ev-body' });
  const stepper = h('div', { class: 'ev-steps' }, ...STEPS.map((s, i) => {
    const b = h('button', { class: `ev-step${i === st.step ? ' active' : ''}${i < st.step ? ' done' : ''}`, type: 'button' }, `${i + 1}. ${t(s)}`);
    b.onclick = () => {
      for (let k = st.step; k < i; k++) { const err = stepError(k); if (err) return toast(err, true); }
      st.step = i; renderWizard();
    };
    return b;
  }));
  const back = h('button', { class: 'btn', type: 'button', disabled: st.step === 0 }, t('ev.back'));
  back.onclick = () => { st.step--; renderWizard(); };
  const actions = h('div', { class: 'form-actions' }, h('button', { class: 'btn', type: 'button', onclick: closeWizard }, t('common.cancel')), back);
  if (st.step < STEPS.length - 1) {
    const next = h('button', { class: 'btn primary', type: 'button' }, t('ev.next'));
    next.onclick = () => { const err = stepError(st.step); if (err) return toast(err, true); st.step++; renderWizard(); };
    actions.append(next);
  } else {
    actions.append(
      h('button', { class: 'btn', type: 'button', onclick: run(async () => {
        const err = stepError(st.step); if (err) return toast(err, true);
        await save(); toast(t('ev.saved')); closeWizard(); await loadEvents();
      }) }, t('common.save')),
      h('button', { class: 'btn primary', type: 'button', onclick: run(async () => {
        const err = stepError(st.step); if (err) return toast(err, true);
        const saved = await save(); closeWizard(); await loadEvents();
        await applyEvent(saved, true);
      }) }, running(inst) ? t('ev.saveRestart') : t('ev.saveStart')));
  }
  $('#events-panel').replaceChildren(h('div', { class: 'card' },
    h('div', { class: 'ws-head' }, h('h3', {}, st.isNew ? t('ev.new') : t('ev.editing', { name: st.draft.name }))), stepper, body, actions));
  const steps = [stepTracks, stepCars, stepSessions, stepRules, stepAccess];
  Promise.resolve(steps[st.step](body)).catch(e => toast(e.message, true));
}
