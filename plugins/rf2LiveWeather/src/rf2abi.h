/* rFactor 2 Internals Plugin interface (version 07) as seen from C.
 *
 * rF2 is built with MSVC and talks to plugins through a C++ object whose first field is a pointer to
 * a table of virtual functions. GCC/MinGW lays out C++ vtables differently (a virtual destructor
 * takes two slots instead of one), so the object and its table are declared here by hand with the
 * MSVC layout: 50 slots in declaration order, `this` as the first argument (Windows x64 has a single
 * calling convention). The order was checked against the vtable of a plugin built with MSVC.
 *
 * Only the structures this plugin reads or writes are declared, with the field offsets checked at
 * compile time. rF2 packs them with #pragma pack(4).
 */
#ifndef RF2ABI_H
#define RF2ABI_H

#include <stddef.h>
#include <stdbool.h>

#define RF2_PO_INTERNALS 3      /* PluginObjectType: internals plugin */
#define RF2_PLUGIN_VERSION 7    /* GetPluginVersion(): object implements the V07 interface */

#pragma pack(push, 4)

typedef struct { double x, y, z; } rf2_vect3;

typedef struct {
  char mTrackName[64];          /* current track name */
  long mSession;                /* 0 testday, 1-4 practice, 5-8 qualifying, 9 warmup, 10-13 race */
  double mCurrentET;            /* current session time */
  double mEndET;
  long mMaxLaps;
  double mLapDist;
  char *mResultsStream;
  long mNumVehicles;
  unsigned char mGamePhase;
  signed char mYellowFlagState;
  signed char mSectorFlag[3];
  unsigned char mStartLight;
  unsigned char mNumRedLights;
  bool mInRealtime;
  char mPlayerName[32];
  char mPlrFileName[64];
  double mDarkCloud;            /* 0.0-1.0 */
  double mRaining;              /* 0.0-1.0 */
  double mAmbientTemp;          /* Celsius */
  double mTrackTemp;            /* Celsius */
  rf2_vect3 mWind;
  double mMinPathWetness;
  double mMaxPathWetness;
  unsigned char mGameMode;      /* 1 server, 2 client, 3 server and client */
  bool mIsPasswordProtected;
  unsigned short mServerPort;
  unsigned long mServerPublicIP;
  long mMaxPlayers;
  char mServerName[32];
  float mStartET;
  double mAvgPathWetness;
  unsigned char mExpansion[200];
  void *mVehicle;
} rf2_scoring_info;

typedef struct {
  double mET;                   /* session time at which these values should be reached */
  double mRaining[3][3];        /* 0.0-1.0; only [1][1] (track origin) is implemented by rF2 */
  double mCloudiness;           /* 0.0 clear - 1.0 dark */
  double mAmbientTempK;         /* Kelvin */
  double mWindMaxSpeed;         /* m/s */
  bool mApplyCloudinessInstantly;
  bool mUnused1, mUnused2, mUnused3;
  unsigned char mExpansion[508];
} rf2_weather_control;

typedef struct {
  const char *mPath[16];        /* [0] UserData folder, [1] CustomPluginVariables.JSON, [2] latest results */
  unsigned char mExpansion[256];
} rf2_environment_info;

typedef struct {
  char mCaption[128];
  long mNumSettings;
  long mCurrentSetting;
  unsigned char mExpansion[256];
} rf2_custom_variable;

typedef struct {
  char mName[128];
} rf2_custom_setting;

#pragma pack(pop)

_Static_assert(sizeof(long) == 4, "Windows LLP64 expected");
_Static_assert(offsetof(rf2_scoring_info, mSession) == 64, "ScoringInfoV01 layout");
_Static_assert(offsetof(rf2_scoring_info, mCurrentET) == 68, "ScoringInfoV01 layout");
_Static_assert(offsetof(rf2_scoring_info, mRaining) == 220, "ScoringInfoV01 layout");
_Static_assert(offsetof(rf2_scoring_info, mGameMode) == 284, "ScoringInfoV01 layout");
_Static_assert(offsetof(rf2_scoring_info, mServerName) == 296, "ScoringInfoV01 layout");
_Static_assert(offsetof(rf2_scoring_info, mVehicle) == 540, "ScoringInfoV01 layout");
_Static_assert(offsetof(rf2_weather_control, mCloudiness) == 80, "WeatherControlInfoV01 layout");
_Static_assert(offsetof(rf2_weather_control, mApplyCloudinessInstantly) == 104, "WeatherControlInfoV01 layout");
_Static_assert(sizeof(rf2_weather_control) == 616, "WeatherControlInfoV01 layout");
_Static_assert(sizeof(rf2_environment_info) == 384, "EnvironmentInfoV01 layout");
_Static_assert(offsetof(rf2_custom_variable, mCurrentSetting) == 132, "CustomVariableV01 layout");

