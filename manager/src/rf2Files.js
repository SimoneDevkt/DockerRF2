// Reading/writing the configuration files and the content of an rFactor 2 Dedicated installation.
import fs from 'node:fs/promises';
import path from 'node:path';
import { E } from './i18n.js';

export const EXE_RELATIVE = path.join('Bin64', 'rFactor2 Dedicated.exe');

export async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

export async function validateInstallDir(dir) {
  if (!path.isAbsolute(dir)) throw E('installDir deve essere un percorso assoluto', 'installDir must be an absolute path');
  if (!(await exists(path.join(dir, EXE_RELATIVE)))) {
    throw E(`"${EXE_RELATIVE}" non trovato in ${dir}`, `"${EXE_RELATIVE}" not found in ${dir}`);
  }
}

export function profileDir(installDir, profile) {
  return path.join(installDir, 'UserData', profile);
}

// The player file is "player.JSON" in the default profile; for custom profiles
// "<profile>.JSON" is tried first.
async function playerFile(installDir, profile) {
  const dir = profileDir(installDir, profile);
  const named = path.join(dir, `${profile}.JSON`);
  return (await exists(named)) ? named : path.join(dir, 'player.JSON');
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

// rF2's JSON parser is stricter than the standard: it rejects reformatted files (spaces after ":",
// LF line endings, unescaped "/"). So the file is never re-serialised: only the text of the value is
// replaced in place, leaving everything else untouched.
const rf2String = s => JSON.stringify(s).replace(/\//g, '\\/');
const reEscape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function formatValue(value, oldRaw) {
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw E('Numero non valido', 'Invalid number');
    // a value that was a float stays a float (e.g. 1 -> 1.0)
    return Number.isInteger(value) && /[.eE]/.test(oldRaw) ? value.toFixed(1) : String(value);
  }
  if (typeof value === 'string') return rf2String(value);
  throw E(`Tipo non supportato: ${typeof value}`, `Unsupported type: ${typeof value}`);
}

export function patchJsonText(text, section, key, value) {
  const secRe = new RegExp(`^( *)${reEscape(rf2String(section))}\\s*:\\s*\\{`, 'm');
  const sec = secRe.exec(text);
  if (!sec) throw E(`Sezione non trovata: ${section}`, `Section not found: ${section}`);
  const start = sec.index + sec[0].length;
  const endRe = new RegExp(`^${sec[1]}\\}`, 'mg');
  endRe.lastIndex = start;
  const end = endRe.exec(text)?.index ?? text.length;
  const body = text.slice(start, end);
  const keyRe = new RegExp(`(^\\s*${reEscape(rf2String(key))}\\s*:)([^\\r\\n]*?)(,?)(\\r?)$`, 'm');
  const m = keyRe.exec(body);
  if (!m) throw E(`Chiave non trovata: ${section}/${key}`, `Key not found: ${section}/${key}`);
  const newLine = m[1] + formatValue(value, m[2]) + m[3] + m[4];
  const out = text.slice(0, start) + body.slice(0, m.index) + newLine + body.slice(m.index + m[0].length) + text.slice(end);
  // check: the result must be valid JSON and contain the new value
  if (JSON.parse(out)[section][key] !== value) throw E(`Verifica fallita per ${section}/${key}`, `Check failed for ${section}/${key}`);
  return out;
}

// Applies a list of changes [{section, key, value}] to an rF2 file preserving its format.
async function patchFile(file, changes) {
  if (!changes.length) return;
  let text = await fs.readFile(file, 'utf8');
  for (const { section, key, value } of changes) text = patchJsonText(text, section, key, value);
  const backup = `${file}.manager-bak`;
  if (!(await exists(backup))) await fs.copyFile(file, backup); // backup of the original file, only once
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, text);
  await fs.rename(tmp, file);
}

function findSection(doc, key) {
  for (const [name, section] of Object.entries(doc)) {
    if (section && typeof section === 'object' && key in section) return name;
  }
  return null;
}

function getKey(doc, key) {
  for (const section of Object.values(doc)) {
    if (section && typeof section === 'object' && key in section) return section[key];
  }
  return undefined;
}

