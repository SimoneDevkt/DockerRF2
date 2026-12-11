// Lifecycle of a server instance: start under Wine (Linux) or native (Windows),
// log, shutdown, WebUI REST polling and automatic restart.
import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs/promises';
import net from 'node:net';
import { EXE_RELATIVE, copyProfile, patchProfileKeys, profileDir, profileExists, validateInstallDir, writeServerSettings } from './rf2Files.js';
import { NO_AI_KEYS } from './events.js';
import { assertSupportedBuild, headlessEvents, installHook, prepareJarDir, STRIPPED_MODE, syncCollisionCache } from './headless.js';
import { E, L, errEn, textEn, textIt } from './i18n.js';
import { CHAT_MAX, HOOK_COMMANDS, hookCtlPort, hookSend, slotOf } from './hookctl.js';
import crypto from 'node:crypto';
import { Rf2Api } from './rf2Api.js';
import { TraceChatReader, pruneTraceFiles } from './tracechat.js';
import { ProcessSampler } from './sysstats.js';
import { POLL_ENDPOINTS, PollMetrics } from './perfstats.js';

const IS_WINDOWS = process.platform === 'win32';
const LOG_LINES = 2000;
const POLL_MS = 2000;
const STOP_GRACE_MS = 15000;
const RESTART_BACKOFF_MS = 10000;
const STARTUP_WARN_MS = 120000;
const PROFILE_CREATE_TIMEOUT_MS = 180000;
// Measured in Docker/Wine: the WebUI port is free again ~50 s after shutdown.
const PORT_WAIT_MS = 120000;
const CHAT_LIMIT = 50; // same limit as rF2's internal buffer (JniChatService)
// The embedded JVM prints thousands of Jetty/OSGi debug lines that would fill the log buffer.
const JVM_NOISE = /Ignored FQCN|\] DEBUG |BundleEvent|ServiceEvent|DefaultClientConnection|BasicClientConnectionManager|ApplicationServiceImpl\] : (Resources|Extensions) changed|Notifying '\d+' listeners/;
// The dedicated server prints every HTTP request to its WebUI (the manager's polling, every 2 s):
// request line, response line and headers. Hundreds of lines per minute, none useful.
const HTTP_DUMP = /^(?:(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS) \S+ HTTP\/1\.\d|\d{3} \S+ HTTP\/1\.\d|(?:Host|Connection|Accept|Accept-Language|Accept-Encoding|User-Agent|sec-fetch-mode|Content-Type|Content-Length|Date|Server|Transfer-Encoding|Keep-Alive|Cache-Control|Expires|Pragma):\s.*)$/i;
export const isOutputNoise = line => !line.trim() || JVM_NOISE.test(line) || HTTP_DUMP.test(line.trim());

export class Instance extends EventEmitter {
  constructor(config, { diagnostics = false, beforeStart, prepareProfile, preflight } = {}) {
    super();
    this.config = config;
    this.status = 'stopped'; // stopped | starting | running | stopping | crashed
    this.proc = null;
    this.logs = [];
    this.live = { sessionInfo: null, standings: [], chat: [] };
    this.serverChat = [];
    this.sentChat = [];
    this.startedAt = null;
    this.lastError = null;
    this.lastErrorEn = null;
    this.wantRunning = false;
    this.pollWork = Promise.resolve();
    this.pollMetrics = diagnostics ? new PollMetrics() : null;
    this.beforeStart = beforeStart;
    this.prepareProfile = prepareProfile;
    this.preflight = preflight;
    // Profile to copy if the instance's one does not exist yet (index.js: another server on the
    // same installation). Returns the profile name or null.
    this.profileTemplate = async () => null;
  }

  // DLL log: one per profile, so several servers on the same installation do not overwrite it
  get hookLogName() {
    return `rf2hook-${this.config.profile}.log`;
  }

  // Last error shown in the UI: plain text, { it, en } or an Error (null to clear it)
  setError(m) {
    if (m instanceof Error) m = L(m.message, errEn(m));
    this.lastError = m == null ? null : textIt(m);
    this.lastErrorEn = m == null ? null : textEn(m);
  }

  get api() {
    return new Rf2Api('127.0.0.1', this.config.webuiPort);
  }

