import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { listMods, listPackages, patchMultiplayerRaw, readMultiplayerRaw } from './rf2Files.js';
import { compareVersions, listComponents, masFilesOf, parseManifest } from './modbuilder.js';
import { packageReceipts } from './package-receipts.js';
import { E } from './i18n.js';

const SECTION = 'Multiplayer Server Options';
const KEY = 'Enable Autodownloads';
const pendingProbes = new Map();

function nativeSetting(doc) {
  const value = doc[SECTION]?.[KEY];
  return typeof value === 'boolean' ? value : null;
}

function probe(port) {
  if (pendingProbes.has(port)) return pendingProbes.get(port);
  const pending = new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = result => { socket.destroy(); resolve(result); };
    socket.setTimeout(800, () => finish('timeout'));
    socket.once('connect', () => finish('reachable'));
    socket.once('error', () => finish('unreachable'));
  }).finally(() => pendingProbes.delete(port));
  pendingProbes.set(port, pending);
  return pending;
}

const field = (section, key) => section?.entries.find(([k]) => k === key)?.[1];
const signed = section => field(section, 'Signature')?.toLowerCase();

async function localMas(component) {
  if (!component) return null;
  let declared;
  try { declared = masFilesOf(component.section); } catch { return null; }
  if (!declared.length) return null;
  const names = new Set((await fs.readdir(component.dir, { withFileTypes: true }))
    .filter(f => f.isFile()).map(f => f.name.toLowerCase()));
  return { present: declared.filter(m => names.has(m.file.toLowerCase())).length, total: declared.length };
}

export async function inspectGetMod(config, running) {
  const { installDir, profile } = config;
  const [doc, mods, installed, packages] = await Promise.all([
    readMultiplayerRaw(installDir, profile).catch(e => { if (e.code === 'ENOENT') return {}; throw e; }),
    listMods(installDir), listComponents(installDir), listPackages(installDir),
  ]);
  const port = doc['Multiplayer General Options']?.['HTTP Server Port'];
  const mod = mods.filter(m => m.name === config.mod).sort((a, b) => compareVersions(b.version, a.version))[0];
  const manifest = mod ? parseManifest(await fs.readFile(path.join(installDir, 'Manifests', mod.file), 'latin1')) : [];
  const packageFiles = packages.map(p => p.file);
  const receipts = mod ? await packageReceipts(installDir, packageFiles) : [];
  const knownPackages = (kind, name, version, signature) => signature ? receipts.filter(r =>
    r.kind === kind && r.name === name && (!version || r.version === version) && r.signature === signature)
    .map(({ file, workshopId }) => ({ file, workshopId })) : [];
  const components = await Promise.all((mod?.components ?? []).map(async ({ name, version, type }) => {
    const versions = installed.filter(c => c.kind === type && c.name === name);
    const component = versions.find(c => c.version === version);
    const reference = manifest.find(section => section.type === 'Component' && field(section, 'Name') === name && field(section, 'Version') === version);
    const baseSignature = (field(reference, 'BaseSignature') ?? field(component?.section, 'BaseSignature'))?.toLowerCase();
    const base = baseSignature && versions.find(c => c !== component && signed(c.section) === baseSignature);
    const referenceSignature = signed(reference), installedSignature = signed(component?.section);
    const [mas, baseMas] = await Promise.all([localMas(component), localMas(base)]);
    return { name, version, installedManifest: !!component, mas,
      signatureMatches: referenceSignature && installedSignature ? referenceSignature === installedSignature : null,
      packages: knownPackages(type, name, version, referenceSignature),
      base: baseSignature ? { signature: baseSignature, version: base?.version ?? null, mas: baseMas,
        packages: knownPackages(type, name, base?.version, baseSignature) } : null };
  }));
  return { enabled: nativeSetting(doc), port: port ?? null, configuredPort: config.httpPort,
    localTcp: running && Number.isInteger(port) && port > 0 && port <= 65535 ? await probe(port) : 'unverified',
    mod: mod ? { name: mod.name, version: mod.version,
      packages: knownPackages('mod', mod.name, mod.version, signed(manifest.find(s => s.type === 'Mod'))) } : null,
    components, packages: packageFiles };
}

export async function writeGetMod(installDir, profile, enabled) {
  if (typeof enabled !== 'boolean') throw E('Valore GetMod non valido', 'Invalid GetMod value');
  const setting = nativeSetting(await readMultiplayerRaw(installDir, profile));
  if (setting === null) throw E('Opzione GetMod assente o non supportata nel profilo', 'GetMod option is missing or unsupported in this profile');
  if (setting !== enabled) await patchMultiplayerRaw(installDir, profile, { [SECTION]: { [KEY]: enabled } });
}
