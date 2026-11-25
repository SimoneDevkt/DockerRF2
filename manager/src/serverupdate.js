// Server installation update with steamcmd (app 400300, anonymous login), also used for the first
// installation. One job at a time, in the background, with the progress in the "serverUpdate" SSE
// events. The manager prevents starting the server during the update (index.js). After an update
// Steam restores the original steam_api64.dll: the rf2hook DLL is installed again at the next start
// (headless.js); if the exe build changes, the DLL must be adapted first (HOOK_BUILDS) and the start
// is refused with a clear message.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HOOK_BUILDS, readExeBuild } from './headless.js';
import { E, L, errEn } from './i18n.js';

export const SERVER_APP = '400300';
const UPDATE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 3 * 60 * 1000;

const login = ['+@sSteamCmdForcePlatformType', 'windows'];

export function updateArgs(installDir, { validate = false } = {}) {
  // app_info_update before app_update: with a freshly created steamcmd state app_update alone
  // fails with "Missing configuration"
  return [...login, '+force_install_dir', installDir, '+login', 'anonymous', '+app_info_update', '1',
    '+app_update', SERVER_APP, ...(validate ? ['validate'] : []), '+quit'];
}

// steamcmd errors that usually go away with an immediate retry
const TRANSIENT = /Missing configuration|No connection|Timeout/i;
const MAX_ATTEMPTS = 3;

export const checkArgs = () => ['+login', 'anonymous', '+app_info_update', '1', '+app_info_print', SERVER_APP, '+quit'];

const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');

// " Update state (0x61) downloading, progress: 25.85 (187489312 / 725258120)"
export function parseProgress(line) {
  const m = stripAnsi(line).match(/Update state \(0x[0-9a-f]+\) ([\w ]+?), progress: ([\d.]+) \((\d+) \/ (\d+)\)/i);
  return m ? { state: m[1].trim(), pct: Number(m[2]), done: Number(m[3]), total: Number(m[4]) } : null;
}

// Result of app_update: "Success! App '400300' fully installed." / "... already up to date."
export function parseUpdateResult(output) {
  const s = stripAnsi(output);
  if (new RegExp(`Success! App '${SERVER_APP}' already up to date`).test(s)) return { ok: true, upToDate: true };
  if (new RegExp(`Success! App '${SERVER_APP}' fully installed`).test(s)) return { ok: true, upToDate: false };
  const err = s.match(/(?:ERROR!|Error!)[^\r\n]*/);
  return { ok: false, error: err ? err[0].trim() : null };
}

// buildid of the public branch from app_info_print (VDF format): "branches" { "public" { "buildid" "123" ... } }
export function parseRemoteBuild(output) {
  const s = stripAnsi(output);
  const m = s.match(/"branches"\s*\{\s*"public"\s*\{([^}]*)\}/);
  if (!m) return null;
  const get = k => m[1].match(new RegExp(`"${k}"\\s+"(\\d+)"`))?.[1] ?? null;
  const buildId = get('buildid');
  return buildId ? { buildId, timeUpdated: Number(get('timeupdated')) || null } : null;
}

// steamapps/appmanifest_400300.acf of the installation: build and date of the last update
export async function readAppManifest(installDir) {
  let text;
  try {
    text = await fs.readFile(path.join(installDir, 'steamapps', `appmanifest_${SERVER_APP}.acf`), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const get = k => text.match(new RegExp(`"${k}"\\s+"([^"]*)"`))?.[1] ?? null;
  return { buildId: get('buildid'), lastUpdated: Number(get('LastUpdated')) || null };
}

export function runSteamcmd(args, { steamcmd = process.env.RF2_STEAMCMD ?? 'steamcmd', timeoutMs, onLine = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    let output = '';
    let proc;
    try {
      proc = spawn(steamcmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(E(`steamcmd non disponibile: ${e.message}`, `steamcmd not available: ${e.message}`));
    }
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    let partial = '';
    const take = chunk => {
      const s = chunk.toString();
      output += s;
      const lines = (partial + s).split(/[\r\n]+/);
      partial = lines.pop();
      for (const l of lines) if (l.trim()) onLine(stripAnsi(l.trim()));
    };
    proc.stdout.on('data', take);
    proc.stderr.on('data', take);
    proc.on('error', e => { clearTimeout(timer); reject(E(`steamcmd non disponibile: ${e.message}`, `steamcmd not available: ${e.message}`)); });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (partial.trim()) onLine(stripAnsi(partial.trim()));
      resolve({ code, signal, output });
    });
  });
}

export class ServerUpdater extends EventEmitter {
  constructor({ run = runSteamcmd, retryDelayMs = 5000 } = {}) {
    super();
    this.run = run;
    this.retryDelayMs = retryDelayMs;
    this.jobs = new Map();   // installDir -> last job
    this.remote = new Map(); // installDir -> { buildId, timeUpdated, checkedAt }
  }

  busy(installDir) {
    return [...this.jobs.values()].some(j => (installDir == null || j.installDir === installDir) && j.status === 'running');
  }

