# rF2 Server Manager

Web interface to run one or more **rFactor 2** dedicated servers, inspired by
[assetto-server-manager](https://github.com/JustaPenguin/assetto-server-manager).

It does not reimplement the game server: it starts the original `rFactor2 Dedicated.exe` (under Wine
on Linux), writes its configuration files and controls it through the REST WebUI built into the
executable and through the `rf2hook` DLL (see [docs/technical-notes.md](../docs/technical-notes.md)).

## Features

- Several servers, each with its own profile and ports (collisions are checked)
- Start / stop / restart, automatic restart after a crash, live log
- **Events** tab: 5-step wizard (track, cars, sessions, conditions and rules, access) with presets;
  "Save and start" builds the server mod, writes the options and starts the server
- **Content** tab:
  - Steam Workshop catalog of the official Studio 397 content: install and update with one click
    (steamcmd, anonymous login)
  - upload from your PC: `.rfcmp`, `.rfmod` or `.zip`/`.7z`/`.rar` archives containing them
  - install packages already in `Packages/` with ModMgr
  - remove tracks, cars and mods, with dependency checks
  - server mod builder (no MAS2 needed): pick installed tracks and cars, the manager builds the
    `.rfmod`, installs it and puts the layouts in the event rotation
- **Live** tab: session, weather, standings, server CPU and RAM, chat (sending, and reading what the
  drivers write), admin commands (next session, restart race / event, next event, kick and ban by name)
- **Settings** tab: basic options (names, passwords, players, ports) and a **server update** card
  (checks the published Steam build and updates the installation with steamcmd)
- **Advanced options**: every `Multiplayer.JSON` option with its original description
- **Results** from the XML files in `UserData/Log/Results`
- Container and machine CPU / RAM in the sidebar
- User interface in **English and Italian** (selector in the top bar, texts in `public/i18n/`)

## Requirements

- Node.js **22+** (no npm dependencies)
- An rFactor 2 Dedicated Server installation (Steam app `400300`, build 1134)
- Linux: `wine64` (or the command in `RF2_WINE`); `xvfb-run` for ModMgr, which is a windowed program

The Docker image in the repository root provides all of this.

## Running

```bash
cd manager
npm start            # http://127.0.0.1:8080 (outside Docker; the compose file maps it to 8090)
```

In Docker the manager starts with the container: `http://<host>:8090`, user `admin`, password from
`MANAGER_PASSWORD` (see `.env.example` in the repository root). On the first start it downloads the
dedicated server into the `rf2-server` volume (the image does not contain it) and creates "Server 1".

The server installation (`/home/usr/rf2`: installed content, profiles, results) lives in the Docker
volume `rf2-server` and survives rebuilds. The manager settings live in `./manager-data`.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Listen address. If it is not localhost, `MANAGER_PASSWORD` is required |
| `PORT` | `8080` | Web interface port |
| `MANAGER_USER` / `MANAGER_PASSWORD` | `admin` / — | Basic Auth |
| `DATA_DIR` | `manager/data` | Where `instances.json`, events and Workshop state are stored |
| `RF2_DEFAULT_DIR` | — | Installation folder for new servers; on the first start a server is created there |
| `RF2_AUTO_INSTALL` | — | `1` (Docker image): if the default folder has no server, download it from Steam on the first start |
| `RF2_WINE` | `wine64` | Wine command (Linux only) |
| `RF2_LAUNCH_PREFIX` | — | Prefix for the server command |
| `RF2_HOOK_DLL` | `rf2hook/steam_api64.dll` | rf2hook DLL installed in place of `steam_api64.dll` |
| `RF2_MODMGR_PREFIX` | `/root/.wine-modmgr` | Separate Wine prefix for ModMgr |
| `RF2_MODMGR_WRAPPER` | `xvfb-run -a -s "-screen 0 640x480x8"` | Temporary X display for ModMgr |
| `RF2_STEAMCMD` | `steamcmd` | steamcmd command (Workshop and server update) |
| `RF2_7Z` | `7z` | 7-Zip command (uploaded archives) |

## How the server is started

```
wine64 "Bin64/rFactor2 Dedicated.exe" +profile=<profile> +oneclick +multiple +maxplayers <n> +ui=NONE +trace=2 [extra arguments]
```

Always without a window and without an X display, with the installation folder as working directory.
Before starting, the manager:

- installs the rf2hook DLL in place of `Bin64/steam_api64.dll` (again after every Steam update) and
  refuses to start if the executable build is not supported by the DLL;
- creates the profile if it does not exist (a copy of another server's profile, or rF2's defaults on
  a new installation);
- writes its settings into the profile files and disables AI;
- passes to the DLL, through environment variables, the event rotation (`RF2_EVENTS`), the track mesh
  filter (`RF2HOOK_NOGFX`), the control channel port and token (`RF2HOOK_CTL_*`), the log name
  (`RF2HOOK_LOG`) and the WebUI jar folder (`RF2HOOK_JAR`).

The mod loaded by `+oneclick` is the one in the player file (`Game Description`). The server is
stopped with `NAV_EXIT` through the WebUI (clean shutdown), with a forced kill only as a fallback.

Profile files are edited **only in the text of the changed values**: rF2's JSON parser rejects
reformatted files.

## Security

The rF2 WebUI listens on **all interfaces** (`0.0.0.0:<webuiPort>`) without authentication and can
control the server. Do not publish it: in Docker it is not mapped; on a Linux host without containers,
block it with the firewall. The DLL control channel listens on 127.0.0.1 only and requires a random
token generated at every start.

## Admin commands

From the **Live** tab: next session, restart race and event, next event, kick, ban and server chat go
through the rf2hook DLL, which calls the same functions as the buttons of the original server window.
They are the only ones available: the other WebUI commands (`VOTE_MECH_*`: flags, penalties,
disqualifications, "straight to race"…) are accepted by the dedicated server but ignored, so the
manager rejects them with an error and the interface does not offer them. From the game, as admin:
`/admin <admin password>` in the chat.

## Connecting to the server: known issues

| Symptom | Cause and fix |
|---|---|
| From the PC running Docker the server is not in any list | Normal with Docker. Add it to the Steam favourites (View → Game Servers → Favourites → `127.0.0.1:64299`) or join by IP `127.0.0.1:64297` |
| Steam "Connect" only flashes a window | The game is already open: Steam starts a second copy that quits. Join from the game menu |
| In the game the server list spins forever, the event stays on "LOADING…" and there is no Drive button | The **game**'s "WebUI port" is not 5397 (`UserData\player\player.JSON`). The rF2 interface has 5397 hard-coded: set it back with the game closed |
| The join fails after the password check | The client has a mod with the same name but different content. Use unique mod names and compare `Signature=` in `Manifests/*.mft` |
| From another network the server is listed but the join says "Invalid server details" | TCP 64297 is not forwarded on the router (the list uses UDP 64299, the join asks for details over TCP 64297) |

Ports to forward to the machine running Docker: **54297 TCP+UDP, 64297 TCP, 64299 UDP** (a second
server: the same +10). Do not forward 5397 or 8090.

## Tests

```bash
npm test
```
