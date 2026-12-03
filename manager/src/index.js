// rF2 Server Manager: web interface to run rFactor 2 dedicated servers.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { Instance } from './instance.js';
import { NAV_ACTIONS } from './rf2Api.js';
import { HOOK_COMMANDS } from './hookctl.js';
import * as rf2 from './rf2Files.js';
import * as results from './results.js';
import * as modmgr from './modmgr.js';
import * as modbuilder from './modbuilder.js';
import { Workshop, importPackages } from './workshop.js';
import * as events from './events.js';
import * as upload from './upload.js';
import { inspectGetMod, writeGetMod } from './getmod.js';
import { installTrackedPackage } from './package-receipts.js';
import { listPlugins, installPlugin, configurePlugin, changePluginFile, initializePluginProfile, writePluginConfigFile } from './plugins.js';
import { ServerUpdater } from './serverupdate.js';
import { SystemSampler } from './sysstats.js';
import { DiagnosticSampler, PERF_INTERVAL_MS } from './perfstats.js';
import { removeComponent, removeMod } from './remove.js';
import { parseForwards, startForwards } from './forwards.js';
import { TrackGeoCache, prepareTrackGeo } from './trackgeo.js';
import { L, errEn, fromErr, textEn } from './i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const HOST = process.env.HOST ?? '127.0.0.1';
const PORT = Number(process.env.PORT ?? 8080);
const USER = process.env.MANAGER_USER ?? 'admin';
const PASSWORD = process.env.MANAGER_PASSWORD ?? '';
const PLUGIN_WRITES = !!PASSWORD && process.env.RF2_PLUGIN_MANAGEMENT === '1';
// Plugins shipped with the image (Dockerfile: /opt/rf2-manager/plugins/<name>/), with their INI templates
const PLUGIN_TEMPLATES = path.join(ROOT, 'plugins');

if (HOST !== '127.0.0.1' && HOST !== 'localhost' && !PASSWORD) {
  console.error('MANAGER_PASSWORD is required when HOST is not localhost.');
  process.exit(1);
}

const DATA_DIR = process.env.DATA_DIR ?? path.join(ROOT, 'data');
const store = new Store(DATA_DIR);
const workshop = new Workshop(DATA_DIR);
const trackGeo = new TrackGeoCache(DATA_DIR);
const updater = new ServerUpdater();
const eventStore = new events.EventStore(DATA_DIR);
const instances = new Map();
const sseClients = new Set();
const diagnostics = process.env.RF2_DIAGNOSTICS === '1' ? new DiagnosticSampler() : null;

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(payload);
}

function attach(cfg) {
  const inst = new Instance(cfg, { diagnostics: !!diagnostics, beforeStart: checkStart,
    prepareProfile: initializePluginProfile, preflight: async i => { await logGetModPreflight(i); await prepareLiveWeather(i); } });
  inst.on('status', s => broadcast('status', s));
  inst.on('live', live => broadcast('live', { id: cfg.id, ...live }));
  inst.on('log', entry => broadcast('log', { id: cfg.id, ...entry }));
  inst.profileTemplate = () => templateProfile(inst);
  instances.set(cfg.id, inst);
  return inst;
}

// ---------- several servers on the same installation ----------

// Profile of another server on the same installation to copy the settings of a new one from
async function templateProfile(inst) {
  const dir = inst.config.installDir;
  for (const o of sharing(dir)) {
    if (o !== inst && o.config.profile !== inst.config.profile && await rf2.profileExists(dir, o.config.profile)) return o.config.profile;
  }
  return null;
}


// Before starting: other running servers on the same installation must use a different profile and
// the same "do not load graphics and collisions" setting (the collision cache is shared).
function checkPeers(inst) {
  const strip = c => c.stripGraphics !== false;
  for (const o of sharing(inst.config.installDir)) {
    if (o === inst || !(o.proc || o.launching)) continue;
    if (o.config.profile === inst.config.profile) {
      throw new HttpError(409, `"${o.config.name}" è acceso con lo stesso profilo (${o.config.profile})`, `"${o.config.name}" is running with the same profile (${o.config.profile})`);
    }
    if (strip(o.config) !== strip(inst.config)) {
      throw new HttpError(409, `"${o.config.name}" è acceso con un'impostazione diversa di "Non caricare grafica e collisioni della pista": ` +
        'la cache delle collisioni è in comune, usa la stessa impostazione su entrambi',
      `"${o.config.name}" is running with a different "Do not load track graphics and collisions" setting: ` +
        'the collision cache is shared, use the same setting on both');
    }
  }
}

// Instances using the same installation folder (server update: they all count)
const sharing = installDir => [...instances.values()].filter(i => i.config.installDir === installDir);

// ---------- HTTP helpers ----------

// HTTP error with Italian (message) and English (en) text: the browser shows the one of its language
class HttpError extends Error {
  constructor(status, message, en) { super(message); this.status = status; this.en = en; }
}
// Rethrows a module error as an HttpError, keeping its texts
const fail = status => e => { throw new HttpError(e.status ?? status, e.message, errEn(e)); };

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1 << 20) throw new HttpError(413, 'Body troppo grande', 'Body too large');
    chunks.push(c);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'JSON non valido', 'Invalid JSON'); }
}

