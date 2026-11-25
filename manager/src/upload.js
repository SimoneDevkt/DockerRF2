// Content uploads from the browser: .rfcmp/.rfmod packages, or zip, 7z and rar archives containing
// them (extracted with 7z, packages p7zip-full and p7zip-rar of the image). The file is streamed in the
// request body into a temporary folder inside Packages/ (same filesystem: the packages are moved,
// not copied). Then index.js installs them with ModMgr.
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { E } from './i18n.js';

export const PACKAGE_EXT = /\.(rfcmp|rfmod)$/i;
export const ARCHIVE_EXT = /\.(zip|7z|rar)$/i;
const STAGING_PREFIX = '.upload-';
const EXTRACT_TIMEOUT_MS = 30 * 60 * 1000;

// File name as it will be in Packages/: the name only (no folders), characters safe for ModMgr's
// command line under Wine; allowed extension.
export function safeFileName(raw) {
  const base = String(raw ?? '').split(/[\\/]/).pop().trim();
  const clean = base.replace(/[^\w\-.()+ ]/g, '_').replace(/^\.+/, '').slice(0, 150);
  if (!clean || !(PACKAGE_EXT.test(clean) || ARCHIVE_EXT.test(clean))) {
    throw E('File non ammesso: servono .rfcmp, .rfmod, .zip, .7z o .rar', 'File not allowed: use .rfcmp, .rfmod, .zip, .7z or .rar');
  }
  return clean;
}

// Space needed: for an archive the extracted files too. .rfcmp files are already compressed, so the
// extracted size is a bit more than the archive: 2.5 times the archive is a safe estimate.
export const spaceNeeded = (name, size) => Math.ceil(size * (ARCHIVE_EXT.test(name) ? 2.5 : 1.1));

export async function freeSpace(dir) {
  try { const s = await fs.statfs(dir); return s.bavail * s.bsize; } catch { return null; }
}

export async function makeStaging(packagesDir) {
  await fs.mkdir(packagesDir, { recursive: true });
  const dir = path.join(packagesDir, `${STAGING_PREFIX}${crypto.randomBytes(6).toString('hex')}`);
  await fs.mkdir(dir);
  return dir;
}

// Temporary folders left by interrupted uploads (manager closed halfway)
export async function cleanStaging(packagesDir) {
  let n = 0;
  try {
    for (const e of await fs.readdir(packagesDir, { withFileTypes: true })) {
      if (e.isDirectory() && e.name.startsWith(STAGING_PREFIX)) { await fs.rm(path.join(packagesDir, e.name), { recursive: true, force: true }); n++; }
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return n;
}

/**
 * Writes the request body to a file. expected: bytes announced by content-length; if more or fewer
 * arrive the file is rejected. onProgress(bytes) at every chunk.
 */
export async function receiveBody(req, file, expected, onProgress = () => {}) {
  let got = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      got += chunk.length;
      if (got > expected) return cb(E('Ricevuti più dati di quelli annunciati', 'Received more data than announced'));
      onProgress(got);
      cb(null, chunk);
    },
  });
  await pipeline(req, counter, createWriteStream(file));
  if (got !== expected) throw E(`Caricamento incompleto (${got} di ${expected} byte)`, `Incomplete upload (${got} of ${expected} bytes)`);
  return got;
}

// Extracts an archive with 7z (zip, 7z and rar; -y: yes to everything, no questions; -bd: no progress)
export function extractArchive(file, outDir, { sevenZip = process.env.RF2_7Z ?? '7z' } = {}) {
  return new Promise((resolve, reject) => {
    execFile(sevenZip, ['x', '-y', '-bd', `-o${outDir}`, file], { timeout: EXTRACT_TIMEOUT_MS, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (err?.code === 'ENOENT') return reject(E('7z non trovato: serve per estrarre gli archivi', '7z not found: it is needed to extract archives'));
      if (err) {
        const msg = `${stderr}\n${stdout}`.split(/\r?\n/).find(l => /error|wrong password|unsupported|can not open/i.test(l))?.trim() ?? `code ${err.code ?? err.signal}`;
        return reject(E(`Estrazione dell'archivio fallita: ${msg}`, `Archive extraction failed: ${msg}`));
      }
      resolve();
    });
  });
}

// Every .rfcmp/.rfmod under dir (subfolders too). Regular files only: symbolic links in an archive are
// not followed, so nothing outside the temporary folder can be moved.
export async function findPackages(dir) {
  const out = [];
  const walk = async d => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && PACKAGE_EXT.test(e.name)) out.push(p);
    }
  };
  await walk(dir);
  return out;
}

/**
 * From the uploaded file (in staging) to the packages to install: a package stays as it is, an
 * archive is extracted. Returns { sources, names }: package paths and final name in Packages/.
 */
export async function packagesFromUpload(staging, file, { extract = extractArchive } = {}) {
  const name = path.basename(file);
  if (PACKAGE_EXT.test(name)) return { sources: [file], names: new Map([[file, name]]) };
  const out = path.join(staging, 'x');
  await fs.mkdir(out);
  await extract(file, out);
  await fs.rm(file, { force: true }); // the archive is no longer needed: free space before installing
  const sources = await findPackages(out);
  if (!sources.length) throw E(`${name} non contiene pacchetti .rfcmp o .rfmod`, `${name} contains no .rfcmp or .rfmod package`);
  const names = new Map();
  const seen = new Set();
  for (const s of sources) {
    const n = safeFileName(path.basename(s));
    if (seen.has(n.toLowerCase())) throw E(`L'archivio contiene due pacchetti con lo stesso nome: ${n}`, `The archive contains two packages with the same name: ${n}`);
    seen.add(n.toLowerCase());
    names.set(s, n);
  }
  return { sources, names };
}
