// Run in the dedicated container from /opt/rf2-manager, or stream via node --input-type=module -.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverCgroups, readCpuCapacity, readText } from './src/cgroups.js';
import { CLK_TCK, isDedicatedName, parseProcStat, readCgroup } from './src/sysstats.js';
import { Rf2Api } from './src/rf2Api.js';

const [label = 'baseline', secondsArg = '120', intervalArg = '5', format = 'jsonl', portArg = '0'] = process.argv.slice(2);
const [seconds, interval, port] = [secondsArg, intervalArg, portArg].map(Number);
if (process.platform !== 'linux' || !Number.isInteger(seconds) || !Number.isInteger(interval) ||
    interval < 1 || seconds < interval || !['jsonl', 'csv'].includes(format) ||
    !Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('Usage on Linux: benchmark.mjs [label] [seconds] [interval] [jsonl|csv] [local WebUI port or 0]');
}

const locations = await discoverCgroups();
const capacity = await readCpuCapacity(locations);
const cpuFile = locations.unified?.dir ?? locations.cpu?.dir;
const api = port && new Rf2Api('127.0.0.1', port, { timeoutMs: 1000 });

async function tasks(dir) {
  const entries = await fs.readdir(dir).catch(() => []);
  const readings = await Promise.all(entries.filter(id => /^\d+$/.test(id)).map(async id => {
    const file = path.join(dir, id, 'stat');
    const content = await readText(file);
    if (!content) return null;
    const stat = parseProcStat(content);
    if (!Number.isFinite(stat.ticks) || !Number.isFinite(stat.startTicks)) return null;
    return { ...stat, id, identity: `${id}:${stat.startTicks}` };
  }));
  return readings.filter(Boolean);
}

async function snapshot() {
  const at = performance.now();
  const [container, rawCpu, rawPressure, procStat, processes, standings] = await Promise.all([
    readCgroup(undefined, locations),
    cpuFile && readText(path.join(cpuFile, 'cpu.stat')),
    locations.unified && readText(path.join(locations.unified.dir, 'cpu.pressure')),
    readText('/proc/stat'),
    tasks('/proc'),
    api && api.standings().catch(() => null),
  ]);
  const throttled = rawCpu?.match(/^nr_throttled (\d+)/m)?.[1];
  const throttleUsec = rawCpu?.match(/^throttled_usec (\d+)/m)?.[1];
  const throttleNs = rawCpu?.match(/^throttled_time (\d+)/m)?.[1];
  const cpuPressure = rawPressure?.match(/^some .*\btotal=(\d+)$/m)?.[1];
  const hostCpu = new Map((procStat ?? '').split('\n').filter(line => /^cpu\d*\s/.test(line)).map(line => {
    const [key, ...fields] = line.trim().split(/\s+/);
    const counters = fields.slice(0, 8).map(Number);
    return [key, { total: counters.reduce((a, b) => a + b, 0), steal: counters[7] }];
  }));
  const wine = processes.filter(task => /^wineserver(?:32|64)?$/i.test(task.comm));
  const dedicated = processes.filter(task => isDedicatedName(task.comm));
  const threads = (await Promise.all(dedicated.map(async task =>
    (await tasks(`/proc/${task.id}/task`)).map(thread => ({ ...thread, pid: task.id }))
  ))).flat();
  return {
    at, containerNs: container?.cpuNs ?? null, wine, dedicated, threads, hostCpu,
    throttled: throttled == null ? null : Number(throttled),
    throttleUsec: throttleUsec != null ? Number(throttleUsec) : throttleNs != null ? Number(throttleNs) / 1000 : null,
    pressureUsec: cpuPressure == null ? null : Number(cpuPressure),
    vehicles: Array.isArray(standings) ? standings.length : null,
  };
}

const delta = (before, after) => before != null && after != null && after >= before ? after - before : null;
const rounded = value => Math.round(value * 100) / 100;
function compareTasks(before, after, wall, allowChurn = false) {
  const ticks = new Map(before.map(task => [task.identity, task.ticks]));
  const rates = after.map(task => {
    const used = delta(ticks.get(task.identity), task.ticks);
    return { pid: task.pid ?? task.id, tid: task.id, comm: task.comm, cpu: used == null ? null : used * 100 / CLK_TCK / wall };
  });
  if (!allowChurn && (before.length !== after.length || rates.some(task => task.cpu == null))) return null;
  return rates;
}

const total = rates => rates?.length ? rounded(rates.reduce((sum, task) => sum + task.cpu, 0)) : null;
const columns = ['label', 'at', 'seconds', 'containerCpu', 'dedicatedCpu', 'wineCpu', 'topThreadCpu',
  'topThread', 'hostStealPct', 'maxVcpuStealPct', 'throttledPeriods', 'throttledUsec', 'cpuPressurePct',
  'vehicles', 'effectiveCores'];
const csv = value => typeof value === 'string' ? '"' + value.replaceAll('"', '""') + '"' : (value ?? '');
if (format === 'csv') console.log(columns.join(','));
let previous = await snapshot();
const started = previous.at;
for (let offset = Math.min(interval, seconds); ; offset = Math.min(seconds, offset + interval)) {
  await delay(Math.max(0, started + offset * 1000 - performance.now()));
  const current = await snapshot();
  const wall = (current.at - previous.at) / 1000;
  const used = delta(previous.containerNs, current.containerNs);
  const pressure = delta(previous.pressureUsec, current.pressureUsec);
  const busyThreads = compareTasks(previous.threads, current.threads, wall, true)
    .filter(thread => thread.cpu != null).sort((a, b) => b.cpu - a.cpu);
  const top = busyThreads[0];
  const steal = Object.fromEntries([...current.hostCpu].flatMap(([name, cpu]) => {
    const old = previous.hostCpu.get(name);
    const ticks = delta(old?.total, cpu.total);
    const lost = delta(old?.steal, cpu.steal);
    return ticks && lost != null ? [[name, rounded(lost * 100 / ticks)]] : [];
  }));
  const perVcpu = Object.entries(steal).filter(([cpu]) => cpu !== 'cpu').map(([, rate]) => rate);
  const row = {
    label, at: new Date().toISOString(), seconds: rounded(wall),
    containerCpu: used == null ? null : rounded(used / 1e9 * 100 / wall),
    dedicatedCpu: total(compareTasks(previous.dedicated, current.dedicated, wall)),
    wineCpu: total(compareTasks(previous.wine, current.wine, wall)),
    topThreadCpu: top ? rounded(top.cpu) : null, topThread: top?.comm ?? null,
    hostStealPct: steal.cpu ?? null, maxVcpuStealPct: perVcpu.length ? Math.max(...perVcpu) : null,
    throttledPeriods: delta(previous.throttled, current.throttled),
    throttledUsec: delta(previous.throttleUsec, current.throttleUsec),
    cpuPressurePct: pressure == null ? null : rounded(pressure / 1e6 * 100 / wall),
    vehicles: current.vehicles, effectiveCores: capacity.effectiveCores,
  };
  console.log(format === 'csv' ? columns.map(key => csv(row[key])).join(',') : JSON.stringify({
    ...row, stealByCpu: steal, busiestThreads: busyThreads.slice(0, 8), dedicatedPids: current.dedicated.map(task => task.id),
  }));
  if (offset >= seconds) break;
  previous = current;
}
