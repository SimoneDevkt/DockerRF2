/* rf2LiveWeather: logic that does not depend on Windows or rF2. */
#include "lw_core.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---------- small helpers ---------- */

static int is_ws(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; }

static void copy_str(char *dst, size_t size, const char *src, size_t len) {
  if (!size) return;
  if (len >= size) len = size - 1;
  memcpy(dst, src, len);
  dst[len] = 0;
}

static int ieq(const char *a, const char *b) {
  for (; *a && *b; a++, b++) if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return 0;
  return !*a && !*b;
}

static int ieqn(const char *a, size_t alen, const char *b) {
  size_t blen = strlen(b);
  if (alen != blen) return 0;
  for (size_t i = 0; i < alen; i++) if (tolower((unsigned char)a[i]) != tolower((unsigned char)b[i])) return 0;
  return 1;
}

static double clampd(double v, double lo, double hi) { return v < lo ? lo : v > hi ? hi : v; }

/* ---------- numbers and names ---------- */

int lw_parse_double(const char *s, const char *end, double *out) {
  if (!s) return 0;
  if (!end) end = s + strlen(s);
  while (s < end && is_ws(*s)) s++;
  while (end > s && is_ws(end[-1])) end--;
  int neg = 0;
  if (s < end && (*s == '+' || *s == '-')) neg = *s++ == '-';
  unsigned long long mant = 0;
  int digits = 0, exp10 = 0, any = 0;
  for (; s < end && isdigit((unsigned char)*s); s++, any = 1) {
    if (digits < 18) { mant = mant * 10 + (unsigned)(*s - '0'); if (mant) digits++; }
    else exp10++;
  }
  if (s < end && *s == '.') {
    for (s++; s < end && isdigit((unsigned char)*s); s++, any = 1) {
      if (digits < 18) { mant = mant * 10 + (unsigned)(*s - '0'); if (mant) digits++; exp10--; }
    }
  }
  if (!any) return 0;
  if (s < end && (*s == 'e' || *s == 'E')) {
    s++;
    int eneg = 0, e = 0, edig = 0;
    if (s < end && (*s == '+' || *s == '-')) eneg = *s++ == '-';
    for (; s < end && isdigit((unsigned char)*s); s++, edig++) if (e < 1000) e = e * 10 + (*s - '0');
    if (!edig) return 0;
    exp10 += eneg ? -e : e;
  }
  if (s != end) return 0;
  if (exp10 < -300 || exp10 > 300) return 0;
  /* one multiplication or division by an exact power of ten: correctly rounded for short inputs */
  double p = 1.0;
  for (int i = 0, n = exp10 < 0 ? -exp10 : exp10; i < n; i++) p *= 10.0;
  double v = exp10 < 0 ? (double)mant / p : (double)mant * p;
  if (!isfinite(v)) return 0;
  *out = neg ? -v : v;
  return 1;
}

void lw_norm(const char *in, char *out, size_t size) {
  size_t n = 0;
  if (!size) return;
  for (; in && *in && n + 1 < size; in++) {
    unsigned char c = (unsigned char)*in;
    if (c >= 'A' && c <= 'Z') c = (unsigned char)(c - 'A' + 'a');
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) out[n++] = (char)c;
  }
  out[n] = 0;
}

/* ---------- configuration ---------- */

void lw_config_defaults(lw_config *c) {
  memset(c, 0, sizeof *c);
  c->enabled = 1;
  c->dry_run = 1;
  c->log_level = 2;
  strcpy(c->geo_file, "rF2GeoData.xml");
  c->read_gdb = 1;
  c->update_s = 300;
  c->transition_s = 120;
  c->full_rain_mmh = 10.0;
  c->rain_mult = 1.0;
  c->rain_exp = 1.0;
  c->max_rain = 1.0;
  c->rain_step = 0.25;
  c->cloud_step = 0.35;
  c->upd_temp = c->upd_clouds = c->upd_wind = c->upd_rain = 1;
  c->timeout_s = 15;
  c->retry_s = 60;
  c->log_enabled = 1;
  c->log_max_mb = 10;
  c->log_backups = 3;
}

enum { K_BOOL, K_INT, K_DOUBLE, K_PERCENT, K_STR, K_COORD, K_PROVIDER };

