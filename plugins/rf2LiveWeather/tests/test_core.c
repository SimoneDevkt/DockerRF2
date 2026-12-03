/* Unit tests of lw_core (host compiler): cc -std=c11 -Wall -Wextra -I../src test_core.c ../src/lw_core.c -lm */
#include "lw_core.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

static int failures, checks;
#define CHECK(cond) do { checks++; if (!(cond)) { failures++; printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); } } while (0)
#define NEAR(a, b) (fabs((a) - (b)) < 1e-9)

static void test_numbers(void) {
  double d;
  CHECK(lw_parse_double("27.4553", NULL, &d) && d == 27.4553);
  CHECK(lw_parse_double(" -81.347 ", NULL, &d) && d == -81.347);
  CHECK(lw_parse_double("39.7950842", NULL, &d) && d == 39.7950842);
  CHECK(lw_parse_double("1e3", NULL, &d) && d == 1000);
  CHECK(lw_parse_double("2.5E-1", NULL, &d) && d == 0.25);
  CHECK(lw_parse_double("0", NULL, &d) && d == 0);
  CHECK(!lw_parse_double("", NULL, &d));
  CHECK(!lw_parse_double("12,5", NULL, &d));
  CHECK(!lw_parse_double("abc", NULL, &d));
  CHECK(!lw_parse_double("1.2.3", NULL, &d));
  CHECK(!lw_parse_double("1e", NULL, &d));
  CHECK(!lw_parse_double("nan", NULL, &d));
  const char *s = "45.61 // comment";
  CHECK(lw_parse_double(s, s + 5, &d) && d == 45.61);
  char n[64];
  lw_norm("LVF1 - Indianapolis Grand Prix 2007", n, sizeof n);
  CHECK(!strcmp(n, "lvf1indianapolisgrandprix2007"));
  lw_norm("SEBRING_12H_RC", n, sizeof n);
  CHECK(!strcmp(n, "sebring12hrc"));
  lw_norm("abcdef", n, 4);
  CHECK(!strcmp(n, "abc"));
}

static int warnings;
static void count_warn(void *ctx, const char *msg) { (void)ctx; (void)msg; warnings++; }

static void test_config(void) {
  lw_config c;
  lw_config_defaults(&c);
  CHECK(c.dry_run == 1 && c.update_s == 300 && !c.has_manual && !strcmp(c.geo_file, "rF2GeoData.xml"));
  warnings = 0;
  lw_config_apply_ini(&c,
    "\xEF\xBB\xBF; comment\r\n"
    "[General]\r\nDryRun = 0 ; live\r\nLogLevel=3\r\n"
    "[geolocation]\r\nLatitude=45.62\r\nLongitude=9.28\r\nTrackAlias = \"Monza GP\"\r\n"
    "[Weather]\r\nUpdateIntervalSeconds=10\r\nMaxRainPercent=80\r\nRainExponent=0.7\r\nUpdateWind=0\r\n"
    "[Weather]\r\nBogus=1\r\nTransitionSeconds=abc\r\n", count_warn, NULL);
  CHECK(c.dry_run == 0 && c.log_level == 3);
  CHECK(c.has_manual && c.manual_lat == 45.62 && c.manual_lon == 9.28);
  CHECK(!strcmp(c.track_alias, "Monza GP"));
  CHECK(c.update_s == 60);                 /* clamped */
  CHECK(NEAR(c.max_rain, 0.8) && NEAR(c.rain_exp, 0.7) && c.upd_wind == 0);
  CHECK(c.transition_s == 120);            /* invalid value ignored */
  CHECK(warnings == 3);                    /* clamped, unknown key, not a number */

  /* an override file can clear the manual coordinates; a half pair is rejected */
  lw_config_apply_ini(&c, "[Geolocation]\nLatitude=\nLongitude=\n", NULL, NULL);
  CHECK(!c.has_manual);
  warnings = 0;
  lw_config_apply_ini(&c, "[Geolocation]\nLatitude=45\n", count_warn, NULL);
  CHECK(!c.has_manual && warnings == 1);
  lw_config_apply_ini(&c, "[Geolocation]\nLatitude=95\nLongitude=9\n", NULL, NULL);
  CHECK(!c.has_manual);
}

