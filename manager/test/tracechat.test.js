import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseTraceChat, pruneTraceFiles, traceProfile, TraceChatReader } from '../src/tracechat.js';
import { Instance } from '../src/instance.js';

test('parseTraceChat: format "Chat message:%s : %.2f"', () => {
  assert.deepEqual(parseTraceChat('Chat message:Driver1: ciao a tutti : 137.60'),
    { text: 'Driver1: ciao a tutti', author: 'Driver1', message: 'ciao a tutti', sessionTime: 137.6 });
  // with time/source prefixes and ":" in the text
  assert.deepEqual(parseTraceChat('12.345 NetCommDedicated.cpp: Chat message:Driver2: box: 2 giri : 1205.00'),
    { text: 'Driver2: box: 2 giri', author: 'Driver2', message: 'box: 2 giri', sessionTime: 1205 });
  assert.equal(parseTraceChat('Chat message:solo testo : 3.50').author, null);
  assert.equal(parseTraceChat('Loading track...'), null);
  assert.equal(parseTraceChat('Chat message: : 1.00'), null);
});

test('TraceChatReader reads only the new lines, handles split lines and new files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2tr-'));
  try {
    const got = [];
    const r = new TraceChatReader(dir, { since: Date.now() - 1000, onMessage: m => got.push(m.text) });
    assert.deepEqual(await r.poll(), [], 'nessun file');
    const f1 = path.join(dir, 'trace.txt');
    await fs.writeFile(f1, 'boot\r\nChat message:A: uno : 1.00\r\nChat message:B: du');
    await r.poll();
    assert.deepEqual(got, ['A: uno']);
    await fs.appendFile(f1, 'e : 2.00\r\naltro\r\n');
    await r.poll();
    assert.deepEqual(got, ['A: uno', 'B: due'], 'line completed at the next round');
    await r.poll();
    assert.equal(got.length, 2, 'niente doppioni');
    // new trace (server restart): newer, start again from that one
    await new Promise(res => setTimeout(res, 20));
    const f2 = path.join(dir, 'trace_2026_11_24_13_00_00-00.txt');
    await fs.writeFile(f2, 'Chat message:C: tre : 3.00\n');
    const later = new Date(Date.now() + 2000);
    await fs.utimes(f2, later, later);
    await r.poll();
    assert.deepEqual(got, ['A: uno', 'B: due', 'C: tre']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('TraceChatReader ignores the traces of previous starts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2tr-'));
  try {
    const f = path.join(dir, 'trace.txt');
    await fs.writeFile(f, 'Chat message:Vecchio: ciao : 1.00\n');
    const old = new Date(Date.now() - 3600_000);
    await fs.utimes(f, old, old);
    const r = new TraceChatReader(dir, { since: Date.now() });
    assert.deepEqual(await r.poll(), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('pruneTraceFiles keeps only the newest', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2tr-'));
  try {
    for (let i = 0; i < 5; i++) {
      const f = path.join(dir, `trace_${i}.txt`);
      await fs.writeFile(f, 'x');
      const t = new Date(Date.now() - (5 - i) * 10 * 60000 + 60000); // 41, 31, 21, 11 and 1 minute ago
      await fs.utimes(f, t, t);
    }
    await fs.writeFile(path.join(dir, 'altro.txt'), 'non toccare');
    const removed = await pruneTraceFiles(dir, 2); // the third oldest is 21 minutes old: deleted
    assert.deepEqual(removed.sort(), ['trace_0.txt', 'trace_1.txt', 'trace_2.txt']);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['altro.txt', 'trace_3.txt', 'trace_4.txt']);
    // beyond the limit but written recently (it may belong to another running server): kept
    assert.deepEqual(await pruneTraceFiles(dir, 0), ['trace_3.txt']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildCommand adds +trace=2 unless disabled or with an explicit +trace', () => {
  const base = { installDir: '/rf2', profile: 'player', maxPlayers: 10, extraArgs: [] };
  const args = cfg => new Instance({ ...base, ...cfg }).buildCommand().args;
  assert.ok(args({}).includes('+trace=2'));
  assert.ok(!args({ traceChat: false }).includes('+trace=2'));
  const custom = args({ extraArgs: ['+trace=4'] });
  assert.ok(custom.includes('+trace=4') && !custom.includes('+trace=2'));
});

test('chat: drivers\' messages merged with the others, without duplicates of the manager\'s ones', () => {
  const inst = new Instance({ installDir: '/rf2', profile: 'player', maxPlayers: 10, extraArgs: [] });
  inst.serverChat = []; inst.sentChat = [{ message: 'benvenuti', timestamp: Date.now() - 1000, source: 'manager' }]; inst.playerChat = [];
  inst.onPlayerChat({ text: '[Server]: benvenuti', author: '[Server]', message: 'benvenuti' });
  inst.onPlayerChat({ text: 'Driver1: ciao', author: 'Driver1', message: 'ciao' });
  assert.deepEqual(inst.live.chat.map(m => [m.source, m.author ?? null, m.message]), [
    ['manager', null, 'benvenuti'],
    ['player', 'Driver1', 'ciao'],
  ]);
});

test('traceProfile: profile from the trace command line', () => {
  assert.equal(traceProfile('TRACE LEVEL = 2\r\n   0.07s TraceLog.cpp  229: Command line: "+profile=player +oneclick +multiple"\r\n'), 'player');
  assert.equal(traceProfile('Command line: "+oneclick +profile=server2"'), 'server2');
  assert.equal(traceProfile('Command line: "+oneclick"'), null);
  assert.equal(traceProfile('TRACE LEVEL = 2\r\n'), undefined);
});

test('TraceChatReader with a profile: reads only its server\'s trace', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf2tr-'));
  try {
    const head = p => `TRACE LEVEL = 2\r\n   0.07s TraceLog.cpp  229: Command line: "+profile=${p} +oneclick"\r\n`;
    await fs.writeFile(path.join(dir, 'trace_a.txt'), `${head('player')}  10.0s Chat message:Uno: dal primo : 10.00\r\n`);
    await new Promise(r => setTimeout(r, 20));
    await fs.writeFile(path.join(dir, 'trace_b.txt'), `${head('server2')}  10.0s Chat message:Due: dal secondo : 10.00\r\n`);
    const first = await new TraceChatReader(dir, { since: Date.now() - 60000, profile: 'player' }).poll();
    assert.deepEqual(first.map(m => m.author), ['Uno']);
    const second = await new TraceChatReader(dir, { since: Date.now() - 60000, profile: 'server2' }).poll();
    assert.deepEqual(second.map(m => m.author), ['Due']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