typedef struct {
  const char *section, *key;
  int type;
  size_t offset;
  double lo, hi;
} key_def;

#define F(field) offsetof(lw_config, field)
static const key_def KEYS[] = {
  { "General", "Enabled", K_BOOL, F(enabled), 0, 1 },
  { "General", "DryRun", K_BOOL, F(dry_run), 0, 1 },
  { "General", "LogLevel", K_INT, F(log_level), 0, 3 },
  { "Geolocation", "GeoDataFile", K_STR, F(geo_file), 0, sizeof(((lw_config *)0)->geo_file) },
  { "Geolocation", "ReadGDB", K_BOOL, F(read_gdb), 0, 1 },
  { "Geolocation", "Latitude", K_COORD, F(manual_lat), -90, 90 },
  { "Geolocation", "Longitude", K_COORD, F(manual_lon), -180, 180 },
  { "Geolocation", "TrackAlias", K_STR, F(track_alias), 0, sizeof(((lw_config *)0)->track_alias) },
  { "Weather", "Provider", K_PROVIDER, F(provider), 0, 0 },
  { "Weather", "ApiKey", K_STR, F(api_key), 0, sizeof(((lw_config *)0)->api_key) },
  { "Weather", "UpdateIntervalSeconds", K_INT, F(update_s), 60, 3600 },
  { "Weather", "TransitionSeconds", K_INT, F(transition_s), 30, 1800 },
  { "Weather", "FullRainMmPerHour", K_DOUBLE, F(full_rain_mmh), 0.1, 200 },
  { "Weather", "RainMultiplier", K_DOUBLE, F(rain_mult), 0, 10 },
  { "Weather", "RainExponent", K_DOUBLE, F(rain_exp), 0.2, 3 },
  { "Weather", "MaxRainPercent", K_PERCENT, F(max_rain), 0, 100 },
  { "Weather", "MaxRainStepPercent", K_PERCENT, F(rain_step), 1, 100 },
  { "Weather", "MaxCloudStepPercent", K_PERCENT, F(cloud_step), 1, 100 },
  { "Weather", "UpdateTemperature", K_BOOL, F(upd_temp), 0, 1 },
  { "Weather", "UpdateClouds", K_BOOL, F(upd_clouds), 0, 1 },
  { "Weather", "UpdateWind", K_BOOL, F(upd_wind), 0, 1 },
  { "Weather", "UpdateRain", K_BOOL, F(upd_rain), 0, 1 },
  { "Network", "TimeoutSeconds", K_INT, F(timeout_s), 5, 60 },
  { "Network", "RetrySeconds", K_INT, F(retry_s), 15, 3600 },
  { "Logging", "Enabled", K_BOOL, F(log_enabled), 0, 1 },
  { "Logging", "LogFile", K_STR, F(log_file), 0, sizeof(((lw_config *)0)->log_file) },
  { "Logging", "MaxFileSizeMB", K_INT, F(log_max_mb), 1, 100 },
  { "Logging", "MaxBackupFiles", K_INT, F(log_backups), 0, 9 },
};
#undef F

static void warnf(void (*warn)(void *, const char *), void *ctx, const char *fmt, const char *a, const char *b) {
  if (!warn) return;
  char msg[256];
  snprintf(msg, sizeof msg, fmt, a, b);
  warn(ctx, msg);
}

/* [Tracks] Name = latitude, longitude[, altitude]. An empty value removes the track (a per-profile
 * file can cancel an entry of the shared one). */