// Map: instance field -> [file, rF2 key]
const FIELD_MAP = {
  serverName: ['mp', 'Default Game Name'],
  joinPassword: ['mp', 'Join Password'],
  adminPassword: ['mp', 'Admin Password'],
  maxPlayers: ['mp', 'Max MP Players'],
  simPort: ['mp', 'Simulation Port'],
  httpPort: ['mp', 'HTTP Server Port'],
  webuiPort: ['player', 'WebUI port'],
  mod: ['player', 'Game Description'], // mod loaded by +oneclick
  // rF2 looks the mod up by name and version: with a stale version it does not find a rebuilt mod
  // ("Mod '<name>' could not be found") and falls back to another installed mod
  modVersion: ['player', 'Game Version'],
};

async function files(installDir, profile) {
  return {
    mp: path.join(profileDir(installDir, profile), 'Multiplayer.JSON'),
    player: await playerFile(installDir, profile),
  };
}

export async function readServerSettings(installDir, profile) {
  const f = await files(installDir, profile);
  const docs = { mp: await readJson(f.mp), player: await readJson(f.player) };
  const out = {};
  for (const [field, [which, key]] of Object.entries(FIELD_MAP)) out[field] = getKey(docs[which], key);
  return out;
}

// Returns false if the profile does not exist yet: rF2 creates Multiplayer.JSON/player.JSON at the first start.
// Creates the profile `to` by copying the files of `from` (same installation). The player file is
// player.JSON only in the "player" profile: for the others rF2 looks for <profile>.JSON and, if missing,
// creates one with default values (WebUI on 5397, clashing with the first server).
export async function copyProfile(installDir, from, to) {
  const src = await files(installDir, from);
  const dir = profileDir(installDir, to);
  await fs.mkdir(dir, { recursive: true });
  await fs.copyFile(src.mp, path.join(dir, 'Multiplayer.JSON'));
  await fs.copyFile(src.player, path.join(dir, to === 'player' ? 'player.JSON' : `${to}.JSON`));
}

export async function profileExists(installDir, profile) {
  const f = await files(installDir, profile);
  return (await exists(f.mp)) && (await exists(f.player));
}

export async function writeServerSettings(installDir, profile, settings) {
  const f = await files(installDir, profile);
  const docs = { mp: await readJson(f.mp), player: await readJson(f.player) };
  const changes = { mp: [], player: [] };
  const missing = [];
  for (const [field, [which, key]] of Object.entries(FIELD_MAP)) {
    const value = settings[field];
    if (value === undefined) continue;
    const section = findSection(docs[which], key);
    if (!section) { missing.push(key); continue; }
    if (docs[which][section][key] !== value) changes[which].push({ section, key, value });
  }
  await patchFile(f.mp, changes.mp);
  await patchFile(f.player, changes.player);
  return { missing };
}

// Writes arbitrary keys of the profile files, finding their section by key name:
// keys = { player: { 'MULTI Race Laps': 12 }, mp: { 'Practice 1 Time': 20 } }.
// Keys missing from the file are reported in missing (they are not added: rF2 would write them
// in a format the manager does not control).
export async function patchProfileKeys(installDir, profile, keys) {
  const f = await files(installDir, profile);
  const missing = [];
  for (const which of ['player', 'mp']) {
    const entries = Object.entries(keys[which] ?? {});
    if (!entries.length) continue;
    const doc = await readJson(f[which]);
    const changes = [];
    for (const [key, value] of entries) {
      const section = findSection(doc, key);
      if (!section) { missing.push(key); continue; }
      const old = doc[section][key];
      if (typeof old !== typeof value) throw E(`Tipo inatteso per ${key}: ${typeof old} nel file, ${typeof value} richiesto`, `Unexpected type for ${key}: ${typeof old} in the file, ${typeof value} requested`);
      if (old !== value) changes.push({ section, key, value });
    }
    await patchFile(f[which], changes);
  }
  return { missing };
}

// Advanced options: returns every key of Multiplayer.JSON with the "#" comments.
export async function readMultiplayerRaw(installDir, profile) {
  return readJson((await files(installDir, profile)).mp);
}

