import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { inspectGetMod, writeGetMod } from '../src/getmod.js';
import { installTrackedPackage, packageReceipts } from '../src/package-receipts.js';
import { removeComponent } from '../src/remove.js';
import { changePluginFile, configurePlugin, initializePluginProfile, installPlugin, listPlugins,
  pluginName, validatePluginHeader, writePluginConfigFile } from '../src/plugins.js';

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2-admin-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await Promise.all(['Bin64/Plugins', 'UserData/player', 'UserData/second', 'Manifests', 'Packages']
    .map(folder => fs.mkdir(path.join(dir, folder), { recursive: true })));
  return dir;
}

// Header-only fixture: no executable code is needed to exercise the PE checks.
function dll(byte = 0) {
  const result = Buffer.alloc(250, byte);
  result.fill(0, 0, 244);
  result.writeUInt32LE(64, 60);
  for (const [offset, value] of [[0, 0x5a4d], [64, 0x4550], [68, 0x8664], [70, 1],
    [84, 112], [86, 0x2000], [88, 0x20b]]) result.writeUInt16LE(value, offset);
  return result;
}

test('GetMod changes only the native key and detects a manifest without MAS files', async t => {
  const dir = await setup(t);
  const file = path.join(dir, 'UserData/player/Multiplayer.JSON');
  const native = '{\r\n  "Multiplayer General Options":{\r\n    "HTTP Server Port":64297\r\n  },\r\n' +
    '  "Multiplayer Server Options":{\r\n    "Enable Autodownloads":false,\r\n    "Enable Autodownloads#":"Native description",\r\n' +
    '    "HTTP Server Max File Size":4000\r\n  }\r\n}\r\n';
  await fs.writeFile(file, native);
  const cfg = { installDir: dir, profile: 'player', httpPort: 64297, mod: 'LVF1INDY' };
  const [fixture, updateDir] = ['lvf1indy-signatures.mft', path.join(dir, 'Installed/Vehicles/ASR_OWC_2004_F2004/1.84_LVF1')];
  await fs.copyFile(path.join(import.meta.dirname, 'fixtures', fixture), path.join(dir, 'Manifests/event.mft'));
  const text = await fs.readFile(path.join(dir, 'Manifests/event.mft'), 'utf8');
  const sections = text.split('[Component]');
  await fs.mkdir(updateDir, { recursive: true });
  await fs.writeFile(path.join(updateDir, 'car.mft'), '[Component]' + sections.at(-1));
  await fs.writeFile(path.join(dir, 'Packages', 'unrelated.rfcmp'), '');

  const info = await inspectGetMod(cfg, false);
  assert.equal(info.enabled, false);
  assert.equal(info.localTcp, 'unverified');
  assert.deepEqual(info.packages, ['unrelated.rfcmp']);
  const car = info.components.find(c => c.version === '1.84_LVF1');
  assert.equal(car.installedManifest, true);
  assert.deepEqual(car.mas, { present: 0, total: 7, bytes: 0 });
  assert.equal(car.base.version, null);
  assert.equal(car.downloadable, true, 'MAS2 reference: flag 0x10 set');
  assert.equal(car.size, null, 'no MAS files: size unknown');
  assert.equal(info.maxFileMB, 1000, 'values above 1000 are capped as rF2 does');
  const masNames = [...sections.at(-1).matchAll(/^MASFile=(\S+)/gm)].map(m => m[1]);
  for (const [i, mas] of masNames.entries()) await fs.writeFile(path.join(updateDir, mas), Buffer.alloc(i + 1));
  const sized = (await inspectGetMod(cfg, false)).components.find(c => c.version === '1.84_LVF1');
  assert.deepEqual(sized.size, { bytes: masNames.reduce((sum, _, i) => sum + i + 1, 0), estimated: true });
  await writeGetMod(dir, 'player', true);
  assert.equal(await fs.readFile(file, 'utf8'), native.replace('false', 'true'));
  await fs.writeFile(file, native.replace('Enable Autodownloads', 'Auto Downloads'));
  assert.equal((await inspectGetMod(cfg, false)).enabled, null);
  await assert.rejects(writeGetMod(dir, 'player', true), /non supportata/);
});