static void set_track(lw_config *c, const char *key, const char *value, void (*warn)(void *, const char *), void *ctx) {
  char name[sizeof c->tracks[0].name];
  lw_norm(key, name, sizeof name);
  if (!*name) { warnf(warn, ctx, "INI: [Tracks] entry \"%s\" without a track name, ignored%s", key, ""); return; }
  int i = 0;
  while (i < c->n_tracks && strcmp(c->tracks[i].name, name)) i++;
  if (!*value) {
    if (i < c->n_tracks) c->tracks[i] = c->tracks[--c->n_tracks];
    return;
  }
  const char *parts[4];
  size_t lens[4];
  int n = 0;
  for (const char *p = value; n < 4;) {
    const char *comma = strchr(p, ',');
    parts[n] = p;
    lens[n++] = comma ? (size_t)(comma - p) : strlen(p);
    if (!comma) break;
    p = comma + 1;
  }
  lw_geo g = { 0 };
  int ok = (n == 2 || n == 3) && lw_parse_double(parts[0], parts[0] + lens[0], &g.lat) &&
           lw_parse_double(parts[1], parts[1] + lens[1], &g.lon) && lw_geo_valid(g.lat, g.lon);
  if (ok && n == 3) {
    g.has_alt = lw_parse_double(parts[2], parts[2] + lens[2], &g.alt) && fabs(g.alt) < 10000;
    ok = g.has_alt;
  }
  if (!ok) {
    warnf(warn, ctx, "INI: [Tracks] %s = \"%s\" is not \"latitude, longitude[, altitude]\", ignored", key, value);
    return;
  }
  if (i == c->n_tracks) {
    if (c->n_tracks == LW_MAX_TRACKS) { warnf(warn, ctx, "INI: [Tracks] too many entries, %s ignored%s", key, ""); return; }
    c->n_tracks++;
  }
  snprintf(c->tracks[i].name, sizeof c->tracks[i].name, "%s", name);
  c->tracks[i].geo = g;
}

int lw_config_track(const lw_config *c, const char *name, lw_geo *out) {
  char want[sizeof c->tracks[0].name];
  lw_norm(name, want, sizeof want);
  if (!*want) return 0;
  for (int i = 0; i < c->n_tracks; i++) {
    if (!strcmp(c->tracks[i].name, want)) { *out = c->tracks[i].geo; return 1; }
  }
  return 0;
}

const char *lw_provider_name(int provider) {
  return provider == LW_PROVIDER_TOMORROW ? "Tomorrow.io" : "Open-Meteo";
}

void lw_config_finish(lw_config *c, void (*warn)(void *, const char *), void *ctx) {
  if (c->provider != LW_PROVIDER_TOMORROW) return;
  if (!c->api_key[0]) {
    warnf(warn, ctx, "INI: Provider = Tomorrow needs ApiKey in [Weather]: using %s%s", lw_provider_name(LW_PROVIDER_OPENMETEO), "");
    c->provider = LW_PROVIDER_OPENMETEO;
  } else if (c->update_s < LW_TOMORROW_MIN_UPDATE_S) {
    char s[16];
    snprintf(s, sizeof s, "%d", LW_TOMORROW_MIN_UPDATE_S);
    warnf(warn, ctx, "INI: UpdateIntervalSeconds raised to %s for Tomorrow.io (%s)", s, "free plan: 25 requests per hour");
    c->update_s = LW_TOMORROW_MIN_UPDATE_S;
  }
}

