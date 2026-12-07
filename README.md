# DockerRF2

rFactor 2 dedicated server on Docker, managed from the browser.

The server runs under Wine **without any window, desktop or VNC** (`+ui=NONE`): a small DLL loaded
into the dedicated server ([`headless/`](headless)) picks the event, skips the track graphics and
collisions (physics runs on the clients) and executes admin commands and chat. Everything is controlled
from a web manager ([`manager/`](manager)) available in English and Italian.

## Features

- Event wizard: track, cars, sessions, rules → **Save and start**. The server mod is built automatically
  (no MAS2, no ModMgr by hand).
- Content: official Steam Workshop items with one click (no Steam account needed), uploads from your PC
  (`.rfcmp`, `.rfmod`, `.zip`, `.7z`, `.rar`), removal with dependency checks.
- Live: session, standings, chat (including the drivers' messages), next session, restarts, kick, ban,
  server CPU and RAM.
- Results, every `Multiplayer.JSON` option, server updates through steamcmd.
- GetMod (automatic downloads) diagnostics and native rFactor 2 plugins (DLLs), see below.
- Several servers in one container.
- ~515 MB of RAM per server instead of ~800 MB, thanks to the track meshes not being loaded.

## Requirements

- Docker (Linux, or Docker Desktop on Windows/macOS with an x86-64 machine)
- about 6 GB of disk for the image and the server, plus the tracks and cars you install
- internet access on the first start: the dedicated server is downloaded from Steam (app 400300,
  anonymous login, about 1.3 GB)

## Quick start

1. Copy `.env.example` to `.env` and set `MANAGER_PASSWORD`.
2. From the project folder run
   ```
   docker compose up -d
   ```
   This pulls the image `ghcr.io/simonedevkt/dockerrf2` built by GitHub Actions; to build it yourself
   use `docker compose up -d --build`.
3. Open `http://localhost:8090` (user `admin`, password from `.env`). On the first start the manager
   downloads the dedicated server from Steam (progress on the start page) and then creates "Server 1".
4. **Content** tab: add tracks and cars from the Steam Workshop or upload them from your PC.
5. **Events** tab → **New event**: choose track, cars, sessions and rules, then **Save and start**.
   The first time the manager also prepares the server profile (about a minute).

On Linux, if `/dev/ntsync` is available on the Docker host, use the optional
Compose file to expose it to Wine for kernel-backed synchronization:

```sh
test -c /dev/ntsync
docker compose -f docker-compose.yml -f docker-compose.ntsync.yml up -d
docker compose exec -T rfactor2 test -c /dev/ntsync
```

On a kernel that provides the driver as a module, `sudo modprobe ntsync`
creates the device if the module is installed.
Use the same file pair for subsequent `up` commands to retain the device mapping.

In the recorded idle VPS test, pinning the container to one CPU cut CPU use by about two thirds
by reducing cross-vCPU Wine IPC. With drivers on track, affinity also limits the capacity
available to the dedicated, Wine and the manager. Add the optional file and set `RF2_CPUSET` in
`.env` (default `0`). [CPU pacing measurements](docs/technical-notes.md#cpu-pacing-wine)

```sh
docker compose -f docker-compose.yml -f docker-compose.ntsync.yml -f docker-compose.cpuset.yml up -d
```

For multiplayer jitter tests, compare the effective network wait, CPU affinity and the busiest
server thread while drivers are on track. The setup and rollback for a controlled comparison are
in the [performance benchmark guide](docs/performance-benchmark.md).

Ports to forward on the router: **54297 TCP+UDP, 64297 TCP, 64299 UDP**. A second server in the same
container uses the same ports +10 (already published in `docker-compose.yml`).
Do not expose 5397 (rF2 WebUI, no authentication) or the manager without a strong password.

Data: the server installation (installed content, profiles, results) lives in the Docker volume
`rf2-server`; the manager settings in `./manager-data`; `./Packages` holds the content packages (both
folders can be moved with `MANAGER_DATA_DIR` and `PACKAGES_DIR` in `.env`).

## GetMod and custom plugins

GetMod lists the selected race event, its component manifests and
the local packages. Its TCP probe checks the dedicated server port from inside the manager.
External reachability and actual downloads still require a client test.
The tab also warns about rFactor 2's own limits: an update component needs its base already
installed on the driver's PC, packages above 1000 MB are never sent, and an older package with the
same name in the driver's `Packages` folder is installed instead of the download.
The toggle edits the dedicated profile's `Multiplayer Server Options / Enable Autodownloads` setting.
When ModMgr installs a new signed manifest and its assets, the manager records the association
with the package used. Replacing the package or installing it outside the manager leaves the
match unverified. A recorded Workshop source describes where the package was obtained.

The Plugin tab is read-only by default. To enable changes for a private, authenticated manager,
set `RF2_PLUGIN_MANAGEMENT=1` in `.env` and recreate the container (`docker compose up -d`). Only install DLLs you
trust. They run with the dedicated server's permissions. Stop the affected instances before making
changes and restart explicitly afterwards. DLLs are shared by instances using the same installation.
Settings belong to each profile. New DLLs start disabled in the existing profiles managed by the UI.

Each plugin has two editors. The JSON settings are its entry in the profile's
`CustomPluginVariables.JSON`. rF2 keeps only the numeric variables the plugin declares there: it
drops other keys when it exits and does not start with a text value. The configuration file is
`<plugin>.ini` next to the DLL, shared by every profile, for text settings such as database
addresses, API keys or track coordinates. For a plugin shipped with the image, the editor starts
from its template.

Some plugins connect to a server whose address is fixed in the DLL, typically a MySQL/MariaDB
database on `localhost`. Inside the container `localhost` is the container itself:
`RF2_TCP_FORWARDS` makes the manager listen there and relay the connections elsewhere.

| Database | `.env` |
|---|---|
| On the Docker host | `RF2_TCP_FORWARDS=3306=host.docker.internal:3306`; the database must listen on the Docker bridge, not only on 127.0.0.1 |
| Remote | `RF2_TCP_FORWARDS=3306=db.example.com:3306` |

The database sees the connections coming from the container or the host, not from `localhost`, so
the plugin's user needs a grant for that address (e.g. `'user'@'%'`). The forward does not add
encryption: across the Internet use a VPN or an SSH tunnel. The image includes `libmariadb.dll`
(MariaDB Connector/C x64, with its authentication plugins), which these plugins usually import.

The image also ships [rf2LiveWeather](plugins/rf2LiveWeather/README.md)
(`/opt/rf2-manager/plugins/rf2LiveWeather/`), a plugin that applies the real weather of the track's
location, from Open-Meteo or Tomorrow.io (API key). When it is installed, the manager writes the
coordinates of the event's tracks for it before each start. A wrong coordinate can be corrected in
the `[Tracks]` section of `rf2LiveWeather.ini`, from the Plugin tab.

## Documentation

- [manager/README.md](manager/README.md) — the web manager: features, configuration, known join issues
- [docs/technical-notes.md](docs/technical-notes.md) — how the dedicated server behaves, the rf2hook
  DLL, the mod format, several servers on one installation
- [docs/webui-endpoints.md](docs/webui-endpoints.md) — rFactor 2 WebUI REST endpoints
- [docs/roadmap.md](docs/roadmap.md) — status, known limitations, ideas

## License

[MIT](LICENSE). The Docker image also contains MariaDB Connector/C (`libmariadb.dll` and its
client authentication plugins), distributed under the LGPL-2.1 and taken unmodified from the
official MariaDB Windows x64 package.

## Disclaimer

This project is not affiliated with or endorsed by Studio 397 or Motorsport Games. Neither the
repository nor the Docker image include the game or the dedicated server: the server is downloaded from
Steam on the first start, and content from the Steam Workshop. The only rFactor 2-derived files are a small mod template generated with the
official MAS2 tool (`manager/templates/`) and a few mod manifests used as test fixtures. The rf2hook DLL
modifies the running dedicated server in memory only; no game file is patched on disk.
