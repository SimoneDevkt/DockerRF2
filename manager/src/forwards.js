// TCP forwards from the loopback of the manager's host (the container) to another host. They serve
// plugins whose server address is fixed in the DLL, e.g. a database on "localhost":
//   RF2_TCP_FORWARDS="3306=db.example.com:3306" (several: "3306=db:3306,8086=metrics.example.com:8086")
// Each entry listens on 127.0.0.1 and, when available, on ::1, since "localhost" can resolve to either.
import net from 'node:net';

const LOOPBACK = ['127.0.0.1', '::1'];
const SELF = new Set(['localhost', ...LOOPBACK]);
const CONNECT_TIMEOUT_MS = 10_000;

const validPort = p => Number.isInteger(p) && p >= 1 && p <= 65535;

// "PORT=HOST:PORT" entries separated by commas, semicolons or spaces; an IPv6 host goes in brackets
export function parseForwards(spec = '') {
  const list = [];
  for (const entry of spec.split(/[\s,;]+/).filter(Boolean)) {
    const m = /^(\d{1,5})=(?:\[([0-9a-f:.]+)\]|([a-z0-9][\w.-]*)):(\d{1,5})$/i.exec(entry);
    const port = Number(m?.[1]), host = m?.[2] ?? m?.[3], targetPort = Number(m?.[4]);
    if (!m || !validPort(port) || !validPort(targetPort)) {
      throw new Error(`invalid entry "${entry}", expected PORT=HOST:PORT`);
    }
    if (SELF.has(host.toLowerCase()) && targetPort === port) throw new Error(`entry "${entry}" forwards to itself`);
    if (list.some(f => f.port === port)) throw new Error(`port ${port} is forwarded twice`);
    list.push({ port, host, targetPort });
  }
  return list;
}

const target = f => `${f.host.includes(':') ? `[${f.host}]` : f.host}:${f.targetPort}`;

function relay(client, f, state, log) {
  // Half-open on both sides: a FIN is passed on by pipe() and the reply still flows back.
  const upstream = net.connect({ host: f.host, port: f.targetPort, allowHalfOpen: true });
  const close = () => { client.destroy(); upstream.destroy(); };
  // Without a timeout an unreachable host keeps the plugin waiting for minutes.
  upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy(new Error('connection timed out')));
  upstream.once('connect', () => {
    upstream.setTimeout(0);
    if (state.failing) log(`TCP forward ${f.port} -> ${target(f)}: reachable again`);
    state.failing = false;
  });
  upstream.on('error', e => {
    // Logged once per outage: plugins usually retry in a loop.
    if (!state.failing) log(`TCP forward ${f.port} -> ${target(f)}: ${e.code ?? e.message}`);
    state.failing = true;
  });
  client.on('error', () => {});
  for (const s of [client, upstream]) {
    s.setNoDelay(true);
    s.setKeepAlive(true, 30_000);
    s.on('close', close);
  }
  client.pipe(upstream);
  upstream.pipe(client);
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, ipv6Only: host.includes(':') }, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

// Starts the forwards; a failure on one address is logged and does not stop the others.
export async function startForwards(list, { log = console.log, hosts = LOOPBACK } = {}) {
  const servers = [];
  for (const f of list) {
    const state = { failing: false };
    const bound = [];
    for (const host of hosts) {
      const server = net.createServer({ allowHalfOpen: true }, client => relay(client, f, state, log));
      try {
        servers.push(await listen(server, host, f.port));
        bound.push(host.includes(':') ? `[${host}]` : host);
      } catch (e) {
        // ::1 is missing when IPv6 is disabled in the container: 127.0.0.1 is enough.
        if (host.includes(':') && ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(e.code)) continue;
        log(`TCP forward ${host}:${f.port} -> ${target(f)} not started: ${e.code ?? e.message}`);
      }
    }
    if (bound.length) log(`TCP forward ${bound.join(', ')}:${f.port} -> ${target(f)}`);
  }
  return servers;
}
