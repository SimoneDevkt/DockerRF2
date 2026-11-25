import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import it from '../public/i18n/it.js';
import en from '../public/i18n/en.js';
import { E, L, errEn, textEn, textIt } from '../src/i18n.js';
import { PRESETS } from '../src/events.js';
import { HOOK_COMMANDS } from '../src/hookctl.js';

const PUBLIC = path.join(import.meta.dirname, '..', 'public');
const params = s => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();

test('dictionaries: same keys, same parameters, no empty text', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(it).sort());
  for (const k of Object.keys(it)) {
    assert.ok(it[k].trim() && en[k].trim(), `empty text: ${k}`);
    assert.deepEqual(params(en[k]), params(it[k]), `different parameters in ${k}`);
  }
});

test('every key used in the interface exists', async () => {
  const used = new Set();
  const html = await fs.readFile(path.join(PUBLIC, 'index.html'), 'utf8');
  for (const m of html.matchAll(/data-i18n(?:-ph|-title)?="([^"]+)"/g)) used.add(m[1]);
  for (const f of ['app.js', 'events-ui.js']) {
    const js = await fs.readFile(path.join(PUBLIC, f), 'utf8');
    for (const m of js.matchAll(/\bt\('([\w.]+)'/g)) used.add(m[1]);
    // keys chosen with the ternary operator: t(x ? 'a' : 'b')
    for (const m of js.matchAll(/\bt\(([^()]*\?[^()]*)\)/g)) for (const k of m[1].matchAll(/'([a-z]+\.[\w.]+)'/g)) used.add(k[1]);
  }
  // keys composed in the code
  for (const s of ['stopped', 'starting', 'running', 'stopping', 'crashed']) used.add(`status.${s}`);
  for (const k of ['name', 'serverName', 'installDir', 'profile', 'mod', 'joinPassword', 'adminPassword', 'maxPlayers',
    'simPort', 'httpPort', 'webuiPort', 'extraArgs', 'autoRestart', 'stripGraphics', 'traceChat']) used.add(`cfg.${k}`);
  for (const c of Object.keys(HOOK_COMMANDS)) used.add(`cmd.${c}`);
  for (const p of PRESETS) { used.add(`preset.${p.id}.name`); used.add(`preset.${p.id}.desc`); }
  const missing = [...used].filter(k => !(k in it));
  assert.deepEqual(missing, []);
});

test('bilingual server messages', () => {
  const m = L('ciao', 'hello');
  assert.equal(textIt(m), 'ciao');
  assert.equal(textEn(m), 'hello');
  assert.equal(textEn('stesso'), 'stesso');
  const e = E('rotto', 'broken', { status: 409 });
  assert.equal(e.message, 'rotto');
  assert.equal(errEn(e), 'broken');
  assert.equal(e.status, 409);
  assert.equal(errEn(new Error('ENOENT: no such file')), 'ENOENT: no such file');
});
