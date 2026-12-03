/* rf2LiveWeather: rFactor 2 internals plugin that applies the real weather of the track's location.
 *
 * Threads: rF2 calls the plugin from its simulation thread (UpdateScoring about 5 times per second,
 * AccessWeather, session events). Everything slow (files, HTTPS) runs in one worker thread; the two
 * share a small state under a critical section. The rF2 callbacks never wait for the network.
 */
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0601
#include <windows.h>
#include <winhttp.h>

#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "lw_core.h"
#include "rf2abi.h"

#define LW_NAME "rf2LiveWeather"
#define GEO_CACHE_FILE "rf2LiveWeather-geo.xml"   /* written by the server manager */
#define MAX_FILE (8 * 1024 * 1024)
#define MAX_RESPONSE (256 * 1024)

enum { L_ERR, L_WARN, L_INFO, L_DEBUG };

/* Diagnostic build (-DLW_TRACE_CALLS): every call from rF2, stubs included, is appended to
 * rf2LiveWeather-calls.log next to the DLL, before any other work. */
#ifdef LW_TRACE_CALLS
static void trace_call(const char *what, long n) {
  char path[MAX_PATH + 32];
  HMODULE self = NULL;
  GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                     (LPCSTR)(void *)trace_call, &self);
  DWORD len = GetModuleFileNameA(self, path, MAX_PATH);
  char *slash = len ? strrchr(path, '\\') : NULL;
  if (!slash) return;
  strcpy(slash + 1, "rf2LiveWeather-calls.log");
  HANDLE f = CreateFileA(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_ALWAYS, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) return;
  char line[160];
  int n2 = snprintf(line, sizeof line, "%lu thread %lu %s %ld\r\n", GetTickCount(), GetCurrentThreadId(), what, n);
  DWORD w;
  WriteFile(f, line, (DWORD)n2, &w, NULL);
  CloseHandle(f);
}
#define TRACE(what, n) trace_call(what, n)
#else
#define TRACE(what, n) ((void)0)
#endif

typedef struct lw_plugin {
  rf2_plugin_header h;                 /* must stay first: what rF2 sees */

  CRITICAL_SECTION lock;               /* guards the fields marked [L] */
  CRITICAL_SECTION log_lock;
  HANDLE wake;                         /* auto-reset event: wakes the worker */
  HANDLE thread;
  volatile LONG stop;

  int config_loaded, started, shut_down;
  lw_config cfg;
  int dry_run_var;                     /* DryRun from CustomPluginVariables.JSON, -1 when not set */
  char plugin_dir[MAX_PATH], root[MAX_PATH], profile[64], profile_dir[MAX_PATH], log_path[MAX_PATH];
  char warnings[8][200];
  int n_warnings;

  /* [L] session */
  int active, sessions_seen, game_mode, logged_client;
  long session;
  char track[64];
  unsigned long gen;                   /* increases when the track changes */
  double et;                           /* session time from the last scoring update */

  /* [L] weather */
  int has_obs;
  unsigned long obs_gen;
  lw_obs obs;
  int force_apply;                     /* apply at the next AccessWeather, without waiting */
  double next_apply_et;
  int logged_access;
  int have_sent;                       /* last change sent to rF2 in this session */
  lw_wx sent, reported_at_send;
  unsigned stuck_logged;

  HINTERNET http_req;                  /* [L] request in progress, closed by Shutdown to cancel it */
} lw_plugin;

/* ---------- logging ---------- */

static void rotate_log(lw_plugin *p) {
  WIN32_FILE_ATTRIBUTE_DATA a;
  if (!GetFileAttributesExA(p->log_path, GetFileExInfoStandard, &a)) return;
  unsigned long long size = ((unsigned long long)a.nFileSizeHigh << 32) | a.nFileSizeLow;
  if (size < (unsigned long long)p->cfg.log_max_mb * 1024 * 1024) return;
  char from[MAX_PATH + 4], to[MAX_PATH + 4];
  if (p->cfg.log_backups <= 0) { DeleteFileA(p->log_path); return; }
  snprintf(to, sizeof to, "%s.%d", p->log_path, p->cfg.log_backups);
  DeleteFileA(to);
  for (int i = p->cfg.log_backups - 1; i >= 1; i--) {
    snprintf(from, sizeof from, "%s.%d", p->log_path, i);
    snprintf(to, sizeof to, "%s.%d", p->log_path, i + 1);
    MoveFileExA(from, to, MOVEFILE_REPLACE_EXISTING);
  }
  snprintf(to, sizeof to, "%s.1", p->log_path);
  MoveFileExA(p->log_path, to, MOVEFILE_REPLACE_EXISTING);
}

