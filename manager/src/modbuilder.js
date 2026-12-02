// Server mod (.rfmod) generation without MAS2.
//
// Format and signatures rebuilt from MAS2.exe, verified on real manifests: see
// docs/technical-notes.md, "Server mods (.rfmod) without MAS2".
//
//   hash of a .mas      = 32 bytes at offset 0x58 of the header (written by whoever creates the MAS)
//   component signature = sha256(Name + Version + hashes of its .mas files in the signed order)
//   mod signature       = sha256(ModName + ModVersion + hashRFM + Σ components(Name + Version + hashes))
//   <Mod>_<ver>.mas      = MAS with <Mod>_<ver>.rfm + icons          (ModMgr -m)
//   <Mod>.rfmod          = MAS with <Mod>_<ver>.mft + <Mod>_<ver>.mas (ModMgr -m, not encrypted)
//
// <ver> in file names is the version without dots (1.0 -> 10), as MAS2 does.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { debuglog } from 'node:util';
import { exists } from './rf2Files.js';
import { runModMgr, winPath } from './modmgr.js';
import { E } from './i18n.js';

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const debug = debuglog('rf2-modbuilder');

export const MAS_MAGIC = Buffer.from('66310544207d3f452d37085a293f0855', 'hex');
const MAS_HASH_OFFSET = 0x58;
const MAS_HASH_LEN = 32;

// Flags bits that ModMgr adds to the installed component and MAS2 does not write in the mod
// (installed 3158016 = 0x303000, in the mod 3149824 = 0x301000).
const INSTALLED_ONLY_FLAGS = 0x2000;
// Component Flags bit read by the joining client (build 1134, JNIMultiplayer processState): when
// it is set and the component is not installed, the client downloads it from the server's HTTP
// port as GET /Packages/<signature>. MAS2 sets it (LVF1INDY reference: 3149840, 2134033); without
// it the client never asks for the component and fails with "most likely cause is missing content".
export const DOWNLOADABLE_FLAG = 0x10;

const sha256 = s => crypto.createHash('sha256').update(s, 'latin1').digest('hex');
const byNameCi = (a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0;

export const versionSuffix = version => String(version).replace(/\./g, '');

// Numeric comparison by parts: 1.10 > 1.9, 3.61 > 3.60
// Parts may carry a suffix (league updates such as "1.84_LVF1"): the leading number decides, then
// the suffix, so 1.84_LVF1 > 1.7 > 1.6 and 1.84_LVF1 > 1.84; "1.0" equals "1".
export function compareVersions(a, b) {
  const pa = String(a).split('.'), pb = String(b).split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0', y = pb[i] ?? '0';
    const d = (parseInt(x, 10) || 0) - (parseInt(y, 10) || 0);
    if (d) return Math.sign(d);
    const sx = x.replace(/^\d+/, ''), sy = y.replace(/^\d+/, '');
    if (sx !== sy) return sx < sy ? -1 : 1;
  }
  return 0;
}
export const modFileBase = (name, version) => `${name}_${versionSuffix(version)}`;

// Mod version: the requested one if free, otherwise the next one after those already installed with
// the same name (ModMgr does not overwrite a mod with the same version: the server would use the old one).
// mods: [{ name, version }] as returned by listMods()
export function nextModVersion(mods, name, requested) {
  const used = mods.filter(m => m.name === name).map(m => m.version);
  if (requested && !used.includes(requested)) return requested;
  if (!used.length) return requested || '1.0';
  const top = [...used].sort((a, b) => compareVersions(b, a))[0].split('.').map(Number);
  if (top.length < 2) top.push(0);
  top[top.length - 1] += 1;
  return top.join('.');
}

// ---------------------------------------------------------------------------------------------
// Hashes and signatures (pure functions, covered by the tests on real manifests)

export function masHashFromHeader(buf) {
  if (buf.length < MAS_HASH_OFFSET + MAS_HASH_LEN || !buf.subarray(0, MAS_MAGIC.length).equals(MAS_MAGIC)) {
    throw E('Non è un file MAS di rFactor 2 (intestazione non riconosciuta)', 'Not an rFactor 2 MAS file (header not recognised)');
  }
  return buf.subarray(MAS_HASH_OFFSET, MAS_HASH_OFFSET + MAS_HASH_LEN).toString('hex');
}

