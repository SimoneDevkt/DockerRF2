// Client of the rf2hook DLL control channel (headless/ctl.c): admin commands and chat without the
// server window. Line protocol on 127.0.0.1: "auth <token>", then one command per line,
// answer "ok" or "err <reason>".
import net from 'node:net';
import { E } from './i18n.js';

// Manager REST commands (VOTE_MECH_*) that the DLL runs directly. Those with a slot get the driver's
// name as argument, converted to a slot from the standings.
export const HOOK_COMMANDS = {
  VOTE_MECH_NEXT_SESSION: { cmd: 'next_session' },
  VOTE_MECH_RESTART_RACE: { cmd: 'restart_race' },
  VOTE_MECH_RESTART_WARMUP1: { cmd: 'restart_warmup' },
  VOTE_MECH_RESTART_EVENT: { cmd: 'restart_event' },
  VOTE_MECH_NEXT_EVENT: { cmd: 'next_event' },
  VOTE_MECH_KICK: { cmd: 'boot', slot: true },
  VOTE_MECH_BAN: { cmd: 'ban', slot: true },
};

export const CHAT_MAX = 127; // like the server window's field

export function hookCtlPort(webuiPort) {
  const p = webuiPort + 30000;
  if (p > 65535) throw E(`Porta del canale di controllo fuori intervallo (${p}): usa una porta WebUI più bassa`, `Control channel port out of range (${p}): use a lower WebUI port`);
  return p;
}

// Slot of the driver with that name in the WebUI standings (slotID field)
export function slotOf(standings, driverName) {
  const v = (standings ?? []).find(s => s.driverName === driverName);
  const slot = v?.slotID ?? v?.slotId;
  if (!Number.isInteger(slot)) throw E(`Pilota non trovato in classifica: ${driverName}`, `Driver not found in the standings: ${driverName}`, { status: 404 });
  return slot;
}

// Sends a line and returns the answer; error if the DLL answers "err ..."
export function hookSend({ port, token }, line, { timeoutMs = 5000 } = {}) {
  if (/[\r\n]/.test(line)) return Promise.reject(E('Comando non valido', 'Invalid command'));
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let buf = '';
    const answers = [];
    const done = (err, val) => { sock.destroy(); err ? reject(err) : resolve(val); };
    sock.setTimeout(timeoutMs, () => done(E('Canale di controllo della DLL: nessuna risposta', 'DLL control channel: no answer')));
    sock.on('error', e => done(E(`Canale di controllo della DLL non raggiungibile (${e.code ?? e.message})`, `DLL control channel unreachable (${e.code ?? e.message})`)));
    sock.on('connect', () => sock.write(`auth ${token}\n${line}\n`));
    sock.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        answers.push(buf.slice(0, i).trim());
        buf = buf.slice(i + 1);
      }
      if (answers.length >= 2) {
        if (answers[0] !== 'ok') return done(E('Canale di controllo della DLL: autenticazione rifiutata', 'DLL control channel: authentication refused'));
        const a = answers[1];
        return a === 'ok' ? done(null, a) : done(Object.assign(new Error(`DLL: ${a.replace(/^err\s*/, '')}`), { status: 400 }));
      }
    });
  });
}