static void lw_log(lw_plugin *p, int level, const char *fmt, ...) {
  static const char *const TAG[] = { "ERROR", "WARN", "INFO", "DEBUG" };
  if (!p->cfg.log_enabled || level > p->cfg.log_level || !p->log_path[0]) return;
  char msg[1024];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(msg, sizeof msg, fmt, ap);
  va_end(ap);
  SYSTEMTIME t;
  GetSystemTime(&t);
  EnterCriticalSection(&p->log_lock);
  rotate_log(p);
  FILE *f = fopen(p->log_path, "ab");
  if (f) {
    fprintf(f, "%04u-%02u-%02u %02u:%02u:%02u UTC [%s] %s\r\n", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute,
            t.wSecond, TAG[level], msg);
    fclose(f);
  }
  LeaveCriticalSection(&p->log_lock);
}

/* ---------- files and paths ---------- */

static char *read_file(const char *path, size_t *len) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  char *buf = NULL;
  if (fseek(f, 0, SEEK_END) == 0) {
    long n = ftell(f);
    if (n >= 0 && n <= MAX_FILE && fseek(f, 0, SEEK_SET) == 0 && (buf = malloc((size_t)n + 1))) {
      size_t got = fread(buf, 1, (size_t)n, f);
      buf[got] = 0;
      if (len) *len = got;
    }
  }
  fclose(f);
  return buf;
}

static int is_absolute(const char *p) {
  return (p[0] && p[1] == ':') || p[0] == '\\' || p[0] == '/';
}

static void join(char *out, size_t size, const char *dir, const char *name) {
  if (is_absolute(name)) snprintf(out, size, "%s", name);
  else snprintf(out, size, "%s\\%s", dir, name);
}

static void parent(char *path) {
  char *s = strrchr(path, '\\');
  char *t = strrchr(path, '/');
  if (t > s) s = t;
  if (s) *s = 0;
}

/* +profile=<name> on rF2's command line ("player" when absent) */
static void profile_from_cmdline(char *out, size_t size) {
  const char *cmd = GetCommandLineA();
  snprintf(out, size, "player");
  for (const char *s = cmd; s && *s; s++) {
    if (_strnicmp(s, "+profile=", 9)) continue;
    s += 9;
    char quote = *s == '"' ? *s++ : 0;
    size_t n = 0;
    while (s[n] && (quote ? s[n] != quote : s[n] != ' ' && s[n] != '\t') && n + 1 < size) n++;
    if (n) { memcpy(out, s, n); out[n] = 0; }
    return;
  }
}

static void collect_warning(void *ctx, const char *msg) {
  lw_plugin *p = ctx;
  if (p->n_warnings < 8) snprintf(p->warnings[p->n_warnings++], sizeof p->warnings[0], "%s", msg);
}

static int apply_ini_file(lw_plugin *p, const char *path) {
  char *text = read_file(path, NULL);
  if (!text) return 0;
  lw_config_apply_ini(&p->cfg, text, collect_warning, p);
  free(text);
  return 1;
}

/* Paths and configuration, once. Called by the first callback that needs them. */
static void ensure_config(lw_plugin *p) {
  if (p->config_loaded) return;
  p->config_loaded = 1;
  lw_config_defaults(&p->cfg);

  HMODULE self = NULL;
  GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                     (LPCSTR)(void *)ensure_config, &self);
  DWORD n = GetModuleFileNameA(self, p->plugin_dir, sizeof p->plugin_dir);
  if (!n || n >= sizeof p->plugin_dir) snprintf(p->plugin_dir, sizeof p->plugin_dir, ".");
  else parent(p->plugin_dir);                       /* ...\Bin64\Plugins */
  snprintf(p->root, sizeof p->root, "%s", p->plugin_dir);
  parent(p->root);
  parent(p->root);                                  /* installation folder */
  profile_from_cmdline(p->profile, sizeof p->profile);
  snprintf(p->profile_dir, sizeof p->profile_dir, "%s\\UserData\\%s", p->root, p->profile);

  char path[MAX_PATH];
  join(path, sizeof path, p->plugin_dir, LW_NAME ".ini");
  int shared = apply_ini_file(p, path);
  join(path, sizeof path, p->profile_dir, LW_NAME ".ini");
  int own = apply_ini_file(p, path);
  if (p->dry_run_var >= 0) p->cfg.dry_run = p->dry_run_var;
  lw_config_finish(&p->cfg, collect_warning, p);

  char logdir[MAX_PATH], name[128];
  snprintf(logdir, sizeof logdir, "%s\\UserData\\Log", p->root);
  if (p->cfg.log_file[0]) join(p->log_path, sizeof p->log_path, logdir, p->cfg.log_file);
  else {
    snprintf(name, sizeof name, LW_NAME "-%s.log", p->profile);
    join(p->log_path, sizeof p->log_path, logdir, name);
  }
  CreateDirectoryA(logdir, NULL);

  lw_log(p, L_INFO, "%s %s initialized (profile \"%s\")", LW_NAME, LW_VERSION, p->profile);
  lw_log(p, L_INFO, "Configuration: %s\\%s.ini %s, %s\\%s.ini %s", p->plugin_dir, LW_NAME, shared ? "read" : "not found",
         p->profile_dir, LW_NAME, own ? "read" : "not found");
  for (int i = 0; i < p->n_warnings; i++) lw_log(p, L_WARN, "%s", p->warnings[i]);
  lw_log(p, L_INFO, "Mode: %s%s, weather from %s every %d s, transition %d s, %d track coordinates in [Tracks]",
         p->cfg.dry_run ? "dry run (weather not changed)" : "live",
         p->dry_run_var >= 0 ? " (DryRun from CustomPluginVariables.JSON)" : "", lw_provider_name(p->cfg.provider),
         p->cfg.update_s, p->cfg.transition_s, p->cfg.n_tracks);
}

