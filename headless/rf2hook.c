/*
 * rf2hook: DLL loaded into "rFactor2 Dedicated.exe" in place of steam_api64.dll.
 * Every Steam function is forwarded to the original (steam_api64_rf2o.dll, see steam_api64.def).
 *
 * What it does (only if the exe build and the bytes to modify are exactly the expected ones):
 *  - start without a window (+ui=NONE): in that mode nobody fills the event list
 *    (in WIN32 ReconfigureServer fills it from the "Selected Events" list box) and the server exits.
 *    We hook the function that prepares the event and, if the list is empty, fill it with the
 *    events of RF2_EVENTS using the engine's own functions. The rotation stays the native one.
 *    It works without an X display too.
 *  - optionally skips the track meshes (RF2HOOK_NOGFX), runs admin commands and chat through a local
 *    control channel (ctl.c) and rewrites the WebUI classpath (RF2HOOK_JAR).
 *
 * Environment variables:
 *  RF2_EVENTS      event rotation (EventName field of the .gdb files), separated by '|'
 *  RF2HOOK_OFF=1   changes nothing (only the steam_api64 proxy is left)
 *  RF2HOOK_LOG     log file name (default rf2hook.log)
 *  RF2HOOK_JAR     JVM classpath instead of Bin/rFactor2.jar (OSGi cache per server)
 *  RF2HOOK_NET_NONALERTABLE=0|1  override the ISI network wait's legacy alertable policy
 *  RF2HOOK_NET_RECV_MAX=<n>      cap UDP datagrams drained per ISI pass (0=off, 1-1024)
 *  RF2HOOK_NET_GSN_CACHE=1       cache getsockname() on the ISI UDP receive path
 *  RF2HOOK_PACING_STATS=1  log aggregate timing at the ISI network wait
 *  RF2HOOK_IOCP_RELAY=1    serve the Boost.Asio IOCP polls from a relay thread (Wine CPU)
 *  RF2HOOK_FAST_MUTEX=1    ISI networking mutexes as user-space locks (Wine CPU)
 *  RF2HOOK_NETCHECK_S=<s>  seconds between the Internet connectivity checks (default 1)
 *  RF2HOOK_MAIN_BATCH_MS=<ms>  main loop wakes up at most every <ms> and runs the ticks due
 *  RF2HOOK_THREAD_NAMES=1  name the threads (visible as Linux thread names under Wine)
 *
 * Log: <installation>\UserData\Log\<RF2HOOK_LOG>
 */
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <tlhelp32.h>
#include <ctype.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "pacing.h"

/* ---------- log ---------- */
static HANDLE g_log = INVALID_HANDLE_VALUE;
static char g_log_dir[MAX_PATH * 2];

const char *rf2_log_dir(void) { return g_log_dir; }

