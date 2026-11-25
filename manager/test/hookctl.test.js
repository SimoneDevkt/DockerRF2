import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { hookCtlPort, hookSend, slotOf } from '../src/hookctl.js';
import { Instance } from '../src/instance.js';

// Fake DLL channel: same protocol as headless/ctl.c
function fakeDll(token, handler) {
  const got = [];
  const srv = net.createServer(sock => {
    let buf = '', authed = false;
    sock.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!authed) { authed = line === `auth ${token}`; sock.write(authed ? 'ok\n' : 'err auth\n'); continue; }
        got.push(line);
        sock.write(`${handler(line)}\n`);
      }
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, got, port: srv.address().port })));
}

test('hookSend: authentication, ok answer and DLL errors', async () => {
  const { srv, got, port } = await fakeDll('t0k', l => (l === 'boot 200' ? 'err slot non valido (0-103)' : 'ok'));
  try {
    assert.equal(await hookSend({ port, token: 't0k' }, 'next_session'), 'ok');
    await assert.rejects(hookSend({ port, token: 't0k' }, 'boot 200'), /DLL: slot non valido/);
    await assert.rejects(hookSend({ port, token: 'sbagliato' }, 'ping'), /autenticazione rifiutata/);
    await assert.rejects(hookSend({ port, token: 't0k' }, 'chat a\nnext_event'), /non valido/);
    assert.deepEqual(got, ['next_session', 'boot 200']);
  } finally {
    srv.close();
  }
});

test('hookSend: channel unreachable', async () => {
  const srv = net.createServer();
  const port = await new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  srv.close();
  await assert.rejects(hookSend({ port, token: 'x' }, 'ping', { timeoutMs: 1000 }), /non raggiungibile/);
});

test('slotOf and hookCtlPort', () => {
  const st = [{ driverName: 'Driver1', slotID: 3 }, { driverName: 'Driver2', slotID: 0 }];
  assert.equal(slotOf(st, 'Driver2'), 0);
  assert.throws(() => slotOf(st, 'Nessuno'), /non trovato/);
  assert.equal(hookCtlPort(5397), 35397);
  assert.throws(() => hookCtlPort(40000), /fuori intervallo/);
});

test('Instance.command: commands go through the DLL, the others give an error', async () => {
  const { srv, got, port } = await fakeDll('k', () => 'ok');
  try {
    const inst = new Instance({ installDir: '/rf2', profile: 'player', maxPlayers: 10, extraArgs: [], webuiPort: 5397 });
    inst.live.standings = [{ driverName: 'Driver1', slotID: 7 }];
    // valid command but server stopped
    await assert.rejects(inst.command('VOTE_MECH_NEXT_SESSION'), e => e.status === 409 && /non è in esecuzione/.test(e.message));
    inst.proc = {};
    inst.headless = true;
    inst.ctl = { port, token: 'k' };
    await inst.command('VOTE_MECH_KICK', ['Driver1']);
    await inst.command('VOTE_MECH_NEXT_SESSION');
    // the REST API would accept them but the dedicated server ignores them: clear error, nothing sent
    await assert.rejects(inst.command('VOTE_MECH_THROWYELLOW'), e => e.status === 400 && /non disponibile/.test(e.message) && /not available/.test(e.en));
    await assert.rejects(inst.command('VOTE_MECH_DISQUALIFY', ['Driver1']), e => e.status === 400);
    assert.deepEqual(got, ['boot 7', 'next_session']);
  } finally {
    srv.close();
  }
});