/* ---------- coordinates ---------- */

typedef struct {
  const char *name;
  lw_geo geo;
  int found, ambiguous;
  char where[MAX_PATH];
} gdb_scan;

/* Loose .gdb files under dir (tracks installed inside .mas archives are not visible here). */
static void scan_gdb(lw_plugin *p, const char *dir, int depth, gdb_scan *s) {
  char pattern[MAX_PATH + 4], path[MAX_PATH];
  WIN32_FIND_DATAA fd;
  snprintf(pattern, sizeof pattern, "%s\\*", dir);
  HANDLE h = FindFirstFileA(pattern, &fd);
  if (h == INVALID_HANDLE_VALUE) return;
  do {
    if (p->stop) break;
    if (!strcmp(fd.cFileName, ".") || !strcmp(fd.cFileName, "..")) continue;
    snprintf(path, sizeof path, "%s\\%s", dir, fd.cFileName);
    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
      if (depth < 4) scan_gdb(p, path, depth + 1, s);
      continue;
    }
    size_t l = strlen(fd.cFileName);
    if (l < 5 || _stricmp(fd.cFileName + l - 4, ".gdb") || fd.nFileSizeHigh || fd.nFileSizeLow > 1024 * 1024) continue;
    char *text = read_file(path, NULL);
    if (!text) continue;
    char stem[MAX_PATH];
    snprintf(stem, sizeof stem, "%.*s", (int)(l - 4), fd.cFileName);
    lw_geo g;
    if (lw_gdb_lookup(text, stem, s->name, &g)) {
      if (!s->found) { s->geo = g; snprintf(s->where, sizeof s->where, "%s", path); }
      else if (fabs(g.lat - s->geo.lat) > 1e-6 || fabs(g.lon - s->geo.lon) > 1e-6) s->ambiguous = 1;
      s->found++;
    }
    free(text);
  } while (FindNextFileA(h, &fd));
  FindClose(h);
}

/* Finds the coordinates of `track`. Returns 1 and the source, 0 when unknown. */
static int resolve_geo(lw_plugin *p, const char *track, lw_geo *g, char *src, size_t src_size) {
  const char *name = p->cfg.track_alias[0] ? p->cfg.track_alias : track;
  char path[MAX_PATH];
  if (lw_config_track(&p->cfg, name, g)) {
    snprintf(src, src_size, "INI [Tracks]");
    return 1;
  }
  if (p->cfg.has_manual) {
    g->lat = p->cfg.manual_lat;
    g->lon = p->cfg.manual_lon;
    g->has_alt = 0;
    snprintf(src, src_size, "INI (Latitude/Longitude)");
    return 1;
  }
  const char *files[2] = { p->cfg.geo_file, GEO_CACHE_FILE };
  const char *labels[2] = { "XML", "server manager cache" };
  for (int i = 0; i < 2; i++) {
    if (!files[i][0]) continue;
    join(path, sizeof path, p->plugin_dir, files[i]);
    char *xml = read_file(path, NULL);
    if (!xml) { lw_log(p, L_DEBUG, "%s not found", path); continue; }
    int r = lw_xml_lookup(xml, name, g);
    free(xml);
    if (r == 1) { snprintf(src, src_size, "%s (%s)", labels[i], path); return 1; }
    if (r < 0) lw_log(p, L_WARN, "%s: \"%s\" has several entries with different coordinates, ignored", path, name);
  }
  if (p->cfg.read_gdb) {
    gdb_scan s = { .name = name };
    snprintf(path, sizeof path, "%s\\Installed\\Locations", p->root);
    scan_gdb(p, path, 0, &s);
    if (s.ambiguous) lw_log(p, L_WARN, "GDB: \"%s\" matches .gdb files with different coordinates, ignored", name);
    else if (s.found) { *g = s.geo; snprintf(src, src_size, "GDB (%s)", s.where); return 1; }
  }
  return 0;
}

/* ---------- HTTPS ---------- */

static const char *winhttp_error(DWORD e) {
  switch (e) {
  case ERROR_WINHTTP_TIMEOUT: return "timeout";
  case ERROR_WINHTTP_NAME_NOT_RESOLVED: return "DNS name not resolved";
  case ERROR_WINHTTP_CANNOT_CONNECT: return "cannot connect";
  case ERROR_WINHTTP_CONNECTION_ERROR: return "connection reset";
  case ERROR_WINHTTP_SECURE_FAILURE: return "TLS certificate or handshake failure";
  case ERROR_WINHTTP_OPERATION_CANCELLED: return "cancelled";
  case ERROR_INVALID_HANDLE: return "cancelled";
  default: return "network error";
  }
}

