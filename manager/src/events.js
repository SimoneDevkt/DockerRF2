// Events: the "New event" wizard produces an event object that the manager turns into a server mod
// (tracks/cars, through modbuilder) and into keys of the rF2 profile files.
//
// Where the options live (checked on the "#" comments of rF2's files, build 1134):
//   player.JSON      MULTI Race Laps/Time/Finish Criteria, MULTI Num Qual/Race Sessions, Run Practice1,
//                    Run Warmup, MULTI RaceStartingTime, MULTI RaceTimeScale, MULTI Weather, MULTI Damage
//                    Multiplier, MULTI Flag Rules, MULTI Formation Lap, MULTI Tire Wear / Fuel Consumption
//                    Multiplier, MULTI Failure Rate, MULTI AI Driver Strength, MULTI Track Limits Rules,
//                    MULTI Allowed Vehicles
//   Multiplayer.JSON Practice 1 Time, Qualifying Time, Qualifying Laps, Warmup Time, Minimum/Maximum AI
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { E } from './i18n.js';

// Durations accepted by rF2 for practice/qualifying/warmup: "1-10 by 1, 15-90 by 5, 105-165 by 15"
export const SESSION_MINUTES = [
  ...Array.from({ length: 10 }, (_, i) => i + 1),
  ...Array.from({ length: 16 }, (_, i) => 15 + i * 5),
  ...Array.from({ length: 5 }, (_, i) => 105 + i * 15),
];
// the closest accepted value (on a tie, the larger one)
export function snapSessionMinutes(m) {
  const n = Number(m);
  if (!Number.isFinite(n)) return SESSION_MINUTES[0];
  return SESSION_MINUTES.reduce((best, v) => Math.abs(v - n) <= Math.abs(best - n) ? v : best);
}

// No AI on the server: none at start, none can be added, and the "add AI" vote disabled
// (it must EXCEED the percentage to pass: 100 = never).
export const NO_AI_KEYS = { 'Minimum AI': 0, 'Maximum AI': 0, 'Vote Percentage Add AI': 100 };

export const WEATHER = { sun: 0, clouds: 1, rain: 2, default: 3, random: 4 };
export const FINISH = { laps: 1, time: 2, both: 3 };

export const DEFAULT_EVENT = {
  name: 'Nuovo evento',
  tracks: [],   // [{ name, layouts: [EventName] }]
  cars: [],     // [{ name }]
  sessions: {
    practice: { enabled: true, minutes: 20 },
    qualifying: { enabled: true, minutes: 10, laps: 0 }, // laps 0 = unlimited (255)
    warmup: { enabled: false, minutes: 5 },
    race: { count: 1, finish: 'laps', laps: 10, minutes: 30 },
    startTime: -1, // -1 = track default, -2 = random daytime, 0-1439 = minutes since midnight
    timeScale: 1,  // 0-60: speed of the time of day
  },
  conditions: { weather: 'default' },
  rules: {
    damage: 50, flagRules: 2, formation: 3, tireWear: 1, fuel: 1, failures: 1,
    trackLimits: 1,
  },
  access: { serverName: '', joinPassword: '', maxPlayers: 20 },
};

export const PRESETS = [
  {
    id: 'friends', name: 'Race with friends', desc: '15 min practice, 10 min qualifying, 12-lap race. Half realistic damage, flags on.',
    patch: { sessions: { practice: { enabled: true, minutes: 15 }, qualifying: { enabled: true, minutes: 10, laps: 0 }, warmup: { enabled: false }, race: { count: 1, finish: 'laps', laps: 12 } }, rules: { damage: 50, flagRules: 2 } },
  },
  {
    id: 'practice', name: 'Free practice', desc: 'Long practice (2 hours), no qualifying, short closing race. No damage or penalties.',
    patch: { sessions: { practice: { enabled: true, minutes: 120 }, qualifying: { enabled: false }, warmup: { enabled: false }, race: { count: 1, finish: 'laps', laps: 3 } }, rules: { damage: 0, flagRules: 0, failures: 0 } },
  },
  {
    id: 'endurance', name: 'Endurance', desc: '2-hour timed race with rolling start, real fuel use and tyre wear, full damage, accelerated time of day.',
    patch: { sessions: { practice: { enabled: true, minutes: 30 }, qualifying: { enabled: true, minutes: 15, laps: 0 }, warmup: { enabled: true, minutes: 10 }, race: { count: 1, finish: 'time', minutes: 120 }, timeScale: 4 }, rules: { damage: 100, flagRules: 2, formation: 4, tireWear: 1, fuel: 1, failures: 1 } },
  },
];

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
export function deepMerge(base, patch) {
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(patch ?? {})) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : structuredClone(v);
  return out;
}