function checkAuth(req) {
  if (!PASSWORD) return true;
  const m = (req.headers.authorization ?? '').match(/^Basic (.+)$/);
  if (!m) return false;
  const [u, ...rest] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
  const p = rest.join(':');
  const eq = (a, b) => {
    const ba = Buffer.from(a), bb = Buffer.from(b);
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
  };
  return eq(u, USER) & eq(p, PASSWORD);
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Not found');
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { 'content-type': `${MIME[path.extname(file)] ?? 'application/octet-stream'}; charset=utf-8` });
    res.end(data);
  } catch {
    throw new HttpError(404, 'Not found');
  }
}

// ---------- routing ----------

const routes = [];
// raw: the handler gets the request (req) with the body still to be read (file uploads)
const route = (method, pattern, handler, { raw = false } = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, raw });
};

function getInstance(id) {
  const inst = instances.get(id);
  if (!inst) throw new HttpError(404, 'Istanza non trovata', 'Instance not found');
  return inst;
}

function requireStopped(inst) {
  if (inst.proc || inst.launching) throw new HttpError(409, 'Ferma il server prima di modificarlo', 'Stop the server before changing it');
}

async function rf2Call(fn) {
  try { return await fn(); } catch (e) {
    // errors with their own status (e.g. driver not found, DLL refusal) are passed on as they are
    if (e.status) throw new HttpError(e.status, e.message, errEn(e));
    throw new HttpError(502, `Server rF2 non raggiungibile: ${e.message}`, `rF2 server unreachable: ${errEn(e)}`);
  }
}

// commands: the admin commands the server really runs (DLL control channel)
route('GET', '/api/meta', () => ({ commands: Object.keys(HOOK_COMMANDS), navActions: NAV_ACTIONS, platform: process.platform, defaults: store.defaults() }));

route('GET', '/api/instances', () => [...instances.values()].map(i => i.snapshot()));

// ---------- First start ----------
// With no server configured, the first server is created on the default installation
// (RF2_DEFAULT_DIR, /home/usr/rf2 in the Docker image). The image does not contain the dedicated
// server (it is Studio 397 software, downloaded from Steam): with RF2_AUTO_INSTALL=1 the manager
// installs it first with steamcmd, showing the progress on the start page.
const setup = { installDir: process.env.RF2_DEFAULT_DIR ?? null, installing: false, error: null, errorEn: null };
const setupState = () => ({ ...setup, job: setup.installDir ? updater.jobs.get(setup.installDir) ?? null : null, servers: instances.size });

async function createFirstServer() {
  const inst = attach(await store.create(store.defaults()));
  broadcast('status', inst.snapshot());
  console.log(`First start: created "${inst.config.name}" on ${inst.config.installDir}`);
}

function installServer() {
  setup.installing = true;
  setup.error = setup.errorEn = null;
  console.log(`First start: installing the rFactor 2 dedicated server in ${setup.installDir} with steamcmd…`);
  try {
    updater.start(setup.installDir, {
      log: m => console.log(textEn(m)),
      onEnd: async job => {
        setup.installing = false;
        try {
          if (job.status !== 'done') throw Object.assign(new Error(job.error), { en: job.errorEn });
          await rf2.validateInstallDir(setup.installDir);
          await createFirstServer();
        } catch (e) {
          setup.error = e.message;
          setup.errorEn = errEn(e);
          console.log(`First start: installation failed (${e.message})`);
        }
        broadcast('setup', setupState());
      },
    });
  } catch (e) {
    setup.installing = false;
    setup.error = e.message;
    setup.errorEn = errEn(e);
  }
  broadcast('setup', setupState());
}

route('GET', '/api/setup', () => setupState());
// retry after a failed download (e.g. no network)
route('POST', '/api/setup/install', () => {
  if (!setup.installing && !instances.size && setup.installDir && process.env.RF2_AUTO_INSTALL === '1') installServer();
  return setupState();
});

// CPU and memory of the container and of the machine (Docker VM), refreshed every 5 s, also over SSE
const systemSampler = new SystemSampler();
let systemStats = null;
const sampleSystem = async () => {
  systemStats = await systemSampler.sample().catch(() => null);
  if (systemStats) broadcast('system', systemStats);
  setTimeout(sampleSystem, 5000).unref();
};
setTimeout(sampleSystem, 5000).unref();
route('GET', '/api/system', () => systemStats ?? {});

let diagnosticsSnapshot = null;
async function sampleDiagnostics() {
  const snapshot = await diagnostics.sample([...instances.values()]).catch(() => null);
  if (snapshot) diagnosticsSnapshot = snapshot;
  setTimeout(sampleDiagnostics, PERF_INTERVAL_MS).unref();
}
if (diagnostics) route('GET', '/api/diagnostics', () => diagnosticsSnapshot ?? { sampling: true });

route('POST', '/api/instances', async ({ body }) => {
  await rf2.validateInstallDir(body.installDir ?? '').catch(fail(400));
  const cfg = await store.create(body).catch(fail(400));
  return attach(cfg).snapshot();
});

route('GET', '/api/instances/:id', ({ id }) => getInstance(id).snapshot());

route('PUT', '/api/instances/:id', async ({ id, body }) => {
  const inst = getInstance(id);
  requireStopped(inst);
  if (body.installDir) await rf2.validateInstallDir(body.installDir).catch(fail(400));
  requireStopped(inst);
  if (installing.has(inst.config.installDir) || installing.has(body.installDir)) throw busyInstallation();
  inst.config = await store.update(id, body).catch(fail(400));
  return inst.snapshot();
});

route('DELETE', '/api/instances/:id', async ({ id }) => {
  const inst = getInstance(id);
  requireStopped(inst);
  if (installing.has(inst.config.installDir)) throw busyInstallation();
  await store.remove(id);
  instances.delete(id);
  return { ok: true };
});