/* GET https://<host><path>. Returns the HTTP status (0 on network errors). */
static int http_get(lw_plugin *p, const wchar_t *host, const char *path, char *body, size_t size, char *err,
                    size_t err_size) {
  wchar_t wpath[1024];
  int status = 0;
  body[0] = 0;
  if (!MultiByteToWideChar(CP_UTF8, 0, path, -1, wpath, sizeof wpath / sizeof wpath[0])) {
    snprintf(err, err_size, "URL too long");
    return 0;
  }
  int ms = p->cfg.timeout_s * 1000;
  HINTERNET s = WinHttpOpen(L"" LW_NAME "/" LW_VERSION, WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME,
                            WINHTTP_NO_PROXY_BYPASS, 0);
  HINTERNET c = s ? WinHttpConnect(s, host, INTERNET_DEFAULT_HTTPS_PORT, 0) : NULL;
  HINTERNET r = c ? WinHttpOpenRequest(c, L"GET", wpath, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                       WINHTTP_FLAG_SECURE) : NULL;
  if (!r) {
    DWORD e = GetLastError();
    snprintf(err, err_size, "WinHTTP setup failed (%lu)", e);
    goto done;
  }
  WinHttpSetTimeouts(s, ms, ms, ms, ms);
  EnterCriticalSection(&p->lock);
  int stopping = p->stop;
  if (!stopping) p->http_req = r;
  LeaveCriticalSection(&p->lock);
  if (stopping) { snprintf(err, err_size, "stopping"); goto done; }

  ULONGLONG deadline = GetTickCount64() + (ULONGLONG)ms * 2;
  if (!WinHttpSendRequest(r, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) ||
      !WinHttpReceiveResponse(r, NULL)) {
    DWORD e = GetLastError();
    snprintf(err, err_size, "%s (%lu)", winhttp_error(e), e);
    goto done;
  }
  DWORD code = 0, len = sizeof code;
  if (!WinHttpQueryHeaders(r, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX,
                           &code, &len, WINHTTP_NO_HEADER_INDEX)) {
    snprintf(err, err_size, "no HTTP status");
    goto done;
  }
  size_t total = 0;
  for (;;) {
    DWORD got = 0;
    if (total + 1 >= size) { snprintf(err, err_size, "response larger than %u bytes", (unsigned)size); goto done; }
    if (!WinHttpReadData(r, body + total, (DWORD)(size - 1 - total), &got)) {
      DWORD e = GetLastError();
      snprintf(err, err_size, "read failed: %s (%lu)", winhttp_error(e), e);
      goto done;
    }
    if (!got) break;
    total += got;
    if (GetTickCount64() > deadline) { snprintf(err, err_size, "response too slow"); goto done; }
  }
  body[total] = 0;
  status = (int)code;
done:
  if (r) {
    EnterCriticalSection(&p->lock);
    int mine = p->http_req == r;     /* otherwise Shutdown already closed it */
    if (mine) p->http_req = NULL;
    LeaveCriticalSection(&p->lock);
    if (mine) WinHttpCloseHandle(r);
  }
  if (c) WinHttpCloseHandle(c);
  if (s) WinHttpCloseHandle(s);
  return status;
}

/* ---------- worker thread ---------- */

/* One request; on success the observation becomes the target of generation `gen`. */
static int fetch_weather(lw_plugin *p, unsigned long gen, const char *track, const lw_geo *g) {
  char path[1024], err[256] = "";
  char *body = malloc(MAX_RESPONSE);
  if (!body) return 0;
  /* the request path holds the API key: it is never logged */
  const int tomorrow = p->cfg.provider == LW_PROVIDER_TOMORROW;
  const char *provider = lw_provider_name(p->cfg.provider);
  if (tomorrow) lw_tomorrow_path(path, sizeof path, g->lat, g->lon, p->cfg.api_key);
  else lw_openmeteo_path(path, sizeof path, g->lat, g->lon);
  lw_log(p, L_INFO, "Requesting %s weather for %.4f, %.4f", provider, g->lat, g->lon);
  int status = http_get(p, tomorrow ? L"api.tomorrow.io" : L"api.open-meteo.com", path, body, MAX_RESPONSE, err,
                        sizeof err);
  lw_obs o;
  int ok = 0;
  if (!status) lw_log(p, p->stop ? L_DEBUG : L_WARN, "%s request failed: %s", provider, err);
  else {
    int r = tomorrow ? lw_parse_tomorrow(body, &o, err, sizeof err) : lw_parse_openmeteo(body, &o, err, sizeof err);
    if (r == -2) lw_log(p, L_WARN, "%s error (HTTP %d): %s", provider, status, err);
    else if (status != 200) lw_log(p, L_WARN, "%s answered HTTP %d", provider, status);
    else if (r) lw_log(p, L_WARN, "%s response not usable (%s): %.200s", provider, r == -1 ? "no weather block" : err, body);
    else ok = 1;
  }
  free(body);
  if (!ok) return 0;

  lw_log(p, L_INFO, "Weather at %s GMT (%d min step): %.1f C, humidity %.0f %%, cloud cover %.0f %%, rain %.2f mm + "
         "showers %.2f mm, snow %.2f cm, wind %.1f m/s from %.0f deg", o.time, (int)(o.interval_s / 60), o.temp_c,
         o.humidity, o.cloud_pct, o.rain_mm, o.showers_mm, o.snow_cm, o.wind_ms, o.wind_dir);
  lw_wx none = { 0, 0, 0, 0 };
  lw_wx t = lw_target(&o, &p->cfg, none);
  lw_log(p, L_INFO, "rF2 target: rain %.0f %% (%.2f mm/h), clouds %.0f %%, %.2f K, wind %.1f m/s%s%s%s%s",
         t.rain * 100, (o.rain_mm + o.showers_mm) * 3600 / o.interval_s, t.cloud * 100, t.temp_k, t.wind,
         p->cfg.upd_rain ? "" : " [rain off]", p->cfg.upd_clouds ? "" : " [clouds off]",
         p->cfg.upd_temp ? "" : " [temperature off]", p->cfg.upd_wind ? "" : " [wind off]");

  EnterCriticalSection(&p->lock);
  int current = gen == p->gen;
  if (current) {
    p->obs = o;
    p->has_obs = 1;
    p->obs_gen = gen;
    p->force_apply = 1;
  }
  LeaveCriticalSection(&p->lock);
  if (current) lw_log(p, L_INFO, "Weather target updated for %s", track);
  return 1;
}

