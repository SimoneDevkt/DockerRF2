import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { parseForwards, startForwards } from '../src/forwards.js';

test('parseForwards: entries, separators, IPv6 hosts', () => {
  assert.deepEqual(parseForwards(''), []);
  assert.deepEqual(parseForwards(undefined), []);
  assert.deepEqual(parseForwards(' 3306=mariadb:3306, 8086=metrics.example.com:18086;5000=[::1]:5001 '), [
    { port: 3306, host: 'mariadb', targetPort: 3306 },
    { port: 8086, host: 'metrics.example.com', targetPort: 18086 },
    { port: 5000, host: '::1', targetPort: 5001 },
  ]);
  assert.deepEqual(parseForwards('3306=host.docker.internal:3307'), [{ port: 3306, host: 'host.docker.internal', targetPort: 3307 }]);
});

test('parseForwards: rejects malformed entries, loops and duplicates', () => {
  for (const bad of ['3306', 'mariadb:3306', '3306=mariadb', '0=db:3306', '3306=db:70000', '3306=-db:1',
    '3306=a b:1', '3306=::1:3306']) {
    assert.throws(() => parseForwards(bad), /invalid entry/, bad);
  }
  assert.throws(() => parseForwards('3306=localhost:3306'), /itself/);
  assert.throws(() => parseForwards('3306=[::1]:3306'), /itself/);
  assert.throws(() => parseForwards('3306=a:1,3306=b:2'), /twice/);
});

async function echoServer() {
  const server = net.createServer(s => s.pipe(s));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  await new Promise(r => s.close(r));
  return port;
}

async function roundTrip(port, payload) {
  const c = net.connect(port, '127.0.0.1');
  await once(c, 'connect');
  c.end(payload);
  const chunks = [];
  for await (const chunk of c) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test('startForwards: relays data to the target and logs outages once', async () => {
  const echo = await echoServer();
  const port = await freePort();
  const logs = [];
  const servers = await startForwards([{ port, host: '127.0.0.1', targetPort: echo.address().port }],
    { log: m => logs.push(m), hosts: ['127.0.0.1'] });
  try {
    assert.equal(servers.length, 1);
    assert.equal(await roundTrip(port, 'hello'), 'hello');
    assert.match(logs[0], new RegExp(`127\\.0\\.0\\.1:${port} -> 127\\.0\\.0\\.1:\\d+`));

    // target down: the client is disconnected and the error is logged only once
    await new Promise(r => echo.close(r));
    assert.equal(await roundTrip(port, 'x'), '');
    assert.equal(await roundTrip(port, 'y'), '');
    assert.equal(logs.filter(m => /ECONNREFUSED/.test(m)).length, 1);
  } finally {
    for (const s of servers) s.close();
  }
});

test('startForwards: recovery is logged after an outage', async () => {
  const port = await freePort();
  const targetPort = await freePort();
  const logs = [];
  const servers = await startForwards([{ port, host: '127.0.0.1', targetPort }],
    { log: m => logs.push(m), hosts: ['127.0.0.1'] });
  try {
    assert.equal(await roundTrip(port, 'x'), '');
    const echo = net.createServer(s => s.pipe(s)).listen(targetPort, '127.0.0.1');
    await once(echo, 'listening');
    assert.equal(await roundTrip(port, 'back'), 'back');
    assert.ok(logs.some(m => /reachable again/.test(m)));
    echo.close();
  } finally {
    for (const s of servers) s.close();
  }
});

test('startForwards: a port in use is logged, not thrown', async () => {
  const busy = net.createServer().listen(0, '127.0.0.1');
  await once(busy, 'listening');
  const logs = [];
  const servers = await startForwards([{ port: busy.address().port, host: 'example.com', targetPort: 1 }],
    { log: m => logs.push(m), hosts: ['127.0.0.1'] });
  assert.equal(servers.length, 0);
  assert.match(logs[0], /not started: EADDRINUSE/);
  busy.close();
});
