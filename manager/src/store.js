// Persistence of the instance configurations in a JSON file.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { E } from './i18n.js';

const PORT_FIELDS = ['simPort', 'httpPort', 'webuiPort'];

export class Store {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'instances.json');
    this.items = [];
  }

  async load() {
    try {
      // instances saved by older versions: fill in the fields added later
      const added = { serverMod: null, traceChat: true, stripGraphics: true };
      // uiMode no longer exists: the server always runs without a window
      this.items = JSON.parse(await fs.readFile(this.file, 'utf8')).map(({ uiMode, ...i }) => ({ ...added, ...i }));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      this.items = [];
    }
    return this.items;
  }

  async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.items, null, 2));
    await fs.rename(tmp, this.file);
  }

  // Default values for a new instance: ports increased so they do not collide.
  defaults() {
    const n = this.items.length;
    return {
      name: `Server ${n + 1}`,
      installDir: process.env.RF2_DEFAULT_DIR ?? '',
      // each server has its own profile (UserData/<profile>): the first one rF2's default
      profile: n === 0 ? 'player' : `server${n + 1}`,
      mod: '',
      serverName: `rF2 Server ${n + 1}`,
      joinPassword: '',
      adminPassword: '',
      maxPlayers: 20,
      simPort: 54297 + n * 10,
      httpPort: 64297 + n * 10,
      webuiPort: 5397 + n,
      extraArgs: [],
      autoRestart: false,
      // Composition of the last mod built by the manager ({ name, version, tracks, cars }): needed to
      // rebuild it when some content is updated from the Workshop.
      serverMod: null,
      // Starts the dedicated server with +trace=2 to read the drivers' chat from the trace file
      traceChat: true,
      // Without a window: the DLL does not load the track meshes (rf2hook)
      stripGraphics: true,
    };
  }

  validate(cfg, selfId) {
    const errors = [], errorsEn = [];
    const add = (it, en) => { errors.push(it); errorsEn.push(en); };
    const str = (k, required = false) => {
      if (typeof cfg[k] !== 'string') add(`${k} deve essere una stringa`, `${k} must be a string`);
      else if (required && !cfg[k].trim()) add(`${k} è obbligatorio`, `${k} is required`);
    };
    str('name', true); str('installDir', true); str('profile', true);
    str('mod'); str('serverName', true); str('joinPassword'); str('adminPassword');
    if (typeof cfg.profile === 'string' && !/^[\w\-]{1,40}$/.test(cfg.profile)) {
      add('profile: solo lettere, numeri, "_" e "-", max 40 caratteri', 'profile: only letters, digits, "_" and "-", max 40 characters');
    }
    if (!Number.isInteger(cfg.maxPlayers) || cfg.maxPlayers < 1 || cfg.maxPlayers > 128) add('maxPlayers deve essere 1-128', 'maxPlayers must be 1-128');
    for (const k of PORT_FIELDS) {
      if (!Number.isInteger(cfg[k]) || cfg[k] < 1025 || cfg[k] > 65535) add(`${k} deve essere 1025-65535`, `${k} must be 1025-65535`);
    }
    if (!Array.isArray(cfg.extraArgs) || cfg.extraArgs.some(a => typeof a !== 'string' || !a.startsWith('+'))) {
      add('extraArgs deve essere una lista di argomenti che iniziano con "+"', 'extraArgs must be a list of arguments starting with "+"');
    }
    if (typeof cfg.traceChat !== 'boolean') add('traceChat deve essere vero o falso', 'traceChat must be true or false');
    if (typeof cfg.stripGraphics !== 'boolean') add('stripGraphics deve essere vero o falso', 'stripGraphics must be true or false');
    const sm = cfg.serverMod;
    if (sm != null && (typeof sm !== 'object' || typeof sm.name !== 'string' || !Array.isArray(sm.tracks) || !Array.isArray(sm.cars))) {
      add('serverMod non valido', 'invalid serverMod');
    }
    // Ports unique across all instances
    const own = PORT_FIELDS.map(k => cfg[k]);
    if (new Set(own).size !== own.length) add('Le porte dell\'istanza devono essere diverse tra loro', 'The instance ports must all be different');
    for (const other of this.items) {
      if (other.id === selfId) continue;
      if (other.installDir === cfg.installDir && other.profile === cfg.profile) {
        add(`Il profilo "${cfg.profile}" è già usato da "${other.name}" sulla stessa installazione`, `Profile "${cfg.profile}" is already used by "${other.name}" on the same installation`);
      }
      for (const k of PORT_FIELDS) {
        if (PORT_FIELDS.some(o => other[o] === cfg[k])) add(`${k} ${cfg[k]} già usata da "${other.name}"`, `${k} ${cfg[k]} already used by "${other.name}"`);
      }
    }
    if (errors.length) throw E(errors.join('; '), errorsEn.join('; '), { status: 400 });
  }

  pick(input, base) {
    const out = { ...base };
    for (const k of Object.keys(this.defaults())) if (input[k] !== undefined) out[k] = input[k];
    return out;
  }

  async create(input) {
    const cfg = { id: crypto.randomUUID(), ...this.pick(input, this.defaults()) };
    this.validate(cfg, cfg.id);
    this.items.push(cfg);
    await this.save();
    return cfg;
  }

  async update(id, input) {
    const idx = this.items.findIndex(i => i.id === id);
    if (idx < 0) return null;
    const current = this.items[idx];
    // The admin password is never sent back in clear to the UI: "********" means "unchanged".
    if (input.adminPassword === '********') delete input.adminPassword;
    const cfg = { ...this.pick(input, current), id };
    this.validate(cfg, id);
    this.items[idx] = cfg;
    await this.save();
    return cfg;
  }

  async remove(id) {
    this.items = this.items.filter(i => i.id !== id);
    await this.save();
  }
}
