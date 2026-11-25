import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { headlessEvents, installHook, isHookDll } from '../src/headless.js';
import { Instance } from '../src/instance.js';

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2hl-'));
  await fs.mkdir(path.join(dir, 'Bin64'));
  const steam = Buffer.from('MZ steam originale');
  await fs.writeFile(path.join(dir, 'Bin64', 'steam_api64.dll'), steam);
  const dll = path.join(dir, 'hook.dll');
  await fs.writeFile(dll, Buffer.from('MZ ... rf2hook caricato ... v1'));
  const read = f => fs.readFile(path.join(dir, 'Bin64', f));
  return { dir, steam, dll, read };
}

test('installHook: saves the original and updates', async () => {
  const { dir, steam, dll, read } = await setup();
  try {
    assert.equal(await installHook(dir, dll), 'installed');
    assert.ok(isHookDll(await read('steam_api64.dll')));
    assert.deepEqual(await read('steam_api64_rf2o.dll'), steam);
    assert.equal(await installHook(dir, dll), 'unchanged');

    await fs.writeFile(dll, Buffer.from('MZ ... rf2hook caricato ... v2'));
    assert.equal(await installHook(dir, dll), 'updated');
    assert.match((await read('steam_api64.dll')).toString(), /v2/);
    assert.deepEqual(await read('steam_api64_rf2o.dll'), steam, 'the original stays the Steam one');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('installHook after a Steam update: the new original replaces the saved one', async () => {
  const { dir, dll, read } = await setup();
  try {
    await installHook(dir, dll);
    const nuovo = Buffer.from('MZ steam aggiornato');
    await fs.writeFile(path.join(dir, 'Bin64', 'steam_api64.dll'), nuovo); // steamcmd overwrites it
    assert.equal(await installHook(dir, dll), 'installed');
    assert.deepEqual(await read('steam_api64_rf2o.dll'), nuovo);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('installHook rejects a missing or wrong DLL', async () => {
  const { dir, dll } = await setup();
  try {
    await assert.rejects(installHook(dir, path.join(dir, 'manca.dll')), /non trovata/);
    await fs.writeFile(dll, 'MZ altro');
    await assert.rejects(installHook(dir, dll), /non è la DLL rf2hook/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('headlessEvents: from the manager mod, falling back to the saved layouts', () => {
  const base = { mod: 'Serata', serverMod: { name: 'Serata', tracks: [{ name: 'Spa', layouts: ['Spa GP'] }], cars: [] } };
  assert.deepEqual(headlessEvents(base), ['Spa GP']);
  assert.deepEqual(headlessEvents({ ...base, serverMod: { ...base.serverMod, eventNames: ['A', 'B', 'A'] } }), ['A', 'B']);
  assert.throws(() => headlessEvents({ ...base, mod: 'Altra' }), /mod creata dal manager/);
  assert.throws(() => headlessEvents({ ...base, serverMod: null }), /mod creata dal manager/);
  assert.throws(() => headlessEvents({ ...base, serverMod: { ...base.serverMod, tracks: [{ name: 'Spa' }] } }), /rigenerala/);
  assert.throws(() => headlessEvents({ ...base, serverMod: { ...base.serverMod, eventNames: ['a|b'] } }), /non valido/);
});

test('buildCommand: always +ui=NONE', () => {
  const base = { installDir: '/rf2', profile: 'player', maxPlayers: 10, extraArgs: [] };
  assert.ok(new Instance(base).buildCommand().args.includes('+ui=NONE'));
});

test('syncCollisionCache: deletes the .cbash files only when the mode changes', async () => {
  const { syncCollisionCache, STRIPPED_MODE } = await import('../src/headless.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2cb-'));
  const cb = path.join(dir, 'UserData', 'Log', 'CBash');
  const put = () => fs.writeFile(path.join(cb, 'PISTA.cbash'), 'x');
  const has = () => fs.access(path.join(cb, 'PISTA.cbash')).then(() => true, () => false);
  try {
    assert.equal(await syncCollisionCache(dir, 'full'), 0, 'missing folder: nothing to delete');
    await put();
    assert.equal(await syncCollisionCache(dir, 'full'), 0);
    assert.equal(await has(), true, 'same mode: the cache stays');
    assert.equal(await syncCollisionCache(dir, STRIPPED_MODE), 1);
    assert.equal(await has(), false);
    await put();
    assert.equal(await syncCollisionCache(dir, STRIPPED_MODE), 0);
    assert.equal(await syncCollisionCache(dir, 'full'), 1, 'back to full mode');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('modmgrCommand: on Linux ModMgr runs with xvfb-run', async () => {
  const { modmgrCommand } = await import('../src/modmgr.js');
  if (process.platform === 'win32') return;
  const [cmd, args] = modmgrCommand('/rf2/Bin64/ModMgr.exe', ['-lX'], 'xvfb-run -a -s "-screen 0 640x480x8"');
  assert.equal(cmd, 'xvfb-run');
  assert.deepEqual(args, ['-a', '-s', '-screen 0 640x480x8', 'wine64', '/rf2/Bin64/ModMgr.exe', '-lX']);
  assert.deepEqual(modmgrCommand('/x.exe', [], ''), ['wine64', ['/x.exe']]);
});

test('prepareJarDir: copy of the jar and link to the Bundles, per WebUI port', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, async () => {
  const { prepareJarDir } = await import('../src/headless.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2jar-'));
  try {
    await fs.mkdir(path.join(dir, 'Bin', 'Bundles'), { recursive: true });
    await fs.writeFile(path.join(dir, 'Bin', 'rFactor2.jar'), 'jar1');
    assert.equal(await prepareJarDir(dir, 5398), 'jvm5398/r.jar');
    assert.equal(await fs.readFile(path.join(dir, 'jvm5398', 'r.jar'), 'utf8'), 'jar1');
    assert.equal(await fs.readlink(path.join(dir, 'jvm5398', 'Bundles')), '../Bin/Bundles');
    assert.ok('jvm65535/r.jar'.length <= 'Bin/rFactor2.jar'.length); // fits in the exe's string
    // jar updated by Steam: copied again
    await fs.writeFile(path.join(dir, 'Bin', 'rFactor2.jar'), 'jar2-nuovo');
    const later = new Date(Date.now() + 5000);
    await fs.utimes(path.join(dir, 'Bin', 'rFactor2.jar'), later, later);
    await prepareJarDir(dir, 5398);
    assert.equal(await fs.readFile(path.join(dir, 'jvm5398', 'r.jar'), 'utf8'), 'jar2-nuovo');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
