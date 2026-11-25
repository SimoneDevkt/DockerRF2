// Drivers' chat from the dedicated server's trace file.
//
// The server does not expose the drivers' messages in its REST API (GET /rest/chat only contains the
// system ones). With trace level >= 2, though, every received message is written to the trace
// ("Chat message:%s : %.2f", text and session time) in UserData/Log/trace.txt or
// trace_<date>.txt. We follow it, like "tail -f".
import fs from 'node:fs/promises';
import path from 'node:path';

const TRACE_FILE = /^trace.*\.txt$/i;
const KEEP_TRACE_FILES = 6;
// a trace written in the last minutes may belong to another server running on the same installation
const PRUNE_MIN_AGE_MS = 10 * 60 * 1000;

// Profile of the server writing the trace, from the command line at the top of the file:
//   TraceLog.cpp  229: Command line: "+profile=player +oneclick …"
export function traceProfile(head) {
  const cmd = head.match(/Command line: "?([^\r\n]*)/)?.[1];
  if (cmd == null) return undefined; // line not written yet
  return cmd.match(/\+profile=("[^"]*"|\S+)/)?.[1]?.replace(/"/g, '') ?? null;
}

// "…Chat message:Driver1: hello everyone : 137.60" -> { text: 'Driver1: hello everyone', author, message, sessionTime }
export function parseTraceChat(line) {
  const m = line.match(/Chat message:(.*) : (-?\d+(?:\.\d+)?)\s*$/);
  if (!m) return null;
  const text = m[1].trim();
  if (!text) return null;
  const who = text.match(/^([^:]{1,40}):\s+(.*)$/);
  return { text, author: who ? who[1].trim() : null, message: who ? who[2] : text, sessionTime: Number(m[2]) };
}

// Deletes the oldest traces keeping the last `keep`: at level 2 they grow at every start.
export async function pruneTraceFiles(logDir, keep = KEEP_TRACE_FILES) {
  let names;
  try { names = (await fs.readdir(logDir)).filter(n => TRACE_FILE.test(n)); } catch { return []; }
  const withTime = await Promise.all(names.map(async n => ({ n, t: (await fs.stat(path.join(logDir, n))).mtimeMs })));
  const old = withTime.sort((a, b) => b.t - a.t).slice(keep).filter(o => Date.now() - o.t > PRUNE_MIN_AGE_MS);
  for (const { n } of old) await fs.rm(path.join(logDir, n), { force: true });
  return old.map(o => o.n);
}

export class TraceChatReader {
  // since: ms epoch; only traces modified after the server start are read
  // profile: only that profile's traces are read (several servers on the same installation)
  constructor(logDir, { since = Date.now(), intervalMs = 1000, profile = null, onMessage = () => {} } = {}) {
    this.logDir = logDir;
    this.since = since;
    this.profile = profile;
    this.owners = new Map(); // file -> profile read from its header
    this.intervalMs = intervalMs;
    this.onMessage = onMessage;
    this.file = null;
    this.offset = 0;
    this.partial = '';
    this.timer = null;
  }

  start() {
    this.stop();
    this.timer = setInterval(() => this.poll().catch(() => {}), this.intervalMs);
    return this;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async newestTrace() {
    let names;
    try { names = (await fs.readdir(this.logDir)).filter(n => TRACE_FILE.test(n)); } catch { return null; }
    let best = null;
    for (const n of names) {
      const st = await fs.stat(path.join(this.logDir, n)).catch(() => null);
      if (!st || st.mtimeMs < this.since - 5000 || (best && st.mtimeMs <= best.t)) continue;
      const file = path.join(this.logDir, n);
      if (this.profile != null && (await this.ownerOf(file)) !== this.profile) continue;
      best = { file, t: st.mtimeMs, size: st.size };
    }
    return best;
  }

  async ownerOf(file) {
    if (this.owners.has(file)) return this.owners.get(file);
    let head = '';
    try {
      const fh = await fs.open(file, 'r');
      try {
        const buf = Buffer.alloc(4096);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        head = buf.subarray(0, bytesRead).toString('latin1');
      } finally { await fh.close(); }
    } catch { return undefined; }
    const owner = traceProfile(head);
    if (owner !== undefined) this.owners.set(file, owner); // if the line is still missing, retry next round
    return owner;
  }

  // Reads the new lines; returns the messages found (also passed to onMessage)
  async poll() {
    const cur = await this.newestTrace();
    if (!cur) return [];
    if (cur.file !== this.file || cur.size < this.offset) { // new or truncated file
      this.file = cur.file;
      this.offset = 0;
      this.partial = '';
    }
    if (cur.size === this.offset) return [];
    const fh = await fs.open(this.file, 'r');
    let chunk;
    try {
      const len = Math.min(cur.size - this.offset, 4 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, this.offset);
      this.offset += bytesRead;
      chunk = buf.subarray(0, bytesRead).toString('latin1');
    } finally {
      await fh.close();
    }
    const lines = (this.partial + chunk).split(/\r?\n/);
    this.partial = lines.pop();
    const out = [];
    for (const l of lines) {
      const msg = parseTraceChat(l);
      if (msg) { out.push(msg); this.onMessage(msg); }
    }
    return out;
  }
}