void lw_config_apply_ini(lw_config *c, const char *text, void (*warn)(void *, const char *), void *ctx) {
  char section[64] = "";
  char lat[64] = "", lon[64] = "";
  int lat_set = 0, lon_set = 0;
  if (!text) return;
  if ((unsigned char)text[0] == 0xEF && (unsigned char)text[1] == 0xBB && (unsigned char)text[2] == 0xBF) text += 3;
  for (const char *line = text; *line;) {
    const char *eol = line;
    while (*eol && *eol != '\n') eol++;
    const char *s = line, *e = eol;
    line = *eol ? eol + 1 : eol;
    while (s < e && is_ws(*s)) s++;
    while (e > s && is_ws(e[-1])) e--;
    if (s == e || *s == ';' || *s == '#') continue;
    if (*s == '[') {
      const char *close = memchr(s, ']', (size_t)(e - s));
      if (close) copy_str(section, sizeof section, s + 1, (size_t)(close - s - 1));
      continue;
    }
    const char *eq = memchr(s, '=', (size_t)(e - s));
    if (!eq) continue;
    const char *ke = eq;
    while (ke > s && is_ws(ke[-1])) ke--;
    const char *v = eq + 1, *ve = e;
    /* inline comment: " ;" or " #" after the value */
    for (const char *p = v; p < ve; p++) {
      if ((*p == ';' || *p == '#') && p > v && is_ws(p[-1])) { ve = p; break; }
    }
    while (v < ve && is_ws(*v)) v++;
    while (ve > v && is_ws(ve[-1])) ve--;
    if (ve - v >= 2 && *v == '"' && ve[-1] == '"') { v++; ve--; }
    char key[160], value[300];
    copy_str(key, sizeof key, s, (size_t)(ke - s));
    copy_str(value, sizeof value, v, (size_t)(ve - v));

    if (ieq(section, "Tracks")) {
      set_track(c, key, value, warn, ctx);
      continue;
    }

    const key_def *def = NULL;
    for (size_t i = 0; i < sizeof KEYS / sizeof KEYS[0]; i++) {
      if (ieq(KEYS[i].section, section) && ieq(KEYS[i].key, key)) { def = &KEYS[i]; break; }
    }
    if (!def) { warnf(warn, ctx, "INI: unknown key [%s] %s, ignored", section, key); continue; }
    char *field = (char *)c + def->offset;
    double d;
    switch (def->type) {
    case K_STR:
      copy_str(field, (size_t)def->hi, value, strlen(value));
      break;
    case K_COORD:
      if (def->lo < -90) { copy_str(lon, sizeof lon, value, strlen(value)); lon_set = 1; }
      else { copy_str(lat, sizeof lat, value, strlen(value)); lat_set = 1; }
      break;
    case K_PROVIDER: {
      char n[32];
      lw_norm(value, n, sizeof n);
      if (!strcmp(n, "openmeteo")) c->provider = LW_PROVIDER_OPENMETEO;
      else if (!strcmp(n, "tomorrow") || !strcmp(n, "tomorrowio") || !strcmp(n, "climacell")) c->provider = LW_PROVIDER_TOMORROW;
      else warnf(warn, ctx, "INI: Provider = \"%s\" unknown (OpenMeteo or Tomorrow), ignored%s", value, "");
      break;
    }
    default:
      if (!lw_parse_double(value, NULL, &d)) { warnf(warn, ctx, "INI: %s = \"%s\" is not a number, ignored", key, value); break; }
      if (d < def->lo || d > def->hi) {
        warnf(warn, ctx, "INI: %s = %s out of range, limited", key, value);
        d = clampd(d, def->lo, def->hi);
      }
      if (def->type == K_DOUBLE) *(double *)field = d;
      else if (def->type == K_PERCENT) *(double *)field = d / 100.0;
      else if (def->type == K_BOOL) *(int *)field = d != 0;
      else *(int *)field = (int)d;
    }
  }
  if (lat_set || lon_set) {
    double la, lo;
    if (!*lat && !*lon) c->has_manual = 0;
    else if (lw_parse_double(lat, NULL, &la) && lw_parse_double(lon, NULL, &lo) && lw_geo_valid(la, lo)) {
      c->has_manual = 1;
      c->manual_lat = la;
      c->manual_lon = lo;
    } else {
      c->has_manual = 0;
      warnf(warn, ctx, "INI: Latitude/Longitude \"%s\"/\"%s\" not a valid pair, ignored", lat, lon);
    }
  }
}

/* ---------- coordinates ---------- */

int lw_geo_valid(double lat, double lon) {
  return isfinite(lat) && isfinite(lon) && fabs(lat) <= 90 && fabs(lon) <= 180 && !(lat == 0 && lon == 0);
}

/* XML text between <tag> and </tag> inside [s, e) */
static int xml_value(const char *s, const char *e, const char *tag, const char **vs, const char **ve) {
  size_t tl = strlen(tag);
  for (const char *p = s; p + tl + 2 < e; p++) {
    if (p[0] != '<' || p[tl + 1] != '>' || !ieqn(p + 1, tl, tag)) continue;
    const char *v = p + tl + 2;
    for (const char *q = v; q + tl + 3 <= e; q++) {
      if (q[0] == '<' && q[1] == '/' && ieqn(q + 2, tl, tag) && q[tl + 2] == '>') { *vs = v; *ve = q; return 1; }
    }
    return 0;
  }
  return 0;
}

static void xml_unescape(const char *s, const char *e, char *out, size_t size) {
  static const struct { const char *ent; char c; } ENT[] = {
    { "&amp;", '&' }, { "&quot;", '"' }, { "&apos;", '\'' }, { "&lt;", '<' }, { "&gt;", '>' } };
  size_t n = 0;
  while (s < e && n + 1 < size) {
    size_t i = 0;
    if (*s == '&') {
      for (i = 0; i < sizeof ENT / sizeof ENT[0]; i++) {
        size_t l = strlen(ENT[i].ent);
        if ((size_t)(e - s) >= l && !memcmp(s, ENT[i].ent, l)) { out[n++] = ENT[i].c; s += l; break; }
      }
      if (i < sizeof ENT / sizeof ENT[0]) continue;
    }
    out[n++] = *s++;
  }
  out[n] = 0;
}