static void log_open(void) {
  char path[MAX_PATH * 2];
  DWORD n = GetModuleFileNameA(NULL, path, MAX_PATH);
  if (!n) return;
  /* ...\Bin64\rFactor2 Dedicated.exe -> ...\UserData\Log\rf2hook.log */
  for (int up = 0; up < 2; up++) {
    char *s = strrchr(path, '\\');
    if (!s) return;
    *s = 0;
  }
  strcat(path, "\\UserData\\Log");
  strcpy(g_log_dir, path);
  /* RF2HOOK_LOG: log file name (name only, same folder). With several servers on the same
   * installation the manager gives one per profile, otherwise they would overwrite each other. */
  char name[64];
  DWORD k = GetEnvironmentVariableA("RF2HOOK_LOG", name, sizeof name);
  if (!k || k >= sizeof name || strpbrk(name, "\\/:")) strcpy(name, "rf2hook.log");
  strcat(path, "\\");
  strcat(path, name);
  g_log = CreateFileA(path, GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
}

void rf2_log(const char *fmt, ...) {
  char buf[1024];
  SYSTEMTIME t;
  GetLocalTime(&t);
  int k = snprintf(buf, sizeof buf, "%02d:%02d:%02d.%03d ", t.wHour, t.wMinute, t.wSecond, t.wMilliseconds);
  va_list ap;
  va_start(ap, fmt);
  k += vsnprintf(buf + k, sizeof buf - k - 2, fmt, ap);
  va_end(ap);
  if (k > (int)sizeof buf - 3) k = sizeof buf - 3;
  buf[k++] = '\r';
  buf[k++] = '\n';
  OutputDebugStringA(buf);
  if (g_log != INVALID_HANDLE_VALUE) {
    DWORD w;
    WriteFile(g_log, buf, k, &w, NULL);
  }
}

#define logf_ rf2_log
void alloc_prof_install(void);

/* ---------- description of the supported builds ---------- */
typedef struct {
  DWORD rva;
  BYTE bytes[8]; /* expected first bytes: if they do not match the function is not used */
} Fn;

typedef struct {
  const char *name;
  DWORD timestamp, size_of_image;
  /* function preparing the event (NetCommDedicated.cpp, "Dedicated server prepping event: %s") */
  DWORD prep_rva;
  BYTE prep_bytes[15];  /* prologue copied into the trampoline: must be position independent */
  DWORD list_off;       /* list of the selected events in the NetComm object: {head, ?, current} */
  Fn lookup;            /* void *lookup(void *, const char *EventName, char) -> track descriptor */
  Fn op_new;            /* operator new(size) */
  Fn assign;            /* void assign(ISIString *dst, const char *src) */
  Fn push;              /* void push_back(list, ISIString *) */
  Fn first;             /* void *first(list): current = head */
  /* GMT mesh loader: int load(obj, const char *file, void *, void *, int, uint32 flags).
   * 0 = ok, -1 = fatal error for the scene, -2 = instance dropped (the parser goes on) */
  DWORD gmt_rva;
  BYTE gmt_bytes[15];
  DWORD scene_ret_rva;  /* return address of the call from the .scn instance parser */
  BYTE scene_call[5];   /* the call itself, as a check */
  uint32_t flag_hat, flag_coll; /* HATTARGET and COLLTARGET bits in the instance flags */
  /* instance name: the instance parser gets it in rdx and saves it at [entry_rsp+0x10];
   * at the call, entry_rsp = rsp + frame (fixed pushes and sub rsp, checked through the bytes) */
  DWORD parser_rva;
  BYTE parser_frame_bytes[18];
  DWORD parser_frame_off;   /* offset of the bytes above from parser_rva */
  DWORD parser_frame;       /* entry_rsp - rsp at the time of the call */
  /* admin commands: dispatcher void cmd(void *unused, const int cmd[8]) that queues the command
   * (cmd[0] = type, cmd[1] = slot). It is what the buttons of the WIN32 window call. */
  Fn dispatch;
  /* outgoing chat: global "message to send" string protected by a critical section; the Send
   * Chat button assigns it and the main loop sends it. Check: the two lea instructions of the
   * button code pointing to the cs and the string (lea rva, expected bytes, 7 bytes). */
  DWORD chat_str_rva, chat_cs_rva;
  DWORD chat_lea_cs_rva, chat_lea_str_rva;
  BYTE chat_lea_cs[7], chat_lea_str[7];
  /* CPU pacing (Wine): networking thread 0x5c74a0 calls SleepEx(0|1, TRUE) at 0x5c760e (~1000 Hz,
   * forcing a wineserver IPC round-trip per call because bAlertable=TRUE); main loop spins on
   * Sleep(0) at 0x4b0ac5. Both are hooked through the IAT, restricted to those exact return RVAs. */
  DWORD iat_sleepex_rva, net_sleepex_call_rva;
  BYTE net_sleepex_call[6];
  DWORD iat_sleep_rva, main_spin_call_rva;
  BYTE main_spin_call[6];
  /* Boost.Asio win_iocp_io_context: do_one() (0x858c0) polls the port with a zero timeout once per
   * main-loop tick (call at 0x85a30); shutdown() (0x85510) drains it with a timeout (call at 0x8567c) */
  DWORD iat_gqcs_rva, iocp_poll_call_rva;
  BYTE iocp_poll_call[6];
  DWORD iocp_drain_call_rva;
  BYTE iocp_drain_call[6];
  DWORD iat_closehandle_rva, iat_createthread_rva;
  /* ISI networking locks: three small classes wrap an anonymous kernel mutex (CreateMutexA(sa, FALSE,
   * NULL)) with lock(timeout) / trylock / unlock methods. Calls of CreateMutexA, WaitForSingleObject
   * and ReleaseMutex at these sites (each an `ff 15` call through the IAT slot, checked) */
  DWORD iat_createmutexa_rva, iat_wfso_rva, iat_releasemutex_rva;
  DWORD mutex_create_call[3], mutex_wait_call[5], mutex_release_call[3];
  /* static CRT _beginthreadex: its CreateThread call, and the offset of the thread routine in the
   * _tiddata block it passes as the parameter (thread names only) */
  DWORD crt_thread_call_rva, crt_initaddr_off;
  DWORD netcheck_sleep_call_rva; /* Sleep(1000) of the Internet connectivity test thread */
  DWORD main_sleep_call_rva;     /* main loop Sleep(time to the next tick) */
  /* ISI UDP receive path (0x5cc6e0): unbounded recvfrom() drain loop at 0x5cc8ee and
   * per-packet getsockname() at 0x5cdd34 (0x5cdcf0), both called only from 0x5c74a0 */
  DWORD iat_recvfrom_rva, net_recvfrom_call_rva;
  DWORD iat_getsockname_rva, net_getsockname_call_rva;
  DWORD iat_closesocket_rva, iat_bind_rva;
} Build;

/* Addresses found with headless/tools/pe_find.py starting from ReconfigureServer (1134: 0x1404adfe0),
 * which in WIN32 mode fills the list from the "Selected Events" list box with the same sequence. */
static const Build BUILDS[] = {
  {
    "1134", 0x655b80d6, 0x411b000,
    0x4b2270, {0x48, 0x8b, 0xc4, 0x55, 0x41, 0x54, 0x41, 0x55, 0x41, 0x56, 0x41, 0x57, 0x48, 0x8b, 0xec},
    0x80,
    {0x4058f0, {0x48, 0x89, 0x5c, 0x24, 0x08, 0x48, 0x89, 0x6c}},
    {0x2b4b4c, {0x40, 0x53, 0x48, 0x83, 0xec, 0x40, 0x48, 0x8b}},
    {0x597480, {0x48, 0x89, 0x5c, 0x24, 0x08, 0x48, 0x89, 0x74}},
    {0x005fe0, {0x48, 0x89, 0x5c, 0x24, 0x10, 0x56, 0x48, 0x83}},
    {0x0048b0, {0x48, 0x8b, 0x01, 0x48, 0x89, 0x41, 0x10, 0x48}},
    /* GMT loader 0x15bae0 ("Error loading mesh file %s to memory"); called by the instance
     * parser 0x1bdee0 (INSTANCE, MESHFILE, HATTARGET, COLLTARGET) with the call at 0x1bf1cc */
    0x15bae0, {0x48, 0x8b, 0xc4, 0x4c, 0x89, 0x48, 0x20, 0x4c, 0x89, 0x40, 0x18, 0x48, 0x89, 0x50, 0x10},
    0x1bf1d1, {0xe8, 0x0f, 0xc9, 0xf9, 0xff},
    1u << 22, 1u << 20,
    /* instance parser: push rbp/rbx/rsi/rdi; lea rbp,[rax-0x598]; sub rsp,0x678 */
    0x1bdee0, {0x55, 0x53, 0x56, 0x57, 0x48, 0x8d, 0xa8, 0x68, 0xfa, 0xff, 0xff, 0x48, 0x81, 0xec, 0x78, 0x06, 0x00, 0x00},
    0x13, 0x20 + 0x678,
    /* dispatcher 0x4b5de0 (called from 0x809a0.. with types 1,3,4,5,8 and by the window) */
    {0x4b5de0, {0x40, 0x53, 0x48, 0x83, 0xec, 0x20, 0x48, 0x8d}},
    /* chat: Send Chat button in the window handler 0x4a7330 */
    0xb081a0, 0xb081b0,
    0x4a762e, 0x4a763f,
    {0x48, 0x8d, 0x0d, 0x7b, 0x0b, 0x66, 0x00}, {0x48, 0x8d, 0x0d, 0x5a, 0x0b, 0x66, 0x00},
    /* CPU pacing: SleepEx IAT 0x799398 called at 0x5c760e; Sleep IAT 0x799168 called at 0x4b0ac5 */
    0x799398, 0x5c760e, {0xff, 0x15, 0x84, 0x1d, 0x1d, 0x00},
    0x799168, 0x4b0ac5, {0xff, 0x15, 0x9d, 0x86, 0x2e, 0x00},
    0x799328, 0x85a30, {0xff, 0x15, 0xf2, 0x38, 0x71, 0x00},
    0x8567c, {0xff, 0x15, 0xa6, 0x3c, 0x71, 0x00},
    /* CloseHandle IAT, CreateThread IAT (9 call sites in the exe) */
    0x799210, 0x799310,
    /* ISI locks: classes A (ctor 0xc3e80, handle +0x30), B (0xc4390, +0x28), C (0xc4430, +0x58) */
    0x7992c0, 0x7991f0, 0x799390,
    {0xc3ec0, 0xc43d0, 0xc4470},
    {0xc3795, 0xc37d2, 0xc3b25, 0xc3b62, 0xc3c12},
    {0xc3813, 0xc3ba3, 0xc3c53},
    /* _beginthreadex 0x2c0a30: CreateThread(…, _threadstartex 0x2c0bdc, ptd) at 0x2c0adc, ptd+0x90 = routine */
    0x2c0adc, 0x90,
    0x4b07b6,
    0x4b0a8e,
    /* WS2_32 IAT slots and ISI UDP receive call sites */
    0x799ad8, 0x5cc8ee,
    0x799b30, 0x5cdd34,
    0x799a58, 0x799a50,
  },
};

static const Build *g_build;
static uintptr_t g_base;

/* ---------- generic hook: absolute jmp + trampoline ---------- */
static void write_abs_jmp(BYTE *at, const void *dest) {
  at[0] = 0xFF; /* jmp qword ptr [rip+0] */
  at[1] = 0x25;
  *(uint32_t *)(at + 2) = 0;
  *(uint64_t *)(at + 6) = (uint64_t)(uintptr_t)dest;
}

static void *hook(uintptr_t target, size_t stolen, const void *replacement) {
  BYTE *tr = VirtualAlloc(NULL, 64, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE);
  if (!tr) return NULL;
  memcpy(tr, (void *)target, stolen);
  write_abs_jmp(tr + stolen, (void *)(target + stolen));
  DWORD old;
  if (!VirtualProtect((void *)target, stolen, PAGE_EXECUTE_READWRITE, &old)) return NULL;
  write_abs_jmp((BYTE *)target, replacement);
  for (size_t i = 14; i < stolen; i++) ((BYTE *)target)[i] = 0xCC;
  VirtualProtect((void *)target, stolen, old, &old);
  FlushInstructionCache(GetCurrentProcess(), (void *)target, stolen);
  return tr;
}

/* ---------- start without a window: event rotation ---------- */
typedef uint64_t (*prep_fn)(void *self, void *a2, void *a3, void *a4);
typedef void *(*lookup_fn)(void *unused, const char *event_name, char select);
typedef void *(*new_fn)(size_t size);
typedef void (*assign_fn)(void *dst, const char *src);
typedef void (*push_fn)(void *list, void *item);
typedef void *(*first_fn)(void *list);
static prep_fn g_prep_orig;
/* set while the event is prepared, i.e. while the track scene is loaded (main thread) */
static volatile int g_scene_loading;
#define GAME(T, f) ((T)(g_base + g_build->f.rva))

#define MAX_EVENTS 32
static char g_events_buf[4096];
static const char *g_events[MAX_EVENTS];
static int g_nevents;

/* Fills the event list like ReconfigureServer does with the WIN32 window list box.
 * Afterwards the rotation (next event at the end of the weekend) is the server's native one. */
static void fill_event_list(void *self) {
  void *list = (BYTE *)self + g_build->list_off;
  int added = 0;
  for (int i = 0; i < g_nevents; i++) {
    void *track = GAME(lookup_fn, lookup)(NULL, g_events[i], 0);
    if (!track) {
      logf_("event \"%s\": EventName not found in the loaded mod, ignored", g_events[i]);
      continue;
    }
    BYTE *item = GAME(new_fn, op_new)(0x10);
    if (!item) break;
    *(void **)item = NULL;          /* empty ISIString: {char *, int len = -1} */
    *(int32_t *)(item + 8) = -1;
    GAME(assign_fn, assign)(item, (const char *)track + 0x100);
    GAME(push_fn, push)(list, item);
    logf_("event added to the list: \"%s\" -> \"%s\"", g_events[i], *(const char **)item);
    added++;
  }
  if (added) GAME(first_fn, first)(list);
  logf_("event list: %d of %d", added, g_nevents);
}

static void gmt_report(void);

static uint64_t prep_hook(void *self, void *a2, void *a3, void *a4) {
  void *head = *(void **)((BYTE *)self + g_build->list_off);
  if (!head) fill_event_list(self);
  g_scene_loading = 1;
  uint64_t r = g_prep_orig(self, a2, a3, a4);
  g_scene_loading = 0;
  logf_("event preparation: %s", (r & 0xff) ? "ok" : "FAILED");
  gmt_report();
  return r;
}

/* ---------- no track meshes ----------
 * The server does not draw and in multiplayer the physics runs on the clients (verified on track):
 * the .scn instances are not needed even for collision (COLLTARGET) or surface (HATTARGET). Only
 * those the engine looks up by name are kept (must_keep). For the others the loader returns -2, the
 * same value it uses for an unreadable mesh: the parser skips the instance and goes on.
 */
typedef int (*gmt_fn)(void *obj, const char *file, void *a3, void *a4, int a5, uint32_t flags);
static gmt_fn g_gmt_orig;
static volatile LONG g_gmt_loaded, g_gmt_skipped;
static int g_build_nogfx_off; /* set to 1 if the instance name cannot be read: from then on everything loads */
static int g_gmt_verbose;     /* RF2HOOK_NOGFX=2: log every skipped mesh */
static int g_hat_kept, g_coll_kept; /* one instance per type kept per scene (reset at every event) */
static uint32_t g_keep_flags; /* RF2HOOK_KEEPFLAGS=<hex>: tests only */
static char g_keep_prefix[32];  /* RF2HOOK_KEEPPREFIX=<prefix>: tests only */

/* Name of the instance the parser is reading, from its frame (see Build). a5 is the fifth argument:
 * with the x64 ABI it is in the caller's stack at [rsp+0x20]. NULL if anything does not match. */
static const char *instance_name(const int *a5) {
  uintptr_t rsp = (uintptr_t)a5 - 0x20;
  /* check: right below there is the return address of the call from the parser */
  if (*(uintptr_t *)(rsp - 8) != g_base + g_build->scene_ret_rva) return NULL;
  uintptr_t entry = rsp + g_build->parser_frame;
  const char *name = *(const char **)(entry + 0x10);
  /* the name is in a buffer in the frame of the parser's caller, a bit above */
  if ((uintptr_t)name < entry || (uintptr_t)name > entry + 0x10000) return NULL;
  for (int i = 0; i < 64; i++) {
    if (!name[i]) return i ? name : NULL;
    if ((unsigned char)name[i] < 32) return NULL; /* names may contain accented letters (Latin-1) */
  }
  return NULL;
}

/* Instances the server uses even without drawing, which must therefore be kept */
static int must_keep(const char *inst) {
  /* VehGraphics::Init (1134: 0x513470) looks up by name SLOT%03d (car placeholders), their wheels
   * LFTIRE/RFTIRE/LRTIRE/RRTIRE and VEHICLE: without them, "Could not find instance" and a crash */
  /* TEMPNETVEH (MULTICAR_MT.GMT, COLLTARGET) is parsed when a driver joins: skipping it makes the
   * driver's SLOT%03d primitive fail ("Wrong GMT version for primitive", fatal error 11) */
  static const char *const keep[] = {"LFTIRE", "RFTIRE", "LRTIRE", "RRTIRE", "VEHICLE", "TEMPNETVEH"};
  /* sector, finish and pit polygons (XSECTOR1/2, XFINISH, XPITIN, XPITOUT): they go into the
   * collision BVH (Collision.cpp, "missing sector polys") and are needed for timing. Without them
   * the BVH is degenerate and the server ends in a stack overflow (0x5eaf70 / 0x44b080) */
  static const char *const keep_prefix[] = {"SLOT", "XSECTOR", "XFINISH", "XPIT"};
  for (size_t i = 0; i < sizeof keep_prefix / sizeof keep_prefix[0]; i++)
    if (!_strnicmp(inst, keep_prefix[i], strlen(keep_prefix[i]))) return 1;
  for (size_t i = 0; i < sizeof keep / sizeof keep[0]; i++)
    if (!_stricmp(inst, keep[i])) return 1;
  return 0;
}

static int gmt_hook(void *obj, const char *file, void *a3, void *a4, int a5, uint32_t flags) {
  /* Only the track scene, loaded while the event is prepared, is filtered. The same parser also loads
   * the cars of the drivers who join later (TEMPNETVEH): those must load as they are. Without the
   * preparation hook (no RF2_EVENTS) every call from the parser is filtered, as before. */
  if ((uintptr_t)__builtin_return_address(0) == g_base + g_build->scene_ret_rva && (g_scene_loading || !g_prep_orig)) {
    const char *inst = instance_name(&a5);
    if (!inst) {
      static int warned;
      if (!warned++) {
        uintptr_t rsp = (uintptr_t)&a5 - 0x20, entry = rsp + g_build->parser_frame;
        const char *nm = *(const char **)(entry + 0x10);
        logf_("instance name not readable (mesh %s, ret %#llx, entry %#llx, name %p): mesh filter disabled for safety",
              file ? file : "?", (unsigned long long)(*(uintptr_t *)(rsp - 8) - g_base), (unsigned long long)entry, nm);
      }
      g_build_nogfx_off = 1;
    } else if (!g_build_nogfx_off && ((flags & g_keep_flags) || (g_keep_prefix[0] && !_strnicmp(inst, g_keep_prefix, strlen(g_keep_prefix))))) {
      /* TEST (RF2HOOK_KEEPFLAGS, RF2HOOK_KEEPPREFIX): keeps the instances with these flags or prefix */
      if (g_gmt_verbose) logf_("mesh kept (test): instance %s, %s (flags %#x)", inst, file ? file : "?", flags);
    } else if (g_build_nogfx_off || must_keep(inst)) {
      /* loaded: car slots and sector polygons do not count for the rule below */
    } else if (((flags & g_build->flag_hat) && !g_hat_kept) || ((flags & g_build->flag_coll) && !g_coll_kept)) {
      /* With zero instances with a surface (HATTARGET) or zero real collision objects (COLLTARGET,
       * sector polygons excluded) the scene's spatial structures and the collision BVH are
       * degenerate and the server recurses forever (stack overflow).
       * One per type is kept, the first one found. */
      if (flags & g_build->flag_hat) g_hat_kept = 1;
      if (flags & g_build->flag_coll) g_coll_kept = 1;
      logf_("mesh kept for the scene structures: instance %s, %s (flags %#x)", inst, file ? file : "?", flags);
    } else {
      LONG n = InterlockedIncrement(&g_gmt_skipped);
      if (g_gmt_verbose || n <= 10) logf_("mesh not loaded: instance %s, %s (flags %#x)", inst, file ? file : "?", flags);
      return -2;
    }
  }
  int r = g_gmt_orig(obj, file, a3, a4, a5, flags);
  InterlockedIncrement(&g_gmt_loaded);
  return r;
}

/* summary: called when the event is prepared (the scene is already loaded) */
static void gmt_report(void) {
  if (g_gmt_orig) logf_("track meshes: %ld loaded, %ld skipped", g_gmt_loaded, g_gmt_skipped);
  g_hat_kept = g_coll_kept = 0; /* the next preparation loads a new scene */
}

static void parse_events(void) {
  DWORD n = GetEnvironmentVariableA("RF2_EVENTS", g_events_buf, sizeof g_events_buf);
  if (!n || n >= sizeof g_events_buf) return;
  char *s = g_events_buf;
  while (*s && g_nevents < MAX_EVENTS) {
    char *e = strchr(s, '|');
    if (e) *e = 0;
    if (*s) g_events[g_nevents++] = s;
    if (!e) break;
    s = e + 1;
  }
}

/* ---------- installation ---------- */
static const Build *detect_build(void) {
  IMAGE_DOS_HEADER *dos = (IMAGE_DOS_HEADER *)g_base;
  IMAGE_NT_HEADERS64 *nt = (IMAGE_NT_HEADERS64 *)(g_base + dos->e_lfanew);
  for (size_t i = 0; i < sizeof BUILDS / sizeof BUILDS[0]; i++)
    if (BUILDS[i].timestamp == nt->FileHeader.TimeDateStamp && BUILDS[i].size_of_image == nt->OptionalHeader.SizeOfImage)
      return &BUILDS[i];
  logf_("build not recognised (timestamp %#lx, SizeOfImage %#lx): nothing changed",
        (unsigned long)nt->FileHeader.TimeDateStamp, (unsigned long)nt->OptionalHeader.SizeOfImage);
  return NULL;
}

static int check_bytes(const char *what, DWORD rva, const BYTE *expect, size_t n) {
  if (memcmp((void *)(g_base + rva), expect, n) == 0) return 1;
  logf_("%s: unexpected bytes at %#lx, change cancelled", what, (unsigned long)rva);
  return 0;
}

/* ---------- admin commands and chat (used by ctl.c) ---------- */
typedef void (*dispatch_fn)(void *unused, const int32_t cmd[8]);
static int g_cmd_ok, g_chat_ok;
void ctl_start(void);

int rf2_cmd(int type, int slot) {
  if (!g_cmd_ok) return 1;
  int32_t cmd[8] = {type, slot, 0, 0, 0, 0, 0, 0};
  GAME(dispatch_fn, dispatch)(NULL, cmd);
  return 0;
}

int rf2_chat(const char *text) {
  if (!g_chat_ok) return 1;
  char msg[128];
  size_t n = 0;
  for (; text[n] && n < sizeof msg - 1; n++) msg[n] = (unsigned char)text[n] < 32 ? ' ' : text[n];
  msg[n] = 0;
  CRITICAL_SECTION *cs = (CRITICAL_SECTION *)(g_base + g_build->chat_cs_rva);
  void *str = (void *)(g_base + g_build->chat_str_rva);
  assign_fn assign = GAME(assign_fn, assign);
  /* only one message waiting at a time: if the previous one has not been sent yet, wait */
  for (int tries = 0; tries < 30; tries++) {
    EnterCriticalSection(cs);
    const char *pending = *(const char **)str;
    if (!pending || !*pending) {
      assign(str, msg);
      LeaveCriticalSection(cs);
      return 0;
    }
    LeaveCriticalSection(cs);
    Sleep(100);
  }
  return 2;
}

static void cmd_install(void) {
  g_cmd_ok = check_bytes("dispatch", g_build->dispatch.rva, g_build->dispatch.bytes, 8);
  g_chat_ok = check_bytes("chat_cs", g_build->chat_lea_cs_rva, g_build->chat_lea_cs, 7) &&
              check_bytes("chat_str", g_build->chat_lea_str_rva, g_build->chat_lea_str, 7) &&
              check_bytes("assign", g_build->assign.rva, g_build->assign.bytes, 8);
  if (g_cmd_ok || g_chat_ok) ctl_start();
}

/* ---------- diagnostics: stack overflow ----------
 * On STATUS_STACK_OVERFLOW counts the exe return addresses on the stack (the recursive function
 * dominates) and writes them to the log. Static memory only: the stack is almost exhausted. */
static uintptr_t so_addr[64];
static uint32_t so_cnt[64];
static char so_line[2048];
static const char so_hex[] = "0123456789abcdef";

static LONG CALLBACK so_handler(EXCEPTION_POINTERS *ep) {
  if (!g_base) return EXCEPTION_CONTINUE_SEARCH;
  DWORD code = ep->ExceptionRecord->ExceptionCode;
  uintptr_t ip = (uintptr_t)ep->ExceptionRecord->ExceptionAddress;
  if (code == EXCEPTION_ACCESS_VIOLATION && ip >= g_base && ip < g_base + 0x8000000) {
    /* access violation in the exe code: the first 3 in the log, with the exe addresses on the stack */
    static volatile LONG n_av;
    if (InterlockedIncrement(&n_av) <= 3) {
      const uintptr_t *sp = (const uintptr_t *)ep->ContextRecord->Rsp;
      char st[400];
      int k = 0;
      for (int i = 0; i < 512 && k < (int)sizeof st - 12; i++)
        if (sp[i] >= g_base + 0x1000 && sp[i] < g_base + 0x800000) k += snprintf(st + k, sizeof st - k, " +%llx", (unsigned long long)(sp[i] - g_base));
      st[k] = 0;
      logf_("ACCESS VIOLATION at +%llx (%s %#llx); stack:%s", (unsigned long long)(ip - g_base),
            ep->ExceptionRecord->ExceptionInformation[0] ? "write" : "read",
            (unsigned long long)ep->ExceptionRecord->ExceptionInformation[1], st);
    }
    return EXCEPTION_CONTINUE_SEARCH;
  }
  if (code != EXCEPTION_STACK_OVERFLOW) return EXCEPTION_CONTINUE_SEARCH;
  static volatile LONG once;
  if (InterlockedExchange(&once, 1)) return EXCEPTION_CONTINUE_SEARCH;
  IMAGE_NT_HEADERS64 *nt = (IMAGE_NT_HEADERS64 *)(g_base + ((IMAGE_DOS_HEADER *)g_base)->e_lfanew);
  uintptr_t lo = g_base + 0x1000, hi = g_base + nt->OptionalHeader.SizeOfImage;
  const uintptr_t *sp = (const uintptr_t *)ep->ContextRecord->Rsp;
  for (int i = 0; i < 16384; i++) { /* 128 KB above rsp */
    uintptr_t v = sp[i];
    if (v < lo || v >= hi) continue;
    int j = 0;
    while (j < 64 && so_addr[j] && so_addr[j] != v) j++;
    if (j < 64) { so_addr[j] = v; so_cnt[j]++; }
  }
  int k = 0;
  const char *hdr = "STACK OVERFLOW, indirizzi dell'exe nello stack (rva x conteggio):";
  while (*hdr) so_line[k++] = *hdr++;
  for (int j = 0; j < 64 && so_addr[j] && k < (int)sizeof so_line - 40; j++) {
    if (so_cnt[j] < 8) continue;
    uintptr_t r = so_addr[j] - g_base;
    so_line[k++] = ' ';
    so_line[k++] = '+';
    for (int s = 20; s >= 0; s -= 4) so_line[k++] = so_hex[(r >> s) & 15];
    so_line[k++] = 'x';
    uint32_t c = so_cnt[j];
    char d[10];
    int n = 0;
    do { d[n++] = (char)('0' + c % 10); c /= 10; } while (c);
    while (n) so_line[k++] = d[--n];
  }
  so_line[k++] = '\r';
  so_line[k++] = '\n';
  if (g_log != INVALID_HANDLE_VALUE) {
    DWORD w;
    WriteFile(g_log, so_line, k, &w, NULL);
  }
  return EXCEPTION_CONTINUE_SEARCH;
}

/* ---------- CPU pacing (Wine): reduce 1000 Hz alertable SleepEx & Sleep(0) spin ---------- */
typedef DWORD (WINAPI *sleepex_fn)(DWORD ms, BOOL alertable);
typedef VOID (WINAPI *sleep_fn)(DWORD ms);
static sleepex_fn g_sleepex_orig;
static sleep_fn g_sleep_orig;
static uintptr_t g_net_sleepex_ret;
static uintptr_t g_main_spin_ret;
static NetPacing g_net_pacing;
static LONGLONG g_net_stats_frequency;
static unsigned g_net_recv_max;
static __thread unsigned g_net_recv_count;
static __thread int g_net_recv_capped;
static __thread struct {
  LONGLONG previous, start, max_at;
  unsigned buckets[7], max_us, max_wait_us, apc;
  unsigned recv_pkts, recv_max_batch, recv_capped, gsn_hits;
} g_net_stats;

/* Count intervals between wait returns in non-cumulative buckets, with upper
 * bounds of 1, 2, 5, 10, 25 and 50 ms, plus an overflow bucket. */
static void record_net_pacing(LONGLONG entered, LONGLONG returned, DWORD result) {
  static const unsigned bounds_us[] = {1000, 2000, 5000, 10000, 25000, 50000};
  if (result == WAIT_IO_COMPLETION) g_net_stats.apc++;
  if (g_net_stats.previous) {
    LONGLONG us = (returned - g_net_stats.previous) * 1000000 / g_net_stats_frequency;
    unsigned gap = us > UINT32_MAX ? UINT32_MAX : (unsigned)us;
    unsigned bucket = 0;
    while (bucket < sizeof bounds_us / sizeof bounds_us[0] && gap > bounds_us[bucket]) bucket++;
    g_net_stats.buckets[bucket]++;
    if (!g_net_stats.max_at || gap > g_net_stats.max_us) {
      LONGLONG wait_us = (returned - entered) * 1000000 / g_net_stats_frequency;
      g_net_stats.max_us = gap;
      g_net_stats.max_wait_us = wait_us > gap ? gap : (unsigned)wait_us;
      g_net_stats.max_at = returned;
    }
    if (returned - g_net_stats.start >= g_net_stats_frequency * 15) {
      unsigned *b = g_net_stats.buckets;
      logf_("NET_PACING window_ms=%lld gap_buckets=%u,%u,%u,%u,%u,%u,%u max_gap_us=%u max_gap_age_ms=%lld max_gap_wait_us=%u apc_returns=%u recv_pkts=%u recv_max_batch=%u recv_capped=%u gsn_hits=%u",
        (long long)((returned - g_net_stats.start) * 1000 / g_net_stats_frequency),
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], g_net_stats.max_us,
        (long long)((returned - g_net_stats.max_at) * 1000 / g_net_stats_frequency),
        g_net_stats.max_wait_us, g_net_stats.apc,
        g_net_stats.recv_pkts, g_net_stats.recv_max_batch,
        g_net_stats.recv_capped, g_net_stats.gsn_hits);
      memset(b, 0, sizeof g_net_stats.buckets);
      g_net_stats.max_us = g_net_stats.max_wait_us = g_net_stats.apc = 0;
      g_net_stats.recv_pkts = g_net_stats.recv_max_batch = g_net_stats.recv_capped = g_net_stats.gsn_hits = 0;
      g_net_stats.max_at = 0;
      g_net_stats.start = returned;
    }
  } else {
    g_net_stats.start = returned;
  }
  g_net_stats.previous = returned;
}

