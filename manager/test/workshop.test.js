import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as ws from '../src/workshop.js';
import { compareVersions, nextModVersion } from '../src/modbuilder.js';

let root, installDir, dataDir;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2ws-'));
  installDir = path.join(root, 'rf2');
  dataDir = path.join(root, 'data');
  await fs.mkdir(path.join(installDir, 'Packages'), { recursive: true });
});
after(() => fs.rm(root, { recursive: true, force: true }));

// Simulates "ModMgr -i": installs the component by writing Installed/<type>/<name>/<ver>/<name>.mft
async function fakeInstall(dir, file) {
  const m = file.match(/^(.+?)_v([\d.]+)\.rfcmp$/);
  const kind = /track|mills/i.test(m[1]) ? ['Locations', 1] : ['Vehicles', 2];
  const d = path.join(dir, 'Installed', kind[0], m[1], m[2]);
  await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(d, `${m[1].toLowerCase()}.mft`), `[Component]\r\nName=${m[1]}\r\nVersion=${m[2]}\r\nType=${kind[1]}\r\n`);
  return { code: 0, output: '', newMods: [] };
}

const steamItem = (id, title, updated, size = 1000) => ({
  publishedfileid: id, result: 1, title, file_size: String(size), time_updated: updated,
  preview_url: `https://img/${id}.jpg`, creator: '76561198328263347', consumer_app_id: 365960, tags: [{ tag: 'Road Course' }],
});

test('parseWorkshopId accepts IDs and links', () => {
  assert.equal(ws.parseWorkshopId('2141682966'), '2141682966');
  assert.equal(ws.parseWorkshopId(' https://steamcommunity.com/sharedfiles/filedetails/?id=922034133&searchtext= '), '922034133');
  assert.equal(ws.parseWorkshopId('https://steamcommunity.com/workshop/filedetails/?l=italian&id=917386941'), '917386941');
  assert.throws(() => ws.parseWorkshopId('portland'), /non valido/);
});

test('parseSteamcmdResult: success and error', () => {
  const ok = '\x1b[0mDownloading item 926662201 ...\x1b[0m\nSuccess. Downloaded item 926662201 to "/root/.steam/SteamApps/workshop/content/365960/926662201" (156836882 bytes) \x1b[0m';
  assert.deepEqual(ws.parseSteamcmdResult(ok, '926662201'), { ok: true, dir: '/root/.steam/SteamApps/workshop/content/365960/926662201' });
  const ko = ws.parseSteamcmdResult('ERROR! Download item 123 failed (Access Denied).', '123');
  assert.equal(ko.ok, false);
  assert.match(ko.error, /Access Denied/);
});

test('versions: numeric comparison and next mod version', () => {
  assert.equal(compareVersions('1.10', '1.9'), 1);
  assert.equal(compareVersions('3.60', '3.61'), -1);
  assert.equal(compareVersions('1.0', '1'), 0);
  assert.equal(compareVersions('1.84_LVF1', '1.6'), 1, 'suffixed update after its base');
  assert.equal(compareVersions('1.84_LVF1', '1.7'), 1);
  assert.equal(compareVersions('1.84', '1.84_LVF1'), -1);
  const mods = [{ name: 'Serata', version: '1.0' }, { name: 'Serata', version: '1.1' }, { name: 'Altra', version: '2.0' }];
  assert.equal(nextModVersion(mods, 'Serata', '1.0'), '1.2', 'version already used: the next one');
  assert.equal(nextModVersion(mods, 'Serata', '3.0'), '3.0', 'versione libera: quella chiesta');
  assert.equal(nextModVersion(mods, 'Nuova'), '1.0');
  assert.equal(nextModVersion([{ name: 'X', version: '1.9' }], 'X'), '1.10');
});

test('official catalogue: Studio 397 tracks and cars', async () => {
  const c = await ws.loadOfficialCatalog();
  assert.ok(c.items.filter(i => i.kind === 'track').length >= 20);
  assert.ok(c.items.filter(i => i.kind === 'vehicle').length >= 60);
  assert.ok(c.items.every(i => /^\d+$/.test(i.id) && i.title && i.components.length));
  assert.equal(new Set(c.items.map(i => i.id)).size, c.items.length, 'ID unici');
});

