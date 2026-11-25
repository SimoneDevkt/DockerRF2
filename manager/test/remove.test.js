import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeComponent, removeMod, modsUsing } from '../src/remove.js';
import { listComponents } from '../src/modbuilder.js';
import { listMods } from '../src/rf2Files.js';

let dir;
const w = async (rel, text) => { await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true }); await fs.writeFile(path.join(dir, rel), text); };
const ex = rel => fs.stat(path.join(dir, rel)).then(() => true, () => false);
const comp = (name, version, type) => `[Component]\r\nName=${name}\r\nVersion=${version}\r\nType=${type}\r\n`;
const mod = (name, version, comps) => `[Mod]\r\nName=${name}\r\nVersion=${version}\r\nRFM=${name}_${version.replace('.', '')}.mas abc\r\n\r\n` +
  comps.map(([n, v, t]) => comp(n, v, t)).join('\r\n');

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2rm-'));
  await w('Installed/Vehicles/Car_A/1.0/car_a.mft', comp('Car_A', '1.0', 2));
  await w('Installed/Vehicles/Car_A/1.0/car.mas', 'x');
  await w('Installed/Vehicles/Car_A/1.1/car_a.mft', comp('Car_A', '1.1', 2));
  await w('Installed/Locations/Track_B/2.0/track_b.mft', comp('Track_B', '2.0', 1));
  await w('Manifests/serata_10.mft', mod('Serata', '1.0', [['Car_A', '1.1', 2], ['Track_B', '2.0', 1]]));
  await w('Installed/rFm/Serata_10.mas', 'm');
  await w('Manifests/serata_11.mft', mod('Serata', '1.1', [['Car_A', '1.1', 2], ['Track_B', '2.0', 1]]));
  await w('Installed/rFm/Serata_11.mas', 'm');
  await w('Packages/Car_A_v1.0.rfcmp', 'p');
  await w('Packages/Serata.rfmod', 'p');
});
after(() => fs.rm(dir, { recursive: true, force: true }));

test('unused component: removed, with the package if requested', async () => {
  const mods = await listMods(dir);
  assert.deepEqual(modsUsing(mods, { name: 'Car_A', version: '1.0' }), []);
  const r = await removeComponent(dir, { kind: 'vehicle', name: 'Car_A', version: '1.0' }, { alsoPackage: true });
  assert.deepEqual(r, { removed: 'Car_A v1.0', package: 'Car_A_v1.0.rfcmp' });
  assert.equal(await ex('Installed/Vehicles/Car_A/1.0'), false);
  assert.equal(await ex('Installed/Vehicles/Car_A/1.1'), true); // the other version stays
  assert.equal(await ex('Packages/Car_A_v1.0.rfcmp'), false);
});

test('component used by a mod: refused with the list of mods', async () => {
  await assert.rejects(removeComponent(dir, { kind: 'track', name: 'Track_B', version: '2.0' }),
    e => e.status === 409 && /Serata v1\.0, Serata v1\.1/.test(e.message) && /used by the mods/.test(e.en));
  await assert.rejects(removeComponent(dir, { kind: 'track', name: 'Nessuna', version: '1' }), e => e.status === 404);
});

test('mod: in use refused, old version removed, package only with the last version', async () => {
  const inUse = mod => (mod.version === '1.1' ? 'Server 1' : null);
  await assert.rejects(removeMod(dir, 'serata_11.mft', { inUse }), e => e.status === 409 && /Server 1/.test(e.message));
  const r = await removeMod(dir, 'serata_10.mft', { inUse, alsoPackage: true });
  assert.deepEqual(r, { removed: 'Serata v1.0', package: null }); // 1.1 is left: the package is still needed
  assert.equal(await ex('Manifests/serata_10.mft'), false);
  assert.equal(await ex('Installed/rFm/Serata_10.mas'), false);
  assert.equal(await ex('Installed/rFm/Serata_11.mas'), true);
  const r2 = await removeMod(dir, 'serata_11.mft', { alsoPackage: true });
  assert.equal(r2.package, 'Serata.rfmod');
  assert.equal(await ex('Packages/Serata.rfmod'), false);
  // no mod uses the track any more: now it can be removed, and the name folder goes too
  await removeComponent(dir, { kind: 'track', name: 'Track_B', version: '2.0' });
  assert.equal(await ex('Installed/Locations/Track_B'), false);
  assert.deepEqual((await listComponents(dir)).map(c => `${c.name} ${c.version}`), ['Car_A 1.1']);
});