test('package observations require a new signed manifest with MAS files and expire after replacement', async t => {
  const dir = await setup(t);
  const file = 'user-assigned-name.rfcmp';
  const pkg = path.join(dir, 'Packages', file);
  const component = path.join(dir, 'Installed/Vehicles/ASR_OWC_2004_F2004/1.7');
  await fs.writeFile(pkg, 'the downloaded package');
  const install = async () => ({ code: 0 });
  assert.equal((await installTrackedPackage(dir, file, { install })).installation, 'unverified');
  assert.deepEqual(await packageReceipts(dir, [file]), []);
  await installTrackedPackage(dir, file, { workshopId: '1638771007', install: async () => {
    await fs.mkdir(component, { recursive: true });
    await fs.copyFile(path.join(import.meta.dirname, 'fixtures/installed_asr_f2004_workshop.mft'), path.join(component, 'car.mft'));
    await fs.writeFile(path.join(component, 'F2004.mas'), 'example');
    return { code: 0 };
  } });
  const [record] = await packageReceipts(dir, [file]);
  assert.equal(record.name, 'ASR_OWC_2004_F2004');
  assert.equal(record.version, '1.7');
  assert.equal(record.file, file);
  assert.equal(record.workshopId, '1638771007');
  await fs.writeFile(pkg, 'a different archive!!!');
  assert.deepEqual(await packageReceipts(dir, [file]), []);
});

test('a base referenced by signature in a server mod cannot be removed', async t => {
  const dir = await setup(t);
  const base = path.join(dir, 'Installed/Vehicles/ASR_OWC_2004_F2004/1.6');
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(path.join(base, 'base.mft'), '[Component]\nName=ASR_OWC_2004_F2004\nVersion=1.6\nType=2\n' +
    'Signature=201c1708633ff7d997250c8940297b7620db7d42fe29099629e144100eac1df2\n');
  await fs.copyFile(path.join(import.meta.dirname, 'fixtures/lvf1indy-signatures.mft'), path.join(dir, 'Manifests/event.mft'));
  await assert.rejects(removeComponent(dir, { kind: 'vehicle', name: 'ASR_OWC_2004_F2004', version: '1.6' }),
    e => e.status === 409 && e.message.includes('LVF1INDY'));
  assert.equal((await fs.readdir(base)).length, 1);
});

test('plugin checks reject incompatible headers, unsafe names and protected replacements', async t => {
  const dir = await setup(t);
  for (const name of ['../test.dll', 'x:test.dll', 'COM1.dll', 'folder\\test.dll']) assert.throws(() => pluginName(name));
  const x86 = dll(); x86.writeUInt16LE(0x14c, 68);
  assert.throws(() => validatePluginHeader(x86), /Windows x64/);
  assert.throws(() => validatePluginHeader(dll().subarray(0, 182)), /Windows x64/);
  const file = path.join(dir, 'Bin64/Plugins/Stock.dll');
  await fs.writeFile(file, dll());
  const data = dll(1);
  await assert.rejects(installPlugin(dir, 'player', [], 'stock.dll', Readable.from([data]), data.length, true), { status: 409 });
  assert.deepEqual(await fs.readFile(file), dll());
});

