import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as ev from '../src/events.js';
import * as rf2 from '../src/rf2Files.js';

test('snapSessionMinutes follows the steps accepted by rF2', () => {
  assert.deepEqual([0, 1, 7, 10, 11, 13, 17, 88, 92, 100, 110, 200].map(ev.snapSessionMinutes),
    [1, 1, 7, 10, 10, 15, 15, 90, 90, 105, 105, 165]);
});

test('normalizeEvent: defaults, limits and invalid values', () => {
  const e = ev.normalizeEvent({
    name: '  ', tracks: [{ name: 'Spa', layouts: ['GP', 3] }, { bad: 1 }], cars: [{ name: 'GT3' }, 'x'],
    sessions: { practice: { minutes: 47 }, race: { count: 9, finish: 'boh', laps: -3 }, startTime: 5000, timeScale: 99 },
    conditions: { weather: 'neve' },
    rules: { damage: 150, tireWear: 'x', ai: 5 },
    access: { maxPlayers: 500 },
  });
  assert.equal(e.name, 'Evento');
  assert.deepEqual(e.tracks, [{ name: 'Spa', layouts: ['GP'] }]);
  assert.deepEqual(e.cars, [{ name: 'GT3' }]);
  assert.equal(e.sessions.practice.minutes, 45);
  assert.equal(e.sessions.practice.enabled, true, 'default mantenuto');
  assert.deepEqual(e.sessions.race, { count: 4, finish: 'laps', laps: 1, minutes: 30 });
  assert.equal(e.sessions.startTime, 1439);
  assert.equal(e.sessions.timeScale, 60);
  assert.equal(e.conditions.weather, 'default');
  assert.equal(e.rules.damage, 100);
  assert.ok(!('ai' in e.rules), 'no AI in the model');
  assert.equal(e.rules.tireWear, 1);
  assert.equal(e.access.maxPlayers, 104);
  assert.throws(() => ev.validateForApply(e) || ev.validateForApply({ ...e, tracks: [] }), /pista/);
});

test('presets applied on top of the defaults', () => {
  const endurance = ev.PRESETS.find(p => p.id === 'endurance');
  const e = ev.normalizeEvent(ev.deepMerge({ name: 'Endu' }, endurance.patch));
  assert.equal(e.sessions.race.finish, 'time');
  assert.equal(e.sessions.race.minutes, 120);
  assert.equal(e.sessions.warmup.enabled, true);
  assert.equal(e.rules.damage, 100);
  assert.equal(e.sessions.qualifying.minutes, 15);
  const practice = ev.normalizeEvent(ev.deepMerge({}, ev.PRESETS.find(p => p.id === 'practice').patch));
  assert.equal(practice.sessions.qualifying.enabled, false);
  assert.equal(practice.sessions.practice.minutes, 120);
});

test('eventToProfile: keys and values for player.JSON and Multiplayer.JSON', () => {
  const e = ev.normalizeEvent({
    sessions: { practice: { enabled: false, minutes: 20 }, qualifying: { enabled: true, minutes: 13, laps: 0 }, race: { finish: 'both', laps: 8, minutes: 25 }, startTime: 840 },
    conditions: { weather: 'rain' },
    rules: { ai: 6 }, // ignored: no AI on the server
  });
  const k = ev.eventToProfile(e, { classes: ['Tatuus MSV F3-020', 'GT3 Ferrari'] });
  assert.equal(k.player['Run Practice1'], false);
  assert.equal(k.player['MULTI Num Qual Sessions'], 1);
  assert.equal(k.player['MULTI Race Finish Criteria'], 3);
  assert.equal(k.player['MULTI Race Laps'], 8);
  assert.equal(k.player['MULTI RaceStartingTime'], 840);
  assert.equal(k.player['MULTI Weather'], 2);
  assert.equal(k.player['MULTI Allowed Vehicles'], '|F3-020|Ferrari|GT3|MSV|Tatuus');
  assert.equal(k.mp['Qualifying Time'], 15, 'rounded to rF2 steps');
  assert.equal(k.mp['Qualifying Laps'], 255, '0 = illimitati');
  assert.equal(k.mp['Minimum AI'], 0);
  assert.equal(k.mp['Maximum AI'], 0);
  assert.equal(k.mp['Vote Percentage Add AI'], 100, 'voto "aggiungi AI" disattivato');
  assert.ok(!('MULTI AI Driver Strength' in k.player));
});