static DWORD WINAPI worker(void *arg) {
  lw_plugin *p = arg;
  unsigned long geo_gen = (unsigned long)-1;
  int have_geo = 0, failures = 0;
  lw_geo geo = { 0 };
  ULONGLONG next_fetch = 0;
  while (!p->stop) {
    char track[64];
    EnterCriticalSection(&p->lock);
    int active = p->active, client = p->game_mode == 2;
    unsigned long gen = p->gen;
    memcpy(track, p->track, sizeof track);
    LeaveCriticalSection(&p->lock);

    DWORD wait = INFINITE;
    if (active && track[0] && !client) {
      if (gen != geo_gen) {
        char src[MAX_PATH + 64];
        geo_gen = gen;
        failures = 0;
        next_fetch = 0;
        have_geo = resolve_geo(p, track, &geo, src, sizeof src);
        if (have_geo) {
          char alt[32] = "";
          if (geo.has_alt) snprintf(alt, sizeof alt, ", altitude %.0f m", geo.alt);
          lw_log(p, L_INFO, "Coordinates of %s: latitude %.4f, longitude %.4f%s, source %s", track, geo.lat, geo.lon,
                 alt, src);
        } else {
          lw_log(p, L_WARN, "No coordinates for track \"%s\": weather left unchanged. Add it to [Tracks] in " LW_NAME
                 ".ini or to %s, set TrackAlias, or let the server manager extract them from the track's .gdb",
                 p->cfg.track_alias[0] ? p->cfg.track_alias : track, p->cfg.geo_file);
        }
      }
      if (have_geo) {
        ULONGLONG now = GetTickCount64();
        if (now >= next_fetch) {
          if (fetch_weather(p, gen, track, &geo)) {
            failures = 0;
            next_fetch = GetTickCount64() + (ULONGLONG)p->cfg.update_s * 1000;
            lw_log(p, L_INFO, "Next update in %d seconds", p->cfg.update_s);
          } else if (!p->stop) {
            long long backoff = (long long)p->cfg.retry_s << (failures < 6 ? failures : 6);
            if (backoff > p->cfg.update_s) backoff = p->cfg.update_s;
            failures++;
            next_fetch = GetTickCount64() + (ULONGLONG)backoff * 1000;
            lw_log(p, L_INFO, "Keeping the last weather; retry in %lld seconds", backoff);
          }
          now = GetTickCount64();
        }
        wait = next_fetch > now ? (DWORD)(next_fetch - now) : 0;
      }
    }
    WaitForSingleObject(p->wake, wait);
  }
  return 0;
}

/* ---------- rF2 callbacks ---------- */

static void stop_worker(lw_plugin *p) {
  if (!p->thread) return;
  EnterCriticalSection(&p->lock);
  InterlockedExchange(&p->stop, 1);
  HINTERNET r = p->http_req;
  p->http_req = NULL;
  LeaveCriticalSection(&p->lock);
  if (r) WinHttpCloseHandle(r);                     /* aborts a request in progress */
  SetEvent(p->wake);
  DWORD limit = (DWORD)(p->cfg.timeout_s * 2 + 5) * 1000;
  if (WaitForSingleObject(p->thread, limit) != WAIT_OBJECT_0) {
    lw_log(p, L_ERR, "Worker thread did not stop within %lu ms, terminating it", limit);
    TerminateThread(p->thread, 1);
  }
  CloseHandle(p->thread);
  p->thread = NULL;
}