// Operations running on the installation files: installs, Workshop, server update
const filesBusy = dir => installing.has(dir) || workshop.busy(dir) || updater.busy(dir);
const busyInstallation = () => Object.assign(new HttpError(409, 'Installazione o aggiornamento in corso: attendi che finisca',
  'Installation or update in progress: wait for it to finish'), { retryLater: true });

function checkStart(inst) {
  if (filesBusy(inst.config.installDir)) throw busyInstallation();
  checkPeers(inst);
}

route('POST', '/api/instances/:id/start', async ({ id }) => {
  const inst = getInstance(id);
  await inst.start().catch(fail(400));
  return { ok: true };
});
route('POST', '/api/instances/:id/stop', async ({ id }) => { await getInstance(id).stop(); return { ok: true }; });
route('POST', '/api/instances/:id/restart', async ({ id }) => {
  const inst = getInstance(id);
  checkStart(inst);
  await inst.restart().catch(fail(400));
  return { ok: true };
});

route('GET', '/api/instances/:id/logs', ({ id }) => getInstance(id).logs);
route('GET', '/api/instances/:id/live', ({ id }) => getInstance(id).live);

route('POST', '/api/instances/:id/chat', async ({ id, body }) => {
  if (typeof body.message !== 'string' || !body.message.trim() || body.message.length > 200) {
    throw new HttpError(400, 'Messaggio non valido', 'Invalid message');
  }
  await rf2Call(() => getInstance(id).sendChat(body.message));
  return { ok: true };
});

route('POST', '/api/instances/:id/command', async ({ id, body }) => {
  if (typeof body.command !== 'string') throw new HttpError(400, 'Comando non valido', 'Invalid command');
  const args = Array.isArray(body.args) ? body.args : [];
  await rf2Call(() => getInstance(id).command(body.command, args));
  return { ok: true };
});

route('POST', '/api/instances/:id/navigate', async ({ id, body }) => {
  if (!NAV_ACTIONS.includes(body.action)) throw new HttpError(400, 'Azione non valida', 'Invalid action');
  await rf2Call(() => getInstance(id).api.navigate(body.action));
  return { ok: true };
});

// Reads the current values from the profile files (useful to import an already configured server).
route('GET', '/api/instances/:id/profile-settings', async ({ id }) => {
  const { installDir, profile } = getInstance(id).config;
  return rf2.readServerSettings(installDir, profile);
});

route('GET', '/api/instances/:id/multiplayer', async ({ id }) => {
  const { installDir, profile } = getInstance(id).config;
  return rf2.readMultiplayerRaw(installDir, profile);
});

route('PATCH', '/api/instances/:id/multiplayer', async ({ id, body }) => {
  const inst = getInstance(id);
  requireStopped(inst);
  await rf2.patchMultiplayerRaw(inst.config.installDir, inst.config.profile, body).catch(fail(400));
  return { ok: true };
});


route('GET', '/api/instances/:id/packages', ({ id }) => rf2.listPackages(getInstance(id).config.installDir));

// Content installation through ModMgr: one operation at a time per folder, with the server stopped.
const installing = new Set();
async function withInstallLock(inst, fn) {
  requireStopped(inst);
  const dir = inst.config.installDir;
  if (filesBusy(dir)) throw new HttpError(409, 'Installazione o aggiornamento già in corso', 'Installation or update already in progress');
  installing.add(dir);
  try { return await fn(dir); } finally { installing.delete(dir); }
}

route('GET', '/api/instances/:id/getmod', ({ id }) => {
  const inst = getInstance(id);
  return inspectGetMod(inst.config, inst.status === 'running').catch(fail(400));
});

route('PATCH', '/api/instances/:id/getmod', ({ id, body }) => {
  const inst = getInstance(id);
  if (inst.launching) throw new HttpError(409, 'Il server è in avvio', 'Server is starting');
  return withInstallLock(inst, async dir => {
    await writeGetMod(dir, inst.config.profile, body?.enabled).catch(fail(400));
    return { ok: true };
  });
});

async function logGetModPreflight(inst) {
  if (!inst.config.mod) return;
  try {
    const info = await inspectGetMod(inst.config, false);
    if (info.enabled === false) inst.log(L('GetMod: download automatici disabilitati nel profilo', 'GetMod: automatic downloads are disabled in the profile'));
    for (const component of info.components) {
      const { name, version, base, installedManifest, mas, signatureMatches } = component;
      const label = `${name} v${version}`;
      if (base && (!base.version || base.mas?.present === 0)) {
        inst.log(L(`GetMod: base mancante o priva di MAS per ${label}`, `GetMod: missing base or base MAS files for ${label}`));
      } else if (!installedManifest || mas?.present === 0 || signatureMatches === false) {
        inst.log(L(`GetMod: verifica i contenuti installati per ${label}`, `GetMod: check the installed content for ${label}`));
      }
      if (component.downloadable === false) {
        inst.log(L(`GetMod: ${label} non è segnato come scaricabile nella mod del server: ricrea la mod`,
          `GetMod: ${label} is not marked for download in the server mod: rebuild the mod`));
      }
      if (base) {
        inst.log(L(`GetMod: ${label} è un aggiornamento: i piloti devono avere già la base v${base.version ?? '?'}, rF2 non la scarica`,
          `GetMod: ${label} is an update: drivers must already have the base v${base.version ?? '?'}, rF2 does not download it`));
      }
      const mb = component.size ? Math.ceil(component.size.bytes / 1048576) : 0;
      if (mb > info.maxFileMB) {
        inst.log(L(`GetMod: il pacchetto di ${label} (${mb} MB) supera il limite di ${info.maxFileMB} MB: va installato a mano`,
          `GetMod: the package of ${label} (${mb} MB) exceeds the ${info.maxFileMB} MB limit: it must be installed by hand`));
      }
    }
  } catch (e) {
    inst.log(L('GetMod: verifica preliminare dei contenuti non disponibile', 'GetMod: content preflight unavailable'));
  }
}

