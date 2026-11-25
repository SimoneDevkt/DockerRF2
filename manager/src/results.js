// Reading the XML results the server writes in UserData/Log/Results.
import fs from 'node:fs/promises';
import path from 'node:path';
import { E } from './i18n.js';

const decode = s => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function tag(xml, name) {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? decode(m[1].trim()) : null;
}

function resultsDir(installDir) {
  return path.join(installDir, 'UserData', 'Log', 'Results');
}

function safeName(file) {
  const base = path.basename(file);
  if (base !== file || !/^[\w\-. ]+\.xml$/i.test(base)) throw E('Nome file non valido', 'Invalid file name');
  return base;
}

export async function listResults(installDir) {
  const dir = resultsDir(installDir);
  let files;
  try { files = await fs.readdir(dir); } catch { return []; }
  const out = [];
  for (const f of files.filter(f => f.toLowerCase().endsWith('.xml'))) {
    const xml = await fs.readFile(path.join(dir, f), 'utf8');
    out.push({
      file: f,
      date: tag(xml, 'TimeString'),
      serverName: tag(xml, 'ServerName'),
      mod: tag(xml, 'Mod'),
      track: tag(xml, 'TrackEvent') ?? tag(xml, 'TrackCourse'),
      session: f.match(/-\d+([A-Z]+\d*)\.xml$/i)?.[1] ?? null,
    });
  }
  return out.sort((a, b) => b.file.localeCompare(a.file));
}

const SESSION_TAGS = ['Practice1', 'Practice2', 'Practice3', 'Practice4', 'TestDay', 'Qualify', 'Qualify1', 'Qualify2', 'Qualify3', 'Warmup', 'Race', 'Race1', 'Race2', 'Race3'];

export async function readResult(installDir, file) {
  const xml = await fs.readFile(path.join(resultsDir(installDir), safeName(file)), 'utf8');
  const sessions = [];
  for (const name of SESSION_TAGS) {
    const body = tag(xml, name);
    if (body == null) continue;
    const drivers = [...body.matchAll(/<Driver>([\s\S]*?)<\/Driver>/g)].map(([, d]) => ({
      name: tag(d, 'Name'),
      vehicle: tag(d, 'VehName'),
      carClass: tag(d, 'CarClass'),
      carNumber: tag(d, 'CarNumber'),
      position: Number(tag(d, 'Position')),
      laps: Number(tag(d, 'Laps')),
      bestLap: tag(d, 'BestLapTime') ? Number(tag(d, 'BestLapTime')) : null,
      finishTime: tag(d, 'FinishTime') ? Number(tag(d, 'FinishTime')) : null,
      pitstops: Number(tag(d, 'Pitstops') ?? 0),
      status: tag(d, 'FinishStatus'),
    })).sort((a, b) => a.position - b.position);
    sessions.push({ name, minutes: Number(tag(body, 'Minutes')), laps: Number(tag(body, 'Laps')), drivers });
  }
  return {
    file,
    date: tag(xml, 'TimeString'),
    serverName: tag(xml, 'ServerName'),
    mod: tag(xml, 'Mod'),
    track: tag(xml, 'TrackEvent'),
    trackLength: Number(tag(xml, 'TrackLength')),
    gameVersion: tag(xml, 'GameVersion'),
    sessions,
  };
}