test('allowedVehicles reproduces the rF2 format', () => {
  assert.equal(ev.allowedVehicles(['Tatuus MSV F3-020']), '|F3-020|MSV|Tatuus');
  assert.equal(ev.allowedVehicles([]), '');
});

test('modNameFor and sameContent', () => {
  assert.equal(ev.modNameFor({ name: 'Serata è già Più!' }), 'Serata e gia Piu');
  assert.equal(ev.modNameFor({ name: '!!!' }), 'Evento');
  const e = ev.normalizeEvent({ name: 'Giovedì', tracks: [{ name: 'Spa', layouts: ['B', 'A'] }], cars: [{ name: 'X' }, { name: 'Y' }] });
  const sm = { name: 'Giovedi', tracks: [{ name: 'Spa', layouts: ['A', 'B'] }], cars: [{ name: 'Y' }, { name: 'X' }] };
  assert.equal(ev.sameContent(e, sm), true, 'order does not matter');
  assert.equal(ev.sameContent(e, { ...sm, cars: [{ name: 'X' }] }), false);
  assert.equal(ev.sameContent(e, null), false);
});

test('EventStore: create, update, list per instance, delete and persist', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2ev-'));
  try {
    const s = new ev.EventStore(dir);
    await s.load();
    const a = await s.upsert('i1', { name: 'A' });
    await s.upsert('i2', { name: 'B' });
    const a2 = await s.upsert('i1', { id: a.id, name: 'A bis' });
    assert.equal(a2.id, a.id);
    assert.deepEqual(s.list('i1').map(e => e.name), ['A bis']);
    const s2 = new ev.EventStore(dir);
    await s2.load();
    assert.equal(s2.get('i1', a.id).name, 'A bis');
    await s2.remove('i1', a.id);
    assert.equal(s2.list('i1').length, 0);
    assert.equal(s2.list('i2').length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('patchProfileKeys: finds the section from the key, keeps the format, reports missing keys', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2pk-'));
  try {
    const p = path.join(dir, 'UserData', 'player');
    await fs.mkdir(p, { recursive: true });
    await fs.writeFile(path.join(p, 'player.JSON'),
      '{\r\n  "Game Options":{\r\n    "MULTI Race Laps":5,\r\n    "MULTI Allowed Vehicles":"|A"\r\n  },\r\n  "Race Conditions":{\r\n    "Run Warmup":false,\r\n    "MULTI RaceTimeScale":5\r\n  }\r\n}');
    await fs.writeFile(path.join(p, 'Multiplayer.JSON'),
      '{\r\n  "Multiplayer Server Options":{\r\n    "Practice 1 Time":20,\r\n    "Minimum AI":0\r\n  }\r\n}');
    const { missing } = await rf2.patchProfileKeys(dir, 'player', {
      player: { 'MULTI Race Laps': 12, 'MULTI Allowed Vehicles': '|F3-020|MSV', 'Run Warmup': true, 'Non Esiste': 1 },
      mp: { 'Practice 1 Time': 45 },
    });
    assert.deepEqual(missing, ['Non Esiste']);
    const t = await fs.readFile(path.join(p, 'player.JSON'), 'utf8');
    assert.match(t, /"MULTI Race Laps":12,\r\n/);
    assert.match(t, /"MULTI Allowed Vehicles":"\|F3-020\|MSV"\r\n/);
    assert.match(t, /"Run Warmup":true,\r\n/);
    assert.match(await fs.readFile(path.join(p, 'Multiplayer.JSON'), 'utf8'), /"Practice 1 Time":45,\r\n/);
    await assert.rejects(rf2.patchProfileKeys(dir, 'player', { player: { 'MULTI Race Laps': 'dodici' } }), /Tipo inatteso/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