static void test_tracks(void) {
  lw_config c;
  lw_geo g;
  lw_config_defaults(&c);
  CHECK(c.n_tracks == 0 && !lw_config_track(&c, "Monza", &g));
  warnings = 0;
  lw_config_apply_ini(&c,
    "[Tracks]\r\n"
    "Autodromo Nazionale Monza = 45.6156, 9.2811, 162 ; checked on the map\r\n"
    "SEBRING_12H_RC=27.4553,-81.347\r\n"
    "Bad1 = 45.6\r\n"                /* one number */
    "Bad2 = 95, 9\r\n"               /* latitude out of range */
    "Bad3 = 45, 9, high\r\n"         /* altitude not a number */
    "Bad4 = 1, 2, 3, 4\r\n"          /* too many values */
    " = 1, 2\r\n"                    /* no name */
    "--- = 1, 2\r\n", count_warn, NULL);   /* name without letters or digits */
  CHECK(c.n_tracks == 2 && warnings == 6);
  CHECK(lw_config_track(&c, "autodromo nazionale MONZA", &g) && g.lat == 45.6156 && g.lon == 9.2811 && g.has_alt && g.alt == 162);
  CHECK(lw_config_track(&c, "Sebring 12h RC", &g) && g.lat == 27.4553 && !g.has_alt);
  CHECK(!lw_config_track(&c, "Bad1", &g) && !lw_config_track(&c, "", &g));
  /* a per-profile file replaces an entry and removes another one with an empty value */
  lw_config_apply_ini(&c, "[tracks]\nSebring 12h RC = 27.45, -81.35\nAutodromo Nazionale Monza =\n", NULL, NULL);
  CHECK(c.n_tracks == 1 && lw_config_track(&c, "SEBRING_12H_RC", &g) && g.lat == 27.45);
  CHECK(!lw_config_track(&c, "Autodromo Nazionale Monza", &g));
  /* full table */
  lw_config_defaults(&c);
  char ini[64];
  warnings = 0;
  for (int i = 0; i <= LW_MAX_TRACKS; i++) {
    snprintf(ini, sizeof ini, "[Tracks]\nT%d = 1, 2\n", i);
    lw_config_apply_ini(&c, ini, count_warn, NULL);
  }
  CHECK(c.n_tracks == LW_MAX_TRACKS && warnings == 1);
}

static void test_provider(void) {
  lw_config c;
  lw_config_defaults(&c);
  CHECK(c.provider == LW_PROVIDER_OPENMETEO && !strcmp(lw_provider_name(c.provider), "Open-Meteo"));
  warnings = 0;
  lw_config_apply_ini(&c, "[Weather]\nProvider=ClimaCell\nApiKey = \"abc123\"\nUpdateIntervalSeconds=60\n", count_warn, NULL);
  CHECK(c.provider == LW_PROVIDER_TOMORROW && !strcmp(c.api_key, "abc123") && warnings == 0);
  lw_config_finish(&c, count_warn, NULL);
  CHECK(c.provider == LW_PROVIDER_TOMORROW && c.update_s == LW_TOMORROW_MIN_UPDATE_S && warnings == 1);
  lw_config_apply_ini(&c, "[Weather]\nProvider=Tomorrow.io\nApiKey=\n", NULL, NULL);
  lw_config_finish(&c, count_warn, NULL);
  CHECK(c.provider == LW_PROVIDER_OPENMETEO && warnings == 2);   /* no key: back to Open-Meteo */
  lw_config_apply_ini(&c, "[Weather]\nProvider=OpenWeather\n", count_warn, NULL);
  CHECK(c.provider == LW_PROVIDER_OPENMETEO && warnings == 3);
  lw_config_apply_ini(&c, "[Weather]\nProvider=tomorrow\nApiKey=k\nUpdateIntervalSeconds=600\n", NULL, NULL);
  lw_config_finish(&c, count_warn, NULL);
  CHECK(c.provider == LW_PROVIDER_TOMORROW && c.update_s == 600 && warnings == 3);
}

