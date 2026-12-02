// Mod builder tests: the recomputed signatures must match those written by MAS2 in real
// manifests (fixtures copied from a test installation, build 1134).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mb from '../src/modbuilder.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const read = f => fs.readFile(path.join(FIX, f), 'latin1');
const MOD_MANIFESTS = ['my new mod_10.mft', 'my new modveri_10.mft', 'my new modverifn_10.mft'];
const value = (sec, k) => sec.entries.find(([key]) => key === k)?.[1];

test('component signatures identical to MAS2', async () => {
  for (const f of MOD_MANIFESTS) {
    for (const c of mb.parseManifest(await read(f)).filter(s => s.type === 'Component')) {
      assert.equal(mb.componentSignature(value(c, 'Name'), value(c, 'Version'), mb.masFilesOf(c)),
        value(c, 'Signature'), `${f}: ${value(c, 'Name')}`);
    }
  }
});

test('mod signatures identical to MAS2', async () => {
  for (const f of MOD_MANIFESTS) {
    const [mod, ...comps] = mb.parseManifest(await read(f));
    const rfmHash = value(mod, 'RFM').split(/\s+/).pop();
    const components = comps.map(c => ({ name: value(c, 'Name'), version: value(c, 'Version'), masFiles: mb.masFilesOf(c) }));
    assert.equal(mb.modSignature(value(mod, 'Name'), value(mod, 'Version'), rfmHash, components), value(mod, 'Signature'), f);
  }
});

test('hash of the .mas read from the header = RFM line of the manifest', async () => {
  const head = await fs.readFile(path.join(FIX, 'my_new_mod_10.mas.head'));
  const [mod] = mb.parseManifest(await read('my new mod_10.mft'));
  assert.equal(mb.masHashFromHeader(head), value(mod, 'RFM').split(/\s+/).pop());
  assert.throws(() => mb.masHashFromHeader(Buffer.alloc(120)), /Non è un file MAS/);
});

test('mod manifest: rebuilds the MAS2 one byte for byte', async () => {
  // "my new modverifn" uses the "standard" Flags (installed without 0x2000): same expected text
  const original = await read('my new modverifn_10.mft');
  const [mod] = mb.parseManifest(original);
  const components = [
    mb.componentForMod(mb.parseManifest(await read('installed_indianapolis_2020.mft'))[0]),
    mb.componentForMod(mb.parseManifest(await read('installed_tatuus.mft'))[0]),
  ];
  const date = value(mod, 'Date');
  // Date is a FILETIME: converted back to reproduce the same value
  const ms = Number(BigInt(date) / 10000n - 11644473600000n);
  assert.equal(mb.fileTime(new Date(ms)), date.slice(0, -4) + '0000');
  const rfm = value(mod, 'RFM'); // "<name with spaces>.mas <hash>"
  const rfmFile = rfm.slice(0, rfm.lastIndexOf(' ')), rfmHash = rfm.slice(rfm.lastIndexOf(' ') + 1);
  const out = mb.buildModManifest({
    name: value(mod, 'Name'), version: value(mod, 'Version'), rfmFile, rfmHash, components,
    date: new Date(ms),
    meta: { id: value(mod, 'ID'), url: value(mod, 'URL'), author: value(mod, 'Author'), desc: value(mod, 'Desc') },
  });
  const norm = s => s.replace(/^Date=.*$/m, 'Date=X');
  assert.equal(norm(out), norm(original));
});

test('componentForMod: drops RefCount, fixes Flags and rejects an unmatched signature', async () => {
  const sec = mb.parseManifest(await read('installed_indianapolis_2020.mft'))[0];
  const c = mb.componentForMod(sec);
  assert.ok(!c.entries.some(([k]) => k === 'RefCount'));
  assert.equal(c.entries.find(([k]) => k === 'Flags')[1], '3149824');
  const bad = { ...sec, entries: sec.entries.map(([k, v]) => k === 'Signature' ? [k, '0'.repeat(64)] : [k, v]) };
  assert.throws(() => mb.componentForMod(bad), e => {
    assert.match(e.message, /firma del componente .* non coerente/);
    assert.match(e.en, /signature of component .* does not match/);
    assert.equal(e.signatureDetails.declared, '0'.repeat(64));
    assert.equal(e.signatureDetails.computed, value(sec, 'Signature'));
    return true;
  });
});

test('ASR Workshop signature: 2K_Cars.mas before 2K_CMAPS.mas (case-insensitive, unlike byte order)', async () => {
  const [section] = mb.parseManifest(await read('installed_asr_f2004_workshop.mft'));
  const component = mb.componentForMod(section);
  assert.equal(value(component, 'Signature'), value(section, 'Signature'));
});

test('LVF1INDY reference: update signature and components hashed by name', async () => {
  const [mod, ...sections] = mb.parseManifest(await read('lvf1indy-signatures.mft'));
  const components = sections.map(mb.componentForMod);
  const [rfmFile, rfmHash] = value(mod, 'RFM').split(' ');
  const name = value(mod, 'Name'), version = value(mod, 'Version');
  assert.equal(mb.modSignature(name, version, rfmHash, components), value(mod, 'Signature'));
  const [rebuiltMod, rebuiltCar] = mb.parseManifest(mb.buildModManifest({ name, version, rfmFile, rfmHash, components }));
  assert.equal(value(rebuiltMod, 'Signature'), value(mod, 'Signature'));
  assert.equal(value(rebuiltCar, 'BaseSignature'), value(sections[1], 'BaseSignature'));
});

