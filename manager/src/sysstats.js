// CPU and memory: of the server process (from /proc/<pid>) and of the container (cgroup v1 or v2), plus
// the memory of the host machine (/proc/meminfo: with Docker Desktop it is the WSL2 VM). They help
// understand during races whether lag comes from CPU or RAM at the limit. Linux only: null elsewhere.
// CPU as a percentage of one core (100% = one full core), like "docker stats" and top.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverCgroups, readCpuCapacity, readText } from './cgroups.js';

export const CLK_TCK = 100; // getconf CLK_TCK in the container (Linux x86-64: always 100)

// /proc/<pid>/stat: the fields after the name in parentheses (which may contain spaces)
export function parseProcStat(text) {
  const close = text.lastIndexOf(')');
  const rest = text.slice(close + 2).split(' ');
  // rest[0] is field 3 (state): utime and stime are fields 14 and 15
  return {
    comm: text.slice(text.indexOf('(') + 1, close),
    group: Number(rest[2]),
    ticks: Number(rest[11]) + Number(rest[12]),
    startTicks: Number(rest[19]),
  };
}

// Linux truncates comm to 15 bytes. If Wine has not set it, check the first argument only.
export const isDedicatedName = name => /^rfactor2 dedica(?:ted(?:\.exe)?)?$/i.test(name);
export async function isDedicatedProcess(procDir, comm) {
  if (isDedicatedName(comm)) return true;
  const cmdline = await readText(path.join(procDir, 'cmdline'));
  return isDedicatedName(cmdline?.split('\0', 1)[0].split(/[/\\]/).at(-1));
}

export const parseRssKb = status => Number(status.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1] ?? NaN);

export function parseMeminfo(text) {
  const kb = k => Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? NaN) * 1024;
  return { total: kb('MemTotal'), available: kb('MemAvailable') };
}

const statValue = (text, key) => Number(text?.match(new RegExp(`^${key} (\\d+)`, 'm'))?.[1] ?? NaN);

// Container memory like "docker stats" (usage minus inactive file cache) and CPU used in ns
export async function readCgroup(root = '/sys/fs/cgroup', locations) {
  if (!locations) {
    return await readCgroup(root, { unified: { dir: root } }) ?? readCgroup(root, {
      memory: { dir: path.join(root, 'memory') }, cpuacct: { dir: path.join(root, 'cpuacct') },
    });
  }
  const uniform = locations.unified?.dir;
  const memory = locations.memory?.dir;
  const accounting = locations.cpuacct?.dir;
  const [usage, stat, cpu] = await Promise.all([
    memory ? readText(path.join(memory, 'memory.usage_in_bytes')) : uniform && readText(path.join(uniform, 'memory.current')),
    (memory ?? uniform) && readText(path.join(memory ?? uniform, 'memory.stat')),
    accounting ? readText(path.join(accounting, 'cpuacct.usage')).then(text => text == null ? null : Number(text))
      : uniform && readText(path.join(uniform, 'cpu.stat')).then(text => statValue(text, 'usage_usec') * 1000),
  ]);
  if (!usage && !Number.isFinite(cpu)) return null;
  return {
    memory: usage ? Math.max(0, Number(usage) - (statValue(stat, memory ? 'total_inactive_file' : 'inactive_file') || 0)) : null,
    cpuNs: Number.isFinite(cpu) ? cpu : null,
  };
}

// CPU in % of one core between two readings of a cumulative counter (in CPU seconds)
export const cpuPercent = (prev, cur) => {
  if (!prev || cur.cpu < prev.cpu || cur.startTicks !== prev.startTicks) return null;
  const wall = (cur.at - prev.at) / 1000;
  return wall > 0 ? Math.max(0, Math.round(((cur.cpu - prev.cpu) / wall) * 1000) / 10) : null;
};

// Sampler for a process: at every sample() the CPU since the last reading and the resident memory
export class ProcessSampler {
  constructor(pid, { proc = '/proc', dedicated = false } = {}) {
    this.pid = pid;
    this.proc = proc;
    this.dedicated = dedicated;
    this.prev = null;
  }

  async sample() {
    if (process.platform !== 'linux' && this.proc === '/proc') return null;
    try {
      const dir = path.join(this.proc, String(this.pid));
      const [stat, status] = await Promise.all([
        fs.readFile(path.join(dir, 'stat'), 'utf8'), fs.readFile(path.join(dir, 'status'), 'utf8'),
      ]);
      const { ticks, startTicks, comm } = parseProcStat(stat);
      if (!Number.isFinite(ticks) || !Number.isFinite(startTicks)) return null;
      if (this.dedicated && !(await isDedicatedProcess(dir, comm))) return null;
      const cur = { at: performance.now(), cpu: ticks / CLK_TCK, startTicks };
      const cpu = cpuPercent(this.prev, cur);
      this.prev = cur;
      return { cpu, rss: parseRssKb(status) * 1024 };
    } catch {
      return null; // process ended
    }
  }
}

// Container and machine: container CPU in % of one core, available cores, memory
export class SystemSampler {
  constructor({ cgroupRoot, meminfo = '/proc/meminfo' } = {}) {
    this.cgroupRoot = cgroupRoot;
    this.meminfo = meminfo;
    this.prev = null;
  }

  async sample() {
    if (process.platform !== 'linux' && this.meminfo === '/proc/meminfo') return null;
    const locations = this.cgroupRoot ? undefined : await (this.locations ??= discoverCgroups());
    const [cg, mem, cpuCapacity] = await Promise.all([
      readCgroup(this.cgroupRoot, locations),
      fs.readFile(this.meminfo, 'utf8').then(parseMeminfo).catch(() => null),
      readCpuCapacity(locations ?? {}),
    ]);
    let cpu = null;
    if (cg?.cpuNs != null) {
      const cur = { at: performance.now(), cpu: cg.cpuNs / 1e9 };
      cpu = cpuPercent(this.prev, cur);
      this.prev = cur;
    }
    return {
      cores: os.cpus().length,
      cpuCapacity,
      container: cg ? { memory: cg.memory, cpu } : null,
      host: mem,
    };
  }
}