static void cb_startup(lw_plugin *p, long version) { TRACE("cb_startup", 0);
  ensure_config(p);
  if (p->started) return;
  p->started = 1;
  lw_log(p, L_INFO, "Startup: rF2 version code %ld, plugin folder %s", version, p->plugin_dir);
  if (!p->cfg.enabled) { lw_log(p, L_INFO, "Disabled in the INI file ([General] Enabled=0)"); return; }
  p->thread = CreateThread(NULL, 0, worker, p, 0, NULL);
  if (!p->thread) lw_log(p, L_ERR, "Cannot start the worker thread (%lu)", GetLastError());
}

static void cb_shutdown(lw_plugin *p) { TRACE("cb_shutdown", 0);
  if (p->shut_down) return;
  p->shut_down = 1;
  stop_worker(p);
  if (p->config_loaded) lw_log(p, L_INFO, "Shutdown");
}

static void *cb_dtor(lw_plugin *p, unsigned flags);

static void cb_load(lw_plugin *p) { TRACE("cb_load", 0); ensure_config(p); lw_log(p, L_DEBUG, "Track load"); }

static void cb_unload(lw_plugin *p) { TRACE("cb_unload", 0);
  EnterCriticalSection(&p->lock);
  p->track[0] = 0;
  p->gen++;
  p->has_obs = 0;
  LeaveCriticalSection(&p->lock);
  lw_log(p, L_INFO, "Track unloaded");
}

static void cb_start_session(lw_plugin *p) { TRACE("cb_start_session", 0);
  ensure_config(p);
  EnterCriticalSection(&p->lock);
  p->active = 1;
  p->sessions_seen++;
  p->force_apply = 1;
  p->next_apply_et = 0;
  p->logged_access = 0;
  p->have_sent = 0;
  p->stuck_logged = 0;
  LeaveCriticalSection(&p->lock);
  lw_log(p, L_INFO, "Session started");
  SetEvent(p->wake);
}

static void cb_end_session(lw_plugin *p) { TRACE("cb_end_session", 0);
  EnterCriticalSection(&p->lock);
  p->active = 0;
  LeaveCriticalSection(&p->lock);
  lw_log(p, L_INFO, "Session ended");
}

static bool cb_wants_scoring(lw_plugin *p) { TRACE("cb_wants_scoring", 0); ensure_config(p); return p->cfg.enabled; }

static void cb_update_scoring(lw_plugin *p, const rf2_scoring_info *info) { TRACE("cb_update_scoring", 0);
  if (!p->cfg.enabled) return;
  char track[64];
  size_t n = 0;
  while (n < sizeof track - 1 && n < sizeof info->mTrackName && info->mTrackName[n]) n++;
  memcpy(track, info->mTrackName, n);
  track[n] = 0;
  EnterCriticalSection(&p->lock);
  p->et = info->mCurrentET;
  p->session = info->mSession;
  p->game_mode = info->mGameMode;
  if (!p->sessions_seen) p->active = 1;   /* loaded in the middle of a session */
  int changed = track[0] && strcmp(track, p->track);
  if (changed) {
    memcpy(p->track, track, sizeof track);
    p->gen++;
    p->has_obs = 0;
    p->force_apply = 1;
    p->have_sent = 0;
  }
  int client = p->game_mode == 2 && !p->logged_client;
  if (client) p->logged_client = 1;
  LeaveCriticalSection(&p->lock);
  if (changed) {
    lw_log(p, L_INFO, "Track detected: %s (session %ld, game mode %d, server \"%.32s\")", track, info->mSession,
           info->mGameMode, info->mServerName);
    SetEvent(p->wake);
  }
  if (client) lw_log(p, L_INFO, "Running on a multiplayer client: the weather is the server's, plugin idle");
}

static void cb_set_environment(lw_plugin *p, const rf2_environment_info *env) { TRACE("cb_set_environment", 0);
  ensure_config(p);
  lw_log(p, L_DEBUG, "Environment: UserData \"%s\", CustomPluginVariables \"%s\"", env->mPath[0] ? env->mPath[0] : "",
         env->mPath[1] ? env->mPath[1] : "");
}

static void cb_error(lw_plugin *p, const char *msg) { TRACE("cb_error", 0); lw_log(p, L_ERR, "rF2 reported: %s", msg ? msg : ""); }

static bool cb_wants_weather(lw_plugin *p) { TRACE("cb_wants_weather", 0); ensure_config(p); return p->cfg.enabled; }