static DWORD WINAPI sleepex_hook(DWORD ms, BOOL alertable) {
  if ((uintptr_t)__builtin_return_address(0) != g_net_sleepex_ret || ms > 1)
    return g_sleepex_orig(ms, alertable);
  int capped = g_net_recv_capped;
  if (g_net_stats_frequency && g_net_recv_count > g_net_stats.recv_max_batch)
    g_net_stats.recv_max_batch = g_net_recv_count;
  g_net_recv_count = 0;
  g_net_recv_capped = 0;
  /* When Receive() was capped, packets remain in the UDP socket buffer: yield instead of
   * adding an artificial sleep so the backlog drains promptly while Send() stays interleaved. */
  if (capped) ms = 0;
  else if (g_net_pacing.sleep_ms) ms = g_net_pacing.sleep_ms;
  if (g_net_pacing.nonalertable) alertable = FALSE;
  if (!g_net_stats_frequency) return g_sleepex_orig(ms, alertable);

  LARGE_INTEGER entered, returned;
  DWORD saved_error = GetLastError();
  BOOL have_start = QueryPerformanceCounter(&entered);
  SetLastError(saved_error);
  DWORD result = g_sleepex_orig(ms, alertable);
  saved_error = GetLastError();
  if (have_start && QueryPerformanceCounter(&returned))
    record_net_pacing(entered.QuadPart, returned.QuadPart, result);
  SetLastError(saved_error);
  return result;
}