// rf2LiveWeather: coordinates of the event's tracks from their .gdb files (see trackgeo.js)
async function prepareLiveWeather(inst) {
  try {
    const r = await prepareTrackGeo(inst.config.installDir, inst.config, trackGeo);
    if (!r) return;
    for (const t of r.tracks) {
      const where = t.layouts.map(g => `${g.lat}, ${g.lon}`).filter((v, i, a) => a.indexOf(v) === i).join('; ');
      inst.log(L(`rf2LiveWeather: coordinate di ${t.name} v${t.version}: ${where}`, `rf2LiveWeather: coordinates of ${t.name} v${t.version}: ${where}`));
    }
    for (const name of r.missing) {
      inst.log(L(`rf2LiveWeather: nessuna coordinata nei .gdb di ${name} (aggiungila a rF2GeoData.xml)`,
        `rf2LiveWeather: no coordinates in the .gdb files of ${name} (add it to rF2GeoData.xml)`));
    }
  } catch (e) {
    inst.log(fromErr(e, m => `rf2LiveWeather: coordinate delle piste non disponibili (${m})`, m => `rf2LiveWeather: track coordinates unavailable (${m})`));
  }
}

// DLL files affect every instance sharing the installation, including aliases of the same path.
async function withPluginWrite(inst, req, shared, fn) {
  if (!PLUGIN_WRITES || req.headers['x-rf2-plugin-action'] !== '1' || req.headers['sec-fetch-site'] === 'cross-site') {
    throw new HttpError(403, 'Modifiche ai plugin non autorizzate', 'Plugin changes are not authorized');
  }
  const config = inst.config;
  const root = await fs.realpath(config.installDir);
  const key = dir => process.platform === 'win32' ? dir.toLowerCase() : dir;
  const candidates = [...instances.values()].map(peer => ({ peer, config: peer.config }));
  const dirsByPeer = await Promise.all(candidates.map(p => fs.realpath(p.config.installDir).catch(() => null)));
  if (config !== inst.config || candidates.length !== instances.size || candidates.some(p => instances.get(p.config.id) !== p.peer || p.config !== p.peer.config)) {
    throw new HttpError(409, 'Configurazione istanze cambiata: riprova', 'Instance configuration changed: try again');
  }
  const peers = candidates.filter((p, i) => dirsByPeer[i] && key(dirsByPeer[i]) === key(root)).map(p => p.peer);
  const dirs = [...new Set([config.installDir, ...peers.map(p => p.config.installDir)])];
  const affected = shared ? peers : peers.filter(p => p.config.profile.toLowerCase() === config.profile.toLowerCase());
  if (affected.some(p => p.proc || p.launching) || dirs.some(filesBusy)) {
    throw new HttpError(409, 'Ferma le istanze interessate e attendi le operazioni in corso',
      'Stop the affected instances and wait for active operations');
  }
  for (const dir of dirs) installing.add(dir);
  try { await fn(peers, config); return { ok: true }; }
  finally { for (const dir of dirs) installing.delete(dir); }
}

route('GET', '/api/instances/:id/plugins', async ({ id }) => {
  const { installDir, profile } = getInstance(id).config;
  return { profile, writable: PLUGIN_WRITES, plugins: await listPlugins(installDir, profile, PLUGIN_WRITES, PLUGIN_TEMPLATES).catch(fail(400)) };
});

route('POST', '/api/instances/:id/plugins/upload', async ({ id, req, query }) => {
  const inst = getInstance(id);
  return withPluginWrite(inst, req, true, async (peers, { installDir, profile }) => {
    const timer = setTimeout(() => req.destroy(), 120_000).unref();
    try { await installPlugin(installDir, profile, peers.map(p => p.config.profile),
      query.get('name'), req, Number(req.headers['content-length']), query.get('replace') === '1').catch(fail(400)); }
    finally { clearTimeout(timer); }
  });
}, { raw: true });

function decodePluginName(file) {
  try { return decodeURIComponent(file); }
  catch { throw new HttpError(400, 'Nome DLL non valido', 'Invalid DLL filename'); }
}

route('PATCH', '/api/instances/:id/plugins/:file', ({ id, req, file, body }) => {
  const inst = getInstance(id);
  return withPluginWrite(inst, req, false, (_, { installDir, profile }) => configurePlugin(installDir,
    profile, decodePluginName(file), body).catch(fail(400)));
});

// <plugin>.ini next to the DLL: shared by the installation, like the DLL
route('PUT', '/api/instances/:id/plugins/:file/config', ({ id, req, file, body }) => {
  const inst = getInstance(id);
  return withPluginWrite(inst, req, true, (_, { installDir, profile }) => writePluginConfigFile(installDir,
    profile, decodePluginName(file), body?.text).catch(fail(400)));
});

for (const [method, suffix, restore] of [['DELETE', '', false], ['POST', '/restore', true]]) {
  route(method, `/api/instances/:id/plugins/:file${suffix}`, ({ id, req, file }) => {
    const inst = getInstance(id);
    return withPluginWrite(inst, req, true, (_, { installDir, profile }) => changePluginFile(installDir,
      profile, decodePluginName(file), restore).catch(fail(400)));
  });
}