const clampInt = (v, lo, hi, def) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};
const clampNum = (v, lo, hi, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};
const str = (v, max) => typeof v === 'string' ? v.slice(0, max) : '';

// Normalises and validates the UI input: out-of-range values are clamped, errors only for what
// cannot be fixed (no tracks/cars).
export function normalizeEvent(input) {
  const e = deepMerge(DEFAULT_EVENT, input);
  const out = {
    id: typeof input.id === 'string' ? input.id : undefined,
    name: str(e.name, 60).trim() || 'Evento',
    tracks: (Array.isArray(e.tracks) ? e.tracks : []).filter(t => typeof t?.name === 'string').map(t => ({
      name: t.name,
      ...(Array.isArray(t.layouts) && t.layouts.length && { layouts: t.layouts.filter(l => typeof l === 'string') }),
    })),
    cars: (Array.isArray(e.cars) ? e.cars : []).filter(c => typeof c?.name === 'string').map(c => ({ name: c.name })),
    sessions: {
      practice: { enabled: Boolean(e.sessions.practice.enabled), minutes: snapSessionMinutes(e.sessions.practice.minutes) },
      qualifying: {
        enabled: Boolean(e.sessions.qualifying.enabled),
        minutes: snapSessionMinutes(e.sessions.qualifying.minutes),
        laps: clampInt(e.sessions.qualifying.laps, 0, 255, 0),
      },
      warmup: { enabled: Boolean(e.sessions.warmup.enabled), minutes: snapSessionMinutes(e.sessions.warmup.minutes) },
      race: {
        count: clampInt(e.sessions.race.count, 1, 4, 1),
        finish: Object.hasOwn(FINISH, e.sessions.race.finish) ? e.sessions.race.finish : 'laps',
        laps: clampInt(e.sessions.race.laps, 1, 999, 10),
        minutes: clampInt(e.sessions.race.minutes, 1, 1440, 30),
      },
      startTime: clampInt(e.sessions.startTime, -2, 1439, -1),
      timeScale: clampInt(e.sessions.timeScale, 0, 60, 1),
    },
    conditions: { weather: Object.hasOwn(WEATHER, e.conditions.weather) ? e.conditions.weather : 'default' },
    rules: {
      damage: clampInt(e.rules.damage, 0, 100, 50),
      flagRules: clampInt(e.rules.flagRules, 0, 3, 2),
      formation: clampInt(e.rules.formation, 0, 4, 3),
      tireWear: clampNum(e.rules.tireWear, 0, 10, 1),
      fuel: clampNum(e.rules.fuel, 0, 10, 1),
      failures: clampInt(e.rules.failures, 0, 2, 1),
      trackLimits: clampInt(e.rules.trackLimits, 0, 3, 1),
    },
    access: {
      serverName: str(e.access.serverName, 60),
      joinPassword: str(e.access.joinPassword, 40),
      maxPlayers: clampInt(e.access.maxPlayers, 1, 104, 20),
    },
  };
  return out;
}

export function validateForApply(event) {
  const it = [], en = [];
  if (!event.tracks.length) { it.push('Scegli almeno una pista'); en.push('Choose at least one track'); }
  if (!event.cars.length) { it.push('Scegli almeno un\'auto'); en.push('Choose at least one car'); }
  if (it.length) throw E(it.join('; '), en.join('; '), { status: 400 });
}

