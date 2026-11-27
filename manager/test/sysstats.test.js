import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as ss from '../src/sysstats.js';

let root;
before(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2ss-')); });
after(() => fs.rm(root, { recursive: true, force: true }));

// a /proc/<pid>/stat line (the name may contain spaces and parentheses)
const statLine = ticks => `18 (rFactor2 Dedica) S 7 7 7 0 -1 4194560 100 0 0 0 ${ticks - 50} 50 0 0 20 0 71 0 1000 0 0`;

test('/proc parsers', () => {
  assert.equal(ss.parseProcStat(statLine(1234)).ticks, 1234);
  assert.equal(ss.parseProcStat('5 (a (b) c) R 1 1 1 0 -1 0 0 0 0 0 30 20 0').ticks, 50);
  assert.equal(ss.parseRssKb('Name:\tx\nVmRSS:\t  511564 kB\nThreads:\t71\n'), 511564);
  assert.deepEqual(ss.parseMeminfo('MemTotal:       16339264 kB\nMemFree: 1 kB\nMemAvailable:   13781392 kB\n'),
    { total: 16339264 * 1024, available: 13781392 * 1024 });
});

test('ProcessSampler: CPU between two readings and resident memory', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const proc = path.join(root, 'proc');
  await fs.mkdir(path.join(proc, '18'), { recursive: true });
  await fs.writeFile(path.join(proc, '18', 'stat'), statLine(1000));
  await fs.writeFile(path.join(proc, '18', 'status'), 'VmRSS:\t 524288 kB\n');
  const s = new ss.ProcessSampler(18, { proc });
  const first = await s.sample();
  assert.equal(first.cpu, null); // a second reading is needed
  assert.equal(first.rss, 512 * 2 ** 20);
  now += 2000;
  await fs.writeFile(path.join(proc, '18', 'stat'), statLine(1100)); // +1 s of CPU in 2 s
  const second = await s.sample();
  assert.equal(second.cpu, 50);
  assert.equal(await new ss.ProcessSampler(99, { proc }).sample(), null); // process ended
});

test('SystemSampler: cgroup v1 and v2', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const meminfo = path.join(root, 'meminfo');
  await fs.writeFile(meminfo, 'MemTotal: 2048 kB\nMemAvailable: 1024 kB\n');
  const v1 = path.join(root, 'cg1');
  await fs.mkdir(path.join(v1, 'memory'), { recursive: true });
  await fs.mkdir(path.join(v1, 'cpuacct'), { recursive: true });
  await fs.writeFile(path.join(v1, 'memory', 'memory.usage_in_bytes'), '854564864\n');
  await fs.writeFile(path.join(v1, 'memory', 'memory.stat'), 'total_cache 286982144\ntotal_inactive_file 281182208\n');
  await fs.writeFile(path.join(v1, 'cpuacct', 'cpuacct.usage'), '1000000000\n');
  const s1 = new ss.SystemSampler({ cgroupRoot: v1, meminfo });
  const a = await s1.sample();
  assert.equal(a.container.memory, 854564864 - 281182208); // like "docker stats"
  assert.deepEqual(a.host, { total: 2048 * 1024, available: 1024 * 1024 });
  now += 1000;
  await fs.writeFile(path.join(v1, 'cpuacct', 'cpuacct.usage'), '3000000000\n'); // 2 s of CPU in 1 s
  assert.equal((await s1.sample()).container.cpu, 200);

  const v2 = path.join(root, 'cg2');
  await fs.mkdir(v2);
  await fs.writeFile(path.join(v2, 'memory.current'), '1000\n');
  await fs.writeFile(path.join(v2, 'memory.stat'), 'anon 600\ninactive_file 300\n');
  await fs.writeFile(path.join(v2, 'cpu.stat'), 'usage_usec 5000000\nuser_usec 1\n');
  assert.equal((await ss.readCgroup(v2)).memory, 700);
  assert.equal((await ss.readCgroup(v2)).cpuNs, 5e9);
  assert.equal(await ss.readCgroup(path.join(root, 'niente')), null);
});
