# rFactor 2 Dedicated Server — technical notes

What this project relies on: behaviour of the rFactor 2 dedicated server verified on a running server,
the reverse-engineered pieces (WebUI REST API, mod format, internal functions) and how the `rf2hook`
DLL works. Unless stated otherwise everything refers to **build 1134** (`rFactor2 Dedicated.exe`,
PE timestamp `0x655b80d6`, SizeOfImage `0x411b000`) running under **Wine 11.23 staging-tkg (WoW64, ntsync) on Debian 12 (`bookworm-slim`)** (previously analysed under Wine 10.0 and originally under Wine 5.0).

Static analysis results are marked as such; addresses are RVAs of build 1134 unless noted.

## Contents

- [Environment and ports](#environment-and-ports)
- [WebUI REST API](#webui-rest-api)
- [Admin commands](#admin-commands)
- [Chat](#chat)
- [Profiles and configuration files](#profiles-and-configuration-files)
- [Running without a window (`+ui=NONE`)](#running-without-a-window-uinone)
- [The rf2hook DLL](#the-rf2hook-dll)
- [Several servers on one installation](#several-servers-on-one-installation)
- [A new installation](#a-new-installation)
- [Server mods (`.rfmod`) without MAS2](#server-mods-rfmod-without-mas2)
- [Steam Workshop content](#steam-workshop-content)
- [Server updates](#server-updates)
- [Memory](#memory)
- [Game client notes](#game-client-notes)
- [Reference lists](#reference-lists)

## Environment and ports

| Port (default) | Use |
|---|---|
| 54297 TCP+UDP | Simulation (`Simulation Port`, `Multiplayer.JSON`) |
| 64297 TCP | HTTP: join details and mod/skin downloads (`HTTP Server Port`) |
| 64299 UDP | Steam game server queries (A2S). Always the HTTP port + 2 (64309 with 64307) |
| 5397 TCP | WebUI REST/WebSocket (`WebUI port`, player file) — **never expose it**: no authentication, bound to `0.0.0.0` |

Under Wine:

- The server works headless: WebUI, sessions, chat, commands, `NAV_EXIT` (clean shutdown in ~5 s).
- After a shutdown Wine keeps the WebUI port busy for up to ~50 s; if rF2 starts again earlier, Jetty
  fails with "no connectors available". The manager waits for the ports to be free.
- `ModMgr.exe -i<file> -p<PackagesDir> -d<InstallDir>` installs `.rfcmp`/`.rfmod` packages without
  interaction (Wine paths `Z:\...`, working directory = installation), but it always creates a window:
  without an X display it does nothing, and Wine 5's "null" driver is not enough. The manager runs it
  with `xvfb-run` in its own Wine prefix: a Wine session started without a display (the server's) cannot
  open windows later.
- `MaxClients` in `Dedicated<mod>.ini` overrides `Max MP Players`; `+maxplayers N` overrides both.

## WebUI REST API

The JVM embedded in the executable serves a REST API and WebSockets, used by the game's own UI. The
full list, rebuilt from the JAX-RS annotations of `Bin/Bundles/net.rfactor2.*.jar` and
`Bin/rFactor2.jar`, is in [webui-endpoints.md](webui-endpoints.md).

- Base URL: `http://<host>:<WebUI port>/rest/<app>/...`; navigation has **no** `/rest` prefix:
  `GET /navigation/state`, `POST /navigation/action/{action}`.
- Endpoints without `@Produces` answer only with `Accept: application/json`; with `Accept: */*` they
  return `{"error":"…"}` (`NoMessageBodyWriterFoundFailure`).
- Verified on the dedicated server:

| Call | Result |
|---|---|
| `GET /rest/watch/sessionInfo` | session data; `serverPort` is the HTTP port as a signed int16 (64297 → -1239) |
| `GET /rest/watch/standings` | standings, `[]` without drivers; `slotID` identifies the driver's slot |
| `POST /navigation/action/NAV_EXIT` | 204, clean shutdown |
| `POST /rest/chat/` | 204 with a plain text body; drivers receive `[Server]: …`, but the message is not added to `GET /rest/chat/` |
| `GET /rest/chat/` | last 50 messages `[{message, timestamp}]`, **system messages only** |
| `POST /rest/multiplayer/sendcommand/{cmd}` | 204 with `{"args":[...]}`, but **no effect** on a dedicated server (see below) |

- WebSocket `ws://<host>:<port>/websocket/ui`, messages `{ "messageType", "topic", "body" }`:
  send `{"messageType":"SUB","topic":"SessionInfo"}`, receive `{"messageType":"UPDATE",…}`. Other
  topics: `LiveStandings`, `SkinTransferStatus`, `FavoritesServerList`, `InputData`.

## Admin commands

`sendcommand`, `sessions/ai/*` and chat commands sent through the REST API are client features: they
send the command to the server *that* game is connected to, as if the player typed it. A dedicated
server has no local player connected to itself, so they are accepted (204) and ignored — even with
drivers connected and an admin password set.

What does work:

1. The buttons of the original server window. They all call one **command dispatcher**
   `void cmd(void *, const int cmd[8])` (build 1134: `0x4b5de0`), which copies the 32-byte command into
   a queue processed by the main loop. `cmd[0]` is the type — 1 restart race, 2 restart warmup,
   3 restart weekend, 4 next session, 5 next event, 8 add AI, 0x18 boot, 0x19 ban, 0x1a/0x1b move in
   the grid — and `cmd[1]` the slot (0–103). The same type codes are the voting enum. The rest of the
   dispatcher only updates the window, so without a window the command is just queued, as needed.
2. From a game client logged in as admin: `/admin <password>` in the chat, then the chat commands.

The `+ui=CONSOLE` mode is not an alternative: its commands (`:next_session`, `:boot <n>`…) are turned
into JSON and passed to `HeadlessServerCommandParser::ExecuteJSON`, which in this build only prints
"root node isn't an array" (static analysis).

The rf2hook DLL exposes the dispatcher and the server chat through a local control channel (below).

## Chat

- `GET /rest/chat/` contains only system messages; driver messages never reach it.
- With trace level ≥ 2 (`+trace=2`) every received chat message is written to the trace file
  (`UserData/Log/trace_<date>-<n>.txt`) as `Chat message:<author>: <text> : <session time>`, together
  with joins and leaves (`<name> has entered the race.`). The manager follows that file.
- The full chat is also in the results XML, `<Stream>` section, written at the end of each session.
- Sending: the window's "Send Chat" button (handler at `0x4a7330`) reads at most 127 characters, enters
  the critical section at `0xb081b0`, assigns the text to the global string at `0xb081a0` and leaves; the
  main loop sends it and clears it. The DLL does the same.

## Profiles and configuration files

- Profile `<p>`: `UserData/<p>/`. The player file is `player.JSON` **only for the profile `player`**;
  for any other profile rF2 uses `UserData/<p>/<p>.JSON`, and if it is missing creates one with default
  values (WebUI on 5397).
- rF2 creates the profile files only if the profile folder already exists.
- rF2 rejects reformatted JSON files ("[JSON] failed to read file, not valid json"): keep CRLF line
  endings, `"key":value` without spaces and escaped `\/`. The manager rewrites only the text of the
  changed values.
- Event options are `MULTI …` keys of the player file: `MULTI Allowed Vehicles` (class filter,
  e.g. `"|F3-020|MSV|Tatuus"`), `MULTI Race Laps`, `MULTI Race Time`, `MULTI Race Finish Criteria`,
  `MULTI Num Qual Sessions`, `MULTI Num Race Sessions`, `MULTI Weather`, `MULTI RaceStartingTime`,
  `MULTI RaceTimeScale`, `MULTI Damage Multiplier`, `MULTI Formation Lap`, `MULTI Flag Rules`,
  `practice length`, `qualifying length`, `qualifying laps`, `warmup length`…
- Event tracks: `[TRACKS]` section of `UserData/<p>/Dedicated<mod>.ini`, one per line (the `.gdb` name
  in upper case).

## Running without a window (`+ui=NONE`)

Out of the box, `+ui=NONE` (and `+ui=CONSOLE`) does not work on a standalone server: the trace shows

```
HeadlessState update: STATE_STARTING -> STATE_LOADING_EVENT
Setting RFM "<mod>"
HeadlessState update: STATE_LOADING_EVENT -> STATE_CLOSING
```

and the process exits. Static analysis: in `STATE_LOADING_EVENT` the state machine prepares the next
event ("Dedicated server prepping event: %s", `0x4b2270`) and goes to `STATE_CLOSING` if that fails.
It fails because the event list is empty: `ReconfigureServer` (`0x4adfe0`) fills it only in WIN32 mode,
from the "Selected Events" list box of the setup dialog. The only other source is an external
configuration (most likely Studio 397's hosted-server infrastructure). Headless states:

| N | State | N | State |
|---|---|---|---|
| 0 | `STATE_CONFIG` | 6 | `STATE_ADVANCING_SESSION` |
| 1 | `STATE_STARTING` | 7 | `STATE_ADVANCING_TO_RACE` |
| 2 | `STATE_RESTARTING_RACE` | 8 | `STATE_RUNNING_SESSION` |
| 3 | `STATE_RESTARTING_WARMUP` | 9 | `STATE_POST_SESSION_PAUSE` |
| 4 | `STATE_RESTARTING_EVENT` | 10 | `STATE_POST_EVENT_PAUSE` |
| 5 | `STATE_LOADING_EVENT` | other | `STATE_CLOSING` |

The rf2hook DLL fills the list, and the server then runs normally without a window and without an X
display.

## The rf2hook DLL

Sources in [`headless/`](../headless). `rf2hook.c` (plus `ctl.c` and the diagnostic `alloc_prof.c`) is
built with mingw-w64 as `steam_api64.dll`, a **proxy** of the Steam API DLL: the original is renamed
`Bin64/steam_api64_rf2o.dll` and all its 966 exports are forwarded to it (`steam_api64.exports`). The
executable imports `steam_api64.dll` statically, so the DLL is loaded before any game code, without
injectors or Wine overrides. The Docker build compiles it in a separate stage; the manager installs it
before every start (a Steam update restores the original file).

**Safety**: it changes something only if the PE timestamp and SizeOfImage match a known build **and**
the first bytes of every function it touches are the expected ones; otherwise it stays a plain proxy
and says so in its log. `RF2HOOK_OFF=1` disables it. The manager refuses to start a build the DLL does
not know, with a clear message, instead of letting the server exit silently.

Environment variables:

| Variable | Effect |
|---|---|
| `RF2_EVENTS` | event rotation (`EventName` fields of the `.gdb` files), separated by `\|` |
| `RF2HOOK_NOGFX=1` | do not load the track meshes (`=2`: also log every skipped mesh) |
| `RF2HOOK_CTL_PORT`, `RF2HOOK_CTL_TOKEN` | control channel |
| `RF2HOOK_LOG` | log file name in `UserData/Log/` (default `rf2hook.log`) |
| `RF2HOOK_JAR` | WebUI jar path instead of `Bin/rFactor2.jar` (several servers) |
| `RF2HOOK_NET_SLEEP_MS` | minimum `SleepEx` interval in ms for the ISI networking thread (`0x5c760e`, default `50`; `0` disables) |
| `RF2HOOK_MAIN_NOSPIN` | replace the main loop `Sleep(0)` spin-wait (`0x4b0ac5`) with `Sleep(1)` (default `1`; `0` disables) |
| `RF2HOOK_IOCP_POLL_MS` | space the empty Boost.Asio IOCP polls of the main loop (`0x85a30`) by 1–20 ms (default `0`, disabled) |
| `RF2HOOK_IOCP_RELAY=1` | serve those polls from a relay thread instead (see [CPU pacing](#cpu-pacing-wine); default off) |
| `RF2HOOK_FAST_MUTEX=1` | handle the ISI networking mutexes as user-space locks (see [CPU pacing](#cpu-pacing-wine); default off) |
| `RF2HOOK_THREAD_NAMES=1` | name the threads after their start routine; Wine shows the names as Linux thread names (diagnostics) |
| `RF2HOOK_PROFILE=<s>` | allocation profiler (diagnostics only) |
| `RF2HOOK_OFF=1` | proxy only |

### Event list

The event preparation function is hooked (15-byte prologue, trampoline). On the first preparation, if
the list in the NetComm object (`+0x80`, linked list `{head, ?, current}`, nodes `{data, next}`) is
empty, the DLL looks up each `RF2_EVENTS` name (`0x4058f0`, returns the track descriptor), appends it
(`operator new` `0x2b4b4c`, ISIString assignment `0x597480`, `push_back` `0x5fe0`) and selects the first
one (`0x48b0`). The end-of-weekend rotation is the native one. Do not use the "requested event name"
field (`+0xc0`) alone: after loading, the game reads the list without a NULL check and crashes.

### No track meshes

In multiplayer the physics runs on the clients: the server needs neither the track graphics nor the
collision meshes. Without them the process drops from **~807 MB to ~515 MB** (verified on track with a
real client; `stripGraphics: false` in the manager restores the full load if something misbehaves).

- The GMT loader (`0x15bae0`, "Error loading mesh file %s to memory") is hooked only when called by
  the scene instance parser (return address `0x1bf1d1`). For skipped instances it returns **-2**, the
  value the loader uses for an unreadable mesh: the parser skips the instance and goes on (-1 would abort
  the scene). The instance flags are the 6th argument: bit 22 = `HATTARGET` (driving surfaces), bit 20 =
  `COLLTARGET` (collidable objects).
- The instance name is not an argument: it is read from the parser's fixed frame (4 pushes and
  `sub rsp,0x678`, bytes checked). If anything does not match, the filter turns itself off.
- Everything is skipped except: what `VehGraphics::Init` looks up by name (`SLOT*`, `LFTIRE`,
  `RFTIRE`, `LRTIRE`, `RRTIRE`, `VEHICLE` — otherwise `Could not find instance "SLOT104"`), the sector,
  finish and pit polygons (`XSECTOR*`, `XFINISH`, `XPIT*`) and **one** real `HATTARGET` and **one** real
  `COLLTARGET` instance. With none, the collision BVH is degenerate and its recursive traversal ends in
  a **stack overflow** (`c00000fd`) without messages.
- The collision BVH is cached in `UserData/Log/CBash/<track>.cbash`, keyed by track name only. A cache
  built with a different set of meshes is reused as is (and a cache built with too few meshes crashes
  later starts), so the manager deletes the `.cbash` files whenever the mode changes
  (`CBash/.rf2manager-mode`).

### Control channel

`headless/ctl.c`: a TCP server on **127.0.0.1 only**, port `RF2HOOK_CTL_PORT` (the manager uses WebUI
port + 30000). First line `auth <RF2HOOK_CTL_TOKEN>` (random at every start), then one command per line,
answer `ok` or `err <reason>`:

`next_session`, `restart_race`, `restart_warmup`, `restart_event`, `next_event`,
`boot|ban|move_up|move_down <slot>`, `chat <text>`, `ping`.

Commands go to the dispatcher; the chat waits up to 3 s for the previous message to be sent. The DLL
checks the bytes of the two `lea` instructions that reference the chat globals. Kick and ban are
verified with real clients; `move_up`/`move_down` (grid) are not yet.

### CPU pacing (Wine)

Under Wine without kernel-side NT synchronization, two tight loops in build 1134 generate most of the
idle CPU load and `wineserver` IPC traffic:

- **ISI networking thread (`0x5c74a0`)**: calls `SleepEx(0|1, TRUE)` at `0x5c760e` (~1000 Hz, threshold
  `1/8192 s`). Because `bAlertable = TRUE`, every call forces a `wineserver` IPC round-trip in Wine.
  The DLL hooks `KERNEL32!SleepEx` via the IAT (`0x799398`), restricted to return address `0x5c7614`.
  It raises `ms <= 1` to `RF2HOOK_NET_SLEEP_MS` (default `50` ms, i.e. 20 Hz) and changes this ISI wait
  to non-alertable. Other `SleepEx` calls remain unchanged, and the 400 Hz simulation clock is untouched.
- **Main 400 Hz simulation loop (`0x4b092c`–`0x4b0b1a`)**: paces ticks at `tick_count / 400.0` using
  `Sleep(remaining_ms - 0.499)` (`0x4b0a8e`) followed by a `Sleep(0)` spin-wait (`0x4b0ac5`). The DLL
  hooks `KERNEL32!Sleep` via the IAT (`0x799168`), restricted to return address `0x4b0acb`, turning
  `Sleep(0)` into `Sleep(1)` (`RF2HOOK_MAIN_NOSPIN=1`). The 400 Hz clock itself is left untouched.

The current image uses **Kron4ek Wine 11.23 staging-tkg**. Esync and Fsync are disabled, allowing Wine
and a kernel with `/dev/ntsync` to prefer kernel NT synchronization. On hosts without ntsync, Wine
falls back according to its supported synchronization providers; Esync/Fsync can be re-enabled as
an explicit compatibility fallback.

Historical measurements: combined with Wine 10.0 staging-tkg (`WINEESYNC=1`, `WINEFSYNC=1`), idle
CPU on WSL 2 (kernel 5.15, `esync`) dropped from **35.5%** (20.6% dedicated + 14.9% `wineserver`
under Wine 5.0) to **18.9%** (14.3% dedicated + 4.6% `wineserver`, with `wineserver` down 70%).

On a Linux VPS with NTSync active, 1,968 of 2,096 requests sampled from the main
thread over eight seconds were `remove_completion`. A targeted trace placed
them at the build 1134 call to `GetQueuedCompletionStatus` at RVA `0x85a30`,
with a zero timeout. `RF2HOOK_IOCP_POLL_MS=5` enables experimental spacing at
that call after a real empty result. The hook returns the same timeout result
during the interval without blocking the simulation thread. Completions that
arrive during that interval can be delayed until the next poll. The default
`0` disables the hook.

An isolated VPS comparison with NTSync, Brianza 10K practice, and zero vehicles
measured two 120-second windows. With spacing set to 5 ms, container CPU fell from
79.38% to 62.73% of one logical core, dedicated CPU from 52.84% to 45.73%, and
`wineserver` CPU from 19.94% to 10.74%. Separate 20-second samples during those
runs showed `remove_completion` falling from 7,961 to 1,843 requests. The
session advanced in both runs. This test did not include connected clients.

The polled port belongs to **Boost.Asio**: `0x858c0` is `win_iocp_io_context::do_one()` (completion
key 1 = wake for dispatch, 2 = overlapped contains result, `0x102` = `WAIT_TIMEOUT`,
`PostQueuedCompletionStatus` to wake waiters) and the main loop calls `poll()` once per tick, which
explains the ~400 `remove_completion` requests per second. `shutdown()` (`0x85510`) drains the same
port with a timeout at `0x8567c`.

`RF2HOOK_IOCP_RELAY=1` replaces the spacing: when the poll site first sees a port, a relay thread
(`rf2hook-iocp`) waits on it with an `INFINITE` timeout and copies every packet (result, last error,
bytes, key, `OVERLAPPED`) in order into a 1,024-entry queue in memory. The calls at `0x85a30` and
`0x8567c` are served from that queue with the results Windows would give: an empty poll costs no system
call and a completion is seen at the same tick as before, without the delay of the spacing. The exe's
`CloseHandle` is hooked so that when Boost.Asio closes the port the relay thread is stopped first
(a marker packet), and the handle value can be reused. If the relay's own wait fails, the calls go
straight to Wine again.

**ISI networking mutexes.** A `WINEDEBUG=+server` trace with zero vehicles, on a host without ntsync
(Docker Desktop, WSL 2 kernel 5.15; Esync/Fsync disabled), counted ~5,700 wineserver requests per
second; ~4,800 came from the main thread: ~2,400 `select` + ~2,400 `release_mutex`, about six
lock/unlock pairs per 400 Hz tick. They come from three small classes of the ISI networking layer
(callers in `0x5c6600`–`0x5ce8a0`) that wrap an **anonymous** kernel mutex
(`CreateMutexA(sa, FALSE, NULL)`):

| Class | Constructor | Handle | `lock(timeout)` | `trylock` | `unlock` |
|---|---|---|---|---|---|
| A | `0xc3e80` | `+0x30` | `0xc3780` (timeout `+0x38`) | `0xc37c0` (1 ms) | `0xc3800` |
| B | `0xc4390` | `+0x28` | `0xc3b10` (timeout `+0x30`) | `0xc3b50` (1 ms) | `0xc3b90` |
| C | `0xc4430` | `+0x58` | — | `0xc3c00` (5 ms) | `0xc3c40` |

Under Wine every one of those calls is a wineserver round trip (with ntsync, a system call).
`RF2HOOK_FAST_MUTEX=1` hooks `CreateMutexA`, `WaitForSingleObject` and `ReleaseMutex` in the exe's IAT,
restricted to the three creation sites, the five wait sites and the three release sites (each checked
to be an `ff 15` call through the expected slot). Mutexes created there still get a real handle, but
lock and unlock at those sites use a critical section registered for that handle: recursive and
thread-owned like a mutex (`ReleaseMutex` from another thread fails with `ERROR_NOT_OWNER`), with timed
waits done as `TryEnterCriticalSection` retries. It stays in user space unless two threads contend
for the same lock. The registration is removed when the exe closes the handle.

With both options the same trace counted **805** requests per second (main thread: 35). An
interleaved comparison on that host (Brianza 10K practice, zero vehicles, two 120-second windows per
variant, `RF2HOOK_IOCP_POLL_MS=5` as the baseline), percentages of one logical core:

| Variant | Container | Dedicated | wineserver | Main thread |
|---|---:|---:|---:|---:|
| IOCP spacing 5 ms (run 1 / run 2) | 37.6 / 27.2 | 21.2 / 15.2 | 14.2 / 10.9 | 14.6 / 12.4 |
| Relay + fast mutexes (run 1 / run 2) | 10.2 / 9.5 | 6.8 / 6.3 | 1.9 / 1.8 | 3.4 / 3.3 |

The relay alone was indistinguishable from the 5 ms spacing on that host (within run-to-run noise);
the gain comes from the mutexes. On a host with ntsync the mutex operations do not reach wineserver,
so the gain there is expected to be smaller and has not been measured yet; neither option has been
tested with connected clients. Both are off by default.

`RF2HOOK_THREAD_NAMES=1` (diagnostics) names the exe's threads at creation after their start routine
(`rf2+<rva>`; with the static CRT the routine is read from the `_beginthreadex` parameter) and, every
minute, the other threads after their module (`msvcr1+21680` is the JVM's `_beginthreadex` stub,
`steam_+…` Steam). Wine copies the names to `/proc/<pid>/task/<tid>/comm`, so `top -H` and `perf`
show them. In the runs above every thread other than the main one and wineserver used less than
0.6% of a core.

### Thread and JVM profiling (zero vehicles)

A stable 1134 sample with zero vehicles showed 87 dedicated-process threads: 34 blocked in
`__x64_sys_poll`, 32 in `__x64_sys_ppoll`, 3 in `core_sys_select`, 1 in `pipe_read`, and 1 in
`futex_wait_queue_me`; 66/87 threads (75.86%) were therefore blocked in poll/ppoll. The dedicated
process used 22.9% CPU and `wineserver` 12.8% in that sample. The busiest dedicated thread used
9.3%, while the next busiest used 3.9%; no repeated short timer loop was visible outside the known
ISI and main-loop hooks.

The embedded JVM is not a separate Linux process: it runs inside the Win64 dedicated process. `/proc`
therefore cannot distinguish JVM or Jetty threads from Wine/native threads by name or PID. A
separate JVM/Jetty CPU breakdown needs JVM-native tooling attached to the embedded runtime or an
instrumented build. Removing the JVM is not a safe CPU optimization in the current implementation,
because the manager depends on the WebUI REST and the server may require the OSGi/Jetty bundle for
session and control behavior. The raw snapshot is retained in
`local/cpu-benchmark-mwyzt40d/thread-profile-2026-11-30.json`.

## Several servers on one installation

Two dedicated servers from the same folder run together with `+multiple`, different profiles and
ports (verified with two servers listed on Steam at the same time). Shared pieces and how they are
handled:

- **Player file**: a new profile is created by copying another server's profile, naming the player
  file `<profile>.JSON` (otherwise rF2 creates a default one with the WebUI on the first server's port).
- **JVM bundle cache**: the executable creates the JVM with the constant
  `-Djava.class.path=Bin/rFactor2.jar` (relative to the working directory). `Bootstrap.run()` takes the
  jar's folder, puts the OSGi cache in `<jar folder>/Cache` with
  `org.osgi.framework.storage.clean=onFirstInit` and reads `<jar folder>/Bundles/`. These properties are
  set in code (`JAVA_TOOL_OPTIONS -Dorg.osgi.framework.storage=…` has no effect), so two servers would
  wipe each other's cache ("Error reloading cached bundle, removing it"). The DLL rewrites the constant
  (searched in the executable's sections, at most 16 characters) with `RF2HOOK_JAR`, and the manager
  prepares `jvm<WebUI port>/r.jar` (a copy of the jar) with `Bundles -> ../Bin/Bundles`.
- **Logs**: `UserData/Log` is shared. The DLL log is per profile (`RF2HOOK_LOG`); each process writes
  its own `trace_<date>-<n>.txt`, whose first lines contain `Command line: "+profile=…"` (the manager
  picks the chat trace this way); results XML files are shared and told apart by `<ServerName>`.
- **Collision cache**: shared, so servers running together must use the same mesh filter setting.
- Memory: ~520 MB per server.

## A new installation

- A freshly installed server has only the "All Tracks & Cars" mod. With no other mod the dedicated
  server exits after one second while reading the player file: "Dedicated Server requires at least one
  other mod besides "All Tracks & Cars" installed."
- Without a window rF2 cannot create the first profile on its own; with the profile folder already
  present it does, and when started with `+ui=NONE` and `RF2HOOK_OFF=1` (no events) it then exits by
  itself after about a minute. The manager uses this the first time an event is applied, **after**
  building the server mod.

## Server mods (`.rfmod`) without MAS2

Rebuilt from `Support/Tools/MAS2.exe` (static analysis) and verified by recomputing the signatures of
every installed mod and component; mods built by the manager are installed by ModMgr, loaded by the
dedicated server and joined by clients.

- **Hash of a `.mas` file** (`MASFile=` and `RFM=` lines): not computed, it is **stored in the MAS
  header**: 32 bytes at offset `0x58`, as lower-case hex. Every MAS starts with the same 16-byte magic
  `66310544207d3f452d37085a293f0855`. `ModMgr -m` creates MAS files in this format.
- **Hash algorithm**: standard SHA-256 (the constants are XOR-obfuscated with `0xbd3144d8` in MAS2).
- **Component signature** (`[Component] Signature=`): `sha256(Name + Version + hash1 + hash2 + …)`,
  with the hashes of its `.mas` files sorted by file name **case-sensitively** (byte order) and
  concatenated. (The stock CorvetteC6_PC is the case where a case-insensitive order gives a different
  result: `C6RGT2_sounds.mas` comes before `C6_PC.mas`.)
- **Mod signature** (`[Mod] Signature=`): `sha256(ModName + ModVersion + hashRFM + Σ(Name + Version +
  sorted MAS hashes) for each component)`, components in manifest order (alphabetical by name).
- **Contents**:
  - `<Mod>_<ver>.mas` (`<ver>` without dots, e.g. `_10` for 1.0) contains `<Mod>_<ver>.rfm`,
    `<Mod>icon.dds` and `<Mod>smicon.dds`;
  - the `.rfm` is text: `Mod Name`, `Mod Version`, `TrackList { Layout = <EventName> }`,
    `VehicleList { Team = <Description> }`, scoring and multipliers. Layout names are the `EventName`
    of the `.gdb` files (track), team names the `Description` of the `.veh` files (cars);
  - `<Mod>_<ver>.mft`: a `[Mod]` section (Name, Version, Type=0, …, Signature, RFM) and one
    `[Component]` section per track or car, copied from the installed component manifest
    (`Installed/<Locations|Vehicles>/<name>/<ver>/<name>.mft`) without `RefCount` and with `Flags`
    without bit 0x2000;
  - the `.rfmod` is a MAS containing the `.mft` and the `.mas`. MAS2 encrypts it, but a plain MAS
    created with `ModMgr -m` works.
- ModMgr does not verify signatures at install time; they matter when clients join.
- `ModMgr -l<mas> <file.txt>` lists the files of a MAS, `ModMgr -x<mas> <files…> -o<dir>` extracts
  them; both work without a window.

Implementation: [`manager/src/modbuilder.js`](../manager/src/modbuilder.js).

## Steam Workshop content

- All official Studio 397 content, base and DLC, is published as Workshop items of the game app
  `365960`; each item contains one or more `.rfcmp` packages (sometimes two versions side by side, or
  `.psd` livery templates to ignore).
- `steamcmd +@sSteamCmdForcePlatformType windows +login anonymous +workshop_download_item 365960 <id> +quit`
  works without a Steam account; files end up in `~/.steam/SteamApps/workshop/content/365960/<id>/`.
- Item details (title, size, preview, `time_updated`) come from the public
  `ISteamRemoteStorage/GetPublishedFileDetails` API, without a key. The manager compares `time_updated`
  with the value recorded at import time to show available updates.

## Server updates

- `steamcmd +@sSteamCmdForcePlatformType windows +force_install_dir <dir> +login anonymous
  +app_info_update 1 +app_update 400300 [validate] +quit`. With a freshly installed steamcmd,
  `app_update` alone fails with "ERROR! Failed to install app '400300' (Missing configuration)";
  `app_info_update 1` first, and a retry, avoid it.
- Published build: `+app_info_print 400300`, `branches → public → buildid`. Installed build:
  `steamapps/appmanifest_400300.acf`.
- An update restores the original `steam_api64.dll`; the DLL is reinstalled at the next start. A new
  executable build needs a new entry in the DLL's build table before the server can run headless.

## Memory

- With the full track loaded the process uses ~800 MB, with or without a window. Measured with the
  DLL's allocation profiler (`RF2HOOK_PROFILE`, hooks `HeapAlloc`/`VirtualAlloc` in the executable's
  IAT and records live bytes per call stack): ~236 MB were the track's GMT meshes, one per scene
  instance — hence the mesh filter.
- The embedded JVM uses ~100–120 MB.
- At every event reload (end of weekend) the dedicated server does not free the previous scene: live
  memory grows by ~200 MB per weekend with the mesh filter (~400 MB without). Restarting the server
  between weekends avoids it.

## Game client notes

- The game's own WebUI must stay on port **5397**: parts of the in-game interface have
  `http://localhost:5397` hard-coded (with another port the server list spins forever and the event
  stays on "LOADING…" without a Drive button).
- Join: `GET /rest/multiplayer/join?host=<ip>&port=<HTTP port>`; the client asks for the details over
  TCP 64297, then verifies the mods. Two mods with the same name and different content have different
  signatures and the join fails after the password check.
- From the PC running the server (Docker NAT or router loopback) the server may not appear in the LAN or
  Internet list: add it to Steam's favourites (`127.0.0.1:64299`) or join `127.0.0.1:64297`.
- A2S_INFO on the Steam port answers with name, map, players and the game port; A2S_RULES does not.

## Reference lists

**Command line options** (strings in the executable): `+path= +profile= +oneclick +rfm= +maxplayers
+port +dedpass= +gamename +nowindow +multiple +nosound +highprio +procmask= +plrfile= +vmod= +password
+hash= +multiplayer +connect +ui=NONE|CONSOLE|WIN32 +trace=<level>`.

**Voting / admin commands** (`POST /rest/multiplayer/sendcommand/{command}`, body `{"args":[…]`;
effective only from a game client): `VOTE_MECH_VOTE_YES, VOTE_MECH_VOTE_NO, VOTE_MECH_NEXT_SESSION,
VOTE_MECH_STRAIGHT_TO_RACE, VOTE_MECH_NEXT_EVENT, VOTE_MECH_SPECIFIC_EVENT, VOTE_MECH_RESTART_RACE,
VOTE_MECH_RESTART_WARMUP1, VOTE_MECH_RESTART_WARMUP2, VOTE_MECH_RESTART_EVENT, VOTE_MECH_ADD_AI,
VOTE_MECH_ADD_5_AI, VOTE_MECH_REMOTE_SERVER, VOTE_MECH_KICK, VOTE_MECH_BAN, VOTE_MECH_ADMIN,
VOTE_MECH_ADMIN_PWD, VOTE_MECH_EDITGRID, VOTE_MECH_SETMASS, VOTE_MECH_FORWARDSECONDS,
VOTE_MECH_SCORECLIENT, VOTE_MECH_UNSCORECLIENT, VOTE_MECH_CHANGELAPS, VOTE_MECH_ADDPENALTY,
VOTE_MECH_SUBPENALTY, VOTE_MECH_PITBYDRIVER, VOTE_MECH_PITBYVEHICLE, VOTE_MECH_PITBYTEAM,
VOTE_MECH_DISQUALIFY, VOTE_MECH_UNDISQUALIFY, VOTE_MECH_THROWYELLOW, VOTE_MECH_CLEARYELLOW,
VOTE_MECH_RACELENGTH, VOTE_MECH_UNTHROTTLE, VOTE_MECH_EXIT`.

**Navigation actions** (`POST /navigation/action/{action}`): `NAV_EXIT, NAV_RACE_SINGLE,
NAV_RACE_MULTIPLAYER, NAV_SPECTATE_MULTIPLAYER, NAV_BACK_TO_EVENT, NAV_TO_REALTIME,
NAV_TO_EVENT_MONITOR, NAV_TO_FULL_EVENT_MONITOR, NAV_TO_REPLAY, NAV_TO_TUNING, NAV_TO_MAIN_MENU,
NAV_RESTART_RACE, NAV_RESTART_WEEKEND, NAV_NEXT_SESSION, NAV_FINISH_SESSION, NAV_NEXT_TRACK,
NAV_REQUEST_PASSENGER, NAV_TO_GARAGE, NAV_TO_EVENT_INPUT, NAV_FOCUS_EVENT, NAV_BACK_TO_MAIN_MENU,
NAV_FROM_COMPETITION, NAV_RESTART`.

**Original server window** (dialog 102, still useful to understand the dispatcher): list box 1033
"Vehicles" (item data = slot), list box 1034 chat (128 lines), edit 1024 + button 1007 "Send Chat",
1005 next session, 1009 restart race, 1008 add AI, 1006 boot, 1010 ban (human slots only), 1065 / 1011
grid + / −, 1188 restart weekend, 1185 next race, 1004 exit (posts `WM_CLOSE`, which opens a
confirmation dialog: use `NAV_EXIT` instead).
