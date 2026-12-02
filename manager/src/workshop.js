// rFactor 2 Steam Workshop content (app 365960): official Studio 397 catalogue, download with
// steamcmd (anonymous login, verified in the container), installation with ModMgr, update
// checks. See docs/technical-notes.md, "Steam Workshop content".
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exists } from './rf2Files.js';
import { compareVersions, listComponents } from './modbuilder.js';
import { installTrackedPackage } from './package-receipts.js';
import { E, L, errEn } from './i18n.js';

export const RF2_APP = '365960';
const DETAILS_URL = 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/';
const DETAILS_TTL_MS = 30 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;
const CATALOG_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'catalog', 'official.json');

// "2141682966", "https://steamcommunity.com/sharedfiles/filedetails/?id=2141682966&searchtext=" …
export function parseWorkshopId(input) {
  const s = String(input ?? '').trim();
  const m = s.match(/^(\d{6,12})$/) ?? s.match(/[?&]id=(\d{6,12})\b/);
  if (!m) throw E('ID o link del Workshop non valido', 'Invalid Workshop ID or link');
  return m[1];
}

export async function loadOfficialCatalog() {
  return JSON.parse(await fs.readFile(CATALOG_FILE, 'utf8'));
}

// ---------------------------------------------------------------------------------------------
// Item details from Steam's public API (no key needed)

export function normalizeDetails(d) {
  if (d.result !== 1) return { id: String(d.publishedfileid), ok: false };
  return {
    id: String(d.publishedfileid),
    ok: true,
    title: d.title?.trim() ?? '',
    size: Number(d.file_size) || 0,
    updated: Number(d.time_updated) || 0, // Unix seconds
    preview: d.preview_url || null,
    creator: d.creator,
    appId: String(d.consumer_app_id),
    tags: (d.tags ?? []).map(t => t.tag),
  };
}

export async function fetchDetails(ids, { fetchImpl = fetch } = {}) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const body = new URLSearchParams({ itemcount: String(chunk.length) });
    chunk.forEach((id, j) => body.append(`publishedfileids[${j}]`, id));
    const res = await fetchImpl(DETAILS_URL, { method: 'POST', body, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Steam API: HTTP ${res.status}`);
    const json = await res.json();
    for (const d of json.response?.publishedfiledetails ?? []) out.set(String(d.publishedfileid), normalizeDetails(d));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// steamcmd

export function steamcmdArgs(id) {
  return ['+@sSteamCmdForcePlatformType', 'windows', '+login', 'anonymous', '+workshop_download_item', RF2_APP, id, '+quit'];
}

// Result from steamcmd's output: Success. Downloaded item <id> to "<dir>" (<n> bytes)
export function parseSteamcmdResult(output, id) {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, '');
  const ok = clean.match(new RegExp(`Success\\. Downloaded item ${id} to "([^"]+)"`));
  if (ok) return { ok: true, dir: ok[1] };
  const err = clean.match(/ERROR!?[^\r\n]*/);
  return { ok: false, error: err ? err[0].trim() : null };
}

async function dirSize(dir) {
  let total = 0;
  try {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      total += e.isDirectory() ? await dirSize(p) : (await fs.stat(p)).size;
    }
  } catch { /* folder not created yet */ }
  return total;
}

// Folders where steamcmd keeps partial and complete downloads (they depend on the home folder)
function steamWorkshopRoots() {
  const home = os.homedir();
  return [path.join(home, '.steam', 'SteamApps', 'workshop'), path.join(home, 'Steam', 'steamapps', 'workshop'),
    path.join(home, '.local', 'share', 'Steam', 'steamapps', 'workshop')];
}