export async function readMasHash(file) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(MAS_HASH_OFFSET + MAS_HASH_LEN);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return masHashFromHeader(buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

// Names in signatures are sorted case-insensitively with the letters folded to upper case, like
// Windows' ordinal ignore-case comparison: '_' (0x5f) sorts after the letters. One rule matches
// every signed manifest checked so far: CorvetteC6_PC ("C6RGT2_sounds.mas" before "C6_PC.mas",
// where lower-case folding fails), the ASR F2004 Workshop component and the LVF1 update
// ("2K_Cars.mas" before "2K_CMAPS.mas", where byte order fails) and the other installed content.
const foldUpper = s => s.replace(/[a-z]+/g, m => m.toUpperCase());
export const bySignedName = (a, b) => { a = foldUpper(a); b = foldUpper(b); return a < b ? -1 : a > b ? 1 : 0; };
const masPart = masFiles => [...masFiles].sort((a, b) => bySignedName(a.file, b.file)).map(m => m.hash.toLowerCase()).join('');
const componentPart = ({ name, version, masFiles }) => name + version + masPart(masFiles);

export function componentSignature(name, version, masFiles) {
  return sha256(componentPart({ name, version, masFiles }));
}

// components are hashed in name order (same rule), even if the manifest lists the track first
export function modSignature(name, version, rfmHash, components) {
  return sha256(name + version + rfmHash.toLowerCase() +
    [...components].sort((a, b) => bySignedName(a.name, b.name)).map(componentPart).join(''));
}

// ---------------------------------------------------------------------------------------------
// Manifest (.mft): parser that keeps the order and text of the lines

export function parseManifest(text) {
  const sections = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { sections.push({ type: sec[1], entries: [] }); continue; }
    const kv = line.match(/^([^=]+)=(.*)$/);
    if (kv && sections.length) sections.at(-1).entries.push([kv[1].trim(), kv[2].trim()]);
  }
  return sections;
}

const get = (section, key) => section.entries.find(([k]) => k === key)?.[1];

export function masFilesOf(section) {
  return section.entries.filter(([k]) => k === 'MASFile').map(([, v]) => {
    const m = v.match(/^(.*\S)\s+([0-9a-fA-F]{64})$/);
    if (!m) throw E(`Riga MASFile non valida: ${v}`, `Invalid MASFile line: ${v}`);
    return { file: m[1], hash: m[2].toLowerCase() };
  });
}

// The format written by MAS2: CRLF, an empty line after each section and one more at the end.
export function serializeManifest(sections) {
  return sections.map(s => [`[${s.type}]`, ...s.entries.map(([k, v]) => `${k}=${v}`), ''].join('\r\n') + '\r\n').join('') + '\r\n';
}

// [Component] section for the mod, from the installed component's manifest: without RefCount,
// Flags without the bits added at install time, signature recomputed and checked.
export function componentForMod(installedSection, { downloadable = false } = {}) {
  const name = get(installedSection, 'Name');
  const version = get(installedSection, 'Version');
  const masFiles = masFilesOf(installedSection);
  const component = { name, version, masFiles };
  const declared = get(installedSection, 'Signature')?.toLowerCase();
  const computed = componentSignature(name, version, masFiles);
  if (declared && declared !== computed) {
    throw E(`Creazione mod server: firma del componente ${name} v${version} non coerente con gli hash MAS del manifest`,
      `Server mod build: signature of component ${name} v${version} does not match the manifest's MAS hashes`,
      { signatureDetails: { declared, computed, masFiles } });
  }
  const entries = installedSection.entries
    .filter(([k]) => k !== 'RefCount')
    .map(([k, v]) => k === 'Flags' ? [k, String((Number(v) & ~INSTALLED_ONLY_FLAGS) | (downloadable ? DOWNLOADABLE_FLAG : 0))] : [k, v]);
  return { type: 'Component', entries, ...component };
}

// Windows FILETIME (100 ns intervals since 1601), used in the Date field
export const fileTime = (date = new Date()) => String((BigInt(date.getTime()) + 11644473600000n) * 10000n);

