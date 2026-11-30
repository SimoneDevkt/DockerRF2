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
 *
 * Log: <installation>\UserData\Log\<RF2HOOK_LOG>
 */
#include <windows.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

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
  DWORD iat_gqcs_rva, iocp_poll_call_rva;
  BYTE iocp_poll_call[6];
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
  uint64_t r = g_prep_orig(self, a2, a3, a4);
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
  static const char *const keep[] = {"LFTIRE", "RFTIRE", "LRTIRE", "RRTIRE", "VEHICLE"};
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
  if ((uintptr_t)__builtin_return_address(0) == g_base + g_build->scene_ret_rva) {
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
static DWORD g_net_sleep_ms = 50;

static DWORD WINAPI sleepex_hook(DWORD ms, BOOL alertable) {
  if ((uintptr_t)__builtin_return_address(0) == g_net_sleepex_ret && ms <= 1) {
    ms = g_net_sleep_ms;
    /* In this dedicated-server loop the alertable wait is only pacing.
     * APC delivery is not required, and FALSE avoids alertable-wait IPC under Wine. */
    alertable = FALSE;
  }
  return g_sleepex_orig(ms, alertable);
}

static VOID WINAPI sleep_hook(DWORD ms) {
  if ((uintptr_t)__builtin_return_address(0) == g_main_spin_ret && ms == 0)
    ms = 1;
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

static BOOL WINAPI gqcs_hook(HANDLE port, LPDWORD bytes, PULONG_PTR key,
                             LPOVERLAPPED *overlapped, DWORD timeout) {
  if ((uintptr_t)__builtin_return_address(0) != g_iocp_poll_ret || !overlapped)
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

static void pacing_install(void) {
  HMODULE k32 = GetModuleHandleA("kernel32.dll");
  if (!k32) return;
  char v[16];
  long net_ms = 50;
  if (GetEnvironmentVariableA("RF2HOOK_NET_SLEEP_MS", v, sizeof v)) {
    char *e;
    long n = strtol(v, &e, 10);
    if (e != v && n >= 0 && n <= 50) net_ms = n;
  }
  if (net_ms > 0 && check_bytes("net_sleepex", g_build->net_sleepex_call_rva, g_build->net_sleepex_call, 6)) {
    void *fn = (void *)GetProcAddress(k32, "SleepEx");
    g_net_sleep_ms = (DWORD)net_ms;
    g_net_sleepex_ret = g_base + g_build->net_sleepex_call_rva + 6;
    if (fn && patch_iat(g_build->iat_sleepex_rva, fn, (void *)sleepex_hook, (void **)&g_sleepex_orig))
      logf_("CPU pacing: net thread SleepEx(0|1, FALSE/TRUE) -> %lu ms, alertable disabled", (unsigned long)g_net_sleep_ms);
  }
  int nospin = 1;
  if (GetEnvironmentVariableA("RF2HOOK_MAIN_NOSPIN", v, sizeof v) && v[0] == '0') nospin = 0;
  if (nospin && check_bytes("main_spin", g_build->main_spin_call_rva, g_build->main_spin_call, 6)) {
    void *fn = (void *)GetProcAddress(k32, "Sleep");
    g_main_spin_ret = g_base + g_build->main_spin_call_rva + 6;
    if (fn && patch_iat(g_build->iat_sleep_rva, fn, (void *)sleep_hook, (void **)&g_sleep_orig))
      logf_("CPU pacing: main loop Sleep(0) spin -> 1 ms");
  }
  DWORD len = GetEnvironmentVariableA("RF2HOOK_IOCP_POLL_MS", v, sizeof v);
  if (len && len < sizeof v) {
    char *end;
    long ms = strtol(v, &end, 10);
    LARGE_INTEGER frequency;
    if (end != v && !*end && ms >= 1 && ms <= 20 && QueryPerformanceFrequency(&frequency) &&
        frequency.QuadPart >= 1000 &&
        check_bytes("iocp_poll", g_build->iocp_poll_call_rva, g_build->iocp_poll_call, 6)) {
      void *fn = (void *)GetProcAddress(k32, "GetQueuedCompletionStatus");
      g_iocp_poll_ticks = frequency.QuadPart * ms / 1000;
      g_iocp_poll_ret = g_base + g_build->iocp_poll_call_rva + 6;
      if (fn && patch_iat(g_build->iat_gqcs_rva, fn, (void *)gqcs_hook, (void **)&g_gqcs_orig))
        logf_("CPU pacing: empty IOCP polls spaced by %ld ms", ms);
    }
  }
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
