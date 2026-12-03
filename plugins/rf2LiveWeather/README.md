# rf2LiveWeather

rFactor 2 internals plugin that applies the real, current weather of the track's location: air
temperature, cloud cover, rain and wind speed from [Open-Meteo](https://open-meteo.com/) (free, no
key) or [Tomorrow.io](https://www.tomorrow.io/) (formerly ClimaCell, with your API key), refreshed
during the session and changed gradually. It runs inside the dedicated server (Windows or Linux with
Wine), without a window, an external program or manual steps.

Status: version 1.1.0. Version 1.0.0 was verified on the rF2 dedicated server (build 1134) under Wine
in DockerRF2: temperature and rain are applied; see [Tests](#tests) and
[Known limitations](#known-limitations).

## How it works

1. **Track**: rF2 reports the track name to the plugin (`ScoringInfoV01::mTrackName`, the `.gdb`
   file's `TrackName`) about five times per second; a change of track is detected at once.
2. **Coordinates**, in this order:
   1. the `[Tracks]` section of the INI file, one line per track
      (`Track name = latitude, longitude[, altitude]`), to correct a track whose `.gdb` is wrong;
   2. `Latitude`/`Longitude` in the INI file (one server, one track: use a per-profile INI);
   3. `GeoDataFile` (default `rF2GeoData.xml`, the format of the older rf2WeatherPlugin);
   4. `rf2LiveWeather-geo.xml`, written by the DockerRF2 server manager before each start from the
      `.gdb` files inside the tracks' `.mas` archives (`Latitude`, `Longitude` and `Altitude` are
      standard `.gdb` fields);
   5. loose `.gdb` files under `Installed\Locations` (`ReadGDB=1`).

   Names are compared ignoring case, spaces and punctuation; each `.gdb` contributes its
   `TrackName`, `EventName`, `VenueName`, section name and file name. Two entries with the same name
   and different coordinates are ignored. Without coordinates the weather is left unchanged; the
   server's own location is never used.
3. **Weather**: a worker thread asks the provider (HTTPS through WinHTTP, certificates validated)
   for the current values every `UpdateIntervalSeconds`. Errors keep the last valid weather and
   retry with a doubling delay. rF2's callbacks never wait for the network.
   - `Provider=OpenMeteo` (default): Open-Meteo's `current` block, model data at 15-minute steps.
   - `Provider=Tomorrow` with `ApiKey`: Tomorrow.io's realtime endpoint (`/v4/weather/realtime`).
     The free plan allows 25 requests per hour, so the interval is at least 180 s; servers sharing
     a key share the limit. Without a key the plugin falls back to Open-Meteo. The key is never
     written to the log.
4. **Applying it**: through `AccessWeather()` (`WeatherControlInfoV01`). Each change gives rF2 a
   target `TransitionSeconds` in the future, and rF2 interpolates. Rain and clouds change by at most
   `MaxRainStepPercent`/`MaxCloudStepPercent` per transition, and the rain never rises above the
   clouds, so dry to heavy rain takes a few transitions with the clouds rolling in first. The track
   surface is left to rF2 (RealRoad); grip is not touched.

| Open-Meteo `current` | rF2 | Conversion |
|---|---|---|
| `temperature_2m` (°C) | `mAmbientTempK` | + 273.15 |
| `cloud_cover` (%) | `mCloudiness` 0-1 | / 100, at least the rain level |
| `wind_speed_10m` (m/s) | `mWindMaxSpeed` (m/s) | none |
| `rain` + `showers` (mm in the 15-minute step) | `mRaining` 0-1 (all nodes) | mm/h = mm × 3600 / step; level = (mm/h × `RainMultiplier` / `FullRainMmPerHour`) ^ `RainExponent`, at most `MaxRainPercent` |

With Tomorrow.io: `temperature`, `cloudCover`, `windSpeed` (metric units) and `rainIntensity` +
`freezingRainIntensity` (mm/h, or `precipitationIntensity` when those are missing), with the same
conversions.

Not applied, because the SDK has no field for them: wind direction, humidity, pressure, snow
(logged only). Both providers give gridded, model-based values, not a reading of a station at the
track.

## Files

| File | Where | |
|---|---|---|
| `rf2LiveWeather.dll` | `Bin64\Plugins` | the plugin |
| `rf2LiveWeather.ini` | `Bin64\Plugins` | settings for every server of the installation (optional) |
| `rf2LiveWeather.ini` | `UserData\<profile>` | overrides for one server, key by key (optional) |
| `rF2GeoData.xml` | `Bin64\Plugins` | your track coordinates (optional) |
| `rf2LiveWeather-geo.xml` | `Bin64\Plugins` | written by the server manager, do not edit |
| `rf2LiveWeather-<profile>.log` | `UserData\Log` | log, rotated at `MaxFileSizeMB` |

Several servers on one installation use different profiles, hence separate logs, overrides and
weather state (each server is its own process).

## Installation

With the DockerRF2 server manager:

1. Set `RF2_PLUGIN_MANAGEMENT=1` (see the main README) and stop the servers of the installation.
2. Plugin tab: install `rf2LiveWeather.dll` (the image contains it in
   `/opt/rf2-manager/plugins/rf2LiveWeather/`). New DLLs start disabled: enable it for the profile.
3. Start the server. The manager writes the coordinates of the event's tracks and logs them
   (`rf2LiveWeather: coordinates of ...`).
4. Check `UserData/Log/rf2LiveWeather-<profile>.log`. With the default `DryRun=1` the plugin
   logs what it would change and leaves the weather alone.
5. To apply the weather, set `DryRun` to `0` in the plugin's settings (Plugin tab, "JSON
   settings", stored in `CustomPluginVariables.JSON`) and restart the server.

By hand (any rF2 dedicated server): copy the DLL (and optionally the INI and XML) into
`Bin64\Plugins`, start the server once, then set `" Enabled":1` and `"DryRun":0` for
`rf2LiveWeather.dll` in `UserData\<profile>\CustomPluginVariables.JSON`. Without the manager,
coordinates come from the INI, the XML or loose `.gdb` files.

Edit `CustomPluginVariables.JSON` by hand, keeping rF2's format: `"key":value` without a space after
the colon, CRLF line endings. The dedicated server crashed at startup (right after loading the
plugins) on the same content rewritten by a generic JSON serializer (`"key": value`, LF).

Disable other weather plugins: two plugins writing the weather fight each other. The server's own
weather settings are the starting point; the plugin moves away from them gradually.

## Settings

`rf2LiveWeather.ini` documents every key. `DryRun` is also a custom plugin variable: the INI value
is the default rF2 writes into `CustomPluginVariables.JSON` on the first run; after that, the JSON
value wins.

## Log

```text
2026-12-02 21:44:46 UTC [INFO] Track detected: LVF1 - Indianapolis Grand Prix 2007 (session 1, game mode 1, server "LVF1")
2026-12-02 21:44:46 UTC [INFO] Coordinates of LVF1 - Indianapolis Grand Prix 2007: latitude 39.7951, longitude -86.2339, altitude 218 m, source server manager cache (...)
2026-12-02 21:44:46 UTC [INFO] Requesting Open-Meteo weather for 39.7951, -86.2339
2026-12-02 21:44:46 UTC [INFO] Weather at 2026-12-02T21:30 GMT (15 min step): 11.8 C, humidity 76 %, cloud cover 100 %, rain 0.00 mm + showers 0.00 mm, snow 0.00 cm, wind 2.5 m/s from 180 deg
2026-12-02 21:44:46 UTC [INFO] rF2 target: rain 0 % (0.00 mm/h), clouds 100 %, 284.95 K, wind 2.5 m/s
2026-12-02 21:44:46 UTC [INFO] Weather applied (reached at ET 630, more steps follow): rain 0% -> 0%, clouds 0% -> 35%, 274.15 -> 284.95 K, wind 1.1 -> 2.5 m/s
```

Troubleshooting:

- `No coordinates for track "..."`, or coordinates that are wrong in the track's `.gdb`: add the name
  shown in the log to `[Tracks]` (`Track name = latitude, longitude`). The log line
  `Coordinates of ...` names the source used.
- `Tomorrow.io error (HTTP 401): Invalid Auth`: wrong `ApiKey`. `HTTP 429: Too Many Calls`: the
  plan's limit was reached (raise `UpdateIntervalSeconds`); the last weather is kept meanwhile.
- `Open-Meteo request failed: DNS name not resolved` / `TLS certificate or handshake failure`: the
  server has no Internet access, or Wine cannot find the CA certificates (`ca-certificates` package).
- No log at all: the DLL was not loaded (`Could not load plugin ...` in `UserData/Log/trace*.txt`)
  or it is disabled in `CustomPluginVariables.JSON`.
- Weather does not change with `DryRun=0`: the log shows `Weather applied` when rF2 accepted a
  change; a session with a fixed weather script may override it.

## Building

The plugin is C, built with mingw-w64. rF2 calls plugins through a C++ object built with MSVC. GCC lays
out C++ vtables differently (a virtual destructor takes two slots), so `src/rf2abi.h` declares the
object and its 50-slot vtable by hand with the MSVC layout. The slot order and the object layout
were checked against a plugin built with MSVC. No SDK header is needed. One detail matters:
`CreatePluginObject()` returns a `PluginObject *`, which is the object's address plus 8, because the
`PluginObject` base follows the vtable pointer. Returning the start of the object crashes rF2.

```sh
sh build.sh [out]      # unit tests (host cc), then rf2LiveWeather.dll and harness.exe
```

In this repository the Docker build runs it (stage `rf2hook`). The DLL imports only KERNEL32,
WINHTTP and the C runtime. Compiling with `-DLW_TRACE_CALLS` gives a diagnostic DLL that appends every
call from rF2 (exports and vtable slots, stubs included) to `rf2LiveWeather-calls.log` next to the DLL.

## Tests

- `tests/test_core.c`: unit tests of the platform-independent code: numbers, INI and `[Tracks]`,
  XML, `.gdb`, the Open-Meteo and Tomorrow.io parsers (real and documented responses, errors,
  incomplete JSON), conversions, gradual steps and fields rF2 does not report back. They run in every
  build.
- Tomorrow.io was reached with the harness on Windows; with an invalid key the plugin logs the API's
  `Invalid Auth` answer and keeps the weather. A request with a valid key has not been made yet.
- `tests/harness.c`: a program that plays rF2: it loads the DLL, checks the exports and the object
  layout, calls the vtable slots like rF2 and simulates rF2's weather interpolation. Scenarios:
  `session` (two tracks, track change, end of session), `abort` (Shutdown during an HTTPS request),
  `exports`. Run on Windows and under Wine (WinHTTP and TLS included).
- Dedicated server (build 1134, Wine, DockerRF2, no driver on track):
  - the plugin is loaded;
  - coordinates come from the manager's `.gdb` extraction;
  - Open-Meteo is reached over HTTPS;
  - with live weather, the WebUI's `sessionInfo` follows the plugin: `ambientTemp` takes the real air
    temperature, and `raining` 0 → 0.30 → 0.50 for a 52 % target, in steps of 25 %;
  - DryRun and the `DryRun` variable in `CustomPluginVariables.JSON` work.

Call sequence seen on the dedicated server (diagnostic build):
1. `GetCustomVariable`/`AccessCustomVariable`, then `Startup`;
2. `SetEnvironment`, `Load`, `StartSession`;
3. `UpdateScoring` and `AccessWeather` about once per second;
4. `HasHardwareInputs` many times per second, which stays a stub returning false.

## Known limitations

- On the dedicated server, rF2 reports the cloudiness back as unchanged (`darkCloud` 0 in the WebUI)
  after a change. The plugin then takes the clouds as applied instead of sending them again (logged
  once). Whether clients see the clouds is not verified yet.
- With 50 % rain applied for four minutes and no car on track, the WebUI's path wetness stayed 0.
  RealRoad wetness with drivers on track is not verified yet.

## License

MIT, like the rest of the repository. Weather data: Open-Meteo (CC BY 4.0), free for non-commercial
use; check their terms for commercial servers. Tomorrow.io data is subject to the terms of your
Tomorrow.io plan.
