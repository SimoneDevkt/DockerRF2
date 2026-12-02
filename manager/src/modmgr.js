// Package installation (.rfcmp / .rfmod) through ModMgr.exe's command line.
// Options taken from the help built into the binary:
//   ModMgr -q -iLatestMod.rfmod -pC:\MyPackages -dC:\rFactor2
import { execFile } from 'node:child_process';
import path from 'node:path';
import { exists, listMods, listPackages } from './rf2Files.js';
import { E } from './i18n.js';

const IS_WINDOWS = process.platform === 'win32';
const TIMEOUT_MS = 10 * 60 * 1000;

// Linux path -> Windows path as seen by Wine (drive Z: = filesystem root)
export function winPath(p) {
  return IS_WINDOWS ? path.resolve(p) : 'Z:' + path.resolve(p).replace(/\//g, '\\');
}

// On Linux ModMgr is a windowed program (MFC): even from the command line, without an X display it
// does nothing ("Application tried to create a window, but no driver could be loaded"; Wine 5's "null"
// driver is not enough). So it runs with a temporary Xvfb (xvfb-run, alive only for the duration of
// the command) and in its own Wine prefix: in Wine the first process of a session decides the video
// driver, and in the server's session (started without a display) ModMgr could not open windows.
export const MODMGR_PREFIX = process.env.RF2_MODMGR_PREFIX ?? '/root/.wine-modmgr';
const MODMGR_WRAPPER = (process.env.RF2_MODMGR_WRAPPER ?? 'xvfb-run -a -s "-screen 0 640x480x8"');

export function modmgrCommand(exe, args, wrapper = MODMGR_WRAPPER) {
  const wine = process.env.RF2_WINE ?? 'wine64';
  if (IS_WINDOWS) return [exe, args];
  // the wrapper is a shell-like line: words are split respecting quotes
  const words = (wrapper.match(/"[^"]*"|\S+/g) ?? []).map(w => w.replace(/^"(.*)"$/, '$1'));
  const all = [...words, wine, exe, ...args];
  return [all[0], all.slice(1)];
}

// Runs the installation's ModMgr.exe. Default cwd = installation: installing packages (-i) only
// works this way; for -m (create MAS) the folder with the input files is passed.
export function runModMgr(installDir, args, { cwd = installDir } = {}) {
  const exe = path.join(installDir, 'Bin64', 'ModMgr.exe');
  const [cmd, argv] = modmgrCommand(exe, args);
  return new Promise((resolve, reject) => {
    execFile(cmd, argv, {
      cwd,
      timeout: TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, WINEDEBUG: process.env.WINEDEBUG ?? '-all', ...(IS_WINDOWS ? {} : { WINEPREFIX: MODMGR_PREFIX }) },
    }, (err, stdout, stderr) => {
      if (err && err.killed) return reject(E('ModMgr non ha terminato entro 10 minuti', 'ModMgr did not finish within 10 minutes'));
      resolve({ code: err?.code ?? 0, output: `${stdout}${stderr}`.trim() });
    });
  });
}

// Installs a package in <installDir>/Packages. Returns the mods that appeared after installing.
export async function installPackage(installDir, file) {
  const packages = await listPackages(installDir);
  if (!packages.some(p => p.file === file)) throw E(`Pacchetto non trovato in Packages/: ${file}`, `Package not found in Packages/: ${file}`);
  if (!(await exists(path.join(installDir, 'Bin64', 'ModMgr.exe')))) throw E('ModMgr.exe non trovato', 'ModMgr.exe not found');

  const before = new Set((await listMods(installDir)).map(m => `${m.name}@${m.version}`));
  const res = await runModMgr(installDir, [
    `-i${file}`,
    `-p${winPath(path.join(installDir, 'Packages'))}`,
    `-d${winPath(installDir)}`,
  ]);
  const after = await listMods(installDir);
  return {
    ...res,
    newMods: after.filter(m => !before.has(`${m.name}@${m.version}`)).map(m => `${m.name} v${m.version}`),
  };
}

// Installs every package: components (.rfcmp) first, then the mods (.rfmod) referencing them.
export async function installAll(installDir, onProgress = () => {}, install = installPackage) {
  const packages = (await listPackages(installDir))
    .sort((a, b) => Number(a.file.toLowerCase().endsWith('.rfmod')) - Number(b.file.toLowerCase().endsWith('.rfmod')));
  const results = [];
  for (const p of packages) {
    onProgress(`Installazione ${p.file}…`);
    try {
      results.push({ file: p.file, ...(await install(installDir, p.file)) });
    } catch (e) {
      results.push({ file: p.file, error: e.message });
    }
  }
  return results;
}
