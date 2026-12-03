import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { E } from './i18n.js';
import { receiveBody } from './upload.js';

export const MAX_DLL_SIZE = 32 * 1024 * 1024;
const CONFIG = 'CustomPluginVariables.JSON';
const ENABLED = ' Enabled';
const bad = (it, en, status = 400) => E(it, en, { status });
const missing = e => { if (e.code !== 'ENOENT') throw e; return null; };

export function pluginName(name) {
  if (typeof name !== 'string' || !/^[\w-][\w .()-]{0,135}\.dll$/i.test(name) ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[ .]|$)/i.test(name)) {
    throw bad('Nome DLL non valido', 'Invalid DLL filename');
  }
  return name;
}

export function validatePluginHeader(buf) {
  const pe = buf.length >= 64 ? buf.readUInt32LE(60) : 0;
  const invalid = () => bad('Serve una DLL Windows x64 (PE32+)', 'A Windows x64 DLL (PE32+) is required');
  if (pe < 64 || pe > buf.length - 24 || buf.readUInt16LE(0) !== 0x5a4d ||
      buf.readUInt32LE(pe) !== 0x4550 || buf.readUInt16LE(pe + 4) !== 0x8664 || !(buf.readUInt16LE(pe + 22) & 0x2000)) throw invalid();
  const optionalSize = buf.readUInt16LE(pe + 20), sections = buf.readUInt16LE(pe + 6);
  const optional = pe + 24, sectionTable = optional + optionalSize;
  if (sections < 1 || sections > 96 || optionalSize < 112 || sectionTable + sections * 40 > buf.length ||
      buf.readUInt16LE(optional) !== 0x20b || buf.readUInt32LE(optional + 108) * 8 > optionalSize - 112) throw invalid();
  for (let i = 0; i < sections; i++) {
    const header = sectionTable + i * 40;
    const size = buf.readUInt32LE(header + 16);
    if (size && size + buf.readUInt32LE(header + 20) > buf.length) throw invalid();
  }
}

async function checkPath(file, directory = false) {
  const st = await fs.lstat(file).catch(missing);
  if (st && !(directory ? st.isDirectory() : st.isFile())) {
    throw bad('Percorso plugin non valido', 'Invalid plugin path');
  }
  return st;
}

async function nativePath(dir, name) {
  const files = await fs.readdir(dir).catch(e => missing(e) ?? []);
  const matches = files.filter(file => file.toLowerCase() === name.toLowerCase());
  if (matches.length > 1) throw bad('Percorsi plugin duplicati', 'Duplicate plugin paths', 409);
  return path.join(dir, matches[0] ?? name);
}

async function paths(installDir, profile, create = false) {
  const root = await fs.realpath(installDir);
  const bin = path.join(root, 'Bin64');
  const state = path.join(root, '.rf2-manager-plugins');
  const userdata = path.join(root, 'UserData');
  const profileDir = path.resolve(userdata, profile);
  if (path.dirname(profileDir) !== userdata) throw bad('Profilo non valido', 'Invalid profile');
  const hasBin = await checkPath(bin, true);
  await checkPath(userdata, true);
  const hasProfile = await checkPath(profileDir, true);
  if (create && (!hasBin || !hasProfile)) throw bad('Avvia prima il dedicated per inizializzare il profilo', 'Start the dedicated server first to initialize the profile', 409);
  const dlls = await nativePath(bin, 'Plugins');
  for (const dir of [dlls, state]) if (!(await checkPath(dir, true)) && create) await fs.mkdir(dir);
  const files = await fs.readdir(dlls, { withFileTypes: true }).catch(e => missing(e) ?? []);
  return { dlls, state, files, config: await nativePath(profileDir, CONFIG) };
}

async function readDocument(file) {
  const existed = !!(await checkPath(file));
  const text = existed ? await fs.readFile(file, 'utf8') : '{\r\n}\r\n';
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (data && typeof data === 'object' && !Array.isArray(data)) return { data, text, existed };
  } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  throw bad('Configurazione plugin non valida', 'Invalid plugin configuration', 409);
}

const readConfig = async file => (await readDocument(file)).data;

async function atomicWrite(file, text) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, text, { flag: 'wx' });
    await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(missing); }
}

