import fs from 'node:fs/promises';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { discoverCgroups, readText } from './cgroups.js';
import { CLK_TCK, cpuPercent, isDedicatedName, isDedicatedProcess, parseProcStat, parseRssKb } from './sysstats.js';

export const POLL_ENDPOINTS = ['sessionInfo', 'standings', 'chat'];
export const PERF_INTERVAL_MS = 15000;
const WINDOW_SIZE = 120;
const THREAD_LIMIT = 256;
const TOP_COUNT = 8;

function latencySummary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { samples: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99) };
}

export class PollMetrics {
  inFlight = 0;
  peakInFlight = 0;
  batches = 0;
  lastBatchMs = null;
  endpoints = Object.fromEntries(POLL_ENDPOINTS.map(name => [name, {
    ok: 0, timeout: 0, aborted: 0, failed: 0, lastMs: null, successfulMs: [],
  }]));

  async run(call) {
    const started = performance.now();
    this.peakInFlight = Math.max(this.peakInFlight, ++this.inFlight);
    try {
      return await Promise.allSettled(POLL_ENDPOINTS.map(async name => {
        const stats = this.endpoints[name];
        const at = performance.now();
        try {
          const data = await call(name);
          stats.successfulMs[stats.ok++ % WINDOW_SIZE] = performance.now() - at;
          return data;
        } catch (error) {
          if (error?.name === 'TimeoutError') stats.timeout++;
          else if (error?.name === 'AbortError') stats.aborted++;
          else stats.failed++;
          throw error;
        } finally {
          stats.lastMs = performance.now() - at;
        }
      }));
    } finally {
      this.inFlight--;
      this.batches++;
      this.lastBatchMs = performance.now() - started;
    }
  }

  snapshot() {
    const { inFlight, peakInFlight, batches, lastBatchMs } = this;
    const endpoints = Object.fromEntries(Object.entries(this.endpoints).map(([name, { successfulMs, ...stats }]) => [
      name, { ...stats, ...latencySummary(successfulMs) },
    ]));
    return { inFlight, peakInFlight, batches, lastBatchMs, endpoints };
  }
}

async function scanTasks(dir, { limit = Infinity, keep = () => true } = {}) {
  const names = await fs.readdir(dir).catch(() => null);
  if (!names) return null;
  const ids = names.filter(name => /^\d+$/.test(name));
  const tasks = new Map();
  const count = Math.min(ids.length, limit);
  for (let start = 0; start < count; start += 16) {
    const batch = await Promise.all(ids.slice(start, Math.min(start + 16, count)).map(async name => {
      const text = await readText(path.join(dir, name, 'stat'));
      if (!text) return null;
      const stat = parseProcStat(text);
      return Number.isFinite(stat.ticks) && Number.isFinite(stat.startTicks) ? { pid: Number(name), ...stat } : null;
    }));
    for (const task of batch) if (task && keep(task)) tasks.set(task.pid, task);
  }
  return { tasks, listed: ids.length };
}

const isWineServer = name => /^wineserver(?:32|64)?$/i.test(name);
const busiest = stats => stats.sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1) || a.pid - b.pid).slice(0, TOP_COUNT);

function taskUsage(task, at, previous, next) {
  const cur = { at, cpu: task.ticks / CLK_TCK, startTicks: task.startTicks };
  next.set(task.pid, cur);
  return { pid: task.pid, comm: task.comm, cpu: cpuPercent(previous?.get(task.pid), cur), cpuSeconds: cur.cpu };
}

const kvNumbers = text => Object.fromEntries([...text.matchAll(/^(\w+)\s+(\d+)$/gm)].map(([, key, value]) => [key, Number(value)]));

function parsePressure(text) {
  if (!text) return null;
  const rows = [...text.matchAll(/^(some|full) avg10=(\S+) avg60=(\S+) avg300=(\S+) total=(\d+)$/gm)];
  return rows.length ? Object.fromEntries(rows.map(([, kind, avg10, avg60, avg300, total]) => [
    kind, { avg10: Number(avg10), avg60: Number(avg60), avg300: Number(avg300), totalUsec: Number(total) },
  ])) : null;
}

async function linuxPressure(proc, locations, resource) {
  const unified = locations.unified?.dir;
  const group = unified && parsePressure(await readText(path.join(unified, `${resource}.pressure`)));
  if (group) return { scope: 'cgroup', ...group };
  const system = parsePressure(await readText(path.join(proc, 'pressure', resource)));
  return system ? { scope: 'system', ...system } : null;
}

async function cgroupEvents(locations) {
  const v1 = locations.cpu?.dir;
  const unified = locations.unified?.dir;
  const cpu = v1 ?? unified;
  const [rawCpu, rawMemory] = await Promise.all([
    cpu && readText(path.join(cpu, 'cpu.stat')),
    !locations.memory && unified && readText(path.join(unified, 'memory.events')),
  ]);
  const stats = rawCpu ? kvNumbers(rawCpu) : {};
  return {
    throttling: stats.nr_periods == null ? null : {
      periods: stats.nr_periods,
      throttledPeriods: stats.nr_throttled ?? null,
      throttledUsec: v1 && stats.throttled_time != null ? stats.throttled_time / 1000 : stats.throttled_usec ?? null,
    },
    memoryEvents: rawMemory ? kvNumbers(rawMemory) : null,
  };
}

