import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { debuglog } from 'node:util';
import { installPackage } from './modmgr.js';
import { listComponents, masFilesOf, parseManifest } from './modbuilder.js';
import { listMods } from './rf2Files.js';

const debug = debuglog('rf2-getmod');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const validFile = file => typeof file === 'string' && !/[\\/:\0]/.test(file) && /\.(rfcmp|rfmod)$/i.test(file);
const location = root => path.join(root, '.rf2-manager-package-receipts');
const receiptFile = (dir, file) => path.join(dir, `${hash(file)}.json`);
const field = (section, key) => section?.entries.find(([k]) => k === key)?.[1];
const identity = ({ kind, name, version, signature }) => JSON.stringify([kind, name, version, signature]);

// Replacements invalidate old observations. Read just the prefix, so inspecting an event
// never has to read potentially multi-gigabyte packages in full.
async function stamp(root, file) {
  const filePath = path.join(root, 'Packages', file);
  const st = await fs.lstat(filePath);
  if (!st.isFile()) return null;
  const fd = await fs.open(filePath, 'r');
  try {
    const bytes = Buffer.alloc(256);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    return JSON.stringify([st.size, st.mtimeMs, st.ctimeMs, st.ino, hash(bytes.subarray(0, bytesRead))]);
  } finally { await fd.close(); }
}

async function snapshot(installDir, mod) {
  if (!mod) return (await listComponents(installDir)).map(({ kind, name, version, section, dir }) =>
    ({ kind, name, version, signature: field(section, 'Signature')?.toLowerCase(), section, dir }));
  return Promise.all((await listMods(installDir)).map(async ({ name, version, file }) => {
    const section = parseManifest(await fs.readFile(path.join(installDir, 'Manifests', file), 'latin1')).find(s => s.type === 'Mod');
    return { kind: 'mod', name, version, signature: field(section, 'Signature')?.toLowerCase(), section };
  }));
}

async function hasAssets(installDir, item) {
  if (item.kind === 'mod') {
    const rfm = field(item.section, 'RFM')?.match(/^([^\\/:]+\.mas)\s+[a-f0-9]{64}$/i)?.[1];
    return !!rfm && (await fs.lstat(path.join(installDir, 'Installed', 'rFm', rfm)).catch(() => null))?.isFile();
  }
  const files = new Set((await fs.readdir(item.dir, { withFileTypes: true })).filter(f => f.isFile()).map(f => f.name.toLowerCase()));
  return masFilesOf(item.section).some(mas => files.has(mas.file.toLowerCase()));
}

async function save(installDir, file, receipt) {
  const dir = location(installDir);
  await fs.mkdir(dir, { recursive: true });
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Invalid package receipt directory');
  const target = receiptFile(dir, file);
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(receipt), { flag: 'wx' });
    await fs.rename(temp, target);
  } finally { await fs.unlink(temp).catch(() => {}); }
}

export async function installTrackedPackage(installDir, file, { install = installPackage, workshopId } = {}) {
  const mod = /\.rfmod$/i.test(file);
  let observation;
  if (validFile(file)) {
    try { observation = { stamp: await stamp(installDir, file), before: await snapshot(installDir, mod) }; }
    catch (e) { debug('Could not inspect package before ModMgr: %s', e.message); }
  }
  const result = await install(installDir, file);
  if (result.code !== 0) return { ...result, installation: 'failed' };
  const status = { ...result, installation: 'unverified' };
  if (!observation?.stamp) return status;
  try {
    const prior = new Set(observation.before.map(identity));
    const added = (await snapshot(installDir, mod)).filter(item => !prior.has(identity(item)));
    if (added.length !== 1 || observation.stamp !== await stamp(installDir, file)) return status;
    const [item] = added;
    const { kind, name, version, signature } = item;
    if (name && version && /^[a-f0-9]{64}$/.test(signature ?? '') && await hasAssets(installDir, item)) {
      status.installation = 'observed';
      await save(installDir, file, { kind, name, version, signature, file, stamp: observation.stamp, workshopId });
    }
  } catch (e) { debug('Could not record ModMgr observation: %s', e.message); }
  return status;
}

export async function packageReceipts(installDir, filenames) {
  const dir = location(installDir);
  if (!(await fs.lstat(dir).catch(() => null))?.isDirectory()) return [];
  const seen = new Set(await fs.readdir(dir));
  const receipts = [];
  for (const file of filenames.filter(validFile)) {
    const saved = receiptFile(dir, file);
    if (!seen.has(path.basename(saved))) continue;
    try {
      if (!(await fs.lstat(saved)).isFile()) continue;
      const { kind, name, version, signature, stamp: expected, workshopId } = JSON.parse(await fs.readFile(saved, 'utf8'));
      if (expected && expected === await stamp(installDir, file)) receipts.push({ kind, name, version, signature, file, workshopId });
    } catch (e) { debug('Package receipt unavailable: %s', e.message); }
  }
  return receipts;
}
