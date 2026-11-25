import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as up from '../src/upload.js';
import { importPackages, packageOrder } from '../src/workshop.js';

let root;
before(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2up-')); });
after(() => fs.rm(root, { recursive: true, force: true }));

test('safeFileName: name only, safe characters, allowed extensions', () => {
  assert.equal(up.safeFileName('C:\\Users\\x\\Tatuus_FT-60_v1.20.rfcmp'), 'Tatuus_FT-60_v1.20.rfcmp');
  assert.equal(up.safeFileName('../../etc/Mod pack (2024).7z'), 'Mod pack (2024).7z');
  assert.equal(up.safeFileName('pista$ù.zip'), 'pista__.zip');
  assert.equal(up.safeFileName('..hidden.rar'), 'hidden.rar');
  for (const bad of ['', 'virus.exe', 'notes.txt', '.rfcmp', null]) assert.throws(() => up.safeFileName(bad), /File non ammesso/);
  // error in English too
  try { up.safeFileName('a.exe'); } catch (e) { assert.match(e.en, /File not allowed/); }
});

test('spaceNeeded: archives also count the extracted files', () => {
  assert.equal(up.spaceNeeded('a.rfcmp', 1000), 1100);
  assert.equal(up.spaceNeeded('a.zip', 1000), 2500);
});

test('receiveBody: writes the file and checks the announced bytes', async () => {
  const file = path.join(root, 'body.bin');
  const data = Buffer.alloc(200_000, 7);
  const seen = [];
  assert.equal(await up.receiveBody(Readable.from([data.subarray(0, 50_000), data.subarray(50_000)]), file, data.length, b => seen.push(b)), data.length);
  assert.deepEqual(await fs.readFile(file), data);
  assert.equal(seen.at(-1), data.length);
  await assert.rejects(up.receiveBody(Readable.from([data]), file, data.length + 10), /Caricamento incompleto/);
  await assert.rejects(up.receiveBody(Readable.from([data]), file, 10), /più dati/);
});

test('packagesFromUpload: single package and archive with subfolders', async () => {
  const pkgDir = path.join(root, 'Packages');
  const staging = await up.makeStaging(pkgDir);
  const single = path.join(staging, 'Car_v1.rfcmp');
  await fs.writeFile(single, 'x');
  const r1 = await up.packagesFromUpload(staging, single);
  assert.deepEqual(r1.sources, [single]);

  // fake extractor: creates two packages (one in a subfolder) and a file to ignore
  const staging2 = await up.makeStaging(pkgDir);
  const archive = path.join(staging2, 'pack.zip');
  await fs.writeFile(archive, 'zip');
  const fake = async (file, out) => {
    await fs.mkdir(path.join(out, 'inner', 'deep'), { recursive: true });
    await fs.writeFile(path.join(out, 'Track_v2.rfcmp'), 't');
    await fs.writeFile(path.join(out, 'inner', 'deep', 'My Mod$.rfmod'), 'm');
    await fs.writeFile(path.join(out, 'inner', 'readme.txt'), 'r');
  };
  const r2 = await up.packagesFromUpload(staging2, archive, { extract: fake });
  assert.deepEqual(r2.sources.map(s => path.basename(s)).sort(), ['My Mod$.rfmod', 'Track_v2.rfcmp']);
  assert.deepEqual([...r2.names.values()].sort(), ['My Mod_.rfmod', 'Track_v2.rfcmp']);
  await assert.rejects(fs.stat(archive), { code: 'ENOENT' }); // archive deleted after extraction

  const staging3 = await up.makeStaging(pkgDir);
  const empty = path.join(staging3, 'empty.7z');
  await fs.writeFile(empty, '7z');
  await assert.rejects(up.packagesFromUpload(staging3, empty, { extract: async () => {} }), /non contiene pacchetti/);

  assert.equal(await up.cleanStaging(pkgDir), 3);
  assert.deepEqual(await fs.readdir(pkgDir), []);
});

test('findPackages does not follow symbolic links', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, async () => {
  const d = path.join(root, 'links');
  await fs.mkdir(d);
  const outside = path.join(root, 'outside.rfcmp');
  await fs.writeFile(outside, 'x');
  await fs.symlink(outside, path.join(d, 'link.rfcmp'));
  assert.deepEqual(await up.findPackages(d), []);
});

test('extractArchive: clear error without 7z', async () => {
  await assert.rejects(up.extractArchive(path.join(root, 'x.zip'), root, { sevenZip: 'rf2-7z-inesistente' }), /7z non trovato/);
});

test('importPackages: .rfcmp first, moves the files and uses the clean names', async () => {
  assert.deepEqual(['b.rfmod', 'z.rfcmp', 'a.rfcmp'].sort(packageOrder), ['a.rfcmp', 'z.rfcmp', 'b.rfmod']);
  const installDir = path.join(root, 'rf2');
  const src = path.join(root, 'src');
  await fs.mkdir(src, { recursive: true });
  const mod = path.join(src, 'Mod$.rfmod'), car = path.join(src, 'Car_v1.rfcmp');
  await fs.writeFile(mod, 'm');
  await fs.writeFile(car, 'c');
  const order = [];
  const r = await importPackages(installDir, [mod, car], {
    move: true,
    names: new Map([[mod, 'Mod_.rfmod']]),
    install: async (_dir, f) => { order.push(f); return { code: 0 }; },
  });
  assert.deepEqual(order, ['Car_v1.rfcmp', 'Mod_.rfmod']);
  assert.deepEqual(r.files, ['Car_v1.rfcmp', 'Mod_.rfmod']);
  assert.deepEqual((await fs.readdir(path.join(installDir, 'Packages'))).sort(), ['Car_v1.rfcmp', 'Mod_.rfmod']);
  assert.deepEqual(await fs.readdir(src), []); // moved, not copied
});

test('importPackages: reinstalling the same version does not count as new', async () => {
  const installDir = path.join(root, 'rf2b');
  const src = path.join(root, 'srcb');
  await fs.mkdir(src, { recursive: true });
  const pkg = path.join(src, 'Car_v1.rfcmp');
  // fake installer: writes the component manifest like ModMgr
  const install = async dir => {
    const d = path.join(dir, 'Installed', 'Vehicles', 'Car', '1.0');
    await fs.mkdir(d, { recursive: true });
    await fs.writeFile(path.join(d, 'car.mft'), '[Component]\r\nName=Car\r\nVersion=1.0\r\nType=2\r\n');
    return { code: 0 };
  };
  await fs.writeFile(pkg, 'c');
  const r1 = await importPackages(installDir, [pkg], { install });
  assert.deepEqual(r1.added.map(c => c.name), ['Car']);
  const r2 = await importPackages(installDir, [pkg], { install });
  assert.deepEqual(r2.components.map(c => c.name), ['Car']);
  assert.deepEqual(r2.added, []);
});
