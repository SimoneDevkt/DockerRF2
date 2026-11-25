// CPU and memory: of the server process (from /proc/<pid>) and of the container (cgroup v1 or v2), plus
// the memory of the host machine (/proc/meminfo: with Docker Desktop it is the WSL2 VM). They help
// understand during races whether lag comes from CPU or RAM at the limit. Linux only: null elsewhere.
// CPU as a percentage of one core (100% = one full core), like "docker stats" and top.
import fs from 'node:fs/promises';
import os from 'node:os';

const CLK_TCK = 100; // getconf CLK_TCK in the container (Linux x86-64: always 100)

// /proc/<pid>/stat: the fields after the name in parentheses (which may contain spaces)
export function parseProcStat(text) {
  const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
  // rest[0] is field 3 (state): utime and stime are fields 14 and 15
  return { ticks: Number(rest[11]) + Number(rest[12]) };
}

export const parseRssKb = status => Number(status.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1] ?? NaN);

export function parseMeminfo(text) {
  const kb = k => Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? NaN) * 1024;
  return { total: kb('MemTotal'), available: kb('MemAvailable') };
}

const readNum = async file => Number((await fs.readFile(file, 'utf8')).trim());
const statValue = (text, key) => Number(text.match(new RegExp(`^${key} (\\d+)`, 'm'))?.[1] ?? NaN);

// Container memory like "docker stats" (usage minus inactive file cache) and CPU used in ns
export async function readCgroup(root = '/sys/fs/cgroup') {
  try { // cgroup v2
    const [current, stat, cpu] = await Promise.all([
      readNum(`${root}/memory.current`), fs.readFile(`${root}/memory.stat`, 'utf8'), fs.readFile(`${root}/cpu.stat`, 'utf8'),
    ]);
    return { memory: current - (statValue(stat, 'inactive_file') || 0), cpuNs: statValue(cpu, 'usage_usec') * 1000 };
  } catch { /* v1 */ }
  try {
    const [usage, stat, cpuNs] = await Promise.all([
      readNum(`${root}/memory/memory.usage_in_bytes`), fs.readFile(`${root}/memory/memory.stat`, 'utf8'), readNum(`${root}/cpuacct/cpuacct.usage`),
    ]);
    return { memory: usage - (statValue(stat, 'total_inactive_file') || 0), cpuNs };
  } catch {
    return null;
  }
}

// CPU in % of one core between two readings of a cumulative counter (in CPU seconds)
const cpuPercent = (prev, cur) => {
  if (!prev) return null;
  const wall = (cur.at - prev.at) / 1000;
  return wall > 0 ? Math.max(0, Math.round(((cur.cpu - prev.cpu) / wall) * 1000) / 10) : null;
};

// Sampler for a process: at every sample() the CPU since the last reading and the resident memory
export class ProcessSampler {
  constructor(pid, { proc = '/proc' } = {}) {
    this.pid = pid;
    this.proc = proc;
    this.prev = null;
  }

  async sample() {
    if (process.platform !== 'linux' && this.proc === '/proc') return null;
    try {
      const [stat, status] = await Promise.all([
        fs.readFile(`${this.proc}/${this.pid}/stat`, 'utf8'), fs.readFile(`${this.proc}/${this.pid}/status`, 'utf8'),
      ]);
      const cur = { at: Date.now(), cpu: parseProcStat(stat).ticks / CLK_TCK };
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
  constructor({ cgroupRoot = '/sys/fs/cgroup', meminfo = '/proc/meminfo' } = {}) {
    this.cgroupRoot = cgroupRoot;
    this.meminfo = meminfo;
    this.prev = null;
  }

  async sample() {
    if (process.platform !== 'linux' && this.meminfo === '/proc/meminfo') return null;
    const [cg, mem] = await Promise.all([
      readCgroup(this.cgroupRoot),
      fs.readFile(this.meminfo, 'utf8').then(parseMeminfo).catch(() => null),
    ]);
    let cpu = null;
    if (cg) {
      const cur = { at: Date.now(), cpu: cg.cpuNs / 1e9 };
      cpu = cpuPercent(this.prev, cur);
      this.prev = cur;
    }
    return {
      cores: os.cpus().length,
      container: cg ? { memory: cg.memory, cpu } : null,
      host: mem,
    };
  }
}