static int same_geo(const lw_geo *a, const lw_geo *b) {
  return fabs(a->lat - b->lat) < 1e-6 && fabs(a->lon - b->lon) < 1e-6;
}

int lw_xml_lookup(const char *xml, const char *name, lw_geo *out) {
  char want[160], have[160], raw[256];
  int found = 0;
  lw_geo best = { 0 };
  lw_norm(name, want, sizeof want);
  if (!xml || !*want) return 0;
  for (const char *p = strstr(xml, "<rF2TrackData"); p; p = strstr(p + 1, "<rF2TrackData")) {
    const char *tag_end = strchr(p, '>');
    const char *close = strstr(p, "</rF2TrackData>");
    if (!tag_end || !close || close < tag_end) break;
    const char *attr = strstr(p, "Name");
    if (!attr || attr > tag_end) continue;
    attr += 4;
    while (attr < tag_end && is_ws(*attr)) attr++;
    if (*attr++ != '=') continue;
    while (attr < tag_end && is_ws(*attr)) attr++;
    char quote = *attr;
    if (quote != '"' && quote != '\'') continue;
    const char *ns = attr + 1, *ne = memchr(ns, quote, (size_t)(tag_end - ns));
    if (!ne) continue;
    xml_unescape(ns, ne, raw, sizeof raw);
    lw_norm(raw, have, sizeof have);
    if (strcmp(have, want)) continue;
    const char *vs, *ve;
    lw_geo g = { 0 };
    if (!xml_value(tag_end + 1, close, "Latitude", &vs, &ve) || !lw_parse_double(vs, ve, &g.lat)) continue;
    if (!xml_value(tag_end + 1, close, "Longitude", &vs, &ve) || !lw_parse_double(vs, ve, &g.lon)) continue;
    if (!lw_geo_valid(g.lat, g.lon)) continue;
    g.has_alt = xml_value(tag_end + 1, close, "Altitude", &vs, &ve) && lw_parse_double(vs, ve, &g.alt);
    if (found && !same_geo(&best, &g)) return -1;
    if (!found) best = g;
    found = 1;
  }
  if (found) *out = best;
  return found;
}

/* "Key = value" of a .gdb line (comments after // removed). Returns 1 and the trimmed value. */
static int gdb_field(const char *text, const char *key, char *out, size_t size) {
  size_t kl = strlen(key);
  for (const char *line = text; line && *line;) {
    const char *eol = strchr(line, '\n');
    const char *e = eol ? eol : line + strlen(line);
    const char *s = line;
    line = eol ? eol + 1 : NULL;
    while (s < e && is_ws(*s)) s++;
    if ((size_t)(e - s) <= kl || !ieqn(s, kl, key)) continue;
    const char *p = s + kl;
    while (p < e && (*p == ' ' || *p == '\t')) p++;
    if (p >= e || *p != '=') continue;
    p++;
    const char *c = p;
    for (; c + 1 < e; c++) if (c[0] == '/' && c[1] == '/') break;
    if (c + 1 >= e) c = e;
    while (p < c && is_ws(*p)) p++;
    while (c > p && is_ws(c[-1])) c--;
    if (c - p >= 2 && *p == '"' && c[-1] == '"') { p++; c--; }
    copy_str(out, size, p, (size_t)(c - p));
    return 1;
  }
  return 0;
}