  async info(installDir) {
    const [manifest, exe] = await Promise.all([
      readAppManifest(installDir).catch(() => null),
      readExeBuild(installDir).catch(() => null),
    ]);
    const remote = this.remote.get(installDir) ?? null;
    return {
      buildId: manifest?.buildId ?? null,
      lastUpdated: manifest?.lastUpdated ?? null,
      exe,
      remote,
      updateAvailable: Boolean(remote && manifest?.buildId && remote.buildId !== manifest.buildId),
      supportedBuilds: HOOK_BUILDS.map(b => b.name),
      job: this.jobs.get(installDir) ?? null,
    };
  }

  // Build published on Steam (about 10-30 s: steamcmd downloads the app info)
  async check(installDir) {
    if (this.busy()) throw E('Un aggiornamento del server è già in corso', 'A server update is already running');
    const r = await this.run(checkArgs(), { timeoutMs: CHECK_TIMEOUT_MS });
    const remote = parseRemoteBuild(r.output);
    if (!remote) throw E('steamcmd non ha restituito la build pubblicata (Steam raggiungibile?)', 'steamcmd did not return the published build (is Steam reachable?)');
    this.remote.set(installDir, { ...remote, checkedAt: Date.now() });
    return this.info(installDir);
  }

  /**
   * Starts the update in the background. log(msg) gets the messages for the instance logs;
   * onEnd(job) at the end, successful or not (index.js releases the installation lock there).
   */
  start(installDir, { validate = false, log = () => {}, onEnd = () => {} } = {}) {
    if (this.busy()) throw E('Un aggiornamento del server è già in corso', 'A server update is already running');
    const job = { installDir, status: 'running', validate, state: 'starting', pct: 0, startedAt: Date.now(), error: null, errorEn: null };
    this.jobs.set(installDir, job);
    const emit = () => this.emit('job', { ...job });
    emit();
    (async () => {
      const before = await readAppManifest(installDir).catch(() => null);
      job.before = before?.buildId ?? null;
      log(L(`Aggiornamento del server con steamcmd${validate ? ' (con verifica dei file)' : ''}…`,
        `Updating the server with steamcmd${validate ? ' (verifying files)' : ''}…`));
      let lastEmit = 0;
      let r, res;
      for (let attempt = 1; ; attempt++) {
        r = await this.run(updateArgs(installDir, { validate }), {
          timeoutMs: UPDATE_TIMEOUT_MS,
          onLine: l => {
            const p = parseProgress(l);
            if (p) {
              job.state = p.state; job.pct = p.pct; job.done = p.done; job.total = p.total;
              if (Date.now() - lastEmit > 1000) { lastEmit = Date.now(); emit(); }
            } else if (/^(Success|ERROR|Error)!/.test(l)) {
              log(`steamcmd: ${l}`);
            }
          },
        });
        res = parseUpdateResult(r.output);
        if (res.ok || attempt >= MAX_ATTEMPTS || !TRANSIENT.test(res.error ?? '')) break;
        log(L(`steamcmd: errore temporaneo, nuovo tentativo (${attempt + 1} di ${MAX_ATTEMPTS})…`, `steamcmd: transient error, retrying (${attempt + 1} of ${MAX_ATTEMPTS})…`));
        job.attempt = attempt + 1; job.state = 'starting'; job.pct = 0; emit();
        await new Promise(resolve => setTimeout(resolve, this.retryDelayMs));
      }
      if (!res.ok) throw res.error ? new Error(res.error) : E(`steamcmd terminato senza esito (code ${r.code ?? r.signal})`, `steamcmd ended without a result (code ${r.code ?? r.signal})`);
      const after = await readAppManifest(installDir).catch(() => null);
      const exe = await readExeBuild(installDir).catch(() => null);
      Object.assign(job, { status: 'done', pct: 100, upToDate: res.upToDate, after: after?.buildId ?? null, exe });
      const changed = job.before && job.after && job.before !== job.after;
      log(res.upToDate && !changed
        ? L('Server già aggiornato', 'Server already up to date')
        : L(`Server aggiornato${changed ? ` (build Steam ${job.before} → ${job.after})` : ''}`, `Server updated${changed ? ` (Steam build ${job.before} → ${job.after})` : ''}`));
      if (exe && !exe.supported) {
        log(L('Attenzione: la nuova build dell\'exe non è supportata dalla DLL rf2hook. Il server non partirà finché la DLL non viene adattata.',
          'Warning: the new exe build is not supported by the rf2hook DLL. The server will not start until the DLL is adapted.'));
      }
      this.remote.delete(installDir);
    })().catch(e => {
      Object.assign(job, { status: 'error', error: e.message, errorEn: errEn(e) });
      log(L(`Aggiornamento del server fallito: ${e.message}`, `Server update failed: ${errEn(e)}`));
    }).finally(() => {
      job.endedAt = Date.now();
      emit();
      onEnd(job);
    });
    return { ...job };
  }
}