/* ---------- ISI UDP receive cap & getsockname cache (Wine) ----------
 * 0x5cc6e0 drains the non-blocking UDP socket in an unbounded recvfrom() loop until WSAEWOULDBLOCK,
 * calling getsockname() on every datagram. Under Wine, when per-packet processing approaches the
 * incoming packet interval (~400 pkt/s per client), Receive() can livelock for seconds and starve
 * Send(). Capping recvfrom() per pass forces Send() to flush regularly; caching getsockname()
 * removes a redundant socket call per datagram. */
typedef int (WSAAPI *recvfrom_fn)(SOCKET, char *, int, int, struct sockaddr *, int *);
typedef int (WSAAPI *getsockname_fn)(SOCKET, struct sockaddr *, int *);
typedef int (WSAAPI *closesocket_fn)(SOCKET);
typedef int (WSAAPI *bind_fn)(SOCKET, const struct sockaddr *, int);
static recvfrom_fn g_recvfrom_orig;
static getsockname_fn g_getsockname_orig;
static closesocket_fn g_closesocket_orig;
static bind_fn g_bind_orig;
static uintptr_t g_net_recvfrom_ret;
static uintptr_t g_net_getsockname_ret;

static int WSAAPI recvfrom_hook(SOCKET s, char *buf, int len, int flags,
                                struct sockaddr *from, int *fromlen) {
  if ((uintptr_t)__builtin_return_address(0) != g_net_recvfrom_ret)
    return g_recvfrom_orig(s, buf, len, flags, from, fromlen);
  if (g_net_recv_max && g_net_recv_count >= g_net_recv_max) {
    if (!g_net_recv_capped) {
      g_net_recv_capped = 1;
      g_net_stats.recv_capped++;
    }
    WSASetLastError(WSAEWOULDBLOCK);
    return SOCKET_ERROR;
  }
  int r = g_recvfrom_orig(s, buf, len, flags, from, fromlen);
  if (r > 0) {
    g_net_recv_count++;
    g_net_stats.recv_pkts++;
  }
  return r;
}

#define GSN_SLOTS 16
typedef struct {
  SOCKET sock;
  int len;
  struct sockaddr_storage addr;
} GsnEntry;
static GsnEntry g_gsn_cache[GSN_SLOTS];
static SRWLOCK g_gsn_lock = SRWLOCK_INIT;
static unsigned g_gsn_next;

static int sockaddr_bound(const struct sockaddr *sa, int len) {
  if (sa->sa_family == AF_INET && len >= (int)sizeof(struct sockaddr_in))
    return ((const struct sockaddr_in *)sa)->sin_port != 0;
  if (sa->sa_family == AF_INET6 && len >= (int)sizeof(struct sockaddr_in6))
    return ((const struct sockaddr_in6 *)sa)->sin6_port != 0;
  return 0;
}

static void gsn_invalidate(SOCKET s) {
  if (s == INVALID_SOCKET) return;
  AcquireSRWLockExclusive(&g_gsn_lock);
  for (int i = 0; i < GSN_SLOTS; i++)
    if (g_gsn_cache[i].len && g_gsn_cache[i].sock == s) g_gsn_cache[i].len = 0;
  ReleaseSRWLockExclusive(&g_gsn_lock);
}

static int WSAAPI closesocket_hook(SOCKET s) {
  gsn_invalidate(s);
  int r = g_closesocket_orig(s);
  gsn_invalidate(s);
  return r;
}

static int WSAAPI bind_hook(SOCKET s, const struct sockaddr *name, int namelen) {
  gsn_invalidate(s);
  int r = g_bind_orig(s, name, namelen);
  gsn_invalidate(s);
  return r;
}

static int WSAAPI getsockname_hook(SOCKET s, struct sockaddr *name, int *namelen) {
  if ((uintptr_t)__builtin_return_address(0) != g_net_getsockname_ret || !name || !namelen || *namelen <= 0)
    return g_getsockname_orig(s, name, namelen);
  AcquireSRWLockShared(&g_gsn_lock);
  for (int i = 0; i < GSN_SLOTS; i++) {
    if (g_gsn_cache[i].len && g_gsn_cache[i].sock == s) {
      if (*namelen >= g_gsn_cache[i].len) {
        memcpy(name, &g_gsn_cache[i].addr, (size_t)g_gsn_cache[i].len);
        *namelen = g_gsn_cache[i].len;
        ReleaseSRWLockShared(&g_gsn_lock);
        g_net_stats.gsn_hits++;
        return 0;
      }
      break;
    }
  }
  ReleaseSRWLockShared(&g_gsn_lock);
  int r = g_getsockname_orig(s, name, namelen);
  if (r == 0 && *namelen > 0 && *namelen <= (int)sizeof(struct sockaddr_storage) && sockaddr_bound(name, *namelen)) {
    AcquireSRWLockExclusive(&g_gsn_lock);
    int slot = -1;
    for (int i = 0; i < GSN_SLOTS; i++) {
      if (g_gsn_cache[i].len && g_gsn_cache[i].sock == s) { slot = i; break; }
      if (!g_gsn_cache[i].len && slot < 0) slot = i;
    }
    if (slot < 0) slot = (int)(g_gsn_next++ % GSN_SLOTS);
    g_gsn_cache[slot].sock = s;
    g_gsn_cache[slot].len = *namelen;
    memcpy(&g_gsn_cache[slot].addr, name, (size_t)*namelen);
    ReleaseSRWLockExclusive(&g_gsn_lock);
  }
  return r;
}

static void pacing_env(const char *name, char *value, DWORD capacity) {
  if (GetEnvironmentVariableA(name, value, capacity) >= capacity) {
    logf_("CPU pacing: %s is too long, using legacy default", name);
    value[0] = 0;
  }
}

/* "rFactor2 Internet connectivity test thread" (0x4b0760): InternetCheckConnectionA("http://www.google.com",
 * FLAG_ICC_FORCE_CONNECTION) then Sleep(1000), forever; the result is only used for a log line
 * ("Server disconnection from network detected."). Under Wine every check is a TCP connection plus
 * ~100 wineserver requests (socket, \DosDevices enumeration). RF2HOOK_NETCHECK_S lengthens the pause. */
static uintptr_t g_netcheck_ret;
static DWORD g_netcheck_ms;

/* Main loop tick batching (RF2HOOK_MAIN_BATCH_MS). The loop sleeps at 0x4b0a8e for the time left
 * until the next 1/400 s tick, then waits for it with Sleep(0) at 0x4b0ac5 (Sleep(1) with NOSPIN);
 * when it is behind it runs the missed ticks back to back with Sleep(0) at 0x4b0a8e, and only drops
 * ticks beyond 0.25 s. Under Wine Sleep(0) is getrusage + sched_yield + getrusage and every sleep is
 * a timer wake-up. With batching, Sleep(0) at 0x4b0a8e returns at once and a real pause lasts at least
 * the batch: the loop wakes up once per batch and runs the ticks due, at the same 400 Hz on average. */