test('plugin writes preserve native JSON and restore settings and DLLs independently', async t => {
  const dir = await setup(t);
  const file = path.join(dir, 'UserData/player/CustomPluginVariables.JSON');
  const original = '{\r\n  "Other.dll":{\r\n    " Enabled":1,\r\n    "Float":1.0,\r\n    "Path":"a\\/b"\r\n  }\r\n}\r\n';
  await fs.writeFile(file, original);
  await fs.writeFile(path.join(dir, 'Bin64/Plugins/Other.dll'), dll());
  const install = (data, replace = false) => installPlugin(dir, 'player', ['second'], 'Test.dll', Readable.from([data]), data.length, replace);
  await install(dll());
  const testPlugin = async profile => (await listPlugins(dir, profile)).find(p => p.name === 'Test.dll');
  const p = await testPlugin('second');
  assert.equal(p.enabled, false);
  await configurePlugin(dir, 'player', 'Test.dll', { settings: { Nested: { Text: 'a/b' }, Floating: 1.1 } });
  const settingText = await fs.readFile(file, 'utf8');
  assert.match(settingText, /"Float":1\.0,\r\n    "Path":"a\\\/b"/);
  assert.match(settingText, /"Text":"a\\\/b"/);
  await configurePlugin(dir, 'player', 'Test.dll', { enabled: true });
  await configurePlugin(dir, 'player', 'Other.dll', { settings: { Float: 2 } });
  await configurePlugin(dir, 'player', 'Test.dll', { restore: true });
  assert.equal((await testPlugin('player')).enabled, false);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8'))['Other.dll'].Float, 2);
  await install(dll(1), true);
  await install(dll(1), true);
  await changePluginFile(dir, 'player', 'Test.dll', true);
  assert.deepEqual(await fs.readFile(path.join(dir, 'Bin64/Plugins/Test.dll')), dll());
  await initializePluginProfile(dir, 'new-profile');
  assert.equal((await testPlugin('new-profile')).enabled, false);
  await changePluginFile(dir, 'player', 'Test.dll', false);
  assert.equal(await testPlugin('player'), undefined);
});

test('plugin configuration files: template, CRLF writes, deletion and limits', async t => {
  const dir = await setup(t);
  const templates = path.join(dir, 'templates');
  await fs.mkdir(path.join(templates, 'Weather'), { recursive: true });
  await fs.writeFile(path.join(templates, 'Weather/Weather.ini'), '[Weather]\nProvider=OpenMeteo\n');
  await fs.writeFile(path.join(dir, 'Bin64/Plugins/Weather.dll'), dll());
  await fs.writeFile(path.join(dir, 'Bin64/Plugins/Other.dll'), dll());
  const entry = async name => (await listPlugins(dir, 'player', true, templates)).find(p => p.name === name);
  const iniFiles = async () => (await fs.readdir(path.join(dir, 'Bin64/Plugins'))).filter(f => /\.ini$/i.test(f));

  let p = await entry('Weather.dll');
  assert.deepEqual([p.configFile, p.configExists, p.configTemplate, p.configText],
    ['Weather.ini', false, true, '[Weather]\nProvider=OpenMeteo\n']);
  p = await entry('Other.dll');
  assert.deepEqual([p.configFile, p.configExists, p.configTemplate, p.configText], ['Other.ini', false, false, '']);
  assert.equal((await listPlugins(dir, 'player', false, templates))[0].configText, undefined);   // read-only listing

  const ini = path.join(dir, 'Bin64/Plugins/Weather.ini');
  await writePluginConfigFile(dir, 'player', 'Weather.dll', '[Tracks]\nMonza = 45.6156, 9.2811\r\n');
  assert.equal(await fs.readFile(ini, 'utf8'), '[Tracks]\r\nMonza = 45.6156, 9.2811\r\n');
  p = await entry('Weather.dll');
  assert.deepEqual([p.configExists, p.configText], [true, '[Tracks]\r\nMonza = 45.6156, 9.2811\r\n']);
  // an existing file with another case is updated, not duplicated
  await fs.rename(ini, path.join(dir, 'Bin64/Plugins/weather.INI'));
  await writePluginConfigFile(dir, 'player', 'Weather.dll', 'A=1');
  assert.deepEqual(await iniFiles(), ['weather.INI']);
  // an empty text deletes the file
  await writePluginConfigFile(dir, 'player', 'Weather.dll', ' \r\n');
  assert.deepEqual(await iniFiles(), []);
  await writePluginConfigFile(dir, 'player', 'Weather.dll', '');

  await assert.rejects(writePluginConfigFile(dir, 'player', 'Missing.dll', 'A=1'), { status: 404 });
  await assert.rejects(writePluginConfigFile(dir, 'player', '../x.dll', 'A=1'));
  await assert.rejects(writePluginConfigFile(dir, 'player', 'Weather.dll', 'A=\0'), { status: 400 });
  await assert.rejects(writePluginConfigFile(dir, 'player', 'Weather.dll', 42), { status: 400 });
  await assert.rejects(writePluginConfigFile(dir, 'player', 'Weather.dll', 'x'.repeat(64 * 1024 + 1)), { status: 413 });
  assert.deepEqual(await iniFiles(), []);
});
