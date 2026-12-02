// Removal of installed content (Content tab): tracks and cars (components) and mods.
// ModMgr has no command-line uninstall: rF2 finds content by scanning the folders, so deleting the
// files ModMgr created is enough:
//   component  Installed/<Locations|Vehicles>/<name>/<version>/   (.mft manifest and .mas files)
//   mod        Manifests/<name>_<ver>.mft and Installed/rFm/<file named by RFM= in the manifest>
// On request the package they were installed from in Packages/ is deleted too.
import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, listMods } from './rf2Files.js';
import { listComponents, parseManifest } from './modbuilder.js';
import { E } from './i18n.js';

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// Installed mods using the component (same name and version)
export const modsUsing = (mods, c) => mods.filter(m => m.components.some(x => same(x.name, c.name) && x.version === c.version));

const field = (section, key) => section.entries.find(([k]) => k === key)?.[1];

async function modsUsingBase(installDir, mods, component) {
  const signature = field(component.section, 'Signature')?.toLowerCase();
  if (!signature) return [];
  const matches = [];
  for (const mod of mods.filter(m => m.components.some(c => c.type === component.kind && same(c.name, component.name)))) {
    const text = await fs.readFile(path.join(installDir, 'Manifests', mod.file), 'latin1');
    if (parseManifest(text).some(s => s.type === 'Component' && same(field(s, 'Name'), component.name) &&
        field(s, 'Type') === field(component.section, 'Type') && field(s, 'BaseSignature')?.toLowerCase() === signature)) matches.push(mod);
  }
  return matches;
}

// A component's package in Packages/: <name>_v<version>.rfcmp (the name used by Studio 397 and the Workshop)
async function componentPackage(installDir, c) {
  const want = `${c.name}_v${c.version}.rfcmp`;
  const dir = path.join(installDir, 'Packages');
  try { return (await fs.readdir(dir)).find(f => same(f, want)) ?? null; } catch { return null; }
}

/**
 * Removes a version of a track or car. Refused if an installed mod uses it: the mod must be removed
 * first (or the component kept). alsoPackage: also deletes the .rfcmp in Packages/.
 */
export async function removeComponent(installDir, { kind, name, version }, { alsoPackage = false } = {}) {
  const c = (await listComponents(installDir)).find(x => x.kind === kind && x.name === name && x.version === version);
  if (!c) throw E(`Componente non trovato: ${name} v${version}`, `Component not found: ${name} v${version}`, { status: 404 });
  const mods = await listMods(installDir);
  const users = [...new Set([...modsUsing(mods, c), ...await modsUsingBase(installDir, mods, c)])];
  if (users.length) {
    const list = users.map(m => `${m.name} v${m.version}`).join(', ');
    throw E(`${name} v${version} è usato dalle mod: ${list}. Rimuovi prima quelle mod.`,
      `${name} v${version} is used by the mods: ${list}. Remove those mods first.`, { status: 409 });
  }
  // the folder must really be under Installed/: no odd paths from a manifest
  const installed = path.resolve(installDir, 'Installed') + path.sep;
  if (!path.resolve(c.dir).startsWith(installed)) throw E('Percorso del componente non valido', 'Invalid component path');
  await fs.rm(c.dir, { recursive: true, force: true });
  const parent = path.dirname(c.dir);
  if (!(await fs.readdir(parent).catch(() => ['?'])).length) await fs.rmdir(parent).catch(() => {});
  let pkg = null;
  if (alsoPackage && (pkg = await componentPackage(installDir, c))) await fs.rm(path.join(installDir, 'Packages', pkg), { force: true });
  return { removed: `${name} v${version}`, package: pkg };
}

/**
 * Removes a mod (manifest and .mas). inUse(mod) tells whether it is a server's current mod: in that
 * case it is refused. alsoPackage: if no version is left, also deletes Packages/<name>.rfmod.
 */
export async function removeMod(installDir, file, { alsoPackage = false, inUse = () => null } = {}) {
  const mods = await listMods(installDir);
  const mod = mods.find(m => m.file === file);
  if (!mod) throw E(`Mod non trovata: ${file}`, `Mod not found: ${file}`, { status: 404 });
  const user = inUse(mod, mods);
  if (user) {
    throw E(`${mod.name} v${mod.version} è la mod del server "${user}": scegli un altro evento prima di rimuoverla`,
      `${mod.name} v${mod.version} is the mod of server "${user}": choose another event before removing it`, { status: 409 });
  }
  const manifest = path.join(installDir, 'Manifests', path.basename(mod.file));
  const text = await fs.readFile(manifest, 'utf8');
  const rfm = text.match(/^RFM=(.+?\.mas)\b/mi)?.[1];
  if (rfm) await fs.rm(path.join(installDir, 'Installed', 'rFm', path.basename(rfm.trim())), { force: true });
  await fs.rm(manifest, { force: true });
  let pkg = null;
  const others = mods.filter(m => m !== mod && same(m.name, mod.name));
  if (alsoPackage && !others.length) {
    const f = path.join(installDir, 'Packages', `${mod.name}.rfmod`);
    if (await exists(f)) { await fs.rm(f, { force: true }); pkg = path.basename(f); }
  }
  return { removed: `${mod.name} v${mod.version}`, package: pkg };
}