const atomicJson = (file, data) => atomicWrite(file, JSON.stringify(data, null, 2) + '\n');
const nativeString = value => JSON.stringify(value).replace(/\//g, '\\/');
function nativeValue(value, indent) {
  return JSON.stringify(value, null, 2).replace(/\//g, '\\/')
    .replace(/^(\s*"(?:[^"\\]|\\.)*"): /gm, '$1:').replace(/\n/g, `\r\n${' '.repeat(indent)}`);
}

// The text has already been parsed as JSON. Locate the raw top-level values so other
// settings retain the game's line endings, slash escaping and numeric representation.
function jsonMembers(text) {
  let depth = 0, entry, opening;
  const entries = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],:]/g)) {
    const [value] = token;
    if (depth === 1) {
      if (!entry && value.startsWith('"')) entry = { key: JSON.parse(value), keyStart: token.index };
      else if (entry && entry.start === undefined && value === ':') {
        const after = token.index + 1;
        entry.start = after + text.slice(after).search(/\S/);
      } else if (entry && (value === ',' || value === '}')) {
        entry.end = entry.start + text.slice(entry.start, token.index).trimEnd().length;
        entries.push(entry);
        entry = null;
      }
    }
    if (value === '{' || value === '[') {
      if (!depth) opening = token.index;
      depth++;
    } else if (value === '}' || value === ']') depth--;
  }
  return { entries, opening };
}

function updateMember(text, key, raw, indent) {
  const { entries, opening } = jsonMembers(text);
  const index = entries.findIndex(entry => entry.key === key);
  if (index >= 0 && entries.findLastIndex(entry => entry.key === key) !== index) {
    throw bad('Chiave duplicata nella configurazione plugin', 'Duplicate key in plugin configuration', 409);
  }
  const entry = entries[index];
  if (entry && raw !== undefined) return text.slice(0, entry.start) + raw + text.slice(entry.end);
  if (entry) {
    if (entries[index + 1]) return text.slice(0, entry.keyStart) + text.slice(entries[index + 1].keyStart);
    return text.slice(0, entries[index - 1]?.end ?? entry.keyStart) + text.slice(entry.end);
  }
  if (raw === undefined) return text;
  const last = entries.at(-1);
  const after = last?.end ?? opening + 1;
  const line = `${last ? ',' : ''}\r\n${' '.repeat(indent)}${nativeString(key)}:${raw}`;
  return text.slice(0, after) + line + text.slice(after);
}

async function digest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const marker = (p, name) => path.join(p.state, `${name.toLowerCase()}.json`);
const backup = (p, name) => path.join(p.state, `${name.toLowerCase()}.bak`);
const settingsBackup = (p, name) => `${p.config}.${name.toLowerCase()}.manager-bak`;
const matching = (p, name) => p.files.filter(f => f.name.toLowerCase() === name.toLowerCase());

function existing(p, name) {
  const files = matching(p, name);
  if (files.length > 1 || (files.length && !files[0].isFile())) throw bad('Conflitto sul nome della DLL', 'DLL filename conflict', 409);
  return files[0]?.name;
}

function configKey(doc, name) {
  const keys = Object.keys(doc).filter(k => k.toLowerCase() === name.toLowerCase());
  if (keys.length > 1) throw bad('Voci plugin duplicate nel profilo', 'Duplicate plugin entries in profile', 409);
  return keys[0] ?? name;
}

function rawMember(text, key) {
  const entry = jsonMembers(text).entries.find(member => member.key === key);
  return entry && text.slice(entry.start, entry.end);
}

function pluginConfig(text, key, settings) {
  const member = rawMember(text, key);
  let raw = member?.startsWith('{') ? member : '{\r\n  }';
  for (const [name, value] of Object.entries(settings)) raw = updateMember(raw, name, nativeValue(value, 4), 4);
  return updateMember(text, key, raw, 2);
}

export async function initializePluginProfile(installDir, profile) {
  if (!(await checkPath(path.join(installDir, '.rf2-manager-plugins'), true))) return;
  const p = await paths(installDir, profile);
  const registered = (await fs.readdir(p.state)).filter(name => /\.dll\.json$/i.test(name));
  if (!registered.length) return;
  const doc = await readDocument(p.config);
  let text = doc.text;
  for (const f of p.files) {
    if (!f.isFile() || !/\.dll$/i.test(f.name)) continue;
    try { pluginName(f.name); } catch { continue; }
    if (!registered.includes(`${f.name.toLowerCase()}.json`)) continue;
    const key = configKey(doc.data, f.name);
    const current = doc.data[key];
    if (current?.[ENABLED] === 0 || current?.[ENABLED] === 1) continue;
    const managed = await readConfig(marker(p, f.name));
    if (managed.sha256 && managed.sha256 === await digest(path.join(p.dlls, f.name))) {
      text = pluginConfig(text, key, { [ENABLED]: 0 });
    }
  }
  if (text !== doc.text) {
    await fs.mkdir(path.dirname(p.config), { recursive: true });
    await atomicWrite(p.config, text);
  }
}

