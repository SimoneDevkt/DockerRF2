/* Test harness: plays the part of rF2 for rf2LiveWeather.dll (Windows or Wine).
 *
 *   harness.exe <dll> <scenario> [track] [+profile=<name>]
 *
 * scenarios:
 *   session   custom variables, Startup, session on <track>, scoring and AccessWeather for a simulated
 *             ten minutes of session time, a track change, EndSession, Shutdown
 *   abort     Startup and a session, then Shutdown while the first HTTPS request may be in progress;
 *             prints how long Shutdown took
 *   exports   only checks the exports and the object layout
 *
 * The plugin is called through the MSVC vtable layout declared in rf2abi.h, as rF2 does.
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <string.h>

#include "../src/rf2abi.h"

typedef const char *(__cdecl *name_fn)(void);
typedef int(__cdecl *int_fn)(void);
typedef void *(__cdecl *create_fn)(void);
typedef void(__cdecl *destroy_fn)(void *);

typedef void (*v_fn)(void *);
typedef void (*v_long_fn)(void *, long);
typedef bool (*b_fn)(void *);
typedef void (*scoring_fn)(void *, const rf2_scoring_info *);
typedef void (*env_fn)(void *, const rf2_environment_info *);
typedef bool (*weather_fn)(void *, double, rf2_weather_control *);
typedef bool (*getvar_fn)(void *, long, rf2_custom_variable *);
typedef void (*accvar_fn)(void *, rf2_custom_variable *);
typedef void (*varset_fn)(void *, rf2_custom_variable *, long, rf2_custom_setting *);

static void *obj, *po;
#define CALL(type, slot, ...) ((type)((rf2_plugin_header *)obj)->vtable[slot])(obj, ##__VA_ARGS__)

static rf2_scoring_info scoring;
static rf2_weather_control weather;

static void set_track(const char *track) {
  memset(&scoring, 0, sizeof scoring);
  snprintf(scoring.mTrackName, sizeof scoring.mTrackName, "%s", track);
  scoring.mSession = 1;
  scoring.mGameMode = 1;
  snprintf(scoring.mServerName, sizeof scoring.mServerName, "harness");
}

/* rF2's side of the weather: interpolates towards the last target like the real sim would */
static double t_start, t_end;
static rf2_weather_control from, to;
static void sim_weather(double et) {
  if (t_end <= t_start) return;
  double k = et >= t_end ? 1 : et <= t_start ? 0 : (et - t_start) / (t_end - t_start);
  weather.mRaining[1][1] = from.mRaining[1][1] + (to.mRaining[1][1] - from.mRaining[1][1]) * k;
  weather.mCloudiness = from.mCloudiness + (to.mCloudiness - from.mCloudiness) * k;
  weather.mAmbientTempK = from.mAmbientTempK + (to.mAmbientTempK - from.mAmbientTempK) * k;
  weather.mWindMaxSpeed = from.mWindMaxSpeed + (to.mWindMaxSpeed - from.mWindMaxSpeed) * k;
}

static int access(double et) {
  sim_weather(et);
  weather.mET = et;
  rf2_weather_control before = weather;
  if (!CALL(weather_fn, RF2_ACCESS_WEATHER, 1000.0, &weather)) {
    if (memcmp(&before, &weather, sizeof weather)) { printf("FAIL: weather changed but false returned\n"); return -1; }
    return 0;
  }
  printf("ET %6.1f: target at ET %.1f rain %.3f clouds %.3f temp %.2f K wind %.2f\n", et, weather.mET,
         weather.mRaining[1][1], weather.mCloudiness, weather.mAmbientTempK, weather.mWindMaxSpeed);
  for (int i = 0; i < 9; i++) if ((&weather.mRaining[0][0])[i] != weather.mRaining[1][1]) { printf("FAIL: rain nodes differ\n"); return -1; }
  from = before;
  to = weather;
  t_start = et;
  t_end = weather.mET;
  weather = before;   /* the sim reports the interpolated value from now on */
  return 1;
}

/* Runs `seconds` of session time at 5 scoring updates per second (real time compressed), with a real
 * sleep while waiting for the network. */