int lw_gdb_lookup(const char *gdb, const char *stem, const char *name, lw_geo *out) {
  char want[160], cand[160], value[256];
  lw_norm(name, want, sizeof want);
  if (!gdb || !*want) return 0;
  int match = 0;
  lw_norm(stem, cand, sizeof cand);
  if (!strcmp(cand, want)) match = 1;
  /* section name: first word before '{' */
  const char *s = gdb;
  while (*s && is_ws(*s)) s++;
  const char *e = s;
  while (*e && !is_ws(*e) && *e != '{') e++;
  copy_str(value, sizeof value, s, (size_t)(e - s));
  lw_norm(value, cand, sizeof cand);
  if (!strcmp(cand, want)) match = 1;
  static const char *const NAMES[] = { "TrackName", "EventName", "VenueName" };
  for (size_t i = 0; !match && i < 3; i++) {
    if (!gdb_field(gdb, NAMES[i], value, sizeof value)) continue;
    lw_norm(value, cand, sizeof cand);
    if (!strcmp(cand, want)) match = 1;
  }
  if (!match) return 0;
  lw_geo g = { 0 };
  if (!gdb_field(gdb, "Latitude", value, sizeof value) || !lw_parse_double(value, NULL, &g.lat)) return 0;
  if (!gdb_field(gdb, "Longitude", value, sizeof value) || !lw_parse_double(value, NULL, &g.lon)) return 0;
  if (!lw_geo_valid(g.lat, g.lon)) return 0;
  g.has_alt = gdb_field(gdb, "Altitude", value, sizeof value) && lw_parse_double(value, NULL, &g.alt);
  *out = g;
  return 1;
}

/* ---------- weather ---------- */

/* fixed-point text of v with 4 decimals, without the C locale */
static void fmt4(char *buf, size_t size, double v) {
  long long x = llround(v * 10000.0);
  int neg = x < 0;
  if (neg) x = -x;
  snprintf(buf, size, "%s%lld.%04lld", neg ? "-" : "", x / 10000, x % 10000);
}

int lw_openmeteo_path(char *buf, size_t size, double lat, double lon) {
  char a[32], b[32];
  fmt4(a, sizeof a, lat);
  fmt4(b, sizeof b, lon);
  int n = snprintf(buf, size,
    "/v1/forecast?latitude=%s&longitude=%s&current=temperature_2m,relative_humidity_2m,precipitation,"
    "rain,showers,snowfall,cloud_cover,wind_speed_10m,wind_direction_10m&wind_speed_unit=ms&timezone=GMT", a, b);
  return n > 0 && (size_t)n < size;
}

/* position after `"key"` and ':' inside [s, e), or NULL */
static const char *json_key(const char *s, const char *e, const char *key) {
  size_t kl = strlen(key);
  for (const char *p = s; p + kl + 2 <= e; p++) {
    if (p[0] != '"' || memcmp(p + 1, key, kl) || p[kl + 1] != '"') continue;
    const char *v = p + kl + 2;
    while (v < e && is_ws(*v)) v++;
    if (v < e && *v == ':') {
      v++;
      while (v < e && is_ws(*v)) v++;
      return v;
    }
  }
  return NULL;
}

static int json_number(const char *s, const char *e, const char *key, double *out) {
  const char *v = json_key(s, e, key);
  if (!v) return 0;
  const char *t = v;
  while (t < e && (isdigit((unsigned char)*t) || *t == '-' || *t == '+' || *t == '.' || *t == 'e' || *t == 'E')) t++;
  return t > v && lw_parse_double(v, t, out);
}

static int json_string(const char *s, const char *e, const char *key, char *out, size_t size) {
  const char *v = json_key(s, e, key);
  if (!v || v >= e || *v != '"') return 0;
  const char *t = ++v;
  while (t < e && *t != '"') t += *t == '\\' ? 2 : 1;
  if (t >= e) return 0;
  copy_str(out, size, v, (size_t)(t - v));
  return 1;
}