// Configuration file of a plugin: <name>.ini next to the DLL, shared by every profile (the plugins
// shipped with the image, e.g. rf2LiveWeather, and LVF1Plugin read it there). rF2's
// CustomPluginVariables.JSON only keeps numeric values, so text settings (addresses, keys,
// coordinates) live in this file.
export const MAX_CONFIG_SIZE = 64 * 1024;
const configFileName = name => `${name.replace(/\.dll$/i, '')}.ini`;

async function readPluginConfigFile(p, name, templatesDir) {
  const file = configFileName(name);
  const target = await nativePath(p.dlls, file);
  if (await checkPath(target)) return { configFile: file, configText: await fs.readFile(target, 'utf8'), configExists: true };
  // Not created yet: start from the template shipped with the image, if any
  const base = file.replace(/\.ini$/i, '');
  const template = templatesDir ? path.join(templatesDir, base, file) : null;
  const text = template ? await fs.readFile(template, 'utf8').catch(e => missing(e) ?? '') : '';
  return { configFile: file, configText: text, configExists: false, configTemplate: !!text };
}

export async function writePluginConfigFile(installDir, profile, name, text) {
  pluginName(name);
  if (typeof text !== 'string' || text.includes('\0')) throw bad('Testo di configurazione non valido', 'Invalid configuration text');
  if (Buffer.byteLength(text) > MAX_CONFIG_SIZE) throw bad('File di configurazione oltre 64 KiB', 'Configuration file larger than 64 KiB', 413);
  const p = await paths(installDir, profile);
  if (!existing(p, name)) throw bad('Plugin assente', 'Plugin missing', 404);
  const target = await nativePath(p.dlls, configFileName(name));
  await checkPath(target);
  if (!text.trim()) { await fs.unlink(target).catch(missing); return; }
  // Windows line endings, as the INI files rF2 and its plugins ship with
  await atomicWrite(target, text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
}

export async function listPlugins(installDir, profile, includeSettings = false, templatesDir = null) {
  const p = await paths(installDir, profile);
  const doc = await readConfig(p.config);
  const plugins = [];
  for (const f of p.files) {
    if (!f.isFile() || !/\.dll$/i.test(f.name)) continue;
    const file = path.join(p.dlls, f.name);
    const st = await checkPath(file);
    if (!st) continue;
    const sha256 = await digest(file);
    const config = doc[configKey(doc, f.name)];
    const manageableName = (() => { try { return pluginName(f.name); } catch { return null; } })();
    const managed = !!manageableName && (await readConfig(marker(p, f.name))).sha256 === sha256;
    const value = config?.[ENABLED];
    plugins.push({ name: f.name, size: st.size, sha256, managed, configurable: !!manageableName,
      backup: managed && !!(await checkPath(backup(p, f.name))),
      settingsBackup: includeSettings && !!manageableName && !!(await checkPath(settingsBackup(p, f.name))),
      config: includeSettings ? config ?? null : null,
      ...(includeSettings && manageableName ? await readPluginConfigFile(p, f.name, templatesDir) : {}),
      enabled: value === 0 || value === 1 ? Boolean(value) : null });
  }
  return plugins.sort((a, b) => a.name.localeCompare(b.name));
}

export async function installPlugin(installDir, profile, profiles, name, req, size, replace) {
  pluginName(name);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_DLL_SIZE) throw bad('La DLL deve essere tra 1 byte e 32 MiB', 'DLL size must be between 1 byte and 32 MiB', 413);
  const p = await paths(installDir, profile, true);
  const old = existing(p, name);
  const file = path.join(p.dlls, old ?? name);
  const owner = marker(p, name);
  const previous = await readConfig(owner);
  if (old && (!replace || previous.sha256 !== await digest(file))) throw bad('DLL esistente o protetta', 'Existing or protected DLL', 409);
  if (!old && replace) throw bad('DLL da sostituire assente', 'DLL to replace is missing', 404);
  const tempDir = await fs.mkdtemp(path.join(p.state, 'stage-'));
  const temp = path.join(tempDir, 'upload.dll');
  const changedProfiles = [];
  try {
    await receiveBody(req, temp, size);
    validatePluginHeader(await fs.readFile(temp));
    const sha256 = await digest(temp);
    if (old && previous.sha256 === sha256) return;
    if (old) {
      const saved = backup(p, name);
      await checkPath(saved);
      const previousFile = path.join(tempDir, 'previous.dll');
      await fs.copyFile(file, previousFile);
      await fs.rename(previousFile, saved);
    } else {
      // Set the known profiles before moving the DLL into the directory scanned by rF2.
      for (const selected of new Set([profile, ...profiles])) {
        const target = await paths(installDir, selected);
        if (!(await checkPath(path.dirname(target.config), true))) continue;
        const doc = await readDocument(target.config);
        const key = configKey(doc.data, name);
        if (doc.data[key] != null && (typeof doc.data[key] !== 'object' || Array.isArray(doc.data[key]))) {
          throw bad('Impostazioni plugin non valide', 'Invalid plugin settings');
        }
        if (doc.data[key]?.[ENABLED] === 0) continue;
        changedProfiles.push({ file: target.config, ...doc });
        await atomicWrite(target.config, pluginConfig(doc.text, key, { [ENABLED]: 0 }));
      }
    }
    await atomicJson(owner, { sha256 });
    try { if (old) await fs.rename(temp, file); else await fs.link(temp, file); }
    catch (e) { await atomicJson(owner, previous); throw e; }
  } catch (e) {
    for (const { file, text, existed } of changedProfiles.reverse()) {
      if (existed) await atomicWrite(file, text);
      else await fs.unlink(file).catch(missing);
    }
    throw e;
  } finally { await fs.rm(tempDir, { recursive: true, force: true }); }
}