export function buildModManifest({ name, version, rfmFile, rfmHash, components, date = new Date(), meta = {} }) {
  const comps = [...components].sort((a, b) => bySignedName(a.name, b.name));
  const mod = {
    type: 'Mod',
    entries: [
      ['Name', name], ['Version', version], ['Type', '0'], ['Origin', '0'], ['Category', '0'],
      ['ID', meta.id ?? 'RF2MGR'], ['URL', meta.url ?? ''], ['Author', meta.author ?? 'rF2 Server Manager'],
      ['Date', fileTime(date)], ['Desc', meta.desc ?? 'Generated by rF2 Server Manager'], ['Flags', '0'],
      ['Signature', modSignature(name, version, rfmHash, comps)],
      ['RFM', `${rfmFile} ${rfmHash.toLowerCase()}`],
    ],
  };
  return serializeManifest([mod, ...comps]);
}

// ---------------------------------------------------------------------------------------------
// .rfm (text) from a template

function replaceBlock(text, blockName, lines) {
  const re = new RegExp(`(^${blockName}[ \\t]*\\r?\\n\\{[ \\t]*\\r?\\n)[\\s\\S]*?(^\\}[ \\t]*$)`, 'm');
  if (!re.test(text)) throw E(`Blocco ${blockName} non trovato nel modello .rfm`, `Block ${blockName} not found in the .rfm template`);
  return text.replace(re, (_, open, close) => open + lines.map(l => `  ${l}\r\n`).join('') + close);
}

function replaceValue(text, key, value) {
  const re = new RegExp(`^(${key}[ \\t]*=[ \\t]*).*$`, 'mg');
  if (!re.test(text)) throw E(`Chiave ${key} non trovata nel modello .rfm`, `Key ${key} not found in the .rfm template`);
  return text.replace(re, (_, k) => k + value);
}

// layouts: EventName of the .gdb files; teams: Description of the .veh files
export function buildRfm(template, { name, version, layouts, teams, carCount }) {
  if (!layouts.length) throw E('Serve almeno un layout di pista', 'At least one track layout is required');
  if (!teams.length) throw E('Serve almeno un\'auto', 'At least one car is required');
  let t = template.replace(/\r?\n/g, '\r\n');
  t = replaceValue(t, 'Mod Name', name);
  t = replaceValue(t, 'Mod Version', version);
  t = replaceBlock(t, 'TrackList', layouts.map(l => `Layout = ${l}`));
  t = replaceBlock(t, 'VehicleList', teams.map(v => `Team = ${v}`));
  t = replaceValue(t, 'Tracks', String(new Set(layouts).size));
  t = replaceValue(t, 'Layouts', String(layouts.length));
  t = replaceValue(t, 'Cars', String(carCount ?? 1));
  t = replaceValue(t, 'Skins', String(teams.length));
  return t;
}

// ---------------------------------------------------------------------------------------------
// Catalogue of the installed components (tracks and cars)

const COMPONENT_DIRS = { track: 'Locations', vehicle: 'Vehicles' };
const TYPE_BY_CODE = { 1: 'track', 2: 'vehicle' };

export async function listComponents(installDir) {
  const out = [];
  for (const [kind, sub] of Object.entries(COMPONENT_DIRS)) {
    const base = path.join(installDir, 'Installed', sub);
    if (!(await exists(base))) continue;
    for (const name of await fs.readdir(base)) {
      const nameDir = path.join(base, name);
      if (!(await fs.stat(nameDir)).isDirectory()) continue;
      for (const version of await fs.readdir(nameDir)) {
        const dir = path.join(nameDir, version);
        if (!(await fs.stat(dir)).isDirectory()) continue;
        const mft = (await fs.readdir(dir)).find(f => f.toLowerCase().endsWith('.mft'));
        if (!mft) continue;
        const section = parseManifest(await fs.readFile(path.join(dir, mft), 'latin1')).find(s => s.type === 'Component');
        if (!section) continue;
        out.push({
          kind: TYPE_BY_CODE[get(section, 'Type')] ?? kind,
          name: get(section, 'Name') ?? name,
          version: get(section, 'Version') ?? version,
          dir,
          manifest: path.join(dir, mft),
          section,
        });
      }
    }
  }
  return out.sort((a, b) => byNameCi(a.name, b.name) || byNameCi(a.version, b.version));
}