static uintptr_t g_main_sleep_ret;
static DWORD g_main_batch_ms;

static VOID WINAPI sleep_hook(DWORD ms) {
  uintptr_t ret = (uintptr_t)__builtin_return_address(0);
  if (ret == g_main_sleep_ret && g_main_sleep_ret) {
    if (ms == 0 || ms > 1000) return; /* yield only (or a negative time converted): skip it */
    if (ms < g_main_batch_ms) ms = g_main_batch_ms;
  } else if (ret == g_main_spin_ret && ms == 0)
    ms = 1;
  else if (ret == g_netcheck_ret && g_netcheck_ret && ms == 1000)
    ms = g_netcheck_ms;
  g_sleep_orig(ms);
}

typedef BOOL (WINAPI *gqcs_fn)(HANDLE, LPDWORD, PULONG_PTR, LPOVERLAPPED *, DWORD);
static gqcs_fn g_gqcs_orig;
static uintptr_t g_iocp_poll_ret;
static LONGLONG g_iocp_poll_ticks;
static __thread struct {
  HANDLE port;
  LONGLONG retry_at;
} g_iocp_empty;

/* ---------- thread names (diagnostics) ----------
 * Wine copies a thread description to the Linux thread name (/proc/<pid>/task/<tid>/comm, 15
 * characters), so `top -H`, `ps -L` and `perf` can tell the threads of the dedicated process apart. */
typedef HRESULT (WINAPI *setdesc_fn)(HANDLE, PCWSTR);
static setdesc_fn g_setdesc;

static void name_thread(HANDLE thread, const char *name) {
  if (!g_setdesc) return;
  WCHAR w[32];
  int i = 0;
  for (; name[i] && i < 31; i++) w[i] = (unsigned char)name[i];
  w[i] = 0;
  g_setdesc(thread, w);
}

/* ---------- fast mutexes (Wine) ----------
 * The ISI networking locks are anonymous kernel mutexes, locked and unlocked about 2,400 times per
 * second by the main thread. Under Wine every WaitForSingleObject/ReleaseMutex is a wineserver
 * request (or an ntsync system call). With RF2HOOK_FAST_MUTEX=1 the mutexes created at the three
 * known sites are still created (the handle stays valid for everything else), but the lock and unlock
 * calls at the known sites use a critical section in memory instead: recursive and owned by a thread
 * like a mutex, and handled in user space unless two threads contend for it. */
#define FM_SLOTS 4096
#define FM_TOMB ((HANDLE)(uintptr_t)1) /* deleted slot; real handles are multiples of 4 */
typedef struct {
  HANDLE h;
  CRITICAL_SECTION cs;
} FastMutex;
static FastMutex *g_fm;
static SRWLOCK g_fm_lock = SRWLOCK_INIT;
static LONG g_fm_live, g_fm_full;
static uintptr_t g_fm_create_ret[3], g_fm_wait_ret[5], g_fm_release_ret[3];
typedef HANDLE (WINAPI *createmutexa_fn)(LPSECURITY_ATTRIBUTES, BOOL, LPCSTR);
typedef DWORD (WINAPI *wfso_fn)(HANDLE, DWORD);
typedef BOOL (WINAPI *releasemutex_fn)(HANDLE);
static createmutexa_fn g_createmutexa_orig;
static wfso_fn g_wfso_orig;
static releasemutex_fn g_releasemutex_orig;

static int ret_in(uintptr_t ret, const uintptr_t *list, int n) {
  for (int i = 0; i < n; i++)
    if (list[i] == ret) return 1;
  return 0;
}

/* caller holds g_fm_lock (shared or exclusive) */
static FastMutex *fm_slot(HANDLE h) {
  unsigned i = (unsigned)((uintptr_t)h >> 2) & (FM_SLOTS - 1);
  for (int n = 0; n < FM_SLOTS; n++, i = (i + 1) & (FM_SLOTS - 1)) {
    if (g_fm[i].h == h) return &g_fm[i];
    if (!g_fm[i].h) return NULL;
  }
  return NULL;
}

static FastMutex *fm_find(HANDLE h) {
  AcquireSRWLockShared(&g_fm_lock);
  FastMutex *m = fm_slot(h);
  ReleaseSRWLockShared(&g_fm_lock);
  return m;
}

static void fm_add(HANDLE h) {
  AcquireSRWLockExclusive(&g_fm_lock);
  FastMutex *m = fm_slot(h);
  if (m) { /* handle closed elsewhere and reused: start again from a free lock */
    DeleteCriticalSection(&m->cs);
    InitializeCriticalSection(&m->cs);
  } else if (g_fm_live < FM_SLOTS / 2) {
    unsigned i = (unsigned)((uintptr_t)h >> 2) & (FM_SLOTS - 1);
    while (g_fm[i].h && g_fm[i].h != FM_TOMB) i = (i + 1) & (FM_SLOTS - 1);
    InitializeCriticalSection(&g_fm[i].cs);
    g_fm[i].h = h;
    g_fm_live++;
  } else if (!g_fm_full++) {
    logf_("fast mutex: table full, further mutexes stay kernel mutexes");
  }
  ReleaseSRWLockExclusive(&g_fm_lock);
}

static void fm_remove(HANDLE h) {
  AcquireSRWLockExclusive(&g_fm_lock);
  FastMutex *m = fm_slot(h);
  if (m) {
    DeleteCriticalSection(&m->cs);
    m->h = FM_TOMB;
    g_fm_live--;
  }
  ReleaseSRWLockExclusive(&g_fm_lock);
}

static HANDLE WINAPI createmutexa_hook(LPSECURITY_ATTRIBUTES sa, BOOL owner, LPCSTR name) {
  uintptr_t ret = (uintptr_t)__builtin_return_address(0);
  HANDLE h = g_createmutexa_orig(sa, owner, name);
  if (h && !owner && !name && ret_in(ret, g_fm_create_ret, 3)) fm_add(h);
  return h;
}

static DWORD WINAPI wfso_hook(HANDLE h, DWORD ms) {
  FastMutex *m = ret_in((uintptr_t)__builtin_return_address(0), g_fm_wait_ret, 5) ? fm_find(h) : NULL;
  if (!m) return g_wfso_orig(h, ms);
  if (ms == INFINITE) {
    EnterCriticalSection(&m->cs);
    return WAIT_OBJECT_0;
  }
  DWORD start = GetTickCount();
  for (;;) {
    if (TryEnterCriticalSection(&m->cs)) return WAIT_OBJECT_0;
    if (GetTickCount() - start >= ms) return WAIT_TIMEOUT;
    Sleep(1);
  }
}

static BOOL WINAPI releasemutex_hook(HANDLE h) {
  FastMutex *m = ret_in((uintptr_t)__builtin_return_address(0), g_fm_release_ret, 3) ? fm_find(h) : NULL;
  if (!m) return g_releasemutex_orig(h);
  if ((DWORD)(uintptr_t)m->cs.OwningThread != GetCurrentThreadId()) {
    SetLastError(ERROR_NOT_OWNER);
    return FALSE;
  }
  LeaveCriticalSection(&m->cs);
  return TRUE;
}

/* ---------- IOCP relay (Wine) ----------
 * Under Wine every GetQueuedCompletionStatus is a wineserver request (remove_completion), even with
 * a zero timeout and an empty port, and Boost.Asio polls its port once per 400 Hz tick. With the
 * relay, one thread of ours waits on the port with an INFINITE timeout and copies every packet,
 * unchanged and in order, into a queue in memory; the game's polls read that queue without system
 * calls. There is no poll spacing, but the relay must run before a completion becomes visible. */
#define RELAY_CAP 1024
#define RELAY_MAX 4
#define RELAY_STOP_KEY ((ULONG_PTR)0x52463248u) /* "RF2H": sent by our CloseHandle hook */

typedef struct {
  BOOL ok;
  DWORD err, bytes;
  ULONG_PTR key;
  OVERLAPPED *ov;
} IocpPacket;

typedef struct {
  HANDLE volatile port; /* NULL: free slot (written last when the slot is set up) */
  HANDLE thread;
  volatile LONG count, producer_waiting, consumer_waiting, stopping, failed;
  unsigned head, tail;
  CRITICAL_SECTION lock;
  HANDLE space, ready; /* auto-reset events */
  OVERLAPPED stop_marker;
  IocpPacket q[RELAY_CAP];
} IocpRelay;

static IocpRelay g_relays[RELAY_MAX];
static CRITICAL_SECTION g_relay_lock;
static int g_iocp_relay;
static uintptr_t g_iocp_drain_ret;
typedef BOOL (WINAPI *closehandle_fn)(HANDLE);
static closehandle_fn g_closehandle_orig;

static void relay_push(IocpRelay *r, const IocpPacket *p) {
  while (r->count >= RELAY_CAP && !r->stopping) {
    InterlockedExchange(&r->producer_waiting, 1);
    if (r->count < RELAY_CAP) break;
    WaitForSingleObject(r->space, 100);
  }
  EnterCriticalSection(&r->lock);
  if (r->count < RELAY_CAP) {
    r->q[r->tail] = *p;
    r->tail = (r->tail + 1) % RELAY_CAP;
    InterlockedIncrement(&r->count);
  }
  LeaveCriticalSection(&r->lock);
  if (InterlockedExchange(&r->consumer_waiting, 0)) SetEvent(r->ready);
}

static int relay_pop(IocpRelay *r, IocpPacket *p) {
  if (!r->count) return 0; /* the common case: an empty poll, no lock and no system call */
  EnterCriticalSection(&r->lock);
  int got = r->count > 0;
  if (got) {
    *p = r->q[r->head];
    r->head = (r->head + 1) % RELAY_CAP;
    InterlockedDecrement(&r->count);
  }
  LeaveCriticalSection(&r->lock);
  if (got && InterlockedExchange(&r->producer_waiting, 0)) SetEvent(r->space);
  return got;
}

static DWORD WINAPI relay_thread(void *arg) {
  IocpRelay *r = arg;
  name_thread(GetCurrentThread(), "rf2hook-iocp");
  for (;;) {
    IocpPacket p = {0, 0, 0, 0, NULL};
    SetLastError(0);
    p.ok = g_gqcs_orig(r->port, &p.bytes, &p.key, &p.ov, INFINITE);
    p.err = GetLastError();
    if (p.ok && p.key == RELAY_STOP_KEY && p.ov == &r->stop_marker) return 0;
    if (!p.ok && !p.ov) {
      /* failure of the wait itself (port closed or invalid): from now on the game's calls go
       * straight to Windows/Wine again, after the packets already queued */
      logf_("IOCP relay: wait on port %p failed (error %lu), relay stopped", r->port, (unsigned long)p.err);
      InterlockedExchange(&r->failed, 1);
      if (InterlockedExchange(&r->consumer_waiting, 0)) SetEvent(r->ready);
      return 0;
    }
    relay_push(r, &p);
  }
}