int lw_parse_openmeteo(const char *json, lw_obs *o, char *err, size_t err_size) {
  memset(o, 0, sizeof *o);
  if (err_size) *err = 0;
  if (!json) return -1;
  const char *end = json + strlen(json);
  const char *v = json_key(json, end, "error");
  if (v && !strncmp(v, "true", 4)) {
    if (!json_string(json, end, "reason", err, err_size) && err_size) copy_str(err, err_size, "unknown error", 13);
    return -2;
  }
  const char *cur = json_key(json, end, "current");
  if (!cur || *cur != '{') return -1;
  const char *close = memchr(cur, '}', (size_t)(end - cur));
  if (!close) return -1;
  cur++;

  json_string(cur, close, "time", o->time, sizeof o->time);
  if (!json_number(cur, close, "interval", &o->interval_s) || o->interval_s < 60 || o->interval_s > 7200) o->interval_s = 900;
  double t, c, w, r, sh, p;
  if (json_number(cur, close, "temperature_2m", &t) && t > -90 && t < 65) { o->temp_c = t; o->have |= LW_OBS_TEMP; }
  if (json_number(cur, close, "cloud_cover", &c) && c >= 0 && c <= 100) { o->cloud_pct = c; o->have |= LW_OBS_CLOUD; }
  if (json_number(cur, close, "wind_speed_10m", &w) && w >= 0 && w < 150) { o->wind_ms = w; o->have |= LW_OBS_WIND; }
  int has_r = json_number(cur, close, "rain", &r) && r >= 0 && r < 500;
  int has_sh = json_number(cur, close, "showers", &sh) && sh >= 0 && sh < 500;
  int has_p = json_number(cur, close, "precipitation", &p) && p >= 0 && p < 500;
  if (has_r || has_sh) {
    o->rain_mm = has_r ? r : 0;
    o->showers_mm = has_sh ? sh : 0;
    o->have |= LW_OBS_RAIN;
  } else if (has_p) {
    o->rain_mm = p;     /* no split available: all precipitation counted as rain */
    o->have |= LW_OBS_RAIN;
  }
  if (has_p) o->precip_mm = p;
  json_number(cur, close, "relative_humidity_2m", &o->humidity);
  json_number(cur, close, "snowfall", &o->snow_cm);
  json_number(cur, close, "wind_direction_10m", &o->wind_dir);
  if (!o->have) {
    if (err_size) copy_str(err, err_size, "no usable values in \"current\"", 29);
    return -3;
  }
  return 0;
}

int lw_tomorrow_path(char *buf, size_t size, double lat, double lon, const char *api_key) {
  char a[32], b[32], key[3 * 128 + 1];
  fmt4(a, sizeof a, lat);
  fmt4(b, sizeof b, lon);
  size_t k = 0;
  for (const unsigned char *s = (const unsigned char *)api_key; *s && k + 4 < sizeof key; s++) {
    if (isalnum(*s) || *s == '-' || *s == '_' || *s == '.' || *s == '~') key[k++] = (char)*s;
    else k += (size_t)snprintf(key + k, sizeof key - k, "%%%02X", *s);
  }
  key[k] = 0;
  int n = snprintf(buf, size, "/v4/weather/realtime?location=%s,%s&units=metric&apikey=%s", a, b, key);
  return n > 0 && (size_t)n < size;
}

int lw_parse_tomorrow(const char *json, lw_obs *o, char *err, size_t err_size) {
  memset(o, 0, sizeof *o);
  if (err_size) *err = 0;
  if (!json) return -1;
  const char *end = json + strlen(json);
  const char *data = json_key(json, end, "data");
  if (!data || *data != '{') {
    /* error answer: {"code":401001,"type":"Invalid Key","message":"..."} */
    char type[64] = "", message[200] = "";
    json_string(json, end, "type", type, sizeof type);
    if (!json_string(json, end, "message", message, sizeof message) && !*type) return -1;
    if (err_size) snprintf(err, err_size, "%s%s%s", type, *type && *message ? ": " : "", message);
    return -2;
  }
  const char *vals = json_key(data, end, "values");
  if (!vals || *vals != '{') return -1;
  const char *close = memchr(vals, '}', (size_t)(end - vals));
  if (!close) return -1;
  vals++;

  json_string(data, vals, "time", o->time, sizeof o->time);
  o->interval_s = 3600;     /* intensities are mm/h: the amount of one hour */
  double t, c, w, r, fr, pr, sn;
  if (json_number(vals, close, "temperature", &t) && t > -90 && t < 65) { o->temp_c = t; o->have |= LW_OBS_TEMP; }
  if (json_number(vals, close, "cloudCover", &c) && c >= 0 && c <= 100) { o->cloud_pct = c; o->have |= LW_OBS_CLOUD; }
  if (json_number(vals, close, "windSpeed", &w) && w >= 0 && w < 150) { o->wind_ms = w; o->have |= LW_OBS_WIND; }
  int has_r = json_number(vals, close, "rainIntensity", &r) && r >= 0 && r < 500;
  int has_fr = json_number(vals, close, "freezingRainIntensity", &fr) && fr >= 0 && fr < 500;
  int has_pr = json_number(vals, close, "precipitationIntensity", &pr) && pr >= 0 && pr < 500;
  if (has_r || has_fr) {
    o->rain_mm = (has_r ? r : 0) + (has_fr ? fr : 0);
    o->have |= LW_OBS_RAIN;
  } else if (has_pr) {
    o->rain_mm = pr;
    o->have |= LW_OBS_RAIN;
  }
  o->precip_mm = o->rain_mm;
  if (json_number(vals, close, "snowIntensity", &sn) && sn >= 0 && sn < 500) {
    o->snow_cm = sn / 10.0;
    o->precip_mm += sn;
  }
  json_number(vals, close, "humidity", &o->humidity);
  json_number(vals, close, "windDirection", &o->wind_dir);
  if (!o->have) {
    if (err_size) copy_str(err, err_size, "no usable values in \"values\"", 28);
    return -3;
  }
  return 0;
}