route('POST', '/api/instances/:id/packages/install', async ({ id, body }) => {
  const inst = getInstance(id);
  if (typeof body.file !== 'string') throw new HttpError(400, 'file mancante', 'missing file');
  return withInstallLock(inst, async dir => {
    inst.log(L(`Installazione pacchetto ${body.file}`, `Installing package ${body.file}`));
    const r = await installTrackedPackage(dir, body.file).catch(fail(400));
    const mods = r.newMods.join(', ');
    inst.log(L(`ModMgr terminato (code=${r.code})${mods ? `, nuove mod: ${mods}` : ''}`, `ModMgr finished (code=${r.code})${mods ? `, new mods: ${mods}` : ''}`));
    return r;
  });
});

route('POST', '/api/instances/:id/packages/install-all', async ({ id }) => {
  const inst = getInstance(id);
  return withInstallLock(inst, dir => modmgr.installAll(dir, file => inst.log(L(`Installazione ${file}…`, `Installing ${file}…`)), installTrackedPackage));
});

// ---------- File uploads from the browser ----------

// Preliminary check (name, space, server stopped) before sending the body: if the server refused
// once the upload had started, the browser would only see a dropped connection.
async function checkUpload(inst, name, size, install) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(411, 'Dimensione del file mancante o non valida', 'Missing or invalid file size');
  let clean;
  try { clean = upload.safeFileName(name); } catch (e) { fail(400)(e); }
  const dir = inst.config.installDir;
  if (install) {
    requireStopped(inst);
    if (filesBusy(dir)) throw new HttpError(409, 'Installazione o aggiornamento già in corso', 'Installation or update already in progress');
  }
  const packagesDir = path.join(dir, 'Packages');
  await fs.mkdir(packagesDir, { recursive: true });
  const free = await upload.freeSpace(packagesDir);
  const need = upload.spaceNeeded(clean, size);
  if (free != null && free < need) {
    const gb = (need / 2 ** 30).toFixed(1);
    throw new HttpError(507, `Spazio insufficiente in Packages/: servono circa ${gb} GB liberi`, `Not enough space in Packages/: about ${gb} GB free are needed`);
  }
  return { clean, packagesDir };
}

route('POST', '/api/instances/:id/upload/check', async ({ id, body }) => {
  const inst = getInstance(id);
  const { clean } = await checkUpload(inst, body.name, Number(body.size), body.install !== false);
  return { ok: true, name: clean };
});