static IocpRelay *relay_find(HANDLE port) {
  for (int i = 0; i < RELAY_MAX; i++)
    if (g_relays[i].port == port) return &g_relays[i];
  return NULL;
}

/* Relay for a port first seen at the poll call site; NULL if it cannot be started */
static IocpRelay *relay_get(HANDLE port) {
  IocpRelay *r = relay_find(port);
  if (r) return r;
  EnterCriticalSection(&g_relay_lock);
  r = relay_find(port);
  for (int i = 0; !r && i < RELAY_MAX; i++) {
    IocpRelay *s = &g_relays[i];
    if (s->port || s->thread) continue;
    s->count = s->producer_waiting = s->consumer_waiting = s->stopping = s->failed = 0;
    s->head = s->tail = 0;
    if (!s->space) {
      InitializeCriticalSection(&s->lock);
      s->space = CreateEventA(NULL, FALSE, FALSE, NULL);
      s->ready = CreateEventA(NULL, FALSE, FALSE, NULL);
    }
    if (!s->space || !s->ready) break;
    s->port = port; /* before the thread starts: it reads it */
    s->thread = CreateThread(NULL, 64 * 1024, relay_thread, s, 0, NULL);
    if (!s->thread) {
      s->port = NULL;
      break;
    }
    r = s;
    logf_("IOCP relay: started for port %p", port);
  }
  if (!r) {
    static int warned;
    if (!warned++) logf_("IOCP relay: could not start for port %p, direct polls", port);
  }
  LeaveCriticalSection(&g_relay_lock);
  return r;
}

/* The game closes a relayed port (Boost.Asio destructor, after shutdown() drained it): stop the
 * relay thread first, so that the handle value can be reused by a new port. */
static BOOL WINAPI closehandle_hook(HANDLE h) {
  if (g_fm && h && fm_find(h)) fm_remove(h); /* fast mutex destroyed (the class destructors close it) */
  IocpRelay *r = h && g_iocp_relay ? relay_find(h) : NULL;
  if (r) {
    EnterCriticalSection(&g_relay_lock);
    if (r->port == h) {
      InterlockedExchange(&r->stopping, 1);
      if (!r->failed) PostQueuedCompletionStatus(h, 0, RELAY_STOP_KEY, &r->stop_marker);
      SetEvent(r->space);
      if (WaitForSingleObject(r->thread, 2000) == WAIT_OBJECT_0) {
        CloseHandle(r->thread);
        r->thread = NULL;
        logf_("IOCP relay: port %p closed by the game, relay stopped (%ld packets left)", h, r->count);
      } else {
        logf_("IOCP relay: relay thread of port %p did not stop, slot not reused", h);
      }
      r->port = NULL;
    }
    LeaveCriticalSection(&g_relay_lock);
  }
  return g_closehandle_orig(h);
}

/* Serve completion packets and empty-poll results from the relay. */
static BOOL relay_gqcs(IocpRelay *r, LPDWORD bytes, PULONG_PTR key, LPOVERLAPPED *overlapped, DWORD timeout) {
  DWORD start = GetTickCount();
  for (;;) {
    IocpPacket p;
    if (relay_pop(r, &p)) {
      *bytes = p.bytes;
      *key = p.key;
      *overlapped = p.ov;
      SetLastError(p.err);
      return p.ok;
    }
    if (r->failed) {
      DWORD left = timeout;
      if (timeout && timeout != INFINITE) {
        DWORD spent = GetTickCount() - start;
        left = spent >= timeout ? 0 : timeout - spent;
      }
      return g_gqcs_orig(r->port, bytes, key, overlapped, left);
    }
    DWORD wait = INFINITE;
    if (timeout != INFINITE) {
      DWORD spent = GetTickCount() - start;
      if (spent >= timeout) {
        *overlapped = NULL;
        SetLastError(WAIT_TIMEOUT);
        return FALSE;
      }
      wait = timeout - spent;
    }
    InterlockedExchange(&r->consumer_waiting, 1);
    if (r->count) continue;
    /* waits in slices: with several waiting callers one wake-up could go to another one */
    WaitForSingleObject(r->ready, wait < 10 ? wait : 10);
  }
}

static BOOL WINAPI gqcs_hook(HANDLE port, LPDWORD bytes, PULONG_PTR key,
                             LPOVERLAPPED *overlapped, DWORD timeout) {
  uintptr_t ret = (uintptr_t)__builtin_return_address(0);
  if ((ret != g_iocp_poll_ret && ret != g_iocp_drain_ret) || !overlapped || !bytes || !key)
    return g_gqcs_orig(port, bytes, key, overlapped, timeout);

  if (g_iocp_relay) {
    IocpRelay *r = ret == g_iocp_poll_ret ? relay_get(port) : relay_find(port);
    if (r) return relay_gqcs(r, bytes, key, overlapped, timeout);
  }
  if (ret != g_iocp_poll_ret || !g_iocp_poll_ticks)
    return g_gqcs_orig(port, bytes, key, overlapped, timeout);

  LARGE_INTEGER now;
  if (timeout == 0 && g_iocp_empty.retry_at && g_iocp_empty.port == port &&
      QueryPerformanceCounter(&now) && now.QuadPart < g_iocp_empty.retry_at) {
    // An empty zero-timeout poll leaves bytes and key indeterminate.
    *overlapped = NULL;
    SetLastError(WAIT_TIMEOUT);
    return FALSE;
  }

  g_iocp_empty.retry_at = 0;
  BOOL ok = g_gqcs_orig(port, bytes, key, overlapped, timeout);
  if (!ok && timeout == 0 && GetLastError() == WAIT_TIMEOUT && !*overlapped) {
    if (QueryPerformanceCounter(&now)) {
      g_iocp_empty.port = port;
      g_iocp_empty.retry_at = now.QuadPart + g_iocp_poll_ticks;
    }
    SetLastError(WAIT_TIMEOUT);
  }
  return ok;
}

static int patch_iat(DWORD iat_rva, void *expect, void *replacement, void **orig_out) {
  void **slot = (void **)(g_base + iat_rva);
  if (*slot != expect) return 0;
  DWORD old;
  if (!VirtualProtect(slot, sizeof(void *), PAGE_READWRITE, &old)) return 0;
  *orig_out = *slot;
  *slot = replacement;
  VirtualProtect(slot, sizeof(void *), old, &old);
  return 1;
}

/* CloseHandle hook, shared by the IOCP relay and the fast mutexes; installed once */
static int closehandle_install(HMODULE k32) {
  if (g_closehandle_orig) return 1;
  void *ch = (void *)GetProcAddress(k32, "CloseHandle");
  return ch && patch_iat(g_build->iat_closehandle_rva, ch, (void *)closehandle_hook, (void **)&g_closehandle_orig);
}

/* `ff 15 disp32` at rva calling through the IAT slot iat_rva */
static int is_iat_call(DWORD rva, DWORD iat_rva) {
  const BYTE *p = (const BYTE *)(g_base + rva);
  return p[0] == 0xff && p[1] == 0x15 && rva + 6 + *(const int32_t *)(p + 2) == iat_rva;
}

static void fast_mutex_install(HMODULE k32) {
  char v[8];
  if (!GetEnvironmentVariableA("RF2HOOK_FAST_MUTEX", v, sizeof v) || v[0] != '1') return;
  const Build *b = g_build;
  for (int i = 0; i < 3; i++)
    if (!is_iat_call(b->mutex_create_call[i], b->iat_createmutexa_rva) ||
        !is_iat_call(b->mutex_release_call[i], b->iat_releasemutex_rva)) {
      logf_("fast mutex: unexpected bytes at %#lx/%#lx, not installed", (unsigned long)b->mutex_create_call[i],
            (unsigned long)b->mutex_release_call[i]);
      return;
    }
  for (int i = 0; i < 5; i++)
    if (!is_iat_call(b->mutex_wait_call[i], b->iat_wfso_rva)) {
      logf_("fast mutex: unexpected bytes at %#lx, not installed", (unsigned long)b->mutex_wait_call[i]);
      return;
    }
  void *cm = (void *)GetProcAddress(k32, "CreateMutexA"), *wf = (void *)GetProcAddress(k32, "WaitForSingleObject"),
       *rm = (void *)GetProcAddress(k32, "ReleaseMutex");
  void **slot_cm = (void **)(g_base + b->iat_createmutexa_rva), **slot_wf = (void **)(g_base + b->iat_wfso_rva),
       **slot_rm = (void **)(g_base + b->iat_releasemutex_rva);
  if (!cm || !wf || !rm || *slot_cm != cm || *slot_wf != wf || *slot_rm != rm) {
    logf_("fast mutex: IAT slots not as expected, not installed");
    return;
  }
  g_fm = VirtualAlloc(NULL, sizeof(FastMutex) * FM_SLOTS, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!g_fm || !closehandle_install(k32)) {
    logf_("fast mutex: setup failed, not installed");
    return;
  }
  for (int i = 0; i < 3; i++) g_fm_create_ret[i] = g_base + b->mutex_create_call[i] + 6;
  for (int i = 0; i < 5; i++) g_fm_wait_ret[i] = g_base + b->mutex_wait_call[i] + 6;
  for (int i = 0; i < 3; i++) g_fm_release_ret[i] = g_base + b->mutex_release_call[i] + 6;
  /* wait and release first: a mutex registered by the create hook must never meet an unhooked call */
  if (patch_iat(b->iat_wfso_rva, wf, (void *)wfso_hook, (void **)&g_wfso_orig) &&
      patch_iat(b->iat_releasemutex_rva, rm, (void *)releasemutex_hook, (void **)&g_releasemutex_orig) &&
      patch_iat(b->iat_createmutexa_rva, cm, (void *)createmutexa_hook, (void **)&g_createmutexa_orig))
    logf_("CPU pacing: ISI networking mutexes handled in user space");
  else
    logf_("fast mutex: IAT patch failed, kernel mutexes kept");
}