static int run_session(double *et, double seconds, int wait_target_ms) {
  int applied = 0;
  DWORD t0 = GetTickCount();
  while (wait_target_ms > 0 && GetTickCount() - t0 < (DWORD)wait_target_ms) {
    scoring.mCurrentET = *et;
    CALL(scoring_fn, RF2_UPDATE_SCORING, &scoring);
    int r = access(*et);
    if (r < 0) return -1;
    if (r) { applied++; break; }
    Sleep(200);
  }
  for (double end = *et + seconds; *et < end; *et += 0.2) {
    scoring.mCurrentET = *et;
    CALL(scoring_fn, RF2_UPDATE_SCORING, &scoring);
    int r = access(*et);
    if (r < 0) return -1;
    applied += r;
  }
  return applied;
}

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: harness <dll> <session|abort|exports> [track]\n"); return 2; }
  const char *track = argc > 3 && argv[3][0] != '+' ? argv[3] : "1966 Brianza";
  HMODULE dll = LoadLibraryA(argv[1]);
  if (!dll) { printf("FAIL: LoadLibrary %s: %lu\n", argv[1], GetLastError()); return 1; }
  name_fn get_name = (name_fn)(void *)GetProcAddress(dll, "GetPluginName");
  int_fn get_type = (int_fn)(void *)GetProcAddress(dll, "GetPluginType");
  int_fn get_version = (int_fn)(void *)GetProcAddress(dll, "GetPluginVersion");
  create_fn create = (create_fn)(void *)GetProcAddress(dll, "CreatePluginObject");
  destroy_fn destroy = (destroy_fn)(void *)GetProcAddress(dll, "DestroyPluginObject");
  if (!get_name || !get_type || !get_version || !create || !destroy) { printf("FAIL: missing exports\n"); return 1; }
  printf("plugin \"%s\", type %d, version %d\n", get_name(), get_type(), get_version());
  if (get_type() != RF2_PO_INTERNALS || get_version() != RF2_PLUGIN_VERSION) { printf("FAIL: type/version\n"); return 1; }
  /* like rF2: the export returns a PluginObject *, virtual calls use it minus 8 (see rf2abi.h) */
  po = create();
  if (!po) { printf("FAIL: CreatePluginObject\n"); return 1; }
  *(void **)po = (void *)0x1234;                        /* inline PluginObject::SetInfo() */
  obj = (char *)po - RF2_PLUGIN_OBJECT_OFFSET;
  if (((rf2_plugin_header *)obj)->mInfo != (void *)0x1234) { printf("FAIL: object layout\n"); return 1; }
  if (!strcmp(argv[2], "exports")) { destroy(po); printf("OK exports\n"); return 0; }

  /* startup sequence */
  rf2_custom_variable var;
  for (long i = 0; i < 8; i++) {
    memset(&var, 0, sizeof var);
    if (!CALL(getvar_fn, RF2_GET_CUSTOM_VARIABLE, i, &var)) break;
    printf("custom variable %ld: %s = %ld (%ld settings)", i, var.mCaption, var.mCurrentSetting, var.mNumSettings);
    for (long s = 0; s < var.mNumSettings; s++) {
      rf2_custom_setting set = { "" };
      CALL(varset_fn, RF2_GET_CUSTOM_VARIABLE_SETTING, &var, s, &set);
      printf(" [%ld] %s", s, set.mName);
    }
    printf("\n");
    CALL(accvar_fn, RF2_ACCESS_CUSTOM_VARIABLE, &var);
  }
  CALL(v_long_fn, RF2_STARTUP, 1134000L);
  rf2_environment_info env = { { "UserData\\", "UserData\\harness\\CustomPluginVariables.JSON" }, { 0 } };
  CALL(env_fn, RF2_SET_ENVIRONMENT, &env);
  printf("wants scoring %d, wants weather %d\n", CALL(b_fn, RF2_WANTS_SCORING), CALL(b_fn, RF2_WANTS_WEATHER_ACCESS));
  CALL(v_fn, RF2_LOAD);
  CALL(v_fn, RF2_START_SESSION);
  set_track(track);
  weather.mCloudiness = 0;
  weather.mAmbientTempK = 298.15;
  weather.mWindMaxSpeed = 0;
  double et = 0;

  if (!strcmp(argv[2], "abort")) {
    scoring.mCurrentET = et;
    CALL(scoring_fn, RF2_UPDATE_SCORING, &scoring);
    Sleep(40);                                            /* the worker is in DNS/TLS now */
    DWORD t0 = GetTickCount();
    CALL(v_fn, RF2_SHUTDOWN);
    printf("shutdown took %lu ms\n", GetTickCount() - t0);
    destroy(po);
    FreeLibrary(dll);
    printf("OK abort\n");
    return 0;
  }

  /* first target: wait up to 30 s of real time for the HTTPS answer, then 10 min of session time */
  int n1 = run_session(&et, 600, 30000);
  printf("steps applied on %s: %d\n", track, n1);
  if (n1 < 0) return 1;

  /* track change in the same session: the old target must not be applied to the new track */
  const char *second = argc > 4 && argv[4][0] != '+' ? argv[4] : "LVF1 - Indianapolis Grand Prix 2007";
  set_track(second);
  int n2 = run_session(&et, 300, 30000);
  printf("steps applied on %s: %d\n", second, n2);
  if (n2 < 0) return 1;

  CALL(v_fn, RF2_END_SESSION);
  /* after the session: no change allowed */
  if (access(et + 1000) != 0) { printf("FAIL: weather changed outside a session\n"); return 1; }
  CALL(v_fn, RF2_UNLOAD);
  CALL(v_fn, RF2_SHUTDOWN);
  destroy(po);
  FreeLibrary(dll);
  printf("OK session\n");
  return 0;
}
