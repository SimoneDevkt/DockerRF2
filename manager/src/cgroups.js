import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const readText = file => fs.readFile(file, 'utf8').catch(() => null);

const unescapeField = field => field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));

// Paths in /proc/self/cgroup are relative to the cgroup namespace. Match them to the
// corresponding mount, including mounts rooted at a subtree of the hierarchy.
export function parseCgroupLocations(membership, mountinfo) {
  const groups = new Map();
  for (const line of membership.trim().split('\n')) {
    const match = line.match(/^\d+:([^:]*):(\/.*)$/);
    if (!match) continue;
    for (const controller of match[1].split(',')) groups.set(controller || 'unified', match[2]);
  }
  const locations = {};
  for (const line of mountinfo.trim().split('\n')) {
    const [mount, fsInfo] = line.split(' - ');
    const [type, , options] = fsInfo?.split(' ') ?? [];
    if (type !== 'cgroup' && type !== 'cgroup2') continue;
    const [, , , rawRoot, rawMount] = mount.split(' ');
    const root = unescapeField(rawRoot);
    const mountPoint = unescapeField(rawMount);
    const controllers = type === 'cgroup2' ? ['unified'] : options.split(',');
    for (const controller of controllers) {
      if (!['unified', 'cpu', 'cpuacct', 'memory'].includes(controller)) continue;
      const group = groups.get(controller);
      if (!group) continue;
      const relative = path.posix.relative(root, group);
      if (group !== '/' && (relative === '..' || relative.startsWith('../'))) continue;
      if (locations[controller]?.root.length >= root.length) continue;
      const dir = group === '/' ? mountPoint : path.posix.join(mountPoint, relative);
      locations[controller] = { dir, mountPoint, root };
    }
  }
  return locations;
}

export async function discoverCgroups() {
  const [membership, mountinfo] = await Promise.all([readText('/proc/self/cgroup'), readText('/proc/self/mountinfo')]);
  return membership && mountinfo ? parseCgroupLocations(membership, mountinfo) : {};
}

export async function readCpuCapacity(locations, affinity = os.availableParallelism()) {
  // Hybrid mounts may have the CPU controller exclusively on v1.
  const cpu = locations.cpu ?? locations.unified;
  const files = locations.cpu ? ['cpu.cfs_quota_us', 'cpu.cfs_period_us'] : ['cpu.max'];
  let quotaCores = null;
  let quotaReadable = false;
  for (let dir = cpu?.dir; dir;) {
    const contents = await Promise.all(files.map(file => readText(path.join(dir, file))));
    const [max, period] = contents.filter(Boolean).join(' ').trim().split(/\s+/);
    if (Number(period) > 0 && (max === 'max' || max === '-1' || Number(max) > 0)) {
      quotaReadable = true;
      if (Number(max) > 0) quotaCores = Math.min(quotaCores ?? Infinity, Number(max) / Number(period));
    }
    const parent = path.dirname(dir);
    if (dir === cpu.mountPoint || parent === dir) break;
    dir = parent;
  }
  return { affinity, quotaCores, quotaReadable, effectiveCores: Math.min(affinity, quotaCores ?? Infinity) };
}