/* Slots of the V07 vtable, in MSVC order. Slots this plugin does not implement point to stubs. */
enum {
  RF2_DTOR,                     /* scalar deleting destructor: void *(this, unsigned flags) */
  RF2_STARTUP,                  /* void (this, long version) */
  RF2_SHUTDOWN,
  RF2_LOAD,
  RF2_UNLOAD,
  RF2_START_SESSION,
  RF2_END_SESSION,
  RF2_ENTER_REALTIME,
  RF2_EXIT_REALTIME,
  RF2_WANTS_SCORING,            /* bool (this) */
  RF2_UPDATE_SCORING,           /* void (this, const ScoringInfoV01 *) */
  RF2_WANTS_TELEMETRY,          /* long (this) */
  RF2_UPDATE_TELEMETRY,
  RF2_WANTS_GRAPHICS,           /* bool (this) */
  RF2_UPDATE_GRAPHICS,
  RF2_REQUEST_COMMENTARY,       /* bool */
  RF2_HAS_HARDWARE_INPUTS,      /* bool */
  RF2_UPDATE_HARDWARE,
  RF2_ENABLE_HARDWARE,
  RF2_DISABLE_HARDWARE,
  RF2_CHECK_HW_CONTROL,         /* bool */
  RF2_FORCE_FEEDBACK,           /* bool */
  RF2_ERROR,                    /* void (this, const char *) */
  RF2_SET_PHYSICS_OPTIONS,      /* V02 */
  RF2_WANTS_TO_VIEW_VEHICLE,    /* V03, unsigned char */
  RF2_UPDATE_GRAPHICS_V02,
  RF2_WANTS_TO_DISPLAY_MESSAGE, /* bool */
  RF2_SET_ENVIRONMENT,          /* V04: void (this, const EnvironmentInfoV01 *) */
  RF2_INIT_SCREEN,              /* V05 */
  RF2_UNINIT_SCREEN,
  RF2_DEACTIVATE_SCREEN,
  RF2_REACTIVATE_SCREEN,
  RF2_RENDER_BEFORE_OVERLAYS,
  RF2_RENDER_AFTER_OVERLAYS,
  RF2_PRE_RESET,
  RF2_POST_RESET,
  RF2_INIT_CUSTOM_CONTROL,      /* bool */
  RF2_WANTS_WEATHER_ACCESS,     /* V06: bool (this) */
  RF2_ACCESS_WEATHER,           /* bool (this, double trackNodeSize, WeatherControlInfoV01 *) */
  RF2_THREAD_STARTED,
  RF2_THREAD_STOPPING,
  RF2_GET_CUSTOM_VARIABLE,      /* V07: bool (this, long i, CustomVariableV01 *) */
  RF2_ACCESS_CUSTOM_VARIABLE,   /* void (this, CustomVariableV01 *) */
  RF2_GET_CUSTOM_VARIABLE_SETTING, /* void (this, CustomVariableV01 *, long i, CustomSettingV01 *) */
  RF2_WANTS_MULTI_SESSION_RULES,/* bool */
  RF2_ACCESS_MULTI_SESSION_RULES,
  RF2_WANTS_TRACK_RULES,        /* bool */
  RF2_ACCESS_TRACK_RULES,
  RF2_WANTS_PIT_MENU,           /* bool */
  RF2_ACCESS_PIT_MENU,
  RF2_VTABLE_SLOTS
};
_Static_assert(RF2_VTABLE_SLOTS == 50, "InternalsPluginV07 has 50 virtual functions");
_Static_assert(RF2_ACCESS_WEATHER == 38, "AccessWeather slot");

/* The plugin object as MSVC lays it out: vtable pointer, then the PluginObject base (just mInfo, which
 * rF2 writes directly with the inline SetInfo). Plugin state follows.
 *
 * PluginObject has no virtual functions, so it sits at offset 8, after the vtable pointer. The
 * exports pass a PluginObject *: CreatePluginObject() must return the address of mInfo (object + 8),
 * as the C++ conversion does, and DestroyPluginObject() receives that address back. rF2 converts it
 * to InternalsPlugin * by subtracting 8 before calling virtual functions. (Returning the start of the
 * object makes rF2 read the vtable 8 bytes too early and crash right after loading the plugin.) */
typedef struct rf2_plugin_header {
  void *const *vtable;
  void *mInfo;
} rf2_plugin_header;

#define RF2_PLUGIN_OBJECT_OFFSET offsetof(rf2_plugin_header, mInfo)
_Static_assert(RF2_PLUGIN_OBJECT_OFFSET == 8, "PluginObject base after the vtable pointer");

#endif