static bool cb_access_weather(lw_plugin *p, double node_size, rf2_weather_control *info) { TRACE("cb_access_weather", 0);
  (void)node_size;
  if (!p->cfg.enabled) return false;
  lw_wx cur = { info->mRaining[1][1], info->mCloudiness, info->mAmbientTempK, info->mWindMaxSpeed };
  EnterCriticalSection(&p->lock);
  double now = p->et;
  int first = !p->logged_access;
  p->logged_access = 1;
  int ready = p->active && p->has_obs && p->obs_gen == p->gen && p->game_mode != 2 &&
              (p->force_apply || now >= p->next_apply_et);
  lw_obs obs = p->obs;
  if (ready) p->force_apply = 0;
  LeaveCriticalSection(&p->lock);
  if (first) {
    lw_log(p, L_INFO, "rF2 weather now: rain %.0f %%, clouds %.0f %%, %.2f K, wind %.1f m/s (weather ET %.1f, session ET %.1f)",
           cur.rain * 100, cur.cloud * 100, cur.temp_k, cur.wind, info->mET, now);
  }
  if (!ready) return false;

  /* fields rF2 does not report back count as already changed (see lw_effective) */
  unsigned stuck = 0;
  lw_wx from = p->have_sent ? lw_effective(cur, p->reported_at_send, p->sent, &stuck) : cur;
  if (!p->cfg.dry_run && (stuck & ~p->stuck_logged)) {
    lw_log(p, L_INFO, "rF2 reports%s%s%s%s unchanged after the last change: taken as applied",
           stuck & LW_WX_RAIN ? " rain" : "", stuck & LW_WX_CLOUD ? " clouds" : "",
           stuck & LW_WX_TEMP ? " temperature" : "", stuck & LW_WX_WIND ? " wind" : "");
    p->stuck_logged |= stuck;
  }
  lw_wx target = lw_target(&obs, &p->cfg, from);
  lw_wx next = lw_step(from, target, &p->cfg);
  int changes = lw_wx_differs(from, next);
  int last = !lw_wx_differs(next, lw_step(next, target, &p->cfg));
  EnterCriticalSection(&p->lock);
  /* nothing to change: look again in 30 s; otherwise the next step after this transition */
  p->next_apply_et = now + (changes ? p->cfg.transition_s : 30);
  LeaveCriticalSection(&p->lock);
  if (!changes) return false;

  if (p->cfg.dry_run) {
    /* recorded as if sent, so the same plan is logged once and the steps go on */
    p->have_sent = 1;
    p->sent = next;
    p->reported_at_send = cur;
    lw_log(p, L_INFO, "Dry run, not applied: rain %.0f%% -> %.0f%%, clouds %.0f%% -> %.0f%%, %.2f -> %.2f K, wind %.1f -> %.1f m/s",
           from.rain * 100, next.rain * 100, from.cloud * 100, next.cloud * 100, from.temp_k, next.temp_k, from.wind, next.wind);
    return false;
  }
  info->mET = now + p->cfg.transition_s;
  for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) info->mRaining[i][j] = next.rain;
  info->mCloudiness = next.cloud;
  info->mAmbientTempK = next.temp_k;
  info->mWindMaxSpeed = next.wind;
  info->mApplyCloudinessInstantly = false;
  p->have_sent = 1;
  p->sent = next;
  p->reported_at_send = cur;
  lw_log(p, L_INFO, "Weather applied (reached at ET %.0f%s): rain %.0f%% -> %.0f%%, clouds %.0f%% -> %.0f%%, %.2f -> %.2f K, "
         "wind %.1f -> %.1f m/s", info->mET, last ? "" : ", more steps follow", from.rain * 100, next.rain * 100,
         from.cloud * 100, next.cloud * 100, from.temp_k, next.temp_k, from.wind, next.wind);
  return true;
}

/* CustomPluginVariables.JSON: "DryRun" (0 apply the weather, 1 only log). The stored value wins over
 * the INI files, which only give the default written on the first run. */
static bool cb_get_custom_variable(lw_plugin *p, long i, rf2_custom_variable *var) { TRACE("cb_get_custom_variable", 0);
  ensure_config(p);
  if (i != 0) return false;
  snprintf(var->mCaption, sizeof var->mCaption, "DryRun");
  var->mNumSettings = 2;
  var->mCurrentSetting = p->cfg.dry_run ? 1 : 0;
  return true;
}

static void cb_access_custom_variable(lw_plugin *p, rf2_custom_variable *var) { TRACE("cb_access_custom_variable", 0);
  if (_stricmp(var->mCaption, "DryRun")) return;
  int v = var->mCurrentSetting != 0;
  p->dry_run_var = v;
  if (p->config_loaded && p->cfg.dry_run != v) {
    p->cfg.dry_run = v;
    lw_log(p, L_INFO, "DryRun=%d from CustomPluginVariables.JSON: %s", v, v ? "weather not changed" : "live weather");
  }
}

static void cb_get_custom_variable_setting(lw_plugin *p, rf2_custom_variable *var, long i, rf2_custom_setting *s) { TRACE("cb_get_custom_variable_setting", 0);
  (void)p;
  if (_stricmp(var->mCaption, "DryRun")) return;
  snprintf(s->mName, sizeof s->mName, "%s", i ? "Dry run (log only)" : "Apply real weather");
}

/* ---------- object and exports ---------- */

typedef void (*slot_fn)(void);
#define SLOT(f) (slot_fn)(void (*)(void))(f)

