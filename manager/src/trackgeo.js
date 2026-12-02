// Track coordinates for the rf2LiveWeather plugin (plugins/rf2LiveWeather).
// A track's .gdb files carry Latitude/Longitude/Altitude, but they are inside the .mas archives,
// which the plugin does not read. Before a start, when the plugin is installed, the manager extracts
// them with ModMgr (once per track version, cached in DATA_DIR/track-geo.json) and writes
// Bin64/Plugins/rf2LiveWeather-geo.xml (rF2GeoData.xml format), one entry per name the plugin may
// see: TrackName, EventName and .gdb file name of each layout.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { compareVersions, listComponents, readComponentDetails } from './modbuilder.js';

export const PLUGIN_DLL = 'rf2LiveWeather.dll';
export const GEO_FILE = 'rf2LiveWeather-geo.xml';

const lower = s => s.toLowerCase();

export async function pluginInstalled(installDir) {
  const bin = path.join(installDir, 'Bin64');
  const plugins = (await fs.readdir(bin).catch(() => [])).find(f => lower(f) === 'plugins');
  if (!plugins) return null;
  const dir = path.join(bin, plugins);
  return (await fs.readdir(dir).catch(() => [])).some(f => lower(f) === lower(PLUGIN_DLL)) ? dir : null;
}

// Layouts with valid coordinates from readComponentDetails(); numbers as strings in the .gdb
export function layoutGeo(layouts) {
  const out = [];
  for (const l of layouts ?? []) {
    const lat = Number(l.Latitude), lon = Number(l.Longitude), alt = Number(l.Altitude);
    if (!l.Latitude || !l.Longitude || !Number.isFinite(lat) || !Number.isFinite(lon) ||
        Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) continue;
    const names = [...new Set([l.TrackName, l.EventName, l.id].filter(Boolean))];
    out.push({ names, lat, lon, ...(l.Altitude && Number.isFinite(alt) && { alt }) });
  }
  return out;
}

const xmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function buildGeoXml(tracks) {
  const lines = ['<?xml version="1.0" encoding="utf-8"?>',
    '<!-- Written by the rF2 server manager from the tracks\' .gdb files: changes are overwritten. -->',
    '<rF2TrackGeoData>', '  <TrackGeoData>'];
  for (const t of tracks) {
    for (const g of t.layouts) {
      for (const name of g.names) {
        lines.push(`    <rF2TrackData Name="${xmlEscape(name)}">`, `      <Latitude>${g.lat}</Latitude>`,
          `      <Longitude>${g.lon}</Longitude>`, ...(g.alt !== undefined ? [`      <Altitude>${g.alt}</Altitude>`] : []),
          '    </rF2TrackData>');
      }
    }
  }
  lines.push('  </TrackGeoData>', '</rF2TrackGeoData>', '');
  return lines.join('\r\n');
}

export class TrackGeoCache {
  constructor(dataDir) { this.file = path.join(dataDir, 'track-geo.json'); this.data = null; }
  async load() {
    if (this.data) return this.data;
    try { this.data = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch { this.data = {}; }
    if (!this.data || typeof this.data !== 'object' || Array.isArray(this.data)) this.data = {};
    return this.data;
  }
  async save() {
    const tmp = `${this.file}.${crypto.randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2));
    await fs.rename(tmp, this.file);
  }
}

// Writes the coordinates of the tracks of the server's mod. Returns null when the plugin is not
// installed, otherwise { tracks: [{ name, version, layouts }], written }.
export async function prepareTrackGeo(installDir, config, cache, { list = listComponents, read = readComponentDetails } = {}) {
  const pluginDir = await pluginInstalled(installDir);
  if (!pluginDir) return null;
  const wanted = new Map((config.serverMod?.tracks ?? []).map(t => [lower(t.name), t.name]));
  const newest = new Map();
  for (const c of await list(installDir)) {
    if (c.kind !== 'track') continue;
    const prev = newest.get(lower(c.name));
    if (!prev || compareVersions(c.version, prev.version) > 0) newest.set(lower(c.name), c);
  }
  const data = await cache.load();
  let changed = false;
  for (const name of wanted.keys()) {
    const c = newest.get(name);
    if (!c) continue;
    const key = `${c.name}@${c.version}`;
    if (!data[key]) {
      data[key] = { name: c.name, version: c.version, layouts: layoutGeo((await read(installDir, c)).layouts) };
      changed = true;
    }
  }
  if (changed) await cache.save();
  const known = c => data[`${c.name}@${c.version}`];
  const tracks = [], missing = [];
  for (const [name, original] of wanted) {
    const c = newest.get(name);
    if (c && known(c)?.layouts.length) tracks.push(known(c));
    else missing.push(c?.name ?? original);
  }
  // the file lists every installed track already in the cache (newest version only): other servers
  // on the same installation may run other tracks
  const all = [...newest.values()].map(known).filter(t => t?.layouts.length).sort((a, b) => a.name.localeCompare(b.name));
  const xml = buildGeoXml(all);
  const file = path.join(pluginDir, GEO_FILE);
  const old = await fs.readFile(file, 'utf8').catch(() => null);
  if (old !== xml) {
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, xml);
    await fs.rename(tmp, file);
  }
  return { tracks, missing, written: old !== xml };
}
