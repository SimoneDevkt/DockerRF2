// Client for the REST WebUI built into rFactor2 Dedicated.exe (see docs/technical-notes.md and docs/webui-endpoints.md).

export const COMMANDS = [
  'VOTE_MECH_NEXT_SESSION', 'VOTE_MECH_STRAIGHT_TO_RACE', 'VOTE_MECH_NEXT_EVENT', 'VOTE_MECH_SPECIFIC_EVENT',
  'VOTE_MECH_RESTART_RACE', 'VOTE_MECH_RESTART_WARMUP1', 'VOTE_MECH_RESTART_WARMUP2', 'VOTE_MECH_RESTART_EVENT',
  'VOTE_MECH_KICK', 'VOTE_MECH_BAN', 'VOTE_MECH_EDITGRID',
  'VOTE_MECH_SETMASS', 'VOTE_MECH_FORWARDSECONDS', 'VOTE_MECH_SCORECLIENT', 'VOTE_MECH_UNSCORECLIENT',
  'VOTE_MECH_CHANGELAPS', 'VOTE_MECH_ADDPENALTY', 'VOTE_MECH_SUBPENALTY', 'VOTE_MECH_PITBYDRIVER',
  'VOTE_MECH_PITBYVEHICLE', 'VOTE_MECH_PITBYTEAM', 'VOTE_MECH_DISQUALIFY', 'VOTE_MECH_UNDISQUALIFY',
  'VOTE_MECH_THROWYELLOW', 'VOTE_MECH_CLEARYELLOW', 'VOTE_MECH_RACELENGTH', 'VOTE_MECH_UNTHROTTLE', 'VOTE_MECH_EXIT',
];

export const NAV_ACTIONS = [
  'NAV_NEXT_SESSION', 'NAV_FINISH_SESSION', 'NAV_RESTART_RACE', 'NAV_RESTART_WEEKEND', 'NAV_NEXT_TRACK', 'NAV_EXIT',
];

export class Rf2Api {
  constructor(host, port, { timeoutMs = 3000 } = {}) {
    this.base = `http://${host}:${port}`;
    this.timeoutMs = timeoutMs;
  }

  // raw=true sends the body as is (the original UI does $http.post(url, "text") for the chat).
  async request(method, path, body, { raw = false, signal } = {}) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const res = await fetch(this.base + path, {
      method,
      // Verified: some endpoints (e.g. GET /rest/chat/) do not declare @Produces and with "Accept: */*"
      // RESTEasy picks application/octet-stream and fails (NoMessageBodyWriterFoundFailure).
      headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : raw ? String(body) : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`rF2 ${method} ${path}: HTTP ${res.status}`);
    }
    const text = await res.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  sessionInfo(options) { return this.request('GET', '/rest/watch/sessionInfo', undefined, options); }
  standings(options) { return this.request('GET', '/rest/watch/standings', undefined, options); }
  // Last 50 messages received by the server: [{message, timestamp}]. Works only with Accept JSON.
  chat(options) { return this.request('GET', '/rest/chat/', undefined, options); }
  // Verified live: plain text body, 204 answer. Drivers receive the message but it is NOT added
  // to the history returned by chat(): the manager keeps track of the sent messages itself.
  sendChat(message) { return this.request('POST', '/rest/chat/', message, { raw: true }); }
  // Note: "navigation" has NO /rest prefix (verified live).
  navState() { return this.request('GET', '/navigation/state'); }

  // Verified live: the body must be {"args":[...]} (204); {"m_args":[]} gives 500.
  sendCommand(command, args = []) {
    if (!COMMANDS.includes(command)) throw Object.assign(new Error(`Comando non supportato: ${command}`), { en: `Unsupported command: ${command}` });
    return this.request('POST', `/rest/multiplayer/sendcommand/${command}`, { args: args.map(String) });
  }

  navigate(action) {
    if (!NAV_ACTIONS.includes(action)) throw Object.assign(new Error(`Azione non supportata: ${action}`), { en: `Unsupported action: ${action}` });
    return this.request('POST', `/navigation/action/${action}`);
  }

  // WebSocket subscription to the live topics. SUB format deduced from the Message class
  // {messageType, topic, body}: to be verified on a running server.
  subscribe(topics, onUpdate, onClose) {
    const ws = new WebSocket(`${this.base.replace('http', 'ws')}/websocket/ui`);
    ws.addEventListener('open', () => {
      for (const topic of topics) ws.send(JSON.stringify({ messageType: 'SUB', topic }));
    });
    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.messageType === 'UPDATE') onUpdate(msg.topic, msg.body);
      } catch { /* non-JSON message: ignored */ }
    });
    ws.addEventListener('close', () => onClose?.());
    ws.addEventListener('error', () => { /* handled by close */ });
    return () => ws.close();
  }
}