static void pacing_install(void) {
  HMODULE k32 = GetModuleHandleA("kernel32.dll");
  if (!k32) return;
  char v[16];
  char net_ms[16] = "", net_nonalertable[16] = "";
  pacing_env("RF2HOOK_NET_SLEEP_MS", net_ms, sizeof net_ms);
  pacing_env("RF2HOOK_NET_NONALERTABLE", net_nonalertable, sizeof net_nonalertable);
  g_net_pacing = net_pacing(net_ms, net_nonalertable);
  char stats[16] = "";
  pacing_env("RF2HOOK_PACING_STATS", stats, sizeof stats);
  LARGE_INTEGER stats_frequency;
  if (pacing_option(stats, 1, 0) && QueryPerformanceFrequency(&stats_frequency))
    g_net_stats_frequency = stats_frequency.QuadPart;
  char recv_max_env[16] = "", gsn_cache_env[16] = "";
  pacing_env("RF2HOOK_NET_RECV_MAX", recv_max_env, sizeof recv_max_env);
  pacing_env("RF2HOOK_NET_GSN_CACHE", gsn_cache_env, sizeof gsn_cache_env);
  g_net_recv_max = (unsigned)pacing_option(recv_max_env, 1024, 0);
  int gsn_cache = pacing_option(gsn_cache_env, 1, 0);
  int net_hook = 0;
  if ((g_net_pacing.sleep_ms || g_net_pacing.nonalertable || g_net_stats_frequency || g_net_recv_max) &&
      check_bytes("net_sleepex", g_build->net_sleepex_call_rva, g_build->net_sleepex_call, 6)) {
    void *fn = (void *)GetProcAddress(k32, "SleepEx");
    g_net_sleepex_ret = g_base + g_build->net_sleepex_call_rva + 6;
    net_hook = fn && patch_iat(g_build->iat_sleepex_rva, fn, (void *)sleepex_hook, (void **)&g_sleepex_orig);
  }
  if (!net_hook) g_net_recv_max = 0; /* sleepex_hook is required to reset g_net_recv_count each pass */
  logf_("CPU pacing: ISI wait hook=%s sleep_override_ms=%u nonalertable=%d stats=%d (zero sleep override keeps original)",
    net_hook ? "active" : "off", net_hook ? g_net_pacing.sleep_ms : 0,
    net_hook && g_net_pacing.nonalertable, net_hook && g_net_stats_frequency);
  HMODULE ws2 = GetModuleHandleA("ws2_32.dll");
  int recv_hook = 0, gsn_hook = 0;
  if (ws2 && (g_net_recv_max || (net_hook && g_net_stats_frequency)) &&
      is_iat_call(g_build->net_recvfrom_call_rva, g_build->iat_recvfrom_rva)) {
    void *fn = (void *)GetProcAddress(ws2, "recvfrom");
    g_net_recvfrom_ret = g_base + g_build->net_recvfrom_call_rva + 6;
    recv_hook = fn && patch_iat(g_build->iat_recvfrom_rva, fn, (void *)recvfrom_hook, (void **)&g_recvfrom_orig);
  }
  if (ws2 && gsn_cache &&
      is_iat_call(g_build->net_getsockname_call_rva, g_build->iat_getsockname_rva)) {
    void *cs = (void *)GetProcAddress(ws2, "closesocket");
    void *bd = (void *)GetProcAddress(ws2, "bind");
    void *gs = (void *)GetProcAddress(ws2, "getsockname");
    g_net_getsockname_ret = g_base + g_build->net_getsockname_call_rva + 6;
    /* patch closesocket and bind first so cache invalidation is active before any entry is cached */
    if (cs && bd && gs &&
        patch_iat(g_build->iat_closesocket_rva, cs, (void *)closesocket_hook, (void **)&g_closesocket_orig) &&
        patch_iat(g_build->iat_bind_rva, bd, (void *)bind_hook, (void **)&g_bind_orig) &&
        patch_iat(g_build->iat_getsockname_rva, gs, (void *)getsockname_hook, (void **)&g_getsockname_orig))
      gsn_hook = 1;
  }
  logf_("CPU pacing: ISI UDP recv_hook=%s recv_max=%u getsockname_cache=%d",
    recv_hook ? "active" : "off", recv_hook ? g_net_recv_max : 0, gsn_hook);
  char main_nospin[16] = "";
  pacing_env("RF2HOOK_MAIN_NOSPIN", main_nospin, sizeof main_nospin);
  int nospin = pacing_option(main_nospin, 1, 1);
  if (nospin && check_bytes("main_spin", g_build->main_spin_call_rva, g_build->main_spin_call, 6))
    g_main_spin_ret = g_base + g_build->main_spin_call_rva + 6;
  long netcheck_s = 0;
  if (GetEnvironmentVariableA("RF2HOOK_NETCHECK_S", v, sizeof v)) {
    char *e;
    long n = strtol(v, &e, 10);
    if (e != v && !*e && n >= 1 && n <= 3600) netcheck_s = n;
  }
  if (netcheck_s && is_iat_call(g_build->netcheck_sleep_call_rva, g_build->iat_sleep_rva)) {
    g_netcheck_ret = g_base + g_build->netcheck_sleep_call_rva + 6;
    g_netcheck_ms = (DWORD)netcheck_s * 1000;
  }
  long batch_ms = 0;
  if (GetEnvironmentVariableA("RF2HOOK_MAIN_BATCH_MS", v, sizeof v)) {
    char *e;
    long n = strtol(v, &e, 10);
    if (e != v && !*e && n >= 1 && n <= 20) batch_ms = n;
  }
  if (batch_ms && is_iat_call(g_build->main_sleep_call_rva, g_build->iat_sleep_rva)) {
    g_main_sleep_ret = g_base + g_build->main_sleep_call_rva + 6;
    g_main_batch_ms = (DWORD)batch_ms;
  }
  void *sleep_addr = (void *)GetProcAddress(k32, "Sleep");
  int sleep_hook_active = (g_main_spin_ret || g_netcheck_ret || g_main_sleep_ret) && sleep_addr &&
      patch_iat(g_build->iat_sleep_rva, sleep_addr, (void *)sleep_hook, (void **)&g_sleep_orig);
  logf_("CPU pacing: main nospin=%d", sleep_hook_active && g_main_spin_ret);
  if (sleep_hook_active) {
    if (g_main_sleep_ret) logf_("CPU pacing: main loop ticks batched, pauses of at least %ld ms", batch_ms);
    if (g_netcheck_ret) logf_("CPU pacing: Internet connectivity test every %ld s instead of 1 s", netcheck_s);
  }
  /* IOCP: the relay (RF2HOOK_IOCP_RELAY=1) removes the empty polls; the spacing
   * (RF2HOOK_IOCP_POLL_MS) only applies to ports the relay does not serve */
  int relay = GetEnvironmentVariableA("RF2HOOK_IOCP_RELAY", v, sizeof v) && v[0] == '1';
  long poll_ms = 0;
  DWORD len = GetEnvironmentVariableA("RF2HOOK_IOCP_POLL_MS", v, sizeof v);
  if (len && len < sizeof v) {
    char *end;
    long ms = strtol(v, &end, 10);
    if (end != v && !*end && ms >= 1 && ms <= 20) poll_ms = ms;
  }
  LARGE_INTEGER frequency;
  if (poll_ms && (!QueryPerformanceFrequency(&frequency) || frequency.QuadPart < 1000)) poll_ms = 0;
  if (relay && !check_bytes("iocp_drain", g_build->iocp_drain_call_rva, g_build->iocp_drain_call, 6)) relay = 0;
  if ((relay || poll_ms) && check_bytes("iocp_poll", g_build->iocp_poll_call_rva, g_build->iocp_poll_call, 6)) {
    if (relay) {
      InitializeCriticalSection(&g_relay_lock);
      if (!closehandle_install(k32)) relay = 0;
    }
    void *fn = (void *)GetProcAddress(k32, "GetQueuedCompletionStatus");
    if ((relay || poll_ms) && fn && patch_iat(g_build->iat_gqcs_rva, fn, (void *)gqcs_hook, (void **)&g_gqcs_orig)) {
      g_iocp_poll_ret = g_base + g_build->iocp_poll_call_rva + 6;
      if (relay) {
        g_iocp_drain_ret = g_base + g_build->iocp_drain_call_rva + 6;
        g_iocp_relay = 1;
        logf_("CPU pacing: IOCP relay active, empty polls served from memory");
      }
      if (poll_ms) {
        g_iocp_poll_ticks = frequency.QuadPart * poll_ms / 1000;
        logf_("CPU pacing: empty IOCP polls spaced by %ld ms%s", poll_ms, relay ? " (ports without relay only)" : "");
      }
    } else if (relay) {
      logf_("IOCP relay: GetQueuedCompletionStatus hook not installed, relay disabled");
    }
  }
  fast_mutex_install(k32); /* only with RF2HOOK_FAST_MUTEX=1 */
}

/* Exe threads: named after their start routine when they are created. With the static CRT,
 * _beginthreadex passes its own stub to CreateThread and the routine inside its _tiddata parameter:
 * for that call site the routine is read from there, if it points into executable code of the exe. */
typedef HANDLE (WINAPI *createthread_fn)(LPSECURITY_ATTRIBUTES, SIZE_T, LPTHREAD_START_ROUTINE, LPVOID, DWORD, LPDWORD);
static createthread_fn g_createthread_orig;

static int in_exe_code(uintptr_t a) {
  IMAGE_NT_HEADERS64 *nt = (IMAGE_NT_HEADERS64 *)(g_base + ((IMAGE_DOS_HEADER *)g_base)->e_lfanew);
  IMAGE_SECTION_HEADER *sec = IMAGE_FIRST_SECTION(nt);
  for (WORD i = 0; i < nt->FileHeader.NumberOfSections; i++)
    if ((sec[i].Characteristics & IMAGE_SCN_MEM_EXECUTE) && a >= g_base + sec[i].VirtualAddress &&
        a < g_base + sec[i].VirtualAddress + sec[i].Misc.VirtualSize)
      return 1;
  return 0;
}

static HANDLE WINAPI createthread_hook(LPSECURITY_ATTRIBUTES sa, SIZE_T stack, LPTHREAD_START_ROUTINE start,
                                       LPVOID param, DWORD flags, LPDWORD tid) {
  uintptr_t caller = (uintptr_t)__builtin_return_address(0);
  /* read before the thread starts: the CRT stub may free its parameter */
  uintptr_t routine = (uintptr_t)start, field = 0;
  if (caller == g_base + g_build->crt_thread_call_rva + 6 && param) {
    field = *(const uintptr_t *)((const BYTE *)param + g_build->crt_initaddr_off);
    if (in_exe_code(field)) routine = field;
  }
  DWORD id = 0;
  HANDLE h = g_createthread_orig(sa, stack, start, param, flags, tid ? tid : &id);
  if (!h) return h;
  char name[16];
  if (in_exe_code(routine))
    snprintf(name, sizeof name, "rf2+%llx", (unsigned long long)(routine - g_base));
  else
    snprintf(name, sizeof name, "rf2@%llx", (unsigned long long)(caller - g_base));
  name_thread(h, name);
  logf_("thread %lu \"%s\": start %p, parameter field %p, created at exe+%llx", (unsigned long)(tid ? *tid : id),
        name, (void *)start, (void *)field, (unsigned long long)(caller - g_base));
  return h;
}

/* Threads of the other modules (JVM, Steam, Wine): named "<module>+<start offset>" by a scan */
typedef LONG (NTAPI *ntqit_fn)(HANDLE, int, PVOID, ULONG, PULONG);
typedef HRESULT (WINAPI *getdesc_fn)(HANDLE, PWSTR *);

