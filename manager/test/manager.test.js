import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as rf2 from '../src/rf2Files.js';
import * as results from '../src/results.js';
import { Store } from '../src/store.js';

let dir;

// Reproduces the format of the files written by rF2: CRLF, 2/4 indentation, no space after ":", escaped "/".
function rf2Format(doc) {
  const s = v => JSON.stringify(v).replace(/\//g, '\\/');
  const sections = Object.entries(doc).map(([sec, vals]) =>
    `  ${s(sec)}:{\r\n` + Object.entries(vals).map(([k, v]) => `    ${s(k)}:${typeof v === 'number' && v === 1.5 ? '1.5' : s(v)}`).join(',\r\n') + '\r\n  }');
  return `{\r\n${sections.join(',\r\n')}\r\n}`;
}

const MULTIPLAYER = {
  'Multiplayer General Options': {
    'HTTP Server Port': 64297, 'HTTP Server Port#': 'range is 1025 - 65535',
    'Simulation Port': 54297,
  },
  'Multiplayer Server Options': {
    'Default Game Name': 'old', 'Join Password': '', 'Admin Password': '',
    'Max MP Players': 31, 'Allow Any Event': 1, 'Allow Any Event#': 'Chat "/admin <password>"',
    'Unsportsmanlike Sensitivity': 1.5,
  },
};
const PLAYER = {
  'Game Options': { 'Game Description': 'Old Mod', 'Game Version': '1.0' },
  Miscellaneous: { 'WebUI port': 5397 },
};
const MFT = `[Mod]
Name=My Mod
Version=1.0
[Component]
Name=Some_Track
Version=1.22
Type=1
[Component]
Name=Some_Car
Version=1.14
Type=2
`;
const RESULT = `<?xml version="1.0" encoding="utf-8"?>
<rFactorXML version="1.0"><RaceResults>
<ServerName>test</ServerName><TimeString>2023/01/06 11:31:21</TimeString><Mod>My Mod</Mod>
<TrackEvent>Test GP</TrackEvent><TrackLength>3877.2</TrackLength><GameVersion>1.1131</GameVersion>
<Race><Laps>5</Laps><Minutes>0</Minutes>
<Driver><Name>B &amp; C</Name><VehName>Car 2</VehName><Position>2</Position><Laps>5</Laps><BestLapTime>81.5</BestLapTime><FinishTime>420.1</FinishTime><Pitstops>1</Pitstops><FinishStatus>Finished Normally</FinishStatus></Driver>
<Driver><Name>A</Name><VehName>Car 1</VehName><Position>1</Position><Laps>5</Laps><BestLapTime>80.25</BestLapTime><FinishTime>410.0</FinishTime><Pitstops>0</Pitstops><FinishStatus>Finished Normally</FinishStatus></Driver>
</Race></RaceResults></rFactorXML>`;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2mgr-'));
  await fs.mkdir(path.join(dir, 'Bin64'), { recursive: true });
  await fs.writeFile(path.join(dir, rf2.EXE_RELATIVE), '');
  await fs.mkdir(path.join(dir, 'UserData', 'player'), { recursive: true });
  await fs.writeFile(path.join(dir, 'UserData', 'player', 'Multiplayer.JSON'), rf2Format(MULTIPLAYER));
  await fs.writeFile(path.join(dir, 'UserData', 'player', 'player.JSON'), rf2Format(PLAYER));
  await fs.mkdir(path.join(dir, 'Manifests'));
  await fs.writeFile(path.join(dir, 'Manifests', 'my mod_10.mft'), MFT);
  await fs.mkdir(path.join(dir, 'UserData', 'Log', 'Results'), { recursive: true });
  await fs.writeFile(path.join(dir, 'UserData', 'Log', 'Results', '2023_01_06_11_33_30-76R1.xml'), RESULT);
});

after(() => fs.rm(dir, { recursive: true, force: true }));

test('validateInstallDir accepts a valid folder and rejects the rest', async () => {
  await rf2.validateInstallDir(dir);
  await assert.rejects(rf2.validateInstallDir('relative/path'));
  await assert.rejects(rf2.validateInstallDir(os.tmpdir()));
});

test('writeServerSettings updates the right keys and creates a backup', async () => {
  await rf2.writeServerSettings(dir, 'player', {
    serverName: 'Nuovo', joinPassword: 'pw', maxPlayers: 12, simPort: 54307, httpPort: 64307, webuiPort: 5398, mod: 'My Mod', modVersion: '1.3',
  });
  const s = await rf2.readServerSettings(dir, 'player');
  assert.equal(s.serverName, 'Nuovo');
  assert.equal(s.joinPassword, 'pw');
  assert.equal(s.maxPlayers, 12);
  assert.equal(s.simPort, 54307);
  assert.equal(s.webuiPort, 5398);
  assert.equal(s.mod, 'My Mod');
  assert.equal(s.modVersion, '1.3');
  const mpFile = path.join(dir, 'UserData', 'player', 'Multiplayer.JSON');
  const bak = await fs.readFile(`${mpFile}.manager-bak`, 'utf8');
  assert.equal(JSON.parse(bak)['Multiplayer Server Options']['Default Game Name'], 'old');
  // rF2 format preserved: only the lines of the changed values change, the rest is byte-identical
  const now = await fs.readFile(mpFile, 'utf8');
  const a = bak.split('\r\n'), b = now.split('\r\n');
  assert.equal(a.length, b.length, 'same number of lines, CRLF preserved');
  const changed = a.map((l, i) => l !== b[i] ? b[i] : null).filter(Boolean);
  assert.deepEqual(changed, [
    '    "HTTP Server Port":64307,',
    '    "Simulation Port":54307',
    '    "Default Game Name":"Nuovo",',
    '    "Join Password":"pw",',
    '    "Max MP Players":12,',
  ]);
  assert.match(now, /"Chat \\"\\\/admin <password>\\""/, 'escape "\\/" originale intatto');
});