/* documented example of the realtime endpoint */
static const char *TM_OK =
  "{\"data\":{\"time\":\"2023-02-09T13:49:00Z\",\"values\":{\"cloudBase\":0.57,\"cloudCeiling\":0.57,\"cloudCover\":100,"
  "\"dewPoint\":0.88,\"freezingRainIntensity\":0.1,\"humidity\":96,\"precipitationProbability\":100,"
  "\"pressureSurfaceLevel\":1004.92,\"rainIntensity\":2.3,\"sleetIntensity\":0,\"snowIntensity\":0.5,\"temperature\":1.38,"
  "\"temperatureApparent\":-2.37,\"uvHealthConcern\":0,\"uvIndex\":0,\"visibility\":9.27,\"weatherCode\":4200,"
  "\"windDirection\":89.13,\"windGust\":6.31,\"windSpeed\":3.88}},"
  "\"location\":{\"lat\":45.6156,\"lon\":9.2811,\"name\":\"Monza\",\"type\":\"administrative\"}}";

static void test_tomorrow(void) {
  lw_obs o;
  char err[200];
  CHECK(lw_parse_tomorrow(TM_OK, &o, err, sizeof err) == 0);
  CHECK(!strcmp(o.time, "2023-02-09T13:49:00Z") && o.interval_s == 3600);
  CHECK(o.have == (LW_OBS_TEMP | LW_OBS_CLOUD | LW_OBS_WIND | LW_OBS_RAIN));
  CHECK(o.temp_c == 1.38 && o.cloud_pct == 100 && o.wind_ms == 3.88 && NEAR(o.rain_mm, 2.4) && o.showers_mm == 0);
  CHECK(o.humidity == 96 && o.wind_dir == 89.13 && NEAR(o.snow_cm, 0.05) && NEAR(o.precip_mm, 2.9));
  lw_config c;
  lw_config_defaults(&c);
  CHECK(NEAR(lw_rain_level(&o, &c), 0.24));    /* 2.4 mm/h of 10 */

  CHECK(lw_parse_tomorrow("{\"code\":401001,\"type\":\"Invalid Key\",\"message\":\"The method requires authentication but it was not presented or is invalid.\"}",
                          &o, err, sizeof err) == -2);
  CHECK(!strncmp(err, "Invalid Key: The method requires", 32));
  CHECK(lw_parse_tomorrow("{\"code\":429001,\"type\":\"Too Many Calls\"}", &o, err, sizeof err) == -2 && !strcmp(err, "Too Many Calls"));
  CHECK(lw_parse_tomorrow("<html>502</html>", &o, err, sizeof err) == -1);
  CHECK(lw_parse_tomorrow("{\"data\":{\"time\":\"x\"}}", &o, err, sizeof err) == -1);
  CHECK(lw_parse_tomorrow("{\"data\":{\"values\":{\"temperature\":null,\"cloudCover\":120}}}", &o, err, sizeof err) == -3);
  CHECK(lw_parse_tomorrow("{\"data\":{\"values\":{\"precipitationIntensity\":5}}}", &o, err, sizeof err) == 0);
  CHECK(o.have == LW_OBS_RAIN && o.rain_mm == 5);

  char path[1024];
  CHECK(lw_tomorrow_path(path, sizeof path, 45.61561, 9.28114, "aB3-_.~"));
  CHECK(!strcmp(path, "/v4/weather/realtime?location=45.6156,9.2811&units=metric&apikey=aB3-_.~"));
  CHECK(lw_tomorrow_path(path, sizeof path, -1, 2, "a b&c=d") && strstr(path, "apikey=a%20b%26c%3Dd"));
  CHECK(!lw_tomorrow_path(path, 30, 1, 1, "k"));
}

