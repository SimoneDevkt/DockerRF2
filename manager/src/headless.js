// Running without a window (+ui=NONE) with the rf2hook DLL (headless/rf2hook.c).
//
// The DLL replaces Bin64/steam_api64.dll; the original is renamed steam_api64_rf2o.dll and the DLL
// forwards every Steam function to it. Steam updates overwrite steam_api64.dll: at the next start the
// DLL is installed again.
import fs from 'node:fs/promises';
import path from 'node:path';
import { E } from './i18n.js';

export const HOOK_DLL = process.env.RF2_HOOK_DLL ?? path.join(import.meta.dirname, '..', 'rf2hook', 'steam_api64.dll');
// Strings found only in our DLL (log message in DllMain; older builds of the DLL logged in Italian)
const MARKERS = [Buffer.from('rf2hook loaded'), Buffer.from('rf2hook caricato')];

const files = installDir => {
  const bin = path.join(installDir, 'Bin64');
  return { current: path.join(bin, 'steam_api64.dll'), original: path.join(bin, 'steam_api64_rf2o.dll') };
};

export const isHookDll = buf => MARKERS.some(m => buf.includes(m));

// Builds of the dedicated server exe that the DLL can modify: same BUILDS table as headless/rf2hook.c
// (timestamp and SizeOfImage of the PE header). With another build the DLL changes nothing and the
// headless server exits at once (empty event list): the build must be added to rf2hook.c first.
export const HOOK_BUILDS = [{ name: '1134', timestamp: 0x655b80d6, sizeOfImage: 0x411b000 }];

// Reads timestamp and SizeOfImage from the exe's PE header and compares them with HOOK_BUILDS.
export async function readExeBuild(installDir) {
  const fh = await fs.open(path.join(installDir, 'Bin64', 'rFactor2 Dedicated.exe'), 'r');
  try {
    const buf = Buffer.alloc(4096);
    await fh.read(buf, 0, buf.length, 0);
    const pe = buf.readUInt32LE(0x3c);
    if (buf.readUInt16LE(0) !== 0x5a4d || pe > buf.length - 0x60 || buf.readUInt32LE(pe) !== 0x4550) {
      throw E('Intestazione PE dell\'exe del server non valida', 'Invalid PE header in the server exe');
    }
    const timestamp = buf.readUInt32LE(pe + 8);
    const sizeOfImage = buf.readUInt32LE(pe + 24 + 56);
    const known = HOOK_BUILDS.find(b => b.timestamp === timestamp && b.sizeOfImage === sizeOfImage);
    return { timestamp, sizeOfImage, build: known?.name ?? null, supported: Boolean(known) };
  } finally {
    await fh.close();
  }
}

// Clear error, before starting, if the DLL does not support the installed exe (e.g. after an update)
export async function assertSupportedBuild(installDir) {
  const b = await readExeBuild(installDir);
  if (b.supported) return b;
  const id = `timestamp 0x${b.timestamp.toString(16)}, SizeOfImage 0x${b.sizeOfImage.toString(16)}`;
  const known = HOOK_BUILDS.map(x => x.name).join(', ');
  throw E(`Build del server non supportata dalla DLL rf2hook (${id}; supportate: ${known}). Senza la DLL il server ` +
    'senza interfaccia si chiude subito: va aggiunta la nuova build in headless/rf2hook.c.',
  `Server build not supported by the rf2hook DLL (${id}; supported: ${known}). Without the DLL the server ` +
    'closes right away: the new build has to be added to headless/rf2hook.c.');
}

