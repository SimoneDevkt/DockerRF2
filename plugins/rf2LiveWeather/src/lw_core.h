/* rf2LiveWeather: logic that does not depend on Windows or rF2 (unit tested on any platform). */
#ifndef LW_CORE_H
#define LW_CORE_H

#include <stddef.h>

#define LW_VERSION "1.1.0"

/* ---------- numbers and names ---------- */

/* Strict decimal parser, independent of the C locale: [ws][+-]digits[.digits][e[+-]digits][ws].
 * Returns 1 and sets *out when the whole [s, end) range is a finite number. end == NULL: up to '\0'. */
int lw_parse_double(const char *s, const char *end, double *out);

/* Name used to compare track names: lowercase letters and digits only. */
void lw_norm(const char *in, char *out, size_t size);

/* ---------- configuration ---------- */

typedef struct { double lat, lon, alt; int has_alt; } lw_geo;

enum { LW_PROVIDER_OPENMETEO, LW_PROVIDER_TOMORROW };

#define LW_MAX_TRACKS 128
#define LW_TOMORROW_MIN_UPDATE_S 180   /* Tomorrow.io free plan: 25 requests per hour, 500 per day */

typedef struct {
  char name[96];            /* lw_norm() of the track name */
  lw_geo geo;
} lw_track_geo;

typedef struct {
  int enabled;              /* [General] Enabled */
  int dry_run;              /* [General] DryRun: fetch and log, never change the weather */
  int log_level;            /* [General] LogLevel 0 errors, 1 warnings, 2 info, 3 debug */

  char geo_file[260];       /* [Geolocation] GeoDataFile, relative to the plugin folder */
  int read_gdb;             /* [Geolocation] ReadGDB: scan loose .gdb files under Installed/Locations */
  int has_manual;           /* [Geolocation] Latitude/Longitude both valid */
  double manual_lat, manual_lon;
  char track_alias[128];    /* [Geolocation] TrackAlias: name looked up instead of the reported one */
  int n_tracks;             /* [Tracks] Name = latitude, longitude[, altitude] */
  lw_track_geo tracks[LW_MAX_TRACKS];

  int provider;             /* [Weather] Provider: LW_PROVIDER_* */
  char api_key[128];        /* [Weather] ApiKey (Tomorrow.io) */
  int update_s;            /* [Weather] UpdateIntervalSeconds (60-3600) */
  int transition_s;         /* [Weather] TransitionSeconds (30-1800) */
  double full_rain_mmh;     /* [Weather] FullRainMmPerHour: rain intensity mapped to 100 % */
  double rain_mult;         /* [Weather] RainMultiplier */
  double rain_exp;          /* [Weather] RainExponent: < 1 makes light rain more visible */
  double max_rain;          /* [Weather] MaxRainPercent / 100 */
  double rain_step;         /* [Weather] MaxRainStepPercent / 100: largest change per transition */
  double cloud_step;        /* [Weather] MaxCloudStepPercent / 100 */
  int upd_temp, upd_clouds, upd_wind, upd_rain; /* [Weather] UpdateTemperature/Clouds/Wind/Rain */

  int timeout_s;            /* [Network] TimeoutSeconds (5-60) */
  int retry_s;              /* [Network] RetrySeconds (15-3600), doubled after each failure */

  int log_enabled;          /* [Logging] Enabled */
  char log_file[260];       /* [Logging] LogFile: empty = rf2LiveWeather-<profile>.log in UserData/Log */
  int log_max_mb;           /* [Logging] MaxFileSizeMB (1-100) */
  int log_backups;          /* [Logging] MaxBackupFiles (0-9) */
} lw_config;

void lw_config_defaults(lw_config *c);

/* Applies the keys of an INI text over *c (unknown keys and invalid values are ignored and reported
 * through warn(ctx, message) when warn is not NULL). */
void lw_config_apply_ini(lw_config *c, const char *text,
                         void (*warn)(void *ctx, const char *msg), void *ctx);