static const char *XML =
  "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<rF2TrackGeoData>\n  <TrackGeoData>\n"
  "    <rF2TrackData Name=\"SEBRING_12H_RC\">\n      <Longitude>-81.347</Longitude>\n"
  "      <Latitude>27.4553</Latitude>\n      <Altitude>0</Altitude>\n    </rF2TrackData>\n"
  "    <rF2TrackData Name=\"Spa &amp; Francorchamps\"><Latitude>50.437</Latitude><Longitude>5.971</Longitude></rF2TrackData>\n"
  "    <rF2TrackData Name=\"DUP\"><Latitude>1</Latitude><Longitude>2</Longitude></rF2TrackData>\n"
  "    <rF2TrackData Name=\"dup\"><Latitude>3</Latitude><Longitude>4</Longitude></rF2TrackData>\n"
  "    <rF2TrackData Name=\"SAME\"><Latitude>1</Latitude><Longitude>2</Longitude></rF2TrackData>\n"
  "    <rF2TrackData Name=\"same\"><Latitude>1.0</Latitude><Longitude>2.0</Longitude></rF2TrackData>\n"
  "    <rF2TrackData Name=\"BAD\"><Latitude>91</Latitude><Longitude>2</Longitude></rF2TrackData>\n"
  "  </TrackGeoData>\n</rF2TrackGeoData>\n";

static void test_xml(void) {
  lw_geo g;
  CHECK(lw_xml_lookup(XML, "sebring 12h rc", &g) == 1 && g.lat == 27.4553 && g.lon == -81.347 && g.has_alt && g.alt == 0);
  CHECK(lw_xml_lookup(XML, "Spa & Francorchamps", &g) == 1 && g.lat == 50.437 && !g.has_alt);
  CHECK(lw_xml_lookup(XML, "unknown", &g) == 0);
  CHECK(lw_xml_lookup(XML, "dup", &g) == -1);
  CHECK(lw_xml_lookup(XML, "same", &g) == 1 && g.lat == 1);
  CHECK(lw_xml_lookup(XML, "bad", &g) == 0);
  CHECK(lw_xml_lookup(XML, "", &g) == 0);
  CHECK(lw_xml_lookup(NULL, "x", &g) == 0);
  CHECK(lw_xml_lookup("<rF2TrackData Name=\"X\"><Latitude>1</Latitude>", "x", &g) == 0); /* truncated */
}

/* excerpt of a real .gdb (Brianza 1966, extracted from its MAS) */
static const char *GDB =
  "Brianza1966\r\n{\r\n  Filter Properties = RoadCourse 2005 OWC Brianza\r\n  Attrition = 30\r\n"
  "  TrackName = 1966 Brianza\r\n  EventName = 1966 Brianza\r\n  VenueName = Brianza\r\n"
  "  Location =  Brianza, Italy\r\n"
  "  Latitude = 45.61           // degs from Equator (range: -90 to 90, positive is Northern Hemisphere)\r\n"
  "  Longitude = 9.28           // degs from GMT (-180 to 180, positive is East)\r\n"
  "  Altitude = 188.0           // meters above sea level\r\n"
  "  TimezoneRelativeGMT = 1.0  // hours compared to Greenwich Mean Time\r\n}\r\n";

static void test_gdb(void) {
  lw_geo g;
  CHECK(lw_gdb_lookup(GDB, "Brianza1966", "1966 Brianza", &g) && g.lat == 45.61 && g.lon == 9.28 && g.has_alt && g.alt == 188);
  CHECK(lw_gdb_lookup(GDB, "x", "BRIANZA1966", &g));       /* section name */
  CHECK(lw_gdb_lookup(GDB, "brianza1966", "nothing", &g) == 0);
  CHECK(lw_gdb_lookup(GDB, "x", "Brianza", &g));           /* venue */
  CHECK(!lw_gdb_lookup("T\n{\n TrackName = T\n Latitude = 45\n}\n", "t", "t", &g)); /* no longitude */
  CHECK(!lw_gdb_lookup("T\n{\n TrackName = T\n LatitudeX = 45\n Longitude = 9\n}\n", "t", "t", &g));
}