async function readOrNull(file) {
  try { return await fs.readFile(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

async function replaceFile(file, data) {
  const tmp = `${file}.rf2tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

// Installs (or updates) the DLL. Returns 'installed' | 'updated' | 'unchanged'.
export async function installHook(installDir, dllPath = HOOK_DLL) {
  const ours = await readOrNull(dllPath);
  if (!ours) throw E(`DLL rf2hook non trovata (${dllPath}): serve per l'avvio senza interfaccia`, `rf2hook DLL not found (${dllPath}): it is needed to start without a window`);
  if (!isHookDll(ours)) throw E(`${dllPath} non è la DLL rf2hook`, `${dllPath} is not the rf2hook DLL`);
  const { current, original } = files(installDir);
  const cur = await readOrNull(current);
  if (!cur) throw E(`${current} non trovato: installazione del server incompleta?`, `${current} not found: incomplete server installation?`);
  if (!isHookDll(cur)) {
    // it is Steam's original (possibly just updated): keep it aside and install ours
    await fs.copyFile(current, original);
    await replaceFile(current, ours);
    return 'installed';
  }
  if (!(await readOrNull(original))) {
    throw E(`Manca ${path.basename(original)} (l'originale di Steam): verifica i file del server con steamcmd`,
      `${path.basename(original)} (the original from Steam) is missing: verify the server files with steamcmd`);
  }
  if (cur.equals(ours)) return 'unchanged';
  await replaceFile(current, ours);
  return 'updated';
}

// Events (EventName field of the .gdb files) passed to the DLL in RF2_EVENTS, in mod order.
export function headlessEvents(config) {
  const sm = config.serverMod;
  if (!sm || sm.name !== config.mod) {
    throw E('Senza interfaccia il server deve usare una mod creata dal manager (tab Eventi o "Crea mod del server"): ' +
      'è da lì che il manager sa quali piste caricare',
    'The server must use a mod created by the manager (Events tab or "Create server mod"): ' +
      'that is how the manager knows which tracks to load');
  }
  const names = sm.eventNames ?? (sm.tracks.every(t => t.layouts?.length) ? sm.tracks.flatMap(t => t.layouts) : null);
  if (!names?.length) throw E('La mod del server non indica i layout delle piste: rigenerala (tab Eventi → Applica)', 'The server mod does not list the track layouts: rebuild it (Events tab → Apply)');
  const bad = names.find(n => typeof n !== 'string' || !n || n.includes('|'));
  if (bad !== undefined) throw E(`EventName non valido: ${JSON.stringify(bad)}`, `Invalid EventName: ${JSON.stringify(bad)}`);
  return [...new Set(names)];
}

// WebUI jar folder for each server (the DLL's RF2HOOK_JAR variable, see rf2hook.c,
// patch_classpath). The embedded JVM keeps the OSGi bundle cache in <jar folder>/Cache and wipes it
// at every start: with the original jar (Bin/) two servers on the same installation would delete
// each other's cache ("Error reloading cached bundle, removing it").
// So each server uses jvm<WebUI port>/r.jar, a copy of the jar, with Bundles linked to the one in
// Bin/. The path fits in the 16 characters of the original string (Bin/rFactor2.jar).
export async function prepareJarDir(installDir, webuiPort) {
  const name = `jvm${webuiPort}`;
  const dir = path.join(installDir, name);
  await fs.mkdir(dir, { recursive: true });
  const src = path.join(installDir, 'Bin', 'rFactor2.jar');
  const dst = path.join(dir, 'r.jar');
  const [a, b] = await Promise.all([fs.stat(src), fs.stat(dst).catch(() => null)]);
  // copied again if Steam updates the jar (the copy has the copy date, newer than the original)
  if (!b || a.size !== b.size || a.mtimeMs > b.mtimeMs) await fs.copyFile(src, dst);
  const link = path.join(dir, 'Bundles');
  if ((await fs.readlink(link).catch(() => null)) !== '../Bin/Bundles') {
    await fs.rm(link, { force: true });
    await fs.symlink('../Bin/Bundles', link);
  }
  return `${name}/r.jar`;
}

// Version of the DLL's mesh filter rules (rf2hook.c, must_keep and gmt_hook): increase it when they
// change, so that the collision cache built with the old rules is rebuilt.
export const STRIPPED_MODE = 'stripped-4';

// Collision cache of the dedicated server (UserData/Log/CBash/<track>.cbash). The server binds it to
// the track name only: if the set of loaded meshes changes (DLL filter on or off) it would reuse the
// cache built in the other mode. With an empty cache the server ends in a stack overflow.
// The cache is deleted when the mode changes compared with the previous start.
// mode: 'full' | STRIPPED_MODE. Returns the number of deleted files.
export async function syncCollisionCache(installDir, mode) {
  const dir = path.join(installDir, 'UserData', 'Log', 'CBash');
  const marker = path.join(dir, '.rf2manager-mode');
  let prev = null;
  try { prev = (await fs.readFile(marker, 'utf8')).trim(); } catch { /* first start or missing folder */ }
  if (prev === mode) return 0;
  let removed = 0;
  try {
    for (const f of await fs.readdir(dir)) {
      if (f.toLowerCase().endsWith('.cbash')) { await fs.rm(path.join(dir, f), { force: true }); removed++; }
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(marker, mode);
  return removed;
}
