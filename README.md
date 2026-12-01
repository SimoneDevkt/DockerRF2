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

On a VPS, keeping the container on one CPU can cut the idle CPU use by about two thirds (every
request from the game to Wine's `wineserver` is much cheaper when both run on the same virtual CPU;
see [docs/technical-notes.md](docs/technical-notes.md#cpu-pacing-wine)). Add the optional file, and
choose the CPU with `RF2_CPUSET` in `.env` (default `0`):

```sh
docker compose -f docker-compose.yml -f docker-compose.ntsync.yml -f docker-compose.cpuset.yml up -d
```

Ports to forward on the router: **54297 TCP+UDP, 64297 TCP, 64299 UDP**. A second server in the same
container uses the same ports +10 (already published in `docker-compose.yml`).
Do not expose 5397 (rF2 WebUI, no authentication) or the manager without a strong password.

Data: the server installation (installed content, profiles, results) lives in the Docker volume
`rf2-server`; the manager settings in `./manager-data`; `./Packages` holds the content packages (both
folders can be moved with `MANAGER_DATA_DIR` and `PACKAGES_DIR` in `.env`).

## Documentation

- [manager/README.md](manager/README.md) — the web manager: features, configuration, known join issues
- [docs/technical-notes.md](docs/technical-notes.md) — how the dedicated server behaves, the rf2hook
  DLL, the mod format, several servers on one installation
- [docs/webui-endpoints.md](docs/webui-endpoints.md) — rFactor 2 WebUI REST endpoints
- [docs/roadmap.md](docs/roadmap.md) — status, known limitations, ideas

## License

[MIT](LICENSE).

## Disclaimer

This project is not affiliated with or endorsed by Studio 397 or Motorsport Games. Neither the
repository nor the Docker image include the game or the dedicated server: the server is downloaded from
Steam on the first start, and content from the Steam Workshop. The only rFactor 2-derived files are a small mod template generated with the
official MAS2 tool (`manager/templates/`) and a few mod manifests used as test fixtures. The rf2hook DLL
modifies the running dedicated server in memory only; no game file is patched on disk.