test('Workshop: installation, state, available update and rebuild', async () => {
  let updated = 1000;
  const fetchImpl = async (url, { body }) => {
    const ids = [...body.entries()].filter(([k]) => k.startsWith('publishedfileids')).map(([, id]) => id);
    const details = ids.map(id => id === '922034133' ? steamItem(id, 'MillsMetro 2011', updated) : { publishedfileid: id, result: 9 });
    return { ok: true, json: async () => ({ response: { publishedfiledetails: details } }) };
  };
  let version = '2.22';
  const download = async (id, { onProgress }) => {
    const dir = path.join(root, 'dl', id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `MillsMetro_2011_v${version}.rfcmp`), `pkg ${version}`);
    await fs.writeFile(path.join(dir, 'Mills.psd'), 'ignorato');
    onProgress(500);
    return dir;
  };
  const w = new ws.Workshop(dataDir, { fetchImpl, download });
  await w.init();

  let list = await w.list(installDir);
  let mills = list.items.find(i => i.id === '922034133');
  assert.equal(mills.installed, false);
  assert.equal(mills.title, 'MillsMetro 2011');

  // installation: fake download + fake ModMgr
  const events = [];
  w.on('job', j => events.push(j.status));
  const done = [];
  await assert.rejects(w.enqueue(installDir, 'nonvalido'), /non valido/);
  await assert.rejects(w.enqueue(installDir, '111111111'), /non trovato/);

  const job = await enqueueWithFakeInstall(w, installDir, '922034133', done);
  await w.queue;
  assert.equal(job.status, 'done', job.error);
  assert.deepEqual(events.slice(0, 3), ['queued', 'downloading', 'downloading']);
  assert.deepEqual(job.components, [{ kind: 'track', name: 'MillsMetro_2011', version: '2.22' }]);
  assert.deepEqual(job.added, job.components); // first installation: new component
  assert.equal(done.length, 1);
  assert.equal(await fs.readFile(path.join(installDir, 'Packages', 'MillsMetro_2011_v2.22.rfcmp'), 'utf8'), 'pkg 2.22');
  assert.ok(!(await fs.readdir(path.join(installDir, 'Packages'))).includes('Mills.psd'), '.psd files do not go to Packages');
  await assert.rejects(fs.access(path.join(root, 'dl', '922034133')), 'download folder removed');

  list = await w.list(installDir);
  mills = list.items.find(i => i.id === '922034133');
  assert.equal(mills.installed, true);
  assert.equal(mills.tracked, true);
  assert.equal(mills.updateAvailable, false);

  // Studio 397 publishes an update
  updated = 2000;
  list = await w.list(installDir, { refresh: true });
  assert.equal(list.items.find(i => i.id === '922034133').updateAvailable, true);
  version = '2.23';
  const job2 = await enqueueWithFakeInstall(w, installDir, '922034133', done);
  await w.queue;
  assert.equal(job2.status, 'done', job2.error);
  assert.deepEqual(job2.components.map(c => c.version), ['2.23']);
  assert.deepEqual(job2.added.map(c => c.version), ['2.23']); // new version: the mod must be rebuilt
  list = await w.list(installDir);
  assert.equal(list.items.find(i => i.id === '922034133').updateAvailable, false);

  // state persistence
  const w2 = new ws.Workshop(dataDir, { fetchImpl, download });
  await w2.init();
  assert.equal((await w2.list(installDir)).items.find(i => i.id === '922034133').tracked, true);
});

// enqueue with a simulated ModMgr: importDownloaded takes the installer as an option
async function enqueueWithFakeInstall(w, dir, id, done) {
  const real = ws.importDownloaded;
  w.importer = (installDir, src, opts) => real(installDir, src, { ...opts, install: fakeInstall });
  return w.enqueue(dir, id, { onDone: j => done.push(j) });
}