export async function configurePlugin(installDir, profile, name, change) {
  pluginName(name);
  const p = await paths(installDir, profile);
  if (!existing(p, name)) throw bad('Plugin assente', 'Plugin missing', 404);
  const doc = await readDocument(p.config);
  const key = configKey(doc.data, name);
  const current = doc.data[key] ?? {};
  if (typeof current !== 'object' || Array.isArray(current)) throw bad('Impostazioni plugin non valide', 'Invalid plugin settings');
  const file = settingsBackup(p, name);
  if (change?.restore === true) {
    if (!(await checkPath(file))) throw bad('Backup impostazioni assente', 'Settings backup missing', 404);
    const prior = await readConfig(file);
    if (prior.raw !== null && typeof prior.raw !== 'string') throw bad('Backup impostazioni non valido', 'Invalid settings backup');
    const text = updateMember(doc.text, key, prior.raw ?? undefined, 2);
    JSON.parse(text.replace(/^\uFEFF/, ''));
    await atomicWrite(p.config, text);
    return;
  }
  const settings = change?.settings;
  const values = typeof change?.enabled === 'boolean' ? { [ENABLED]: Number(change.enabled) } : settings;
  if (!values || typeof values !== 'object' || Array.isArray(values) || (settings && Object.hasOwn(settings, ENABLED))) {
    throw bad('Impostazioni plugin non valide', 'Invalid plugin settings');
  }
  const updates = Object.fromEntries(Object.entries(values).filter(([k, v]) => JSON.stringify(current[k]) !== JSON.stringify(v)));
  if (!Object.keys(updates).length) return;
  await checkPath(file);
  await atomicJson(file, { raw: rawMember(doc.text, key) ?? null });
  await atomicWrite(p.config, pluginConfig(doc.text, key, updates));
}

export async function changePluginFile(installDir, profile, name, restore) {
  pluginName(name);
  const p = await paths(installDir, profile);
  const old = existing(p, name);
  if (!old) throw bad('Plugin assente', 'Plugin missing', 404);
  const file = path.join(p.dlls, old);
  const owner = marker(p, name);
  const current = await readConfig(owner);
  if (current.sha256 !== await digest(file)) throw bad('DLL protetta', 'Protected DLL', 409);
  if (!restore) {
    const saved = backup(p, name);
    if (await checkPath(saved)) await fs.unlink(saved);
    await fs.unlink(file);
    await fs.unlink(owner);
    return;
  }
  const saved = backup(p, name);
  if (!(await checkPath(saved))) throw bad('Backup DLL assente', 'DLL backup missing', 404);
  validatePluginHeader(await fs.readFile(saved));
  await atomicJson(owner, { sha256: await digest(saved) });
  try { await fs.rename(saved, file); }
  catch (e) { await atomicJson(owner, current); throw e; }
}