// Request body = the file (application/octet-stream). ?name=<file name>&install=0|1
route('POST', '/api/instances/:id/upload', async ({ id, req, query }) => {
  const inst = getInstance(id);
  const install = query.get('install') !== '0';
  const size = Number(req.headers['content-length']);
  const { clean, packagesDir } = await checkUpload(inst, query.get('name'), size, install);
  const dir = inst.config.installDir;
  if (install) installing.add(dir);
  const staging = await upload.makeStaging(packagesDir);
  try {
    const file = path.join(staging, clean);
    inst.log(L(`Caricamento di ${clean} (${(size / 2 ** 20).toFixed(1)} MB)…`, `Uploading ${clean} (${(size / 2 ** 20).toFixed(1)} MB)…`));
    await upload.receiveBody(req, file, size);
    if (upload.ARCHIVE_EXT.test(clean)) inst.log(L(`Estrazione di ${clean}…`, `Extracting ${clean}…`));
    const { sources, names } = await upload.packagesFromUpload(staging, file);
    if (!install) {
      // server running: the packages stay in Packages/, to be installed later
      const files = [];
      for (const s of sources) { const n = names.get(s); await fs.rename(s, path.join(packagesDir, n)); files.push(n); }
      inst.log(L(`Caricati in Packages/: ${files.join(', ')}`, `Uploaded to Packages/: ${files.join(', ')}`));
      return { files, components: [], installed: false };
    }
    const r = await importPackages(dir, sources, { log: m => inst.log(m), move: true, names });
    const list = r.components.map(c => `${c.name} v${c.version}`).join(', ');
    inst.log(L(`Caricamento completato: ${list || 'nessun componente nuovo'}`, `Upload completed: ${list || 'no new component'}`));
    let regenerated = false;
    try {
      regenerated = await regenerateIfUsed(inst, r.added);
    } catch (e) {
      inst.log(L(`Rigenerazione della mod fallita: ${e.message}`, `Mod rebuild failed: ${errEn(e)}`));
    }
    return { ...r, installed: true, regenerated };
  } catch (e) {
    // the browser may have closed the connection: the error is at least in the instance log
    inst.log(L(`Caricamento di ${clean} fallito: ${e.message}`, `Upload of ${clean} failed: ${errEn(e)}`));
    if (e instanceof HttpError) throw e;
    fail(400)(e);
  } finally {
    if (install) installing.delete(dir);
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}, { raw: true });

// ---------- Server update (steamcmd) ----------

const logShared = dir => msg => { for (const i of sharing(dir)) i.log(msg); };

route('GET', '/api/instances/:id/server-update', ({ id }) => updater.info(getInstance(id).config.installDir));

route('POST', '/api/instances/:id/server-update/check', async ({ id }) => {
  const dir = getInstance(id).config.installDir;
  // steamcmd must not run twice at the same time: it shares folders and locks
  if (workshop.busy()) throw new HttpError(409, 'Download dal Workshop in corso: riprova quando finisce', 'Workshop download in progress: try again when it finishes');
  return updater.check(dir).catch(fail(502));
});

route('POST', '/api/instances/:id/server-update', async ({ id, body }) => {
  const dir = getInstance(id).config.installDir;
  const running = sharing(dir).filter(i => i.proc || i.launching);
  if (running.length) {
    const names = running.map(i => `"${i.config.name}"`).join(', ');
    throw new HttpError(409, `Ferma prima i server che usano questa installazione: ${names}`, `First stop the servers using this installation: ${names}`);
  }
  if (filesBusy(dir) || workshop.busy()) throw new HttpError(409, 'Installazione o aggiornamento già in corso', 'Installation or update already in progress');
  installing.add(dir);
  try {
    return updater.start(dir, { validate: body.validate === true, log: logShared(dir), onEnd: () => installing.delete(dir) });
  } catch (e) {
    installing.delete(dir);
    fail(409)(e);
  }
});

// Installed tracks and cars, to compose the server mod
route('GET', '/api/instances/:id/components', async ({ id }) =>
  (await modbuilder.listComponents(getInstance(id).config.installDir)).map(({ kind, name, version }) => ({ kind, name, version })));

route('GET', '/api/instances/:id/components/:kind/:name/:version', async ({ id, kind, name, version }) => {
  const dir = getInstance(id).config.installDir;
  const c = (await modbuilder.listComponents(dir)).find(x =>
    x.kind === kind && x.name === decodeURIComponent(name) && x.version === decodeURIComponent(version));
  if (!c) throw new HttpError(404, 'Componente non trovato', 'Component not found');
  return modbuilder.readComponentDetails(dir, c);
});

// ---------- Content removal ----------

// A mod is in use if it is the mod of a server on the same installation and: it is the newest version
// with that name (the one the server loads), or that server is running. Returns the server's name.
const modInUse = dir => (mod, mods) => {
  const lower = s => String(s ?? '').toLowerCase();
  const newest = mods.filter(m => lower(m.name) === lower(mod.name)).sort((a, b) => modbuilder.compareVersions(b.version, a.version))[0];
  const user = sharing(dir).find(i => lower(i.config.mod) === lower(mod.name) && (newest === mod || i.proc || i.launching));
  return user?.config.name ?? null;
};

async function withFilesLock(dir, fn) {
  if (filesBusy(dir)) throw new HttpError(409, 'Installazione o aggiornamento già in corso', 'Installation or update already in progress');
  installing.add(dir);
  try { return await fn(); } finally { installing.delete(dir); }
}

route('DELETE', '/api/instances/:id/components/:kind/:name/:version', async ({ id, kind, name, version, query }) => {
  const inst = getInstance(id);
  const dir = inst.config.installDir;
  const spec = { kind, name: decodeURIComponent(name), version: decodeURIComponent(version) };
  return withFilesLock(dir, async () => {
    const r = await removeComponent(dir, spec, { alsoPackage: query.get('package') === '1' }).catch(fail(400));
    inst.log(L(`Rimosso ${r.removed}${r.package ? ` (e ${r.package} da Packages/)` : ''}`, `Removed ${r.removed}${r.package ? ` (and ${r.package} from Packages/)` : ''}`));
    return r;
  });
});

route('DELETE', '/api/instances/:id/mods/:file', async ({ id, file, query }) => {
  const inst = getInstance(id);
  const dir = inst.config.installDir;
  return withFilesLock(dir, async () => {
    const r = await removeMod(dir, decodeURIComponent(file), { alsoPackage: query.get('package') === '1', inUse: modInUse(dir) }).catch(fail(400));
    inst.log(L(`Rimossa la mod ${r.removed}${r.package ? ` (e ${r.package} da Packages/)` : ''}`, `Removed mod ${r.removed}${r.package ? ` (and ${r.package} from Packages/)` : ''}`));
    return r;
  });
});

// Installed mods with, for each one, the server using it (not removable)
route('GET', '/api/instances/:id/mods', async ({ id }) => {
  const dir = getInstance(id).config.installDir;
  const mods = await rf2.listMods(dir);
  const inUse = modInUse(dir);
  return mods.map(m => ({ ...m, usedBy: inUse(m, mods) }));
});

// With several installed versions of one mod name the dedicated server does not load the newest
// (seen on build 1134: testlvf1 1.0, 1.1 and 1.2 installed, it loaded 1.0), and Packages/<name>.rfmod
// only holds the newest one, so clients could not download the mod they are asked for. After a
// rebuild the older versions built by the manager (ID=RF2MGR) are removed, unless a running server
// on the same installation uses that mod name.
async function removeOlderServerMods(inst, mod) {
  const dir = inst.config.installDir;
  const same = m => m.name.toLowerCase() === mod.name.toLowerCase() && m.version !== mod.version;
  const older = (await rf2.listMods(dir)).filter(same);
  if (!older.length) return;
  const running = sharing(dir).find(i => i !== inst && (i.proc || i.launching) && i.config.mod?.toLowerCase() === mod.name.toLowerCase());
  if (running) {
    inst.log(L(`Versioni precedenti di "${mod.name}" lasciate installate: le usa "${running.config.name}"`,
      `Older versions of "${mod.name}" left installed: "${running.config.name}" uses them`));
    return;
  }
  for (const m of older) {
    const text = await fs.readFile(path.join(dir, 'Manifests', m.file), 'latin1').catch(() => '');
    if (!/^ID=RF2MGR\s*$/m.test(text)) continue;
    await removeMod(dir, m.file);
    inst.log(L(`Rimossa la versione precedente ${m.name} v${m.version}`, `Removed the older version ${m.name} v${m.version}`));
  }
}

// Builds the server mod with the chosen tracks and cars, installs it, sets it as the instance's mod
// and writes the event tracks in Dedicated<mod>.ini. Call it with the lock held.
async function createServerMod(inst, spec) {
  const dir = inst.config.installDir;
  const version = modbuilder.nextModVersion(await rf2.listMods(dir), spec.name, spec.version);
  inst.log(L(`Creazione mod del server "${spec.name}" v${version}…`, `Creating server mod "${spec.name}" v${version}…`));
  const mod = await modbuilder.buildServerMod(dir, { ...spec, version }).catch(fail(400));
  inst.log(L(`Creato ${path.basename(mod.file)}: ${mod.layouts.length} layout, ${mod.teams.length} livree`,
    `Created ${path.basename(mod.file)}: ${mod.layouts.length} layouts, ${mod.teams.length} liveries`));
  const r = await installTrackedPackage(dir, path.basename(mod.file)).catch(fail(500));
  if (!(await rf2.listMods(dir)).some(m => m.name === mod.name && m.version === mod.version)) {
    throw new HttpError(500, `ModMgr non ha installato la mod (code=${r.code}) ${r.output ?? ''}`.trim(), `ModMgr did not install the mod (code=${r.code}) ${r.output ?? ''}`.trim());
  }
  await removeOlderServerMods(inst, mod);
  const ini = await rf2.writeDedicatedTracks(dir, inst.config.profile, mod.name, mod.trackIds);
  // vehicle filter of the previous mod: without updating it the new cars would be excluded
  if (await rf2.profileExists(dir, inst.config.profile)) {
    await rf2.patchProfileKeys(dir, inst.config.profile, { player: { 'MULTI Allowed Vehicles': events.allowedVehicles(mod.classes) } });
  }
  // the composition is saved without component versions: a rebuild uses the newest ones
  const strip = list => list.map(({ name, layouts, teams }) => ({ name, ...(layouts && { layouts }), ...(teams && { teams }) }));
  inst.config = await store.update(inst.config.id, {
    mod: mod.name,
    // eventNames: EventName of the layouts actually included, in order (needed to start headless)
    serverMod: { name: spec.name, version: mod.version, tracks: strip(spec.tracks), cars: strip(spec.cars), classes: mod.classes, eventNames: mod.layouts },
  });
  inst.log(L(`Mod "${mod.name}" v${mod.version} installata e impostata; piste dell'evento in ${path.basename(ini)}`,
    `Mod "${mod.name}" v${mod.version} installed and selected; event tracks in ${path.basename(ini)}`));
  return mod;
}

// If one of the components just installed (Workshop or upload: new versions only) is used by the
// server mod, rebuilds the mod with the new versions. Call it with the lock held. True if rebuilt.
async function regenerateIfUsed(inst, components) {
  const sm = inst.config.serverMod;
  const names = new Set(components.map(c => c.name));
  if (!sm || !inst.config.mod || ![...sm.tracks, ...sm.cars].some(c => names.has(c.name))) return false;
  inst.log(L(`Rigenero la mod del server "${sm.name}" con i contenuti aggiornati`, `Rebuilding the server mod "${sm.name}" with the updated content`));
  await createServerMod(inst, { name: sm.name, tracks: sm.tracks, cars: sm.cars });
  return true;
}

route('POST', '/api/instances/:id/servermod', async ({ id, body }) => {
  const inst = getInstance(id);
  return withInstallLock(inst, () => createServerMod(inst, body));
});

// ---------- Events (wizard) ----------

route('GET', '/api/event-presets', () => ({ defaults: events.DEFAULT_EVENT, presets: events.PRESETS }));
route('GET', '/api/instances/:id/events', ({ id }) => { getInstance(id); return eventStore.list(id); });
route('POST', '/api/instances/:id/events', async ({ id, body }) => { getInstance(id); return eventStore.upsert(id, { ...body, id: undefined }); });
route('PUT', '/api/instances/:id/events/:eid', async ({ id, eid, body }) => {
  getInstance(id);
  if (!eventStore.get(id, eid)) throw new HttpError(404, 'Evento non trovato', 'Event not found');
  return eventStore.upsert(id, { ...body, id: eid });
});
route('DELETE', '/api/instances/:id/events/:eid', async ({ id, eid }) => { await eventStore.remove(id, eid); return { ok: true }; });

// Applies the event: server mod (rebuilt only if tracks/cars changed), options in the profile files,
// access in the instance configuration; with start=true it also starts the server.
route('POST', '/api/instances/:id/events/:eid/apply', async ({ id, eid, body }) => {
  const inst = getInstance(id);
  const ev = eventStore.get(id, eid);
  if (!ev) throw new HttpError(404, 'Evento non trovato', 'Event not found');
  try { events.validateForApply(ev); } catch (e) { fail(400)(e); }
  const result = await withInstallLock(inst, async dir => {
    const profile = inst.config.profile;
    inst.log(L(`Applico l'evento "${ev.name}"`, `Applying event "${ev.name}"`));
    let rebuilt = false;
    if (!events.sameContent(ev, inst.config.serverMod) || inst.config.mod !== events.modNameFor(ev)) {
      await createServerMod(inst, { name: events.modNameFor(ev), tracks: ev.tracks, cars: ev.cars });
      rebuilt = true;
    } else {
      inst.log(L('Piste e auto invariate: riuso la mod del server già generata', 'Tracks and cars unchanged: reusing the server mod already built'));
    }
    // on a new installation the profile does not exist yet: it is created (copy or rF2, about a minute).
    // After the server mod: the dedicated server exits at once if it finds only "All Tracks & Cars"
    await inst.ensureProfile().catch(fail(500));
    const keys = events.eventToProfile(ev, { classes: inst.config.serverMod?.classes ?? [] });
    const { missing } = await rf2.patchProfileKeys(dir, profile, keys);
    if (missing.length) inst.log(L(`Attenzione: chiavi non trovate nel profilo: ${missing.join(', ')}`, `Warning: keys not found in the profile: ${missing.join(', ')}`));
    const access = {};
    if (ev.access.serverName.trim()) access.serverName = ev.access.serverName.trim();
    access.joinPassword = ev.access.joinPassword;
    access.maxPlayers = ev.access.maxPlayers;
    inst.config = await store.update(id, access).catch(fail(400));
    inst.log(L(`Evento "${ev.name}" applicato`, `Event "${ev.name}" applied`));
    return { ok: true, rebuilt, missing, mod: inst.config.mod };
  });
  if (body?.start) {
    await inst.start().catch(fail(400));
  }
  return result;
});

// ---------- Steam Workshop ----------

route('GET', '/api/instances/:id/workshop', async ({ id, query }) =>
  workshop.list(getInstance(id).config.installDir, { refresh: query.get('refresh') === '1' }));

route('POST', '/api/instances/:id/workshop', async ({ id, body }) => {
  const inst = getInstance(id);
  requireStopped(inst);
  const dir = inst.config.installDir;
  if (installing.has(dir)) throw new HttpError(409, 'Installazione già in corso', 'Installation already in progress');
  if (updater.busy()) throw new HttpError(409, 'Aggiornamento del server in corso: riprova quando finisce', 'Server update in progress: try again when it finishes');
  return workshop.enqueue(dir, body.id, {
    log: msg => inst.log(msg),
    canInstall: () => !inst.proc,
    // If the updated content is part of the server mod, rebuild the mod with the new versions
    onDone: async job => {
      installing.add(dir);
      try {
        await regenerateIfUsed(inst, job.added ?? []);
      } catch (e) {
        inst.log(L(`Rigenerazione della mod fallita: ${e.message}`, `Mod rebuild failed: ${errEn(e)}`));
      } finally {
        installing.delete(dir);
      }
    },
  }).catch(fail(400));
});

route('GET', '/api/instances/:id/results', ({ id }) => results.listResults(getInstance(id).config.installDir));
route('GET', '/api/instances/:id/results/:file', async ({ id, file }) => {
  try { return await results.readResult(getInstance(id).config.installDir, decodeURIComponent(file)); }
  catch (e) { fail(e.code === 'ENOENT' ? 404 : 400)(e); }
});

// Validation of an installation folder from the UI
route('POST', '/api/validate-install', async ({ body }) => {
  try {
    await rf2.validateInstallDir(body.installDir ?? '');
    return { ok: true, mods: await rf2.listMods(body.installDir) };
  } catch (e) {
    return { ok: false, error: e.message, errorEn: errEn(e) };
  }
});

// ---------- server ----------

const server = http.createServer(async (req, res) => {
  try {
    if (!checkAuth(req)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="rF2 Server Manager"' });
      return res.end();
    }
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': connected\n\n');
      sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
        const body = !r.raw && ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : undefined;
        return send(res, 200, (await r.handler({ ...params, body, req, query: url.searchParams })) ?? { ok: true });
      }
      throw new HttpError(404, 'Endpoint non trovato', 'Endpoint not found');
    }

    if (req.method !== 'GET') throw new HttpError(405, 'Metodo non consentito', 'Method not allowed');
    await serveStatic(req, res, url.pathname);
  } catch (e) {
    const status = e.status ?? 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message, errorEn: errEn(e) });
    else res.end();
  }
});
// Large uploads take longer than Node's default 5 minutes for a whole request.
// The headers limit (headersTimeout) stays; access is password protected anyway.
server.requestTimeout = 0;