test('explicit LVF1 selection requires the base with the referenced signature', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2mgr-signatures-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const [, track, update] = mb.parseManifest(await read('lvf1indy-signatures.mft'));
  const [workshop] = mb.parseManifest(await read('installed_asr_f2004_workshop.mft'));
  for (const [section, folder] of [[track, 'Locations'], [workshop, 'Vehicles'], [update, 'Vehicles']]) {
    const componentDir = path.join(dir, 'Installed', folder, value(section, 'Name'), value(section, 'Version'));
    await fs.mkdir(componentDir, { recursive: true });
    await fs.writeFile(path.join(componentDir, 'component.mft'), mb.serializeManifest([section]), 'latin1');
  }
  await assert.rejects(mb.buildServerMod(dir, {
    name: 'Test',
    tracks: [{ name: value(track, 'Name') }],
    cars: [{ name: value(update, 'Name'), version: value(update, 'Version') }],
  }), /manca il componente base richiesto da ASR_OWC_2004_F2004 v1\.84_LVF1/);
});

test('componentForMod: downloadable components get flag 0x10, as MAS2 writes them', async () => {
  const [, track, update] = mb.parseManifest(await read('lvf1indy-signatures.mft'));
  const installed = s => ({ ...s, entries: s.entries.map(([k, v]) => k === 'Flags' ? [k, String(Number(v) & ~0x10)] : [k, v]) });
  for (const section of [track, update]) {
    const c = mb.componentForMod(installed(section), { downloadable: true });
    assert.equal(value(c, 'Flags'), value(section, 'Flags'));
  }
});

test('buildRfm replaces name, version, tracks and cars', async () => {
  const tpl = await fs.readFile(path.join(TEMPLATES, 'default.rfm'), 'latin1');
  const out = mb.buildRfm(tpl, {
    name: 'Serata GT3', version: '1.2', layouts: ['Spa GP', 'Spa Endurance'], teams: ['Car #1', 'Car #2', 'Car #3'], carCount: 1,
  });
  assert.match(out, /^Mod Name = Serata GT3\r$/m);
  assert.doesNotMatch(out, /Mod Version = 1\.0/);
  assert.match(out, /TrackList\r\n\{\r\n  Layout = Spa GP\r\n  Layout = Spa Endurance\r\n\}/);
  assert.match(out, /VehicleList\r\n\{\r\n  Team = Car #1\r\n  Team = Car #2\r\n  Team = Car #3\r\n\}/);
  assert.match(out, /^Layouts = 2\r$/m);
  assert.match(out, /^Skins = 3\r$/m);
  assert.doesNotMatch(out, /Tatuus|Indianapolis/);
  assert.ok(!/[^\r]\n/.test(out), 'CRLF only');
});

test('file names: version without dots', () => {
  assert.equal(mb.modFileBase('My New Mod', '1.0'), 'My New Mod_10');
  assert.equal(mb.versionSuffix('1.22'), '122');
});

test('parseGmotorFields reads .gdb and .veh files', () => {
  assert.deepEqual(mb.parseGmotorFields('  TrackName = Indianapolis -- Oval\r\n  EventName = Indianapolis -- Oval // c\r\n', ['EventName']),
    { EventName: 'Indianapolis -- Oval' });
  assert.deepEqual(mb.parseGmotorFields('Description="Tatuus MSV F3-020 #01"\r\nClasses="Tatuus MSV F3-020"\r\n', ['Description', 'Classes']),
    { Description: 'Tatuus MSV F3-020 #01', Classes: 'Tatuus MSV F3-020' });
});

test('component signature: C6RGT2_sounds.mas before C6_PC.mas (stock CorvetteC6_PC, build 1134)', async () => {
  const { componentSignature } = await import('../src/modbuilder.js');
  const mas = [
    { file: 'C6RGT2_sounds.mas', hash: 'e0f254657a5b66e915f4aca1b07f195ff22088295421e2867bccf4b3a7e1cb38' },
    { file: 'C6_PC.mas', hash: '60c80a19e16c7c82d0f3a63bb53faf496beada6ef92935826bb7bc3d4ff41062' },
    { file: 'C6_PC_car.mas', hash: 'bf931683e8f5853ef91d1c43e8915b8db1cab6094aa15fd84128740c164acceb' },
    { file: 'C6_PC_teams.mas', hash: '9235f4d958b943a790e26cb41e8d05b44af5ec285335088adb45e6060ae3ddee' },
  ];
  const declared = '0df52d24b207a169deae4904ac12a169fe7a4e7416436d2f79e6f1158229107b';
  assert.equal(componentSignature('CorvetteC6_PC', '1.0', [...mas].reverse()), declared);
  const section = { type: 'Component', entries: [
    ['Name', 'CorvetteC6_PC'], ['Version', '1.0'], ['Signature', declared],
    ...mas.map(({ file, hash }) => ['MASFile', `${file} ${hash}`]),
  ] };
  assert.equal(value(mb.componentForMod(section), 'Signature'), declared);
});

test('signed name order folds letters to upper case: "_" after letters', () => {
  const names = ['C6_PC.mas', '2K_CMAPS.mas', 'C6RGT2_sounds.mas', '2K_Cars.mas'];
  assert.deepEqual([...names].sort(mb.bySignedName), ['2K_Cars.mas', '2K_CMAPS.mas', 'C6RGT2_sounds.mas', 'C6_PC.mas']);
});
