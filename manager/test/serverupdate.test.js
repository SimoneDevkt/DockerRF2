import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as su from '../src/serverupdate.js';
import { HOOK_BUILDS, assertSupportedBuild, readExeBuild } from '../src/headless.js';

let root, installDir;

// Minimal PE header: "MZ", e_lfanew, "PE\0\0", TimeDateStamp, SizeOfImage
function fakeExe(timestamp, sizeOfImage) {
  const b = Buffer.alloc(1024);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x4550, 0x80);
  b.writeUInt32LE(timestamp, 0x80 + 8);
  b.writeUInt32LE(sizeOfImage, 0x80 + 24 + 56);
  return b;
}

const manifest = build => `"AppState"\n{\n\t"appid"\t\t"400300"\n\t"LastUpdated"\t\t"1670596235"\n\t"buildid"\t\t"${build}"\n}\n`;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2su-'));
  installDir = path.join(root, 'rf2');
  await fs.mkdir(path.join(installDir, 'Bin64'), { recursive: true });
  await fs.mkdir(path.join(installDir, 'steamapps'), { recursive: true });
  const b = HOOK_BUILDS[0];
  await fs.writeFile(path.join(installDir, 'Bin64', 'rFactor2 Dedicated.exe'), fakeExe(b.timestamp, b.sizeOfImage));
  await fs.writeFile(path.join(installDir, 'steamapps', 'appmanifest_400300.acf'), manifest('10010893'));
});
after(() => fs.rm(root, { recursive: true, force: true }));

test('exe build: recognised, then rejected if it changes', async () => {
  assert.deepEqual(await readExeBuild(installDir), { timestamp: HOOK_BUILDS[0].timestamp, sizeOfImage: HOOK_BUILDS[0].sizeOfImage, build: '1134', supported: true });
  const other = path.join(root, 'other');
  await fs.mkdir(path.join(other, 'Bin64'), { recursive: true });
  await fs.writeFile(path.join(other, 'Bin64', 'rFactor2 Dedicated.exe'), fakeExe(0x12345678, 0x400000));
  assert.equal((await readExeBuild(other)).supported, false);
  await assert.rejects(assertSupportedBuild(other), e => /non supportata/.test(e.message) && /not supported/.test(e.en));
  await fs.writeFile(path.join(other, 'Bin64', 'rFactor2 Dedicated.exe'), Buffer.from('not a PE file at all'.padEnd(200)));
  await assert.rejects(readExeBuild(other), /PE/);
});

test('steamcmd output parsers', () => {
  assert.deepEqual(su.parseProgress(' Update state (0x61) downloading, progress: 25.85 (187489312 / 725258120)'),
    { state: 'downloading', pct: 25.85, done: 187489312, total: 725258120 });
  assert.equal(su.parseProgress(' Update state (0x81) verifying update, progress: 7.43 (1 / 2)').state, 'verifying update');
  assert.equal(su.parseProgress('Loading Steam API...OK'), null);
  assert.deepEqual(su.parseUpdateResult("...\nSuccess! App '400300' already up to date.\n"), { ok: true, upToDate: true });
  assert.deepEqual(su.parseUpdateResult("\x1b[0mSuccess! App '400300' fully installed.\n"), { ok: true, upToDate: false });
  assert.deepEqual(su.parseUpdateResult("Error! App '400300' state is 0x202 after update job.\n"), { ok: false, error: "Error! App '400300' state is 0x202 after update job." });
  assert.deepEqual(su.parseUpdateResult('niente'), { ok: false, error: null });
  const info = `"400300"\n{\n\t"depots"\n\t{\n\t\t"branches"\n\t\t{\n\t\t\t"public"\n\t\t\t{\n\t\t\t\t"buildid"\t\t"12345678"\n\t\t\t\t"timeupdated"\t\t"1700000000"\n\t\t\t}\n\t\t\t"beta"\n\t\t\t{\n\t\t\t\t"buildid"\t\t"999"\n\t\t\t}\n\t\t}\n\t}\n}`;
  assert.deepEqual(su.parseRemoteBuild(info), { buildId: '12345678', timeUpdated: 1700000000 });
  assert.equal(su.parseRemoteBuild('No app info for AppID 400300 found'), null);
  assert.deepEqual(su.updateArgs('/home/usr/rf2', { validate: true }).slice(-4), ['+app_update', '400300', 'validate', '+quit']);
});

test('ServerUpdater: check, update with progress, end of job', async () => {
  let call = 0;
  const run = async (args, { onLine = () => {} } = {}) => {
    call++;
    if (args.includes('+app_info_print')) return { code: 0, output: '"branches" { "public" { "buildid" "10010999" } }' };
    onLine(' Update state (0x61) downloading, progress: 50.00 (5 / 10)');
    onLine("Success! App '400300' fully installed.");
    await fs.writeFile(path.join(installDir, 'steamapps', 'appmanifest_400300.acf'), manifest('10010999'));
    return { code: 0, output: "Success! App '400300' fully installed." };
  };
  const u = new su.ServerUpdater({ run });
  let info = await u.info(installDir);
  assert.equal(info.buildId, '10010893');
  assert.equal(info.exe.supported, true);
  assert.equal(info.updateAvailable, false);
  info = await u.check(installDir);
  assert.equal(info.remote.buildId, '10010999');
  assert.equal(info.updateAvailable, true);

  const jobs = [], logs = [];
  u.on('job', j => jobs.push(j));
  const ended = new Promise(resolve => u.start(installDir, { log: m => logs.push(m), onEnd: resolve }));
  assert.equal(u.busy(installDir), true);
  assert.throws(() => u.start(installDir), /già in corso/);
  const job = await ended;
  assert.equal(job.status, 'done');
  assert.equal(job.before, '10010893');
  assert.equal(job.after, '10010999');
  assert.equal(u.busy(), false);
  assert.ok(logs.some(m => /build Steam 10010893 → 10010999/.test(m.it) && /Steam build/.test(m.en)));
  assert.equal(jobs.at(-1).status, 'done');
  assert.equal((await u.info(installDir)).updateAvailable, false); // the old check no longer counts
  assert.equal(call, 2);
});

test('ServerUpdater: steamcmd error (no retries if not transient)', async () => {
  let calls = 0;
  const u = new su.ServerUpdater({ retryDelayMs: 0, run: async () => { calls++; return { code: 8, output: "ERROR! Failed to install app '400300' (Disk write failure)" }; } });
  const job = await new Promise(resolve => u.start(installDir, { onEnd: resolve }));
  assert.equal(job.status, 'error');
  assert.match(job.error, /Disk write failure/);
  assert.equal(calls, 1);
});

test('ServerUpdater: "Missing configuration" is retried', async () => {
  let calls = 0;
  const run = async () => (++calls < 3
    ? { code: 8, output: "ERROR! Failed to install app '400300' (Missing configuration)" }
    : { code: 0, output: "Success! App '400300' already up to date." });
  const u = new su.ServerUpdater({ run, retryDelayMs: 0 });
  const logs = [];
  const job = await new Promise(resolve => u.start(installDir, { log: m => logs.push(m), onEnd: resolve }));
  assert.equal(job.status, 'done');
  assert.equal(calls, 3);
  assert.ok(logs.some(m => /nuovo tentativo \(3 di 3\)/.test(m.it)));
  // three failures in a row: error
  calls = -10;
  const job2 = await new Promise(resolve => new su.ServerUpdater({ run, retryDelayMs: 0 }).start(installDir, { onEnd: resolve }));
  assert.equal(job2.status, 'error');
  assert.match(job2.error, /Missing configuration/);
});