// "Key = value" / Key="value" pairs of .gdb and .veh files
export function parseGmotorFields(text, keys) {
  const out = {};
  for (const key of keys) {
    const m = text.match(new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\r\\n]*?)"?\\s*(?://.*)?$`, 'mi'));
    if (m) out[key] = m[1].trim();
  }
  return out;
}

// Lists and reads .gdb (tracks) or .veh (cars) files inside the component's MAS files, with ModMgr -l / -x.
export async function readComponentDetails(installDir, component) {
  const ext = component.kind === 'track' ? '.gdb' : '.veh';
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2mgr-cmp-'));
  try {
    const items = [];
    for (const { file } of masFilesOf(component.section)) {
      const mas = path.join(component.dir, file);
      if (!(await exists(mas))) continue;
      const list = path.join(work, 'list.txt');
      await fs.rm(list, { force: true });
      await runModMgr(installDir, [`-l${winPath(mas)}`, winPath(list)]);
      if (!(await exists(list))) continue; // MAS that cannot be listed (e.g. encrypted)
      const names = (await fs.readFile(list, 'latin1')).split(/\r?\n/).map(s => s.trim())
        .filter(n => n.toLowerCase().endsWith(ext));
      if (!names.length) continue;
      const outDir = path.join(work, 'x');
      await fs.mkdir(outDir, { recursive: true });
      await runModMgr(installDir, [`-x${winPath(mas)}`, ...names, `-o${winPath(outDir)}`]);
      for (const n of names) {
        const p = path.join(outDir, n);
        if (!(await exists(p))) continue;
        const text = await fs.readFile(p, 'latin1');
        if (ext === '.gdb') {
          const f = parseGmotorFields(text, ['TrackName', 'EventName', 'VenueName', 'Latitude', 'Longitude', 'Altitude']);
          if (f.EventName) items.push({ id: path.basename(n, ext).toUpperCase(), ...f });
        } else {
          const f = parseGmotorFields(text, ['Description', 'Classes', 'Team', 'Number', 'Driver']);
          if (f.Description) items.push({ file: n, ...f });
        }
      }
    }
    return component.kind === 'track' ? { layouts: items } : { vehicles: items };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Full generation

async function findCaseInsensitive(dir, name) {
  const hit = (await fs.readdir(dir)).find(f => f.toLowerCase() === name.toLowerCase());
  return hit ? path.join(dir, hit) : null;
}

// ModMgr -m writes the output file in lower case: rename it to the wanted name.
async function masCreate(installDir, cwd, outName, inputs) {
  await runModMgr(installDir, [`-m${outName}`, ...inputs], { cwd });
  const produced = await findCaseInsensitive(cwd, outName);
  if (!produced) throw E(`ModMgr non ha creato ${outName}`, `ModMgr did not create ${outName}`);
  const wanted = path.join(cwd, outName);
  if (produced !== wanted) {
    const tmp = `${wanted}.tmp-rename`;
    await fs.rename(produced, tmp);
    await fs.rename(tmp, wanted);
  }
  return wanted;
}

const VALID_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,40}$/;

/**
 * Creates <outDir>/<name>.rfmod with the chosen tracks and cars.
 * spec: { name, version, tracks: [{ name, version, layouts?: [EventName] }],
 *         cars: [{ name, version, teams?: [Description] }], meta? }
 * Without layouts/teams, all those of the component are used.
 */
export async function buildServerMod(installDir, spec, { outDir = path.join(installDir, 'Packages'), date } = {}) {
  const { name, version = '1.0' } = spec;
  if (!VALID_NAME.test(name ?? '')) throw E('Nome mod non valido: lettere, numeri, spazi, "_" e "-", max 41 caratteri', 'Invalid mod name: letters, digits, spaces, "_" and "-", max 41 characters');
  if (!/^\d+(\.\d+)*$/.test(version)) throw E('Versione non valida (es. 1.0)', 'Invalid version (e.g. 1.0)');
  if (!spec.tracks?.length || !spec.cars?.length) throw E('Servono almeno una pista e un\'auto', 'At least one track and one car are required');

  const installed = await listComponents(installDir);
  const pick = (kind, want) => {
    const versions = installed.filter(i => i.kind === kind && i.name === want.name);
    // without a version: the newest installed (after a Workshop update both stay installed)
    const c = versions
      .filter(i => !want.version || i.version === want.version)
      .sort((a, b) => compareVersions(b.version, a.version))[0];
    if (!c) {
      const v = want.version ? ` v${want.version}` : '';
      throw E(`${kind === 'track' ? 'Pista' : 'Auto'} non installata: ${want.name}${v}`, `${kind === 'track' ? 'Track' : 'Car'} not installed: ${want.name}${v}`);
    }
    const baseSignature = get(c.section, 'BaseSignature')?.toLowerCase();
    try {
      const manifestComponent = componentForMod(c.section, { downloadable: true });
      if (baseSignature && !versions.some(v => v !== c && get(v.section, 'Signature')?.toLowerCase() === baseSignature)) {
        throw E(`Creazione mod server: manca il componente base richiesto da ${c.name} v${c.version}`,
          `Server mod build: the base component required by ${c.name} v${c.version} is missing`);
      }
      return { component: c, manifestComponent };
    } catch (e) {
      debug('%o', { phase: 'component-validation', kind, name: c.name, requestedVersion: want.version,
        selectedVersion: c.version, manifest: c.manifest, installedVersions: versions.map(v => v.version),
        baseSignature, flags: get(c.section, 'Flags'), error: e.message, ...e.signatureDetails });
      throw e;
    }
  };

  const tracks = spec.tracks.map(t => ({ selection: t, ...pick('track', t) }));
  const cars = spec.cars.map(v => ({ selection: v, ...pick('vehicle', v) }));
  const layouts = [], trackIds = [], teams = [], components = [];
  for (const { selection: t, component: c, manifestComponent } of tracks) {
    // .gdb files are always needed: they give both the EventName for the .rfm and the ID for [TRACKS] of Dedicated<mod>.ini
    const all = (await readComponentDetails(installDir, c)).layouts;
    const chosen = t.layouts ? all.filter(l => t.layouts.includes(l.EventName) || t.layouts.includes(l.id)) : all;
    if (!chosen.length) throw E(`Nessun layout trovato in ${c.name}`, `No layout found in ${c.name}`);
    layouts.push(...chosen.map(l => l.EventName));
    trackIds.push(...chosen.map(l => l.id));
    components.push(manifestComponent);
  }
  const classes = new Set();
  for (const { selection: v, component: c, manifestComponent } of cars) {
    // .veh files are always needed: Description for the .rfm, Classes for the "MULTI Allowed Vehicles" filter
    const all = (await readComponentDetails(installDir, c)).vehicles;
    const chosen = v.teams ? all.filter(x => v.teams.includes(x.Description)) : all;
    if (!chosen.length) throw E(`Nessuna livrea (.veh) trovata in ${c.name}`, `No livery (.veh) found in ${c.name}`);
    teams.push(...chosen.map(x => x.Description));
    for (const x of chosen) if (x.Classes) classes.add(x.Classes);
    components.push(manifestComponent);
  }

  const base = modFileBase(name, version);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2mgr-mod-'));
  try {
    const template = await fs.readFile(path.join(TEMPLATES, 'default.rfm'), 'latin1');
    await fs.writeFile(path.join(work, `${base}.rfm`),
      buildRfm(template, { name, version, layouts, teams, carCount: spec.cars.length }), 'latin1');
    await fs.copyFile(path.join(TEMPLATES, 'icon.dds'), path.join(work, `${name}icon.dds`));
    await fs.copyFile(path.join(TEMPLATES, 'smicon.dds'), path.join(work, `${name}smicon.dds`));

    const rfmMas = await masCreate(installDir, work, `${base}.mas`, [`${base}.rfm`, `${name}icon.dds`, `${name}smicon.dds`]);
    const rfmHash = await readMasHash(rfmMas);
    await fs.writeFile(path.join(work, `${base}.mft`),
      buildModManifest({ name, version, rfmFile: `${base}.mas`, rfmHash, components, date, meta: spec.meta }), 'latin1');

    const rfmod = await masCreate(installDir, work, `${name}.rfmod`, [`${base}.mft`, `${base}.mas`]);
    await fs.mkdir(outDir, { recursive: true });
    const dest = path.join(outDir, `${name}.rfmod`);
    await fs.copyFile(rfmod, dest);
    return {
      file: dest, name, version, layouts, trackIds, teams, classes: [...classes],
      components: components.map(c => ({ name: c.name, version: c.version })),
    };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