export function downloadItem(id, { steamcmd = process.env.RF2_STEAMCMD ?? 'steamcmd', onLine = () => {}, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    let output = '';
    let proc;
    try {
      proc = spawn(steamcmd, steamcmdArgs(id), { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(E(`steamcmd non disponibile: ${e.message}`, `steamcmd not available: ${e.message}`));
    }
    const progress = setInterval(async () => {
      let bytes = 0;
      for (const r of steamWorkshopRoots()) bytes += await dirSize(path.join(r, 'downloads', RF2_APP, id));
      onProgress(bytes);
    }, 2000);
    const timer = setTimeout(() => proc.kill('SIGKILL'), DOWNLOAD_TIMEOUT_MS);
    const take = chunk => {
      const s = chunk.toString();
      output += s;
      for (const l of s.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) if (l.trim()) onLine(l.trim());
    };
    proc.stdout.on('data', take);
    proc.stderr.on('data', take);
    proc.on('error', e => { clearInterval(progress); clearTimeout(timer); reject(E(`steamcmd non disponibile: ${e.message}`, `steamcmd not available: ${e.message}`)); });
    proc.on('close', () => {
      clearInterval(progress);
      clearTimeout(timer);
      const r = parseSteamcmdResult(output, id);
      if (r.ok) resolve(r.dir);
      else reject(r.error ? new Error(r.error) : E('steamcmd non ha scaricato l\'item', 'steamcmd did not download the item'));
    });
  });
}

// ---------------------------------------------------------------------------------------------
// State of the imported content, per installation: <dataDir>/workshop.json
//   { "<installDir>": { "<id>": { title, updated, files, components:[{name,version,kind}], importedAt } } }

class WorkshopState {
  constructor(dataDir) { this.file = path.join(dataDir, 'workshop.json'); this.data = {}; }
  async load() {
    try { this.data = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  items(installDir) { return this.data[installDir] ?? {}; }
  async set(installDir, id, entry) {
    (this.data[installDir] ??= {})[id] = entry;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(`${this.file}.tmp`, JSON.stringify(this.data, null, 2));
    await fs.rename(`${this.file}.tmp`, this.file);
  }
}

const componentKey = c => `${c.kind}:${c.name}@${c.version}`;
const stripVersion = file => file.replace(/\.(rfcmp|rfmod)$/i, '').replace(/[_-]?v\d[\d.]*$/i, '').toLowerCase();

// Free space on the folder's filesystem (bytes), null if it cannot be determined
async function freeSpace(dir) {
  try { const s = await fs.statfs(dir); return s.bavail * s.bsize; } catch { return null; }
}

// Components (.rfcmp) first, then the mods (.rfmod) referencing them; otherwise by name
export const packageOrder = (a, b) => {
  const ra = /\.rfmod$/i.test(a), rb = /\.rfmod$/i.test(b);
  return ra !== rb ? Number(ra) - Number(rb) : path.basename(a).localeCompare(path.basename(b));
};

/**
 * Puts the packages (full paths of .rfcmp/.rfmod files) in Packages/, installs them with ModMgr and
 * returns the installed components (the new ones plus those already installed with the same name).
 * move: move instead of copying (files already on the same filesystem, e.g. a browser upload).
 * names: file name in Packages/ for each source (default: the same).
 */
export async function importPackages(installDir, sources, { log = () => {}, install = installTrackedPackage, move = false,
  names = new Map(), workshopId } = {}) {
  const list = [...sources].sort(packageOrder);
  if (!list.length) throw E('Nessun pacchetto .rfcmp/.rfmod da installare', 'No .rfcmp/.rfmod package to install');
  const packages = path.join(installDir, 'Packages');
  await fs.mkdir(packages, { recursive: true });
  const before = new Set((await listComponents(installDir)).map(componentKey));
  const files = [];
  const copied = new Set();
  for (const src of list) {
    const f = names.get(src) ?? path.basename(src);
    const dest = path.join(packages, f);
    if (move) {
      log(L(`Sposto ${f} in Packages/`, `Moving ${f} to Packages/`));
      await fs.rename(src, dest);
      copied.add(f);
    } else if (!((await exists(dest)) && (await fs.stat(dest)).size === (await fs.stat(src)).size)) {
      log(L(`Copia ${f} in Packages/`, `Copying ${f} to Packages/`));
      await fs.copyFile(src, `${dest}.part`);
      await fs.rename(`${dest}.part`, dest);
      copied.add(f);
    }
    files.push(f);
  }
  for (const f of files) {
    log(L(`Installazione ${f} con ModMgr…`, `Installing ${f} with ModMgr…`));
    const r = await install(installDir, f, { workshopId: copied.has(f) ? workshopId : undefined });
    log(L(`ModMgr terminato (code=${r.code})`, `ModMgr finished (code=${r.code})`));
  }
  const after = await listComponents(installDir);
  const prefixes = new Set(files.map(stripVersion));
  // for each component the newest version counts: after an update the old one stays installed
  const latest = new Map();
  for (const c of after.filter(c => !before.has(componentKey(c)) || prefixes.has(c.name.toLowerCase()))) {
    const k = `${c.kind}:${c.name}`;
    if (!latest.has(k) || compareVersions(c.version, latest.get(k).version) > 0) latest.set(k, c);
  }
  const components = [...latest.values()].map(({ kind, name, version }) => ({ kind, name, version }));
  // added: components (name and version) that were not there before; reinstalling the same
  // version produces none, and the server mod must not be rebuilt
  const added = components.filter(c => !before.has(componentKey(c)));
  return { files, components, added };
}

// Imports a Workshop item already downloaded (steamcmd folder): copies and installs its packages
export async function importDownloaded(installDir, srcDir, opts = {}) {
  const files = (await fs.readdir(srcDir)).filter(f => /\.(rfcmp|rfmod)$/i.test(f));
  if (!files.length) throw E('L\'item non contiene pacchetti .rfcmp/.rfmod', 'The item contains no .rfcmp/.rfmod package');
  return importPackages(installDir, files.map(f => path.join(srcDir, f)), opts);
}

// ---------------------------------------------------------------------------------------------
// Manager: catalogue + job queue (one at a time per installation)

export class Workshop extends EventEmitter {
  constructor(dataDir, { fetchImpl, download = downloadItem } = {}) {
    super();
    this.state = new WorkshopState(dataDir);
    this.fetchImpl = fetchImpl;
    this.download = download;
    this.importer = importDownloaded; // replaceable in tests
    this.cache = new Map(); // id -> { at, details }
    this.jobs = new Map();  // `${installDir}|${id}` -> job
    this.queue = Promise.resolve();
  }

  async init() { await this.state.load(); }

  async details(ids, { refresh = false } = {}) {
    const now = Date.now();
    const missing = ids.filter(id => refresh || !(now - (this.cache.get(id)?.at ?? 0) < DETAILS_TTL_MS));
    if (missing.length) {
      try {
        const got = await fetchDetails(missing, { fetchImpl: this.fetchImpl });
        for (const [id, d] of got) this.cache.set(id, { at: now, details: d });
      } catch (e) {
        if (!ids.some(id => this.cache.has(id))) throw e; // without a cache there is nothing to show
      }
    }
    return new Map(ids.map(id => [id, this.cache.get(id)?.details ?? { id, ok: false }]));
  }

  jobFor(installDir, id) { return this.jobs.get(`${installDir}|${id}`) ?? null; }
  busy(installDir) { return [...this.jobs.values()].some(j => (installDir == null || j.installDir === installDir) && ['queued', 'downloading', 'installing'].includes(j.status)); }

  // List for the UI: official catalogue + items added by hand, with state and updates
  async list(installDir, { refresh = false } = {}) {
    const catalog = await loadOfficialCatalog();
    const imported = this.state.items(installDir);
    const extra = Object.keys(imported).filter(id => !catalog.items.some(i => i.id === id))
      .map(id => ({ id, title: imported[id].title, kind: imported[id].components?.[0]?.kind ?? 'other', components: [] }));
    const all = [...catalog.items.map(i => ({ ...i, official: true })), ...extra.map(i => ({ ...i, official: false }))];
    let details = new Map();
    let detailsError = null;
    try { details = await this.details(all.map(i => i.id), { refresh }); } catch (e) { detailsError = e.message; }
    const installedList = await listComponents(installDir);
    const installedNow = new Set(installedList.map(componentKey));
    const items = all.map(i => {
      const d = details.get(i.id);
      const imp = imported[i.id];
      let present = imp?.components?.filter(c => installedNow.has(componentKey(c))) ?? [];
      // installed before the manager tracked it (by hand, with the script, from another mod):
      // recognised by name; to know whether it needs an update it must be imported once
      if (!present.length) {
        const names = new Set(i.components.map(n => n.toLowerCase()));
        present = installedList.filter(c => names.has(c.name.toLowerCase())).map(({ kind, name, version }) => ({ kind, name, version }));
      }
      return {
        id: i.id, kind: i.kind, official: i.official,
        title: d?.ok ? d.title : i.title,
        size: d?.ok ? d.size : null,
        preview: d?.ok ? d.preview : null,
        updated: d?.ok ? d.updated : null,
        installed: present.length > 0,
        tracked: Boolean(imp),
        components: present,
        updateAvailable: Boolean(imp && present.length && d?.ok && d.updated > (imp.updated ?? 0)),
        job: this.jobFor(installDir, i.id),
      };
    });
    return { items, detailsError };
  }

  /**
   * Queues download + installation. canInstall() must tell whether the server is stopped; onDone
   * gets the result (to rebuild the server mod if needed).
   */
  async enqueue(installDir, rawId, { log = () => {}, canInstall = () => true, onDone = () => {} } = {}) {
    const id = parseWorkshopId(rawId);
    const existing = this.jobFor(installDir, id);
    if (existing && ['queued', 'downloading', 'installing'].includes(existing.status)) throw E('Già in coda', 'Already queued');
    const d = (await this.details([id], { refresh: true })).get(id);
    if (!d?.ok) throw E(`Item ${id} non trovato sul Workshop (privato o rimosso?)`, `Item ${id} not found on the Workshop (private or removed?)`);
    if (d.appId !== RF2_APP) throw E(`L'item ${id} non è un contenuto di rFactor 2`, `Item ${id} is not rFactor 2 content`);
    const space = await freeSpace(installDir);
    if (space != null && d.size && space < d.size * 3) {
      const gb = (d.size * 3 / 2 ** 30).toFixed(1);
      throw E(`Spazio insufficiente: servono circa ${gb} GB liberi`, `Not enough disk space: about ${gb} GB free are needed`);
    }
    const job = { installDir, id, title: d.title, size: d.size, status: 'queued', bytes: 0, error: null, startedAt: Date.now() };
    this.jobs.set(`${installDir}|${id}`, job);
    const emit = () => this.emit('job', job);
    emit();
    this.queue = this.queue.then(async () => {
      let srcDir;
      try {
        job.status = 'downloading'; emit();
        const mb = (d.size / 2 ** 20).toFixed(0);
        log(L(`Workshop: download di "${d.title}" (${id}, ${mb} MB)…`, `Workshop: downloading "${d.title}" (${id}, ${mb} MB)…`));
        srcDir = await this.download(id, {
          onLine: l => { if (/ERROR|Success|Downloading item/i.test(l)) log(`steamcmd: ${l}`); },
          onProgress: b => { job.bytes = Math.min(b, d.size || b); emit(); },
        });
        job.bytes = d.size; job.status = 'installing'; emit();
        if (!canInstall()) throw E('Il server è stato avviato durante il download: fermalo e riprova', 'The server was started during the download: stop it and try again');
        const r = await this.importer(installDir, srcDir, { log, workshopId: id });
        await this.state.set(installDir, id, { title: d.title, updated: d.updated, files: r.files, components: r.components, importedAt: Date.now() });
        job.status = 'done'; job.components = r.components; job.added = r.added; emit();
        const list = r.components.map(c => `${c.name} v${c.version}`).join(', ');
        log(L(`Workshop: "${d.title}" installato (${list || 'nessun componente nuovo'})`, `Workshop: "${d.title}" installed (${list || 'no new component'})`));
        await onDone(job);
      } catch (e) {
        job.status = 'error'; job.error = e.message; job.errorEn = errEn(e); emit();
        log(L(`Workshop: errore con "${d.title}": ${e.message}`, `Workshop: error with "${d.title}": ${errEn(e)}`));
      } finally {
        if (srcDir) await fs.rm(srcDir, { recursive: true, force: true }).catch(() => {});
      }
    });
    return job;
  }
}