export async function patchMultiplayerRaw(installDir, profile, patch) {
  const file = (await files(installDir, profile)).mp;
  const doc = await readJson(file);
  const changes = [];
  for (const [section, values] of Object.entries(patch)) {
    if (!Object.hasOwn(doc, section)) throw E(`Sezione sconosciuta: ${section}`, `Unknown section: ${section}`);
    for (const [k, v] of Object.entries(values)) {
      if (!Object.hasOwn(doc[section], k) || k.endsWith('#')) throw E(`Chiave non valida: ${section}/${k}`, `Invalid key: ${section}/${k}`);
      if (typeof v !== typeof doc[section][k]) throw E(`Tipo errato per ${k}`, `Wrong type for ${k}`);
      changes.push({ section, key: k, value: v });
    }
  }
  await patchFile(file, changes);
}

// Minimal parser for the INI-like manifest files (.mft).
function parseMft(text) {
  const sections = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { cur = { type: sec[1], values: {} }; sections.push(cur); continue; }
    const kv = line.match(/^([^=]+)=(.*)$/);
    if (kv && cur) {
      const k = kv[1].trim();
      (cur.values[k] ??= []).push(kv[2].trim());
    }
  }
  return sections;
}

const COMPONENT_TYPES = { 1: 'track', 2: 'vehicle' };

// Lists the installed mods (Manifests/*.mft) with their tracks and cars.
export async function listMods(installDir) {
  const dir = path.join(installDir, 'Manifests');
  if (!(await exists(dir))) return [];
  const mods = [];
  for (const f of await fs.readdir(dir)) {
    if (!f.toLowerCase().endsWith('.mft')) continue;
    const sections = parseMft(await fs.readFile(path.join(dir, f), 'utf8'));
    const mod = sections.find(s => s.type === 'Mod');
    if (!mod) continue;
    mods.push({
      file: f,
      name: mod.values.Name?.[0],
      version: mod.values.Version?.[0],
      components: sections
        .filter(s => s.type === 'Component')
        .map(s => ({ name: s.values.Name?.[0], version: s.values.Version?.[0], type: COMPONENT_TYPES[s.values.Type?.[0]] ?? 'other' })),
    });
  }
  return mods.sort((a, b) => a.name.localeCompare(b.name));
}

// Event tracks: [TRACKS] section of UserData/<profile>/Dedicated<mod>.ini, one ID per line
// (the .gdb name in upper case, e.g. INDIANAPOLIS2020_500). The rest of the file is kept; if the file
// does not exist yet (rF2 creates it when the mod first starts) a minimal one is written.
export async function writeDedicatedTracks(installDir, profile, mod, trackIds) {
  if (!trackIds.length) throw E('Serve almeno una pista', 'At least one track is required');
  const file = path.join(profileDir(installDir, profile), `Dedicated${mod}.ini`);
  const body = trackIds.map(id => `${id}\r\n`).join('');
  let text = (await exists(file)) ? await fs.readFile(file, 'latin1') : '[SETTINGS]\r\n\r\n[TRACKS]\r\n';
  const m = /^\[TRACKS\][^\r\n]*\r?\n/mi.exec(text);
  if (!m) {
    text = text.replace(/(\r?\n)?$/, '\r\n') + '[TRACKS]\r\n' + body;
  } else {
    const start = m.index + m[0].length;
    const next = /^\[/m.exec(text.slice(start));
    const end = next ? start + next.index : text.length;
    // the block's comment lines (e.g. "// Available track list ...") are kept
    const keep = text.slice(start, end).split(/\r?\n/).filter(l => l.trim().startsWith('//')).map(l => `${l}\r\n`).join('');
    text = text.slice(0, start) + keep + body + (next ? '\r\n' : '') + text.slice(end);
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, 'latin1');
  return file;
}

// Packages (.rfcmp/.rfmod) in Packages/, not necessarily installed.
export async function listPackages(installDir) {
  const dir = path.join(installDir, 'Packages');
  if (!(await exists(dir))) return [];
  const out = [];
  for (const f of await fs.readdir(dir)) {
    if (!/\.(rfcmp|rfmod)$/i.test(f)) continue;
    const st = await fs.stat(path.join(dir, f));
    if (!st.isFile()) continue;
    out.push({ file: f, size: st.size, modified: st.mtime });
  }
  return out;
}