/* Checks that need the whole configuration, after all the INI files: Tomorrow.io without an ApiKey
 * falls back to Open-Meteo, its update interval is raised to LW_TOMORROW_MIN_UPDATE_S. */
void lw_config_finish(lw_config *c, void (*warn)(void *ctx, const char *msg), void *ctx);

const char *lw_provider_name(int provider);

/* Coordinates of a track from the [Tracks] section. Returns 1 when found. */
int lw_config_track(const lw_config *c, const char *name, lw_geo *out);

/* ---------- coordinates ---------- */

int lw_geo_valid(double lat, double lon);

/* Looks up a track in a rF2GeoData.xml text (<rF2TrackData Name="..."> with <Latitude>,
 * <Longitude>, <Altitude>). Returns 1 found, 0 not found, -1 several entries with different
 * coordinates. */
int lw_xml_lookup(const char *xml, const char *name, lw_geo *out);

/* Reads Latitude/Longitude/Altitude from a .gdb text when the track matches its file name (stem),
 * the section name, TrackName, EventName or VenueName. Returns 1 when found. */
int lw_gdb_lookup(const char *gdb, const char *stem, const char *name, lw_geo *out);

/* ---------- weather ---------- */

enum { LW_OBS_TEMP = 1, LW_OBS_CLOUD = 2, LW_OBS_WIND = 4, LW_OBS_RAIN = 8 };

typedef struct {
  char time[32];            /* ISO time of the model step (GMT) */
  double interval_s;        /* length of the step the precipitation refers to */
  double temp_c, humidity, precip_mm, rain_mm, showers_mm, snow_cm, cloud_pct, wind_ms, wind_dir;
  unsigned have;            /* LW_OBS_* fields present and valid */
} lw_obs;

/* Builds the Open-Meteo request path (host api.open-meteo.com). Returns 0 if it does not fit. */
int lw_openmeteo_path(char *buf, size_t size, double lat, double lon);

/* Parses an Open-Meteo forecast response with a "current" block.
 * Returns 0 ok, -1 not JSON or no "current" block, -2 the API reported an error (reason copied to
 * err), -3 values missing or out of range. */
int lw_parse_openmeteo(const char *json, lw_obs *o, char *err, size_t err_size);

/* Tomorrow.io (formerly ClimaCell) realtime request path (host api.tomorrow.io), the key
 * percent-encoded. Returns 0 if it does not fit. */
int lw_tomorrow_path(char *buf, size_t size, double lat, double lon, const char *api_key);

/* Parses a Tomorrow.io realtime response. Intensities (mm/h) become amounts over a 60-minute step.
 * Same return values as lw_parse_openmeteo. */
int lw_parse_tomorrow(const char *json, lw_obs *o, char *err, size_t err_size);

/* Rain level 0..max_rain for rF2 from the liquid precipitation of the step (rain + showers). */
double lw_rain_level(const lw_obs *o, const lw_config *c);

typedef struct { double rain, cloud, temp_k, wind; } lw_wx;

/* Target for rF2 from an observation; fields not wanted by the configuration keep `current`. */
lw_wx lw_target(const lw_obs *o, const lw_config *c, lw_wx current);

/* Next step from `current` towards `target`, rain and clouds limited to the configured steps per
 * transition. Rain grows only once clouds are at least as high as the rain level, so clouds roll
 * in first. */
lw_wx lw_step(lw_wx current, lw_wx target, const lw_config *c);

/* 1 when the two states differ enough to be worth a change. */
int lw_wx_differs(lw_wx a, lw_wx b);

enum { LW_WX_RAIN = 1, LW_WX_CLOUD = 2, LW_WX_TEMP = 4, LW_WX_WIND = 8 };

/* State to step from. rF2 passes its current weather to AccessWeather(), but some fields may not be
 * reported back (on a dedicated server the cloudiness stays at its old value). A field that is exactly
 * what rF2 reported when the last change was sent, while that change asked for something else, is
 * taken as `sent`; *stuck gets the LW_WX_* bits of those fields. */
lw_wx lw_effective(lw_wx cur, lw_wx reported_at_send, lw_wx sent, unsigned *stuck);

#endif