// Vehicle filter: class tokens (Classes of the .veh files) sorted, in the format "|F3-020|MSV|Tatuus"
export function allowedVehicles(classes) {
  const tokens = new Set();
  for (const c of classes) for (const t of String(c).split(/[\s,]+/)) if (t) tokens.add(t);
  return tokens.size ? '|' + [...tokens].sort((a, b) => a.localeCompare(b, 'en')).join('|') : '';
}

// Profile file keys for the event: { player: {key: value}, mp: {key: value} }
export function eventToProfile(event, { classes = [] } = {}) {
  const s = event.sessions, r = event.rules;
  return {
    player: {
      'Run Practice1': s.practice.enabled,
      'Run Warmup': s.warmup.enabled,
      'MULTI Num Qual Sessions': s.qualifying.enabled ? 1 : 0,
      'MULTI Num Race Sessions': s.race.count,
      'MULTI Race Finish Criteria': FINISH[s.race.finish],
      'MULTI Race Laps': s.race.laps,
      'MULTI Race Time': s.race.minutes,
      'MULTI RaceStartingTime': s.startTime,
      'MULTI RaceTimeScale': s.timeScale,
      'MULTI Weather': WEATHER[event.conditions.weather],
      'MULTI Damage Multiplier': r.damage,
      'MULTI Flag Rules': r.flagRules,
      'MULTI Formation Lap': r.formation,
      'MULTI Tire Wear Multiplier': r.tireWear,
      'MULTI Fuel Consumption Multiplier': r.fuel,
      'MULTI Failure Rate': r.failures,
      'MULTI Track Limits Rules': r.trackLimits,
      'MULTI Allowed Vehicles': allowedVehicles(classes),
    },
    mp: {
      'Practice 1 Time': s.practice.minutes,
      'Qualifying Time': s.qualifying.minutes,
      'Qualifying Laps': s.qualifying.laps || 255,
      'Warmup Time': s.warmup.minutes,
      ...NO_AI_KEYS,
    },
  };
}

// Server mod name for the event: only characters accepted by buildServerMod
export function modNameFor(event) {
  const n = event.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9 _-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 41);
  return /^[A-Za-z0-9]/.test(n) ? n : `Evento ${n}`.trim().slice(0, 41);
}

// Same content (tracks, layouts, cars) as the mod already built? Then there is no need to rebuild it.
export function sameContent(event, serverMod) {
  if (!serverMod) return false;
  const key = (tracks, cars) => JSON.stringify({
    t: [...tracks].map(t => ({ n: t.name, l: [...(t.layouts ?? [])].sort() })).sort((a, b) => a.n.localeCompare(b.n)),
    c: [...cars].map(c => c.name).sort(),
  });
  return serverMod.name === modNameFor(event) && key(event.tracks, event.cars) === key(serverMod.tracks ?? [], serverMod.cars ?? []);
}

// ---------------------------------------------------------------------------------------------
// Event store: <dataDir>/events.json  [{ id, instanceId, ...event, updatedAt }]

export class EventStore {
  constructor(dataDir) { this.file = path.join(dataDir, 'events.json'); this.items = []; }
  async load() {
    try { this.items = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(`${this.file}.tmp`, JSON.stringify(this.items, null, 2));
    await fs.rename(`${this.file}.tmp`, this.file);
  }
  list(instanceId) { return this.items.filter(e => e.instanceId === instanceId); }
  get(instanceId, id) { return this.items.find(e => e.instanceId === instanceId && e.id === id) ?? null; }
  async upsert(instanceId, input) {
    const ev = { ...normalizeEvent(input), instanceId, updatedAt: Date.now() };
    const idx = this.items.findIndex(e => e.instanceId === instanceId && e.id === input.id);
    if (idx >= 0) this.items[idx] = { ...ev, id: input.id };
    else this.items.push({ ...ev, id: crypto.randomUUID() });
    await this.save();
    return idx >= 0 ? this.items[idx] : this.items.at(-1);
  }
  async remove(instanceId, id) {
    this.items = this.items.filter(e => !(e.instanceId === instanceId && e.id === id));
    await this.save();
  }
}
