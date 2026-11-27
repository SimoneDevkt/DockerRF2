import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCgroupLocations, readCpuCapacity } from '../src/cgroups.js';
import { DiagnosticSampler, PollMetrics } from '../src/perfstats.js';
import { ProcessSampler } from '../src/sysstats.js';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2perf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  async function write(name, contents) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  }
  return { dir, write };
}

const stat = (pid, name, group, cpuTicks, startTicks = 5000) =>
  `${pid} (${name}) S 1 ${group} 7 0 -1 0 0 0 0 0 ${cpuTicks} 0 0 0 20 0 4 0 ${startTicks} 0 0`;

test('cgroup membership is resolved against the mounted hierarchy and controller', () => {
  const mounts = `24 1 0:62 /user.slice /mnt/cg\\040demo rw - cgroup2 cgroup rw
28 1 0:67 / /sys/fs/cgroup/cpu,cpuacct rw - cgroup cgroup rw,cpu,cpuacct
29 1 0:68 /other /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory`;
  const locations = parseCgroupLocations('0::/user.slice/test\n6:cpu,cpuacct:/docker/abc\n5:memory:/docker/abc\n', mounts);
  assert.equal(locations.unified.dir, '/mnt/cg demo/test');
  assert.equal(locations.cpu.dir, '/sys/fs/cgroup/cpu,cpuacct/docker/abc');
  assert.deepEqual(locations.cpu, locations.cpuacct);
  assert.equal(locations.memory, undefined);
  assert.equal(parseCgroupLocations('0::/\n', mounts).unified.dir, '/mnt/cg demo');
});

test('CPU capacity applies visible parent quotas and affinity, and falls back without cgroups', async t => {
  const { dir, write } = await fixture(t);
  await write('cpu.max', 'max 100000\n');
  await write('parent/cpu.max', '150000 100000\n');
  await write('parent/child/cpu.max', '200000 100000\n');
  const v2 = { unified: { mountPoint: dir, dir: path.join(dir, 'parent', 'child') } };
  assert.deepEqual(await readCpuCapacity(v2, 4), { affinity: 4, quotaCores: 1.5, quotaReadable: true, effectiveCores: 1.5 });
  assert.equal((await readCpuCapacity(v2, 1)).effectiveCores, 1);

  await write('parent/child/cpu.cfs_period_us', '100000\n');
  await write('parent/child/cpu.cfs_quota_us', '25000\n');
  const v1 = { ...v2, cpu: v2.unified };
  assert.equal((await readCpuCapacity(v1, 4)).effectiveCores, 0.25);
  assert.deepEqual(await readCpuCapacity({}, 2), { affinity: 2, quotaCores: null, quotaReadable: false, effectiveCores: 2 });
});

test('instance CPU is attributed only to the dedicated and resets on PID reuse', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const { dir, write } = await fixture(t);
  await write('21/stat', stat(21, 'wine64', 21, 450));
  await write('21/status', 'VmRSS:\t 128 kB\n');
  await write('21/cmdline', 'wrapper\0/bin/rFactor2 Dedicated.exe\0');
  const sampler = new ProcessSampler(21, { proc: dir, dedicated: true });
  assert.equal(await sampler.sample(), null);
  await write('21/cmdline', 'Z:\\Game\\rFactor2 Dedicated.exe\0+ui=NONE\0');
  assert.deepEqual(await sampler.sample(), { cpu: null, rss: 128 * 1024 });
  now += 1000;
  await write('21/stat', stat(21, 'rFactor2 Dedica', 21, 550));
  assert.equal((await sampler.sample()).cpu, 100);
  await write('21/stat', stat(21, 'rFactor2 Dedica', 21, 650, 6000));
  assert.equal((await sampler.sample()).cpu, null);
});