static const char *OM_OK =
  "{\"latitude\":39.803448,\"longitude\":-86.244156,\"generationtime_ms\":0.11,\"utc_offset_seconds\":0,"
  "\"timezone\":\"GMT\",\"timezone_abbreviation\":\"GMT\",\"elevation\":222.0,\"current_units\":{\"time\":\"iso8601\","
  "\"interval\":\"seconds\",\"temperature_2m\":\"\xC2\xB0" "C\",\"relative_humidity_2m\":\"%\",\"precipitation\":\"mm\",\"rain\":\"mm\","
  "\"showers\":\"mm\",\"snowfall\":\"cm\",\"cloud_cover\":\"%\",\"wind_speed_10m\":\"m/s\",\"wind_direction_10m\":\"\xC2\xB0\"},"
  "\"current\":{\"time\":\"2026-12-02T21:30\",\"interval\":900,\"temperature_2m\":11.8,\"relative_humidity_2m\":76,"
  "\"precipitation\":0.60,\"rain\":0.50,\"showers\":0.10,\"snowfall\":0.00,\"cloud_cover\":100,\"wind_speed_10m\":2.52,"
  "\"wind_direction_10m\":180}}";

static void test_openmeteo(void) {
  lw_obs o;
  char err[128];
  CHECK(lw_parse_openmeteo(OM_OK, &o, err, sizeof err) == 0);
  CHECK(!strcmp(o.time, "2026-12-02T21:30") && o.interval_s == 900);
  CHECK(o.have == (LW_OBS_TEMP | LW_OBS_CLOUD | LW_OBS_WIND | LW_OBS_RAIN));
  CHECK(o.temp_c == 11.8 && o.cloud_pct == 100 && o.wind_ms == 2.52 && o.rain_mm == 0.5 && o.showers_mm == 0.1);
  CHECK(o.humidity == 76 && o.wind_dir == 180 && o.precip_mm == 0.6);

  CHECK(lw_parse_openmeteo("{\"error\":true,\"reason\":\"Latitude must be in range of -90 to 90\xC2\xB0. Given: 91.0.\"}", &o, err, sizeof err) == -2);
  CHECK(!strncmp(err, "Latitude must be", 16));
  CHECK(lw_parse_openmeteo("<html>502</html>", &o, err, sizeof err) == -1);
  CHECK(lw_parse_openmeteo("{\"current_units\":{}}", &o, err, sizeof err) == -1);
  CHECK(lw_parse_openmeteo("{\"current\":{\"temperature_2m\":null,\"cloud_cover\":120}}", &o, err, sizeof err) == -3);
  /* partial block: only temperature, interval missing -> 900 */
  CHECK(lw_parse_openmeteo("{\"current\":{\"temperature_2m\":-3.5}}", &o, err, sizeof err) == 0);
  CHECK(o.have == LW_OBS_TEMP && o.temp_c == -3.5 && o.interval_s == 900);
  /* only total precipitation */
  CHECK(lw_parse_openmeteo("{\"current\":{\"interval\":3600,\"precipitation\":2.0}}", &o, err, sizeof err) == 0);
  CHECK((o.have & LW_OBS_RAIN) && o.rain_mm == 2.0);

  char path[512];
  CHECK(lw_openmeteo_path(path, sizeof path, 39.7950842, -86.2339211));
  CHECK(strstr(path, "latitude=39.7951&longitude=-86.2339&current=temperature_2m,") != NULL);
  CHECK(strstr(path, "wind_speed_unit=ms") != NULL);
  CHECK(lw_openmeteo_path(path, sizeof path, -0.00004, 0.5) && strstr(path, "latitude=0.0000&longitude=0.5000"));
  CHECK(lw_openmeteo_path(path, sizeof path, -0.5, 0.5) && strstr(path, "latitude=-0.5000&"));
  CHECK(!lw_openmeteo_path(path, 20, 1, 1));
}