/* default for every other slot: void, or false/0 */
#ifdef LW_TRACE_CALLS
#define STUB(n) static long stub_##n(void) { TRACE("stub slot", n); return 0; }
#define STUB10(t) STUB(t##0) STUB(t##1) STUB(t##2) STUB(t##3) STUB(t##4) STUB(t##5) STUB(t##6) STUB(t##7) STUB(t##8) STUB(t##9)
STUB(0) STUB(1) STUB(2) STUB(3) STUB(4) STUB(5) STUB(6) STUB(7) STUB(8) STUB(9)
STUB10(1) STUB10(2) STUB10(3) STUB10(4)
#define S10(t) SLOT(stub_##t##0), SLOT(stub_##t##1), SLOT(stub_##t##2), SLOT(stub_##t##3), SLOT(stub_##t##4), \
  SLOT(stub_##t##5), SLOT(stub_##t##6), SLOT(stub_##t##7), SLOT(stub_##t##8), SLOT(stub_##t##9)
static const slot_fn STUBS[RF2_VTABLE_SLOTS] = {
  SLOT(stub_0), SLOT(stub_1), SLOT(stub_2), SLOT(stub_3), SLOT(stub_4), SLOT(stub_5), SLOT(stub_6), SLOT(stub_7),
  SLOT(stub_8), SLOT(stub_9), S10(1), S10(2), S10(3), S10(4) };
#define DEFAULT_SLOT(i) STUBS[i]
#else
static long stub(void) { return 0; }
#define DEFAULT_SLOT(i) SLOT(stub)
#endif

static slot_fn VTABLE[RF2_VTABLE_SLOTS];

static void init_vtable(void) {
  for (int i = 0; i < RF2_VTABLE_SLOTS; i++) VTABLE[i] = DEFAULT_SLOT(i);
  VTABLE[RF2_DTOR] = SLOT(cb_dtor);
  VTABLE[RF2_STARTUP] = SLOT(cb_startup);
  VTABLE[RF2_SHUTDOWN] = SLOT(cb_shutdown);
  VTABLE[RF2_LOAD] = SLOT(cb_load);
  VTABLE[RF2_UNLOAD] = SLOT(cb_unload);
  VTABLE[RF2_START_SESSION] = SLOT(cb_start_session);
  VTABLE[RF2_END_SESSION] = SLOT(cb_end_session);
  VTABLE[RF2_WANTS_SCORING] = SLOT(cb_wants_scoring);
  VTABLE[RF2_UPDATE_SCORING] = SLOT(cb_update_scoring);
  VTABLE[RF2_ERROR] = SLOT(cb_error);
  VTABLE[RF2_SET_ENVIRONMENT] = SLOT(cb_set_environment);
  VTABLE[RF2_WANTS_WEATHER_ACCESS] = SLOT(cb_wants_weather);
  VTABLE[RF2_ACCESS_WEATHER] = SLOT(cb_access_weather);
  VTABLE[RF2_GET_CUSTOM_VARIABLE] = SLOT(cb_get_custom_variable);
  VTABLE[RF2_ACCESS_CUSTOM_VARIABLE] = SLOT(cb_access_custom_variable);
  VTABLE[RF2_GET_CUSTOM_VARIABLE_SETTING] = SLOT(cb_get_custom_variable_setting);
}

static void destroy(lw_plugin *p) {
  cb_shutdown(p);
  CloseHandle(p->wake);
  DeleteCriticalSection(&p->lock);
  DeleteCriticalSection(&p->log_lock);
  free(p);
}

static void *cb_dtor(lw_plugin *p, unsigned flags) { TRACE("cb_dtor", 0);
  if (flags & 1) { destroy(p); return p; }
  cb_shutdown(p);
  return p;
}

__declspec(dllexport) const char *__cdecl GetPluginName(void) { TRACE("GetPluginName", 0); return LW_NAME " " LW_VERSION; }
__declspec(dllexport) int __cdecl GetPluginType(void) { TRACE("GetPluginType", 0); return RF2_PO_INTERNALS; }
__declspec(dllexport) int __cdecl GetPluginVersion(void) { TRACE("GetPluginVersion", 0); return RF2_PLUGIN_VERSION; }

__declspec(dllexport) void *__cdecl CreatePluginObject(void) {
  TRACE("CreatePluginObject", 0);
  static INIT_ONCE once = INIT_ONCE_STATIC_INIT;
  BOOL pending;
  if (InitOnceBeginInitialize(&once, 0, &pending, NULL) && pending) {
    init_vtable();
    InitOnceComplete(&once, 0, NULL);
  }
  lw_plugin *p = calloc(1, sizeof *p);
  if (!p) return NULL;
  p->h.vtable = (void *const *)VTABLE;
  p->dry_run_var = -1;
  InitializeCriticalSection(&p->lock);
  InitializeCriticalSection(&p->log_lock);
  p->wake = CreateEventA(NULL, FALSE, FALSE, NULL);
  return (char *)p + RF2_PLUGIN_OBJECT_OFFSET;   /* PluginObject *, see rf2abi.h */
}

__declspec(dllexport) void __cdecl DestroyPluginObject(void *obj) {
  TRACE("DestroyPluginObject", 0);
  if (obj) destroy((lw_plugin *)((char *)obj - RF2_PLUGIN_OBJECT_OFFSET));
}
