import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { setImmediate as flush } from 'node:timers/promises';
import { Instance } from '../src/instance.js';
import { Rf2Api } from '../src/rf2Api.js';

function instanceWithApi(t, api) {
  const instance = new Instance({});
  Object.defineProperty(instance, 'api', { value: api });
  t.after(() => { instance.stopPolling(); });
  return instance;
}

async function advance(t, ms = 2000) {
  t.mock.timers.tick(ms);
  await flush();
}

test('polling waits for slow siblings after an early failure, independently per instance', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  let slowBatches = 0;
  let fastBatches = 0;
  const slow = instanceWithApi(t, {
    sessionInfo: async () => { slowBatches++; return pending.promise; },
    standings: async () => { throw new Error('HTTP 503'); },
    chat: async () => [],
  });
  slow.status = 'starting';
  slow.sampler = { sample: async () => ({ cpu: 12, rss: 4096 }) };
  const fast = instanceWithApi(t, {
    sessionInfo: async () => ({ event: ++fastBatches }),
    standings: async () => ['driver'],
    chat: async () => { throw new Error('chat unavailable'); },
  });
  fast.status = 'starting';
  t.after(() => { pending.resolve({ event: 'slow' }); });

  slow.startPolling();
  fast.startPolling();
  await advance(t);
  await advance(t);
  assert.equal(slowBatches, 1);
  assert.equal(fastBatches, 2);
  assert.equal(fast.status, 'running');
  assert.deepEqual(fast.live.standings, ['driver']);
  assert.deepEqual(fast.live.chat, []);

  pending.resolve({ event: 'slow' });
  await flush();
  assert.equal(slow.status, 'starting');
  assert.deepEqual(slow.live.usage, { cpu: 12, rss: 4096 });
  await advance(t, 1999);
  assert.equal(slowBatches, 1);
  await advance(t, 1);
  assert.equal(slowBatches, 2);
});

test('stop aborts all polling requests and waits for them while NAV_EXIT can still run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  const signals = [];
  const actions = [];
  const hold = async ({ signal }) => { signals.push(signal); return pending.promise; };
  const proc = new EventEmitter();
  const instance = instanceWithApi(t, {
    sessionInfo: hold,
    standings: hold,
    chat: hold,
    navigate: async action => {
      actions.push(action);
      proc.emit('exit', 0, null);
    },
  });
  t.after(() => { pending.resolve([]); });
  instance.proc = proc;
  instance.status = 'starting';
  instance.wantRunning = true;
  const statuses = [];
  instance.on('status', state => statuses.push(state.status));
  proc.on('exit', (code, signal) => instance.onExit(code, signal));

  instance.startPolling();
  await advance(t);
  let stopped = false;
  const stopping = instance.stop().then(() => { stopped = true; });
  await flush();
  assert.equal(signals.length, 3);
  assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual(actions, ['NAV_EXIT']);
  assert.equal(stopped, false);
  pending.resolve([{ message: 'late chat' }]);
  await stopping;
  await advance(t, 6000);
  assert.equal(signals.length, 3);
  assert.deepEqual(statuses, ['stopping', 'stopped']);
  assert.deepEqual(instance.live, { sessionInfo: null, standings: [], chat: [] });
});

test('a rapid restart publishes only the new session after a late response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const oldResponse = Promise.withResolvers();
  const proc = new EventEmitter();
  let batches = 0;
  const instance = instanceWithApi(t, {
    sessionInfo: async () => (++batches === 1 ? oldResponse.promise : { event: 'new' }),
    standings: async () => [],
    chat: async () => [],
    navigate: async () => { proc.emit('exit', 0, null); },
  });
  t.after(() => { oldResponse.resolve({ event: 'old' }); });
  instance.proc = proc;
  instance.status = 'running';
  instance.wantRunning = true;
  proc.on('exit', (code, signal) => instance.onExit(code, signal));
  instance.launch = async () => {
    await instance.pollWork;
    instance.setStatus('starting');
    instance.startPolling();
  };
  const liveEvents = [];
  instance.on('live', live => liveEvents.push(live.sessionInfo?.event));

  instance.startPolling();
  await advance(t);
  const restarting = instance.restart();
  await advance(t, 6000);
  assert.equal(batches, 1);
  oldResponse.resolve({ event: 'old' });
  await restarting;
  await advance(t);
  assert.equal(instance.status, 'running');
  assert.deepEqual(liveEvents, [undefined, 'new']);
});

test('a new polling run waits for the previous run\'s sampler and final log', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const oldLog = Promise.withResolvers();
  const oldSample = Promise.withResolvers();
  const finalLog = Promise.withResolvers();
  const reads = [];
  let batches = 0;
  const instance = instanceWithApi(t, {
    sessionInfo: async () => ({ event: ++batches }),
    standings: async () => [],
    chat: async () => [{ message: 'fresh' }],
  });
  t.after(() => { oldLog.resolve(); oldSample.resolve(); finalLog.resolve(); });
  instance.readHookLog = async signal => {
    reads.push(signal);
    if (reads.length === 1) await oldLog.promise;
    if (!signal) await finalLog.promise;
  };
  instance.sampler = { sample: () => oldSample.promise };
  instance.status = 'running';
  instance.wantRunning = true;

  instance.startPolling();
  await advance(t);
  instance.onExit(1, null);
  assert.equal(instance.status, 'crashed');
  instance.sampler = { sample: async () => ({ cpu: 4 }) };
  instance.status = 'starting';
  instance.startPolling();
  await advance(t);
  assert.equal(reads.length, 1);
  assert.ok(reads[0].aborted);
  oldLog.resolve();
  await flush();
  assert.equal(reads.length, 1);
  oldSample.resolve({ cpu: 99 });
  await flush();
  assert.deepEqual(reads.slice(1), [undefined]);
  assert.equal(batches, 0);
  assert.equal(instance.usage, null);

  finalLog.resolve();
  await flush();
  assert.equal(batches, 1);
  assert.equal(instance.status, 'running');
  assert.equal(instance.live.usage.cpu, 4);
  assert.equal(instance.live.chat[0].message, 'fresh');
});

test('REST polling can abort a streaming response and still enforces its own timeout', { timeout: 5000 }, async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('[');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const { port } = server.address();
  const controller = new AbortController();
  const api = new Rf2Api('127.0.0.1', port);
  const arrived = once(server, 'request');
  const cancelled = assert.rejects(api.sessionInfo({ signal: controller.signal }), { name: 'AbortError' });
  await arrived;
  controller.abort();
  await cancelled;

  const timed = new Rf2Api('127.0.0.1', port, { timeoutMs: 50 });
  await assert.rejects(timed.standings({ signal: new AbortController().signal }), { name: 'TimeoutError' });
});

test('automatic restart waits while the installation is busy and stops on other errors', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const busy = () => Object.assign(new Error('busy'), { retryLater: true });
  const outcomes = [busy, busy, () => new Error('peer running')];
  let attempts = 0;
  const instance = new Instance({ autoRestart: true }, { beforeStart: () => { attempts++; throw outcomes.shift()(); } });
  instance.stopPolling = async () => {};
  instance.readHookLog = async () => {};
  instance.wantRunning = true;
  instance.onExit(1, null);
  for (let i = 0; i < 5; i++) await advance(t, 10000);
  assert.equal(attempts, 3);
  assert.ok(instance.logs.some(e => /postponed/.test(e.lineEn ?? e.line)));
  assert.ok(instance.logs.some(e => /Restart failed: peer running/.test(e.lineEn ?? e.line)));
});