static void test_conversion(void) {
  lw_config c;
  lw_config_defaults(&c);
  lw_obs o;
  lw_parse_openmeteo(OM_OK, &o, NULL, 0);
  /* 0.6 mm in 15 min = 2.4 mm/h; 10 mm/h is 100 % */
  CHECK(NEAR(lw_rain_level(&o, &c), 0.24));
  c.rain_mult = 2;
  CHECK(NEAR(lw_rain_level(&o, &c), 0.48));
  c.rain_mult = 1;
  c.rain_exp = 0.5;
  CHECK(NEAR(lw_rain_level(&o, &c), sqrt(0.24)));
  c.rain_exp = 1;
  c.max_rain = 0.2;
  CHECK(NEAR(lw_rain_level(&o, &c), 0.2));
  c.max_rain = 1;
  o.rain_mm = 30;        /* 120 mm/h */
  CHECK(lw_rain_level(&o, &c) == 1.0);
  o.rain_mm = o.showers_mm = 0;
  CHECK(lw_rain_level(&o, &c) == 0);

  lw_parse_openmeteo(OM_OK, &o, NULL, 0);
  lw_wx cur = { 0, 0.2, 280, 1 };
  lw_wx t = lw_target(&o, &c, cur);
  CHECK(NEAR(t.temp_k, 284.95) && NEAR(t.cloud, 1.0) && NEAR(t.wind, 2.52) && NEAR(t.rain, 0.24));
  c.upd_temp = c.upd_wind = 0;
  t = lw_target(&o, &c, cur);
  CHECK(t.temp_k == 280 && t.wind == 1 && NEAR(t.cloud, 1.0));
  /* rain under a clear sky in the model: the clouds of the target follow the rain */
  o.cloud_pct = 10;
  t = lw_target(&o, &c, cur);
  CHECK(NEAR(t.cloud, 0.24) && NEAR(t.rain, 0.24));
}

static void test_steps(void) {
  lw_config c;
  lw_config_defaults(&c);     /* rain step 0.25, cloud step 0.35 */
  lw_wx cur = { 0, 0, 290, 2 }, target = { 1.0, 0.3, 285, 6 };
  /* dry and clear to heavy rain: clouds first, rain never above the clouds */
  int n = 0;
  for (lw_wx next; n < 20 && lw_wx_differs(cur, next = lw_step(cur, target, &c));) {
    CHECK(next.rain <= next.cloud + 1e-9 || next.rain <= cur.rain);
    CHECK(next.rain - cur.rain <= 0.25 + 1e-9 && fabs(next.cloud - cur.cloud) <= 0.35 + 1e-9);
    CHECK(next.temp_k == 285 && next.wind == 6);
    cur = next;
    n++;
  }
  CHECK(n == 4 && NEAR(cur.rain, 1.0) && NEAR(cur.cloud, 1.0));
  /* clouds stay at least at the rain level of the target */
  CHECK(NEAR(lw_step(cur, target, &c).cloud, 1.0));
  /* drying up */
  lw_wx dry = { 0, 0, 285, 6 };
  lw_wx s = lw_step(cur, dry, &c);
  CHECK(NEAR(s.rain, 0.75) && NEAR(s.cloud, 0.65));
  CHECK(!lw_wx_differs(dry, (lw_wx){ 0.004, 0.005, 285.05, 6.05 }));
  CHECK(lw_wx_differs(dry, (lw_wx){ 0.01, 0, 285, 6 }));

  /* dedicated server: temperature and wind follow, clouds keep reading 0 */
  lw_wx reported = { 0, 0, 293, 10 }, sent = { 0, 0.32, 282.95, 2.4 };
  unsigned stuck;
  lw_wx eff = lw_effective((lw_wx){ 0, 0, 282.95, 2.4 }, reported, sent, &stuck);
  CHECK(stuck == LW_WX_CLOUD && NEAR(eff.cloud, 0.32) && eff.temp_k == 282.95);
  CHECK(!lw_wx_differs(eff, lw_step(eff, (lw_wx){ 0, 0.32, 282.95, 2.4 }, &c)));   /* no endless re-sending */
  /* a field moving towards the change is used as reported */
  eff = lw_effective((lw_wx){ 0.1, 0.2, 290, 5 }, reported, (lw_wx){ 0.2, 0.4, 280, 2 }, &stuck);
  CHECK(stuck == 0 && eff.rain == 0.1 && eff.cloud == 0.2);
  /* nothing sent differs: nothing stuck */
  eff = lw_effective(reported, reported, reported, &stuck);
  CHECK(stuck == 0);
}

int main(void) {
  test_numbers();
  test_config();
  test_tracks();
  test_provider();
  test_xml();
  test_gdb();
  test_openmeteo();
  test_tomorrow();
  test_conversion();
  test_steps();
  printf("%d checks, %d failures\n", checks, failures);
  return failures != 0;
}