// Before any server starts: plugins connect to these addresses as soon as they are loaded.
try {
  await startForwards(parseForwards(process.env.RF2_TCP_FORWARDS));
} catch (e) {
  console.error(`RF2_TCP_FORWARDS: ${e.message}; no TCP forward started`);
}

for (const cfg of await store.load()) attach(cfg);
await workshop.init();
await eventStore.load();
workshop.on('job', job => broadcast('workshop', job));
updater.on('job', job => broadcast('serverUpdate', job));
// first start: see "First start" above
if (!instances.size && setup.installDir) {
  try {
    await rf2.validateInstallDir(setup.installDir);
    await createFirstServer();
  } catch (e) {
    if (process.env.RF2_AUTO_INSTALL === '1') installServer();
    else console.log(`First start: no server created (${e.message})`);
  }
}
// temporary folders of uploads interrupted by a manager shutdown
for (const dir of new Set([...instances.values()].map(i => i.config.installDir))) {
  await upload.cleanStaging(path.join(dir, 'Packages')).catch(() => {});
}

server.listen(PORT, HOST, () => {
  console.log(`rF2 Server Manager on http://${HOST}:${PORT}${PASSWORD ? ' (Basic Auth enabled)' : ''}`);
  if (diagnostics) sampleDiagnostics();
});

async function shutdown() {
  console.log('Stopping the servers...');
  diagnostics?.close();
  await Promise.allSettled([...instances.values()].map(i => i.stop()));
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