static void name_other_threads(ntqit_fn ntqit, getdesc_fn getdesc) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
  if (snap == INVALID_HANDLE_VALUE) return;
  THREADENTRY32 te;
  te.dwSize = sizeof te;
  DWORD pid = GetCurrentProcessId();
  for (BOOL ok = Thread32First(snap, &te); ok; ok = Thread32Next(snap, &te)) {
    if (te.th32OwnerProcessID != pid) continue;
    HANDLE t = OpenThread(THREAD_QUERY_INFORMATION | THREAD_SET_LIMITED_INFORMATION, FALSE, te.th32ThreadID);
    if (!t) continue;
    PWSTR desc = NULL;
    int named = SUCCEEDED(getdesc(t, &desc)) && desc && desc[0];
    /* A name given right at creation may not reach Linux (Wine does not know the thread's Linux id
     * until it runs, and the thread keeps its creator's name): set it again, cheap and idempotent. */
    if (named && g_setdesc) g_setdesc(t, desc);
    if (desc) LocalFree(desc);
    void *start = NULL;
    if (!named && ntqit(t, 9 /* ThreadQuerySetWin32StartAddress */, &start, sizeof start, NULL) == 0) {
      HMODULE mod = NULL;
      char path[MAX_PATH], name[16];
      if (start && GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                      (LPCSTR)start, &mod) &&
          GetModuleFileNameA(mod, path, sizeof path)) {
        const char *b = strrchr(path, '\\');
        b = b ? b + 1 : path;
        int n = 0;
        while (b[n] && b[n] != '.' && n < 6) n++;
        snprintf(name, sizeof name, "%.*s+%llx", n, b, (unsigned long long)((uintptr_t)start - (uintptr_t)mod));
        for (char *c = name; *c; c++) *c = (char)tolower((unsigned char)*c);
        logf_("thread %lu \"%s\": start %s+%#llx", (unsigned long)te.th32ThreadID, name, b,
              (unsigned long long)((uintptr_t)start - (uintptr_t)mod));
      } else {
        snprintf(name, sizeof name, "?+%llx", (unsigned long long)(uintptr_t)start);
        logf_("thread %lu \"%s\": start %p outside any module", (unsigned long)te.th32ThreadID, name, start);
      }
      name_thread(t, name);
    }
    CloseHandle(t);
  }
  CloseHandle(snap);
}

static DWORD WINAPI thread_names_scan(void *arg) {
  (void)arg;
  name_thread(GetCurrentThread(), "rf2hook-names");
  ntqit_fn ntqit = (ntqit_fn)(void *)GetProcAddress(GetModuleHandleA("ntdll.dll"), "NtQueryInformationThread");
  getdesc_fn getdesc = (getdesc_fn)(void *)GetProcAddress(GetModuleHandleA("kernel32.dll"), "GetThreadDescription");
  if (!ntqit || !getdesc) return 0;
  /* the JVM, Jetty and Steam start their threads while the event loads: scan again now and then */
  static const DWORD delay_s[] = {5, 25, 30, 60};
  for (int i = 0;; i++) {
    Sleep(delay_s[i < 4 ? i : 3] * 1000);
    name_other_threads(ntqit, getdesc);
  }
}

static void thread_names_install(void) {
  char v[8];
  if (!GetEnvironmentVariableA("RF2HOOK_THREAD_NAMES", v, sizeof v) || v[0] != '1') return;
  HMODULE k32 = GetModuleHandleA("kernel32.dll");
  g_setdesc = (setdesc_fn)(void *)GetProcAddress(k32, "SetThreadDescription");
  if (!g_setdesc) {
    logf_("thread names: SetThreadDescription not available");
    return;
  }
  name_thread(GetCurrentThread(), "rf2-main");
  void *fn = (void *)GetProcAddress(k32, "CreateThread");
  if (fn && patch_iat(g_build->iat_createthread_rva, fn, (void *)createthread_hook, (void **)&g_createthread_orig))
    logf_("thread names: exe threads named at creation");
  HANDLE t = CreateThread(NULL, 64 * 1024, thread_names_scan, NULL, 0, NULL);
  if (t) CloseHandle(t);
}

static void install(void) {
  char off[8];
  AddVectoredExceptionHandler(1, so_handler);
  if (GetEnvironmentVariableA("RF2HOOK_OFF", off, sizeof off) && off[0] == '1') {
    logf_("RF2HOOK_OFF=1: proxy only, nothing changed");
    return;
  }
  g_base = (uintptr_t)GetModuleHandleA(NULL);
  g_build = detect_build();
  if (!g_build) return;
  logf_("build %s recognised, base %p", g_build->name, (void *)g_base);
  cmd_install(); /* control channel, only with RF2HOOK_CTL_PORT */
  pacing_install();
  thread_names_install(); /* only with RF2HOOK_THREAD_NAMES=1 */

  parse_events();
  if (g_nevents == 0) {
    logf_("RF2_EVENTS empty: event rotation not active");
  } else if (check_bytes("prep", g_build->prep_rva, g_build->prep_bytes, sizeof g_build->prep_bytes) &&
             check_bytes("lookup", g_build->lookup.rva, g_build->lookup.bytes, 8) &&
             check_bytes("new", g_build->op_new.rva, g_build->op_new.bytes, 8) &&
             check_bytes("assign", g_build->assign.rva, g_build->assign.bytes, 8) &&
             check_bytes("push", g_build->push.rva, g_build->push.bytes, 8) &&
             check_bytes("first", g_build->first.rva, g_build->first.bytes, 8)) {
    g_prep_orig = (prep_fn)hook(g_base + g_build->prep_rva, sizeof g_build->prep_bytes, (void *)prep_hook);
    logf_(g_prep_orig ? "event rotation active: %d events" : "event rotation hook FAILED", g_nevents);
  }

  char nogfx[8];
  if (GetEnvironmentVariableA("RF2HOOK_NOGFX", nogfx, sizeof nogfx) && (nogfx[0] == '1' || nogfx[0] == '2') &&
      (g_gmt_verbose = nogfx[0] == '2', 1) &&
      (g_keep_flags = GetEnvironmentVariableA("RF2HOOK_KEEPFLAGS", nogfx, sizeof nogfx) ? (uint32_t)strtoul(nogfx, NULL, 16) : 0, 1) &&
      (GetEnvironmentVariableA("RF2HOOK_KEEPPREFIX", g_keep_prefix, sizeof g_keep_prefix) < sizeof g_keep_prefix || (g_keep_prefix[0] = 0, 1)) &&
      check_bytes("gmt", g_build->gmt_rva, g_build->gmt_bytes, sizeof g_build->gmt_bytes) &&
      check_bytes("parser", g_build->parser_rva + g_build->parser_frame_off, g_build->parser_frame_bytes, sizeof g_build->parser_frame_bytes) &&
      check_bytes("scene_call", g_build->scene_ret_rva - 5, g_build->scene_call, sizeof g_build->scene_call)) {
    g_gmt_orig = (gmt_fn)hook(g_base + g_build->gmt_rva, sizeof g_build->gmt_bytes, (void *)gmt_hook);
    logf_(g_gmt_orig ? "track meshes: not loaded (except car slots, sector polygons and one mesh for the scene structures)" : "mesh hook FAILED");
  }
}

/* ---------- WebUI jar folder (several servers on the same installation) ----------
 * The exe creates the JVM with the constant "-Djava.class.path=Bin/rFactor2.jar" (relative to the
 * working directory) and rF2's Bootstrap puts the OSGi bundle cache in <jar folder>/Cache, wiping
 * it at every start (org.osgi.framework.storage.clean=onFirstInit). Two servers on the same
 * installation would delete each other's cache. With RF2HOOK_JAR (e.g. "jvm5398/r.jar", at most
 * 16 characters like the original) the string is rewritten before the JVM starts: the manager
 * prepares that folder with the jar and the Bundles. The string is searched in the exe's sections
 * instead of at an address, so it does not depend on the build; if it is not found exactly once nothing changes. */
static void patch_classpath(void) {
  char want[32];
  DWORD k = GetEnvironmentVariableA("RF2HOOK_JAR", want, sizeof want);
  if (!k) return;
  static const char orig[] = "-Djava.class.path=Bin/rFactor2.jar";
  const size_t olen = sizeof orig; /* including the terminating zero */
  const size_t plen = sizeof "-Djava.class.path=" - 1;
  if (k >= sizeof want || k > olen - 1 - plen || strpbrk(want, "\\:\"")) {
    logf_("invalid RF2HOOK_JAR (\"%s\"): classpath unchanged", want);
    return;
  }
  BYTE *base = (BYTE *)GetModuleHandleA(NULL);
  IMAGE_NT_HEADERS64 *nt = (IMAGE_NT_HEADERS64 *)(base + ((IMAGE_DOS_HEADER *)base)->e_lfanew);
  IMAGE_SECTION_HEADER *sec = IMAGE_FIRST_SECTION(nt);
  BYTE *found = NULL;
  int count = 0;
  for (WORD i = 0; i < nt->FileHeader.NumberOfSections; i++) {
    BYTE *s = base + sec[i].VirtualAddress;
    DWORD size = sec[i].Misc.VirtualSize;
    for (DWORD j = 0; size >= olen && j <= size - olen; j++) {
      if (s[j] == '-' && memcmp(s + j, orig, olen) == 0) { found = s + j; count++; }
    }
  }
  if (count != 1) {
    logf_("classpath: string found %d times instead of 1, unchanged", count);
    return;
  }
  DWORD old;
  if (!VirtualProtect(found, olen, PAGE_READWRITE, &old)) {
    logf_("classpath: VirtualProtect failed, unchanged");
    return;
  }
  memset(found + plen, 0, olen - plen);
  memcpy(found + plen, want, k);
  VirtualProtect(found, olen, old, &old);
  logf_("WebUI classpath: %s (separate OSGi cache)", (char *)found);
}

/* Only inside the dedicated server: if another program loaded steam_api64.dll we stay a plain proxy
 * (without opening the log, which would otherwise be overwritten). */
static int is_dedicated(void) {
  char path[MAX_PATH];
  DWORD n = GetModuleFileNameA(NULL, path, sizeof path);
  if (!n || n >= sizeof path) return 0;
  const char *base = strrchr(path, '\\');
  base = base ? base + 1 : path;
  return _stricmp(base, "rFactor2 Dedicated.exe") == 0;
}

BOOL WINAPI DllMain(HINSTANCE inst, DWORD reason, LPVOID reserved) {
  (void)reserved;
  if (reason == DLL_PROCESS_ATTACH) {
    DisableThreadLibraryCalls(inst);
    if (!is_dedicated()) return TRUE;
    log_open();
    logf_("rf2hook loaded");
    alloc_prof_install(); /* only with RF2HOOK_PROFILE=<seconds> */
    patch_classpath();    /* only with RF2HOOK_JAR */
    install();
  }
  return TRUE;
}