// Exclusive to the diagnostic sampler. Ordinary polling never reads thread stats or smaps.
export class DiagnosticSampler {
  constructor({ proc = '/proc', locations } = {}) {
    this.proc = proc;
    this.linux = process.platform === 'linux' || proc !== '/proc';
    this.locations = locations ?? (this.linux ? discoverCgroups() : {});
    this.loop = monitorEventLoopDelay({ resolution: 20 });
    this.loop.enable();
    this.prevManager = null;
    this.prevWine = new Map();
    this.prevDedicated = new Map();
  }

  close() { this.loop.disable(); }

  async sample(instances) {
    const started = performance.now();
    const prev = this.prevManager;
    const cpu = process.cpuUsage();
    const cur = { at: started, cpu: (cpu.user + cpu.system) / 1e6 };
    this.prevManager = cur;
    const delay = this.loop.count ? {
      p50Ms: this.loop.percentile(50) / 1e6, p95Ms: this.loop.percentile(95) / 1e6, p99Ms: this.loop.percentile(99) / 1e6,
    } : null;
    this.loop.reset();
    const manager = { cpu: cpuPercent(prev, cur), cpuSeconds: cur.cpu, rssBytes: process.memoryUsage.rss(), eventLoopDelay: delay };
    const current = instances.map(({ config, status, proc, pollMetrics }) => ({
      id: config.id, status, launcherPid: proc?.pid ?? null, dedicated: null, poll: pollMetrics.snapshot(),
    }));
    const linux = this.linux ? await this.sampleLinux(current) : null;
    return { at: new Date().toISOString(), intervalMs: prev ? started - prev.at : null, sampleMs: performance.now() - started, manager, instances: current, linux };
  }

  async sampleLinux(instances) {
    const locations = await this.locations;
    const launchers = new Set(instances.map(instance => instance.launcherPid));
    const [processes, events, ...pressure] = await Promise.all([
      scanTasks(this.proc, { keep: task => launchers.has(task.pid) || isWineServer(task.comm) || isDedicatedName(task.comm) }),
      cgroupEvents(locations),
      ...['cpu', 'memory', 'io'].map(resource => linuxPressure(this.proc, locations, resource)),
    ]);
    const at = performance.now();
    const tasks = processes?.tasks ?? new Map();
    const wine = new Map();
    const wineserver = [...tasks.values()].filter(task => isWineServer(task.comm)).map(task => taskUsage(task, at, this.prevWine, wine));
    this.prevWine = wine;

    const dedicated = new Map();
    for (const instance of instances) {
      const launcher = tasks.get(instance.launcherPid);
      let target = null;
      if (launcher && await isDedicatedProcess(path.join(this.proc, String(launcher.pid)), launcher.comm)) target = launcher;
      else if (launcher) {
        const matches = [...tasks.values()].filter(task => task.group === launcher.group && isDedicatedName(task.comm));
        if (matches.length === 1) target = matches[0];
      }
      instance.dedicated = target ? await this.sampleDedicated(instance.id, target, at, dedicated) : null;
    }
    this.prevDedicated = dedicated;
    return { ...events, pressure: { cpu: pressure[0], memory: pressure[1], io: pressure[2] },
      wineserver: processes ? { found: wineserver.length, processes: busiest(wineserver) } : null };
  }

  async sampleDedicated(id, target, at, next) {
    const dir = path.join(this.proc, String(target.pid));
    const [status, smaps, threads] = await Promise.all([
      readText(path.join(dir, 'status')), readText(path.join(dir, 'smaps_rollup')),
      scanTasks(path.join(dir, 'task'), { limit: THREAD_LIMIT }),
    ]);
    const previous = this.prevDedicated.get(id);
    const procs = new Map();
    const currentThreads = new Map();
    const usage = taskUsage(target, at, previous?.procs, procs);
    const threadStats = threads && [...threads.tasks.values()].map(thread =>
      taskUsage(thread, at, previous?.threads, currentThreads));
    next.set(id, { procs, threads: currentThreads });
    const rss = status ? parseRssKb(status) : NaN;
    const pss = smaps?.match(/^Pss:\s+(\d+)\s+kB/m)?.[1];
    return {
      ...usage, rssBytes: Number.isFinite(rss) ? rss * 1024 : null, pssBytes: pss == null ? null : Number(pss) * 1024,
      cpusAllowed: status?.match(/^Cpus_allowed_list:\s+([^\n]+)$/m)?.[1].trim() ?? null,
      threads: threadStats && { listed: threads.listed, sampled: threadStats.length, busiest: busiest(threadStats) },
    };
  }
}