test('patchJsonText: strings with "/", floats and check', () => {
  const text = '{\r\n  "A":{\r\n    "s":"x",\r\n    "f":1.5,\r\n    "b":true\r\n  },\r\n  "B":{\r\n    "s":"y"\r\n  }\r\n}';
  let out = rf2.patchJsonText(text, 'A', 's', 'a/b "c"');
  assert.match(out, /"s":"a\\\/b \\"c\\"",\r\n/);
  out = rf2.patchJsonText(out, 'A', 'f', 2);
  assert.match(out, /"f":2\.0,\r\n/, 'a float stays a float');
  out = rf2.patchJsonText(out, 'B', 's', 'z');
  assert.equal(JSON.parse(out).A.s, 'a/b "c"', 'same key in different sections not confused');
  assert.equal(JSON.parse(out).B.s, 'z');
  assert.equal(JSON.parse(out).A.b, true);
  assert.throws(() => rf2.patchJsonText(text, 'A', 'nope', 1), /non trovata/);
});

test('patchMultiplayerRaw validates section, key and type', async () => {
  await rf2.patchMultiplayerRaw(dir, 'player', { 'Multiplayer Server Options': { 'Allow Any Event': 2 } });
  const doc = await rf2.readMultiplayerRaw(dir, 'player');
  assert.equal(doc['Multiplayer Server Options']['Allow Any Event'], 2);
  await assert.rejects(rf2.patchMultiplayerRaw(dir, 'player', { Nope: {} }));
  await assert.rejects(rf2.patchMultiplayerRaw(dir, 'player', { 'Multiplayer Server Options': { 'Allow Any Event': 'x' } }));
  await assert.rejects(rf2.patchMultiplayerRaw(dir, 'player', { 'Multiplayer Server Options': { 'Allow Any Event#': 'x' } }));
});

test('writeDedicatedTracks replaces only [TRACKS] and creates the file if missing', async () => {
  const ini = path.join(dir, 'UserData', 'player', 'DedicatedMy Mod.ini');
  await fs.writeFile(ini, '//header\r\n[SETTINGS]\r\nMaxClients=30\r\n\r\n// commento\r\n[TRACKS]\r\n// Available track list\r\nOLD_TRACK //callvote\r\n');
  await rf2.writeDedicatedTracks(dir, 'player', 'My Mod', ['SPA_GP', 'SPA_24H']);
  assert.equal(await fs.readFile(ini, 'latin1'),
    '//header\r\n[SETTINGS]\r\nMaxClients=30\r\n\r\n// commento\r\n[TRACKS]\r\n// Available track list\r\nSPA_GP\r\nSPA_24H\r\n');
  await rf2.writeDedicatedTracks(dir, 'player', 'Nuova', ['A_B']);
  assert.equal(await fs.readFile(path.join(dir, 'UserData', 'player', 'DedicatedNuova.ini'), 'latin1'), '[SETTINGS]\r\n\r\n[TRACKS]\r\nA_B\r\n');
  await assert.rejects(rf2.writeDedicatedTracks(dir, 'player', 'X', []));
});

test('listMods reads the manifests', async () => {
  const mods = await rf2.listMods(dir);
  assert.equal(mods.length, 1);
  assert.equal(mods[0].name, 'My Mod');
  assert.deepEqual(mods[0].components.map(c => c.type), ['track', 'vehicle']);
});

test('results: list and detail sorted by position', async () => {
  const list = await results.listResults(dir);
  assert.equal(list[0].track, 'Test GP');
  assert.equal(list[0].session, 'R1');
  const r = await results.readResult(dir, list[0].file);
  assert.equal(r.sessions[0].name, 'Race');
  assert.deepEqual(r.sessions[0].drivers.map(d => d.name), ['A', 'B & C']);
  await assert.rejects(results.readResult(dir, '../secret.xml'));
});

test('Store: duplicate ports across instances rejected', async () => {
  const store = new Store(dir);
  await store.load();
  const a = await store.create({ installDir: dir, name: 'A' });
  await assert.rejects(store.create({ installDir: dir, name: 'B', simPort: a.simPort }), /già usata/);
  const b = await store.create({ installDir: dir, name: 'B' });
  assert.notEqual(a.simPort, b.simPort);
  await assert.rejects(store.update(b.id, { extraArgs: ['rm -rf'] }), /extraArgs/);
});

test('isOutputNoise drops the dedicated server HTTP dumps and keeps the useful lines', async () => {
  const { isOutputNoise } = await import('../src/instance.js');
  for (const l of ['GET //127.0.0.1:5397/rest/watch/sessionInfo HTTP/1.1', '200 null HTTP/1.1', 'Host: 127.0.0.1:5397',
    'Accept-Encoding: gzip, deflate', 'sec-fetch-mode: cors', 'Content-Type: application/json', '   ']) {
    assert.equal(isOutputNoise(l), true, l);
  }
  for (const l of ['ERROR: [Bootstrap] Could not create null object', 'Driver1 has joined as a participant', 'Host migrated to new server']) {
    assert.equal(isOutputNoise(l), false, l);
  }
});