double lw_rain_level(const lw_obs *o, const lw_config *c) {
  if (!(o->have & LW_OBS_RAIN)) return 0;
  double mmh = (o->rain_mm + o->showers_mm) * 3600.0 / o->interval_s;
  if (mmh <= 0) return 0;
  double x = mmh * c->rain_mult / c->full_rain_mmh;
  if (x <= 0) return 0;
  return clampd(pow(x, c->rain_exp), 0.0, c->max_rain);
}

lw_wx lw_target(const lw_obs *o, const lw_config *c, lw_wx current) {
  lw_wx t = current;
  if (c->upd_temp && (o->have & LW_OBS_TEMP)) t.temp_k = o->temp_c + 273.15;
  if (c->upd_clouds && (o->have & LW_OBS_CLOUD)) t.cloud = o->cloud_pct / 100.0;
  if (c->upd_wind && (o->have & LW_OBS_WIND)) t.wind = o->wind_ms;
  if (c->upd_rain && (o->have & LW_OBS_RAIN)) t.rain = lw_rain_level(o, c);
  if (t.cloud < t.rain) t.cloud = t.rain;   /* rF2 needs clouds over rain */
  return t;
}

static double toward(double from, double to, double step) {
  if (to > from) return from + step >= to ? to : from + step;
  return from - step <= to ? to : from - step;
}

lw_wx lw_step(lw_wx cur, lw_wx target, const lw_config *c) {
  lw_wx n = target;
  /* rain needs clouds: aim the clouds at least at the rain level */
  double cloud_goal = target.cloud > target.rain ? target.cloud : target.rain;
  n.cloud = clampd(toward(cur.cloud, cloud_goal, c->cloud_step), 0, 1);
  if (target.rain > cur.rain) {
    double limit = n.cloud > cur.rain ? n.cloud : cur.rain;   /* clouds roll in first */
    double r = toward(cur.rain, target.rain, c->rain_step);
    n.rain = r < limit ? r : limit;
  } else {
    n.rain = toward(cur.rain, target.rain, c->rain_step);
  }
  n.rain = clampd(n.rain, 0, 1);
  return n;
}

lw_wx lw_effective(lw_wx cur, lw_wx reported, lw_wx sent, unsigned *stuck) {
  lw_wx e = cur;
  unsigned s = 0;
  if (cur.rain == reported.rain && fabs(sent.rain - cur.rain) > 0.005) { e.rain = sent.rain; s |= LW_WX_RAIN; }
  if (cur.cloud == reported.cloud && fabs(sent.cloud - cur.cloud) > 0.01) { e.cloud = sent.cloud; s |= LW_WX_CLOUD; }
  if (cur.temp_k == reported.temp_k && fabs(sent.temp_k - cur.temp_k) > 0.1) { e.temp_k = sent.temp_k; s |= LW_WX_TEMP; }
  if (cur.wind == reported.wind && fabs(sent.wind - cur.wind) > 0.1) { e.wind = sent.wind; s |= LW_WX_WIND; }
  if (stuck) *stuck = s;
  return e;
}

int lw_wx_differs(lw_wx a, lw_wx b) {
  return fabs(a.rain - b.rain) > 0.005 || fabs(a.cloud - b.cloud) > 0.01 ||
         fabs(a.temp_k - b.temp_k) > 0.1 || fabs(a.wind - b.wind) > 0.1;
}