  snapshot() {
    return {
      ...this.config,
      adminPassword: this.config.adminPassword ? '********' : '',
      status: this.status,
      pid: this.proc?.pid ?? null,
      startedAt: this.startedAt,
      lastError: this.lastError,
      lastErrorEn: this.lastErrorEn,
    };
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', this.snapshot());
  }

  // line: plain text (server lines, the same in every language) or { it, en } (manager messages)
  log(line, stream = 'manager') {
    const entry = { t: Date.now(), stream, line: textIt(line) };
    if (typeof line === 'object' && line.en && line.en !== line.it) entry.lineEn = line.en;
    this.logs.push(entry);
    if (this.logs.length > LOG_LINES) this.logs.splice(0, this.logs.length - LOG_LINES);
    this.emit('log', entry);
  }

  buildCommand() {
    const c = this.config;
    const exe = path.join(c.installDir, EXE_RELATIVE);
    const rf2Args = [
      `+profile=${c.profile}`,
      `+oneclick`,
      `+multiple`,
      // Dedicated<mod>.ini (MaxClients=30) overrides "Max MP Players": the command line overrides both.
      `+maxplayers`, String(c.maxPlayers),
      // +ui=NONE: no window, with the rf2hook DLL choosing the event (headless.js). Without the DLL
      // the server would exit by itself after loading the mod (empty event list).
      '+ui=NONE',
      // Trace level 2: the only place where the dedicated server writes the drivers' chat messages
      // (see tracechat.js). Disabled with traceChat=false or with a +trace in extraArgs.
      ...(c.traceChat !== false && !(c.extraArgs ?? []).some(a => a.startsWith('+trace')) ? ['+trace=2'] : []),
      ...(c.extraArgs ?? []),
    ];
    return this.wrapCommand(rf2Args);
  }

  wrapCommand(rf2Args) {
    const exe = path.join(this.config.installDir, EXE_RELATIVE);
    if (IS_WINDOWS) return { cmd: exe, args: rf2Args };
    // On Linux: wine64 (configurable), optionally preceded by a prefix such as "xvfb-run -a".
    const prefix = (process.env.RF2_LAUNCH_PREFIX ?? '').split(' ').filter(Boolean);
    const wine = process.env.RF2_WINE ?? 'wine64';
    const all = [...prefix, wine, exe, ...rf2Args];
    return { cmd: all[0], args: all.slice(1) };
  }

  // The profile must exist before starting or applying an event: the manager writes its settings in
  // its files. If missing: a copy of another server's profile on the same installation, otherwise
  // (new installation) rF2 creates it. Returns 'exists' | 'copied' | 'created'.
  async ensureProfile() {
    const c = this.config;
    await this.prepareProfile?.(c.installDir, c.profile);
    if (await profileExists(c.installDir, c.profile)) return 'exists';
    const tpl = await this.profileTemplate();
    if (tpl) {
      await copyProfile(c.installDir, tpl, c.profile);
      this.log(L(`Profilo "${c.profile}" creato copiando le impostazioni di "${tpl}"`, `Profile "${c.profile}" created by copying the settings of "${tpl}"`));
      return 'copied';
    }
    await this.createDefaultProfile();
    return 'created';
  }

  // Profile with rF2's default values on a new installation. Started without a window and without
  // the DLL (RF2HOOK_OFF, hence no events), the dedicated server writes the profile files, if the
  // folder already exists, and exits by itself after about a minute. It needs at least one mod besides
  // "All Tracks & Cars", otherwise it exits at once ("Dedicated Server requires at least one other mod"):
  // call it after building the server mod.
  async createDefaultProfile() {
    const c = this.config;
    await fs.mkdir(profileDir(c.installDir, c.profile), { recursive: true });
    this.log(L(`Profilo "${c.profile}" non ancora creato: rF2 lo crea ora con i valori di default (circa un minuto)…`,
      `Profile "${c.profile}" not created yet: rF2 creates it now with default values (about a minute)…`));
    const { cmd, args } = this.wrapCommand([`+profile=${c.profile}`, '+oneclick', '+multiple', '+ui=NONE']);
    const env = { ...process.env, WINEDEBUG: process.env.WINEDEBUG ?? '-all', RF2HOOK_OFF: '1' };
    delete env.DISPLAY;
    const proc = spawn(cmd, args, { cwd: c.installDir, detached: !IS_WINDOWS, stdio: 'ignore', env });
    await new Promise(resolve => {
      const timer = setTimeout(() => { this.log(L('Creazione del profilo: rF2 non si chiude, lo fermo', 'Creating the profile: rF2 does not exit, stopping it')); killTree(proc.pid, true); }, PROFILE_CREATE_TIMEOUT_MS);
      proc.on('error', () => { clearTimeout(timer); resolve(); });
      proc.on('exit', () => { clearTimeout(timer); resolve(); });
    });
    if (!(await profileExists(c.installDir, c.profile))) {
      throw E(`rF2 non ha creato il profilo "${c.profile}"`, `rF2 did not create the profile "${c.profile}"`);
    }
    this.log(L(`Profilo "${c.profile}" creato`, `Profile "${c.profile}" created`));
  }