test('poll metrics separate outcomes and keep at most 120 successful durations per endpoint', async () => {
  const metrics = new PollMetrics();
  const waiting = Promise.withResolvers();
  const batch = metrics.run(async name => {
    if (name === 'sessionInfo') return waiting.promise;
    if (name === 'standings') throw new DOMException('timed out', 'TimeoutError');
    throw new DOMException('cancelled', 'AbortError');
  });
  assert.equal(metrics.snapshot().inFlight, 1);
  waiting.reject(new Error('HTTP failure'));
  await batch;
  for (let i = 0; i < 130; i++) await metrics.run(async () => []);
  const stats = metrics.snapshot();
  assert.equal(stats.inFlight, 0);
  assert.equal(stats.peakInFlight, 1);
  assert.equal(stats.batches, 131);
  assert.equal(stats.endpoints.sessionInfo.failed, 1);
  assert.equal(stats.endpoints.standings.timeout, 1);
  assert.equal(stats.endpoints.chat.aborted, 1);
  assert.equal(stats.endpoints.chat.ok, 130);
  assert.equal(stats.endpoints.chat.samples, 120);
  assert.ok(stats.endpoints.chat.p99Ms >= stats.endpoints.chat.p50Ms);
});

test('diagnostics verify a child in the launcher group and report pressure, memory and distinct Wine CPU', async t => {
  const { dir, write } = await fixture(t);
  const cg = path.join(dir, 'cg');
  await write('45/stat', stat(45, 'wrapper', 45, 54));
  await write('46/stat', stat(46, 'rFactor2 Dedica', 45, 500));
  await write('46/status', 'VmRSS:\t 400 kB\nCpus_allowed_list:\t 1,3-4\n');
  await write('46/smaps_rollup', 'Pss: 300 kB\nPss_Dirty: 100 kB\n');
  await write('46/task/47/stat', stat(47, 'network', 45, 200));
  await write('49/stat', stat(49, 'wineserver64', 49, 25));
  await write('cg/cpu.stat', 'nr_periods 65\nnr_throttled 3\nthrottled_usec 650\n');
  await write('cg/memory.events', 'high 2\noom_kill 1\n');
  await write('cg/cpu.pressure', 'some avg10=0.40 avg60=0.25 avg300=0.00 total=1234\n');
  await write('pressure/io', 'full avg10=0.10 avg60=0.00 avg300=0.00 total=456\n');
  const sampler = new DiagnosticSampler({ proc: dir, locations: { unified: { dir: cg } } });
  t.after(() => sampler.close());
  const instances = [{ config: { id: 'server' }, status: 'running', proc: { pid: 45 }, pollMetrics: new PollMetrics() }];
  const first = await sampler.sample(instances);
  assert.equal(first.instances[0].launcherPid, 45);
  assert.equal(first.instances[0].dedicated.pid, 46);
  assert.equal(first.instances[0].dedicated.rssBytes, 400 * 1024);
  assert.equal(first.instances[0].dedicated.pssBytes, 300 * 1024);
  assert.equal(first.instances[0].dedicated.cpusAllowed, '1,3-4');
  assert.equal(first.linux.wineserver.processes[0].cpu, null);
  assert.deepEqual(first.linux.throttling, { periods: 65, throttledPeriods: 3, throttledUsec: 650 });
  assert.deepEqual(first.linux.memoryEvents, { high: 2, oom_kill: 1 });
  assert.equal(first.linux.pressure.cpu.some.totalUsec, 1234);
  assert.equal(first.linux.pressure.io.scope, 'system');
  assert.equal(first.linux.pressure.memory, null);

  await write('46/task/47/stat', stat(47, 'network', 45, 250));
  await write('49/stat', stat(49, 'wineserver64', 49, 34));
  const second = await sampler.sample(instances);
  assert.ok(second.linux.wineserver.processes[0].cpu > 0);
  assert.equal(second.instances[0].dedicated.threads.busiest[0].cpuSeconds, 2.5);
  assert.ok(second.instances[0].dedicated.threads.busiest[0].cpu > 0);
  assert.ok(second.sampleMs >= 0);
  assert.ok(second.intervalMs > 0);

  await write('48/stat', stat(48, 'rFactor2 Dedica', 45, 220));
  assert.equal((await sampler.sample(instances)).instances[0].dedicated, null);
});