  async start() {
    if (this.proc || this.launching) throw E('Istanza già in esecuzione', 'Instance already running');
    this.beforeStart?.(this);
    this.launching = true;
    try {
      await this.launch();
    } catch (e) {
      this.setError(e);
      this.log(L(`Avvio fallito: ${e.message}`, `Start failed: ${errEn(e)}`));
      if (!this.proc) this.setStatus('stopped');
      throw e;
    } finally {
      this.launching = false;
    }
  }

  async launch() {
    const c = this.config;
    this.setStatus('starting');
    // Let the previous run finish reading its log before resetting it for this run.
    await this.pollWork;
    await validateInstallDir(c.installDir);
    // with a build the DLL does not know, the server would exit at once without explanation
    await assertSupportedBuild(c.installDir);
    // without a mod built by the manager it cannot start: better to know before creating the profile
    headlessEvents(c);
    await this.ensureProfile();
    {
      const modVersion = c.serverMod?.name === c.mod ? c.serverMod.version : undefined;
      const { missing } = await writeServerSettings(c.installDir, c.profile, { ...c, modVersion });
      // no AI on the server, at every start: even if someone changed the profile by hand
      const noAi = await patchProfileKeys(c.installDir, c.profile, { mp: NO_AI_KEYS });
      missing.push(...noAi.missing);
      if (missing.length) this.log(L(`Attenzione: chiavi non trovate nei file di profilo: ${missing.join(', ')}`, `Warning: keys not found in the profile files: ${missing.join(', ')}`));
    }
    await this.preflight?.(this);

    // Verified in Docker: after a shutdown Wine keeps the ports busy for a while; if rF2 starts
    // again right away, Jetty cannot bind ("no connectors available") and the WebUI does not start.
    const ports = [c.webuiPort, c.simPort, c.httpPort];
    let busy = await waitPortsFree(ports, 0);
    if (busy.length) {
      this.log(L(`Attendo che si liberino le porte ${busy.join(', ')}…`, `Waiting for ports ${busy.join(', ')} to be released…`));
      busy = await waitPortsFree(ports, PORT_WAIT_MS);
      if (busy.length) throw E(`Porte ancora occupate dopo ${PORT_WAIT_MS / 1000}s: ${busy.join(', ')}`, `Ports still in use after ${PORT_WAIT_MS / 1000}s: ${busy.join(', ')}`);
    }

    // The server always runs without a window (+ui=NONE) with the rf2hook DLL: it picks the event,
    // drops the track meshes and runs admin commands and chat instead of the window (headless.js).
    const env = { ...process.env, WINEDEBUG: process.env.WINEDEBUG ?? '-all' };
    const evs = headlessEvents(c);
    const r = await installHook(c.installDir);
    if (r !== 'unchanged') {
      this.log(r === 'installed'
        ? L('DLL rf2hook installata (steam_api64.dll originale salvata come steam_api64_rf2o.dll)', 'rf2hook DLL installed (original steam_api64.dll saved as steam_api64_rf2o.dll)')
        : L('DLL rf2hook aggiornata', 'rf2hook DLL updated'));
    }
    env.RF2_EVENTS = evs.join('|');
    delete env.RF2HOOK_OFF;
    // no track meshes (physics runs on the clients)
    if (c.stripGraphics !== false) env.RF2HOOK_NOGFX = '1';
    else delete env.RF2HOOK_NOGFX;
    // DLL control channel (admin commands and chat), 127.0.0.1 only, token per start
    this.ctl = { port: hookCtlPort(c.webuiPort), token: crypto.randomBytes(16).toString('hex') };
    env.RF2HOOK_CTL_PORT = String(this.ctl.port);
    env.RF2HOOK_CTL_TOKEN = this.ctl.token;
    env.RF2HOOK_LOG = this.hookLogName;
    const threadCpu = process.platform === 'linux' ? env.RF2_THREAD_CPU?.trim() : '';
    if (threadCpu) env.RF2HOOK_THREAD_NAMES = '1';
    // WebUI cache separate for each server (several servers on the same installation)
    if (!IS_WINDOWS) {
      try {
        env.RF2HOOK_JAR = await prepareJarDir(c.installDir, c.webuiPort);
      } catch (e) {
        delete env.RF2HOOK_JAR;
        this.log(L(`Cartella del jar della WebUI non preparata (${e.message}): cache in comune con gli altri server`,
          `WebUI jar folder not prepared (${errEn(e)}): cache shared with the other servers`));
      }
    }
    // no window, no X display needed
    delete env.DISPLAY;
    this.log(L(`Avvio, eventi: ${evs.join(', ')}`, `Starting, events: ${evs.join(', ')}`));
    const headless = true;
    const cacheMode = c.stripGraphics !== false ? STRIPPED_MODE : 'full';
    const removed = await syncCollisionCache(c.installDir, cacheMode);
    if (removed) this.log(L(`Cache delle collisioni rigenerata (${removed} file .cbash cancellati: cambiato l'insieme di mesh caricate)`, `Collision cache rebuilt (${removed} .cbash files deleted: the set of loaded meshes changed)`));

    const { cmd, args } = this.buildCommand();
    this.log(L(`Avvio: ${cmd} ${args.join(' ')}`, `Start: ${cmd} ${args.join(' ')}`));
    this.wantRunning = true;
    this.setError(null);
    this.startedAt = Date.now();
    this.serverChat = [];
    this.sentChat = [];
    this.playerChat = [];
    this.hookLogLines = 0;
    this.headless = headless;
    const logDir = path.join(c.installDir, 'UserData', 'Log');
    if (headless) await fs.rm(path.join(logDir, this.hookLogName), { force: true });
    const pruned = await pruneTraceFiles(logDir);
    if (pruned.length) this.log(L(`Eliminati vecchi file di trace: ${pruned.join(', ')}`, `Deleted old trace files: ${pruned.join(', ')}`));

    const proc = spawn(cmd, args, {
      cwd: c.installDir,
      detached: !IS_WINDOWS, // own process group, to be able to kill Wine's children too
      // Do not hide windows: rF2 shows fatal errors (e.g. "Config Error") in a modal dialog
      // that, if hidden, blocks the start without any sign.
      windowsHide: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    this.proc = proc;
    this.sampler = new ProcessSampler(proc.pid, { dedicated: true });
    this.usage = null;

    const pipe = (stream, name) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const l of lines) if (!isOutputNoise(l)) this.log(l, name);
      });
    };
    pipe(proc.stdout, 'stdout');
    pipe(proc.stderr, 'stderr');
    if (threadCpu && proc.pid) {
      const affinity = spawn('rf2-thread-affinity', [String(proc.pid), threadCpu], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      pipe(affinity.stderr, 'manager');
      affinity.on('error', err => this.log(L(
        `Affinità dei thread non attivata: ${err.message}`,
        `Thread affinity was not enabled: ${err.message}`,
      )));
      proc.once('exit', () => affinity.kill());
    }

    proc.on('error', err => {
      this.setError(err);
      this.log(L(`Errore processo: ${err.message}`, `Process error: ${err.message}`));
    });
    proc.on('exit', (code, signal) => this.onExit(code, signal));
    this.startPolling();
    if (c.traceChat !== false) {
      this.traceReader = new TraceChatReader(logDir, {
        since: this.startedAt,
        profile: c.profile,
        onMessage: m => { if (this.proc === proc && this.wantRunning) this.onPlayerChat(m); },
      }).start();
    }
  }

  // New lines of UserData/Log/rf2hook-<profile>.log (written by the DLL) into the instance log.
  async readHookLog(signal) {
    if (!this.headless || signal?.aborted) return;
    let text;
    try {
      text = await fs.readFile(path.join(this.config.installDir, 'UserData', 'Log', this.hookLogName), { encoding: 'utf8', signal });
    } catch { return; }
    if (signal?.aborted) return;
    const lines = text.split(/\r?\n/).filter(Boolean);
    for (const l of lines.slice(this.hookLogLines)) this.log(l, 'rf2hook');
    this.hookLogLines = lines.length;
  }

  onExit(code, signal) {
    this.pollWork = this.stopPolling().then(() => this.readHookLog()).catch(() => {});
    this.log(L(`Processo terminato (code=${code}, signal=${signal})`, `Process ended (code=${code}, signal=${signal})`));
    this.proc = null;
    this.sampler = null;
    this.usage = null;
    this.traceReader?.stop();
    this.traceReader = null;
    this.live = { sessionInfo: null, standings: [], chat: [] };
    this.emit('live', this.live);
    if (this.wantRunning) {
      this.setError(L(`Terminato inaspettatamente (code=${code})`, `Ended unexpectedly (code=${code})`));
      this.setStatus('crashed');
      if (this.config.autoRestart) {
        this.log(L(`Riavvio automatico tra ${RESTART_BACKOFF_MS / 1000}s`, `Automatic restart in ${RESTART_BACKOFF_MS / 1000}s`));
        // an installation or update on the same files (e.retryLater) only delays the restart
        const restart = () => this.start().catch(e => {
          if (e.retryLater && this.wantRunning && !this.proc) {
            this.log(L(`Riavvio rimandato: ${e.message}`, `Restart postponed: ${errEn(e)}`));
            this.restartTimer = setTimeout(restart, RESTART_BACKOFF_MS);
          } else this.log(L(`Riavvio fallito: ${e.message}`, `Restart failed: ${errEn(e)}`));
        });
        this.restartTimer = setTimeout(restart, RESTART_BACKOFF_MS);
      }
    } else {
      this.setStatus('stopped');
    }
  }

  async stop() {
    clearTimeout(this.restartTimer);
    this.wantRunning = false;
    const polling = this.stopPolling();
    this.traceReader?.stop();
    const proc = this.proc;
    if (!proc) { this.setStatus('stopped'); await polling; return; }
    this.setStatus('stopping');
    this.log(L('Arresto in corso', 'Stopping'));
    const exited = new Promise(resolve => proc.once('exit', resolve));
    // Verified live: NAV_EXIT through REST shuts the server down cleanly in ~4 s. Closing the
    // window (WM_CLOSE / SIGINT) opens a confirmation dialog instead and does not end the process.
    try {
      await this.api.navigate('NAV_EXIT');
    } catch {
      this.log(L('WebUI non raggiungibile, invio segnale di chiusura', 'WebUI unreachable, sending a close signal'));
      killTree(proc.pid, false);
    }
    const timer = setTimeout(() => { this.log(L('Arresto forzato', 'Forced stop')); killTree(proc.pid, true); }, STOP_GRACE_MS);
    await exited;
    clearTimeout(timer);
    await polling;
  }

  async restart() {
    await this.stop();
    await this.start();
  }

  // The server does not add the messages it sends itself to its own history (verified):
  // we keep them and merge them with the received ones, in time order.
  async sendChat(message) {
    if (this.headless && this.ctl) {
      // without a window the server chat goes through the DLL (same field as the window: 127 characters)
      if (message.length > CHAT_MAX) throw E(`Messaggio troppo lungo (max ${CHAT_MAX} caratteri)`, `Message too long (max ${CHAT_MAX} characters)`);
      await hookSend(this.ctl, `chat ${message}`);
    } else {
      await this.api.sendChat(message);
    }
    this.sentChat.push({ message, timestamp: Date.now(), source: 'manager' });
    if (this.sentChat.length > CHAT_LIMIT) this.sentChat.splice(0, this.sentChat.length - CHAT_LIMIT);
    this.live = { ...this.live, chat: this.mergedChat() };
    this.emit('live', this.live);
  }

  // Admin command: only the ones the DLL can run (the same buttons as the original window).
  // The WebUI REST accepts the other VOTE_MECH_* but the dedicated server ignores them (verified):
  // a clear error is better than a command that seems to work and does nothing.
  async command(command, args = []) {
    const h = HOOK_COMMANDS[command];
    if (!h) {
      throw E(`Comando non disponibile sul server dedicato: ${command}`, `Command not available on the dedicated server: ${command}`, { status: 400 });
    }
    if (!this.proc || !this.ctl) throw E('Il server non è in esecuzione', 'The server is not running', { status: 409 });
    const line = h.slot ? `${h.cmd} ${slotOf(this.live.standings, String(args[0] ?? ''))}` : h.cmd;
    await hookSend(this.ctl, line);
    this.log(L(`Comando ${command} eseguito dalla DLL (${line})`, `Command ${command} run by the DLL (${line})`));
  }

  // Message from the trace. Messages sent by the manager might appear in the trace too: if they
  // match a recent send they are dropped, they are already in sentChat.
  onPlayerChat(m) {
    const now = Date.now();
    if (this.sentChat.some(s => now - s.timestamp < 30000 && (m.text === s.message || m.text.endsWith(s.message)))) return;
    this.playerChat.push({ message: m.message, author: m.author, timestamp: now, source: 'player' });
    if (this.playerChat.length > CHAT_LIMIT * 2) this.playerChat.splice(0, this.playerChat.length - CHAT_LIMIT * 2);
    this.live = { ...this.live, chat: this.mergedChat() };
    this.emit('live', this.live);
  }

  mergedChat() {
    const received = (this.serverChat ?? []).map(m => ({ ...m, source: 'server' }));
    return [...received, ...(this.playerChat ?? []), ...this.sentChat]
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
      .slice(-CHAT_LIMIT * 2);
  }

  startPolling() {
    this.stopPolling();
    const controller = new AbortController();
    this.pollController = controller;
    const { signal } = controller;
    const startedAt = performance.now();
    let warned = false;
    const tick = async () => {
      if (signal.aborted) return;
      if (!warned && this.status === 'starting' && performance.now() - startedAt > STARTUP_WARN_MS) {
        warned = true;
        this.setError(L('La WebUI non risponde: il server potrebbe essere bloccato o in errore', 'The WebUI does not answer: the server may be stuck or failing'));
        this.log(L(`${this.lastError} (controlla i messaggi rf2hook qui sopra, UserData/Log/trace_*.txt e UserData/CmpReport.txt)`,
          `${this.lastErrorEn} (check the rf2hook messages above, UserData/Log/trace_*.txt and UserData/CmpReport.txt)`));
        this.emit('status', this.snapshot());
      }
      if (signal.aborted) return;
      // Refresh logs and resource usage even while the WebUI is still loading.
      const [usage] = await Promise.all([
        this.sampler?.sample().catch(() => null),
        this.readHookLog(signal).catch(() => {}),
      ]);
      if (signal.aborted) return;
      this.usage = usage ?? this.usage;

      const api = this.api;
      const call = name => api[name]({ signal });
      const [session, standings, chat] = this.pollMetrics
        ? await this.pollMetrics.run(call)
        : await Promise.allSettled(POLL_ENDPOINTS.map(call));
      if (signal.aborted) return;
      if (session.status === 'rejected' || standings.status === 'rejected') {
        // WebUI not ready yet (track loading) or unreachable: at least send the CPU and RAM usage
        if (this.usage) { this.live = { ...this.live, usage: this.usage }; this.emit('live', this.live); }
        return;
      }
      this.serverChat = Array.isArray(chat.value) ? chat.value : [];
      this.live = { sessionInfo: session.value, standings: standings.value ?? [], chat: this.mergedChat(), usage: this.usage };
      this.emit('live', this.live);
      if (this.status === 'starting' || this.status === 'crashed') {
        await this.readHookLog(signal).catch(() => {});
        if (signal.aborted) return;
        this.setError(null);
        this.setStatus('running');
      }
    };
    const schedule = () => {
      if (signal.aborted) return;
      this.pollTimer = setTimeout(async () => {
        // A previous run may still be finishing an aborted cycle or reading its final log.
        const work = this.pollWork.then(tick).catch(() => {});
        this.pollWork = work;
        await work;
        schedule();
      }, POLL_MS);
    };
    schedule();
  }

  stopPolling() {
    clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.pollController?.abort();
    this.pollController = null;
    return this.pollWork;
  }
}

function isPortFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '0.0.0.0');
  });
}

// Waits for the TCP ports to be free; returns the ones still busy when the time is up.
async function waitPortsFree(ports, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const busy = [];
    for (const p of ports) if (!(await isPortFree(p))) busy.push(p);
    if (!busy.length || Date.now() > deadline) return busy;
    await new Promise(r => setTimeout(r, 1000));
  }
}

function killTree(pid, force) {
  if (IS_WINDOWS) {
    execFile('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], () => {});
    return;
  }
  try { process.kill(-pid, force ? 'SIGKILL' : 'SIGINT'); } catch { /* already ended */ }
}
