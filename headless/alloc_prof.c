/*
 * Allocation profiler of the dedicated server (diagnostics only, enabled with RF2HOOK_PROFILE=<seconds>).
 *
 * Hooks, in the exe's import table, HeapAlloc/HeapReAlloc/HeapFree/VirtualAlloc/
 * VirtualFree. For every live block it remembers the stack of whoever allocated it (8 return
 * addresses). After <seconds> it writes UserData\Log\rf2hook-alloc.txt: for each stack the live bytes and
 * the number of blocks, sorted. Addresses inside the exe are written as RVAs (+0x...).
 * Slow while loading (one stack walk per allocation): do not use it in a race.
 */
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

void rf2_log(const char *fmt, ...);
const char *rf2_log_dir(void);

#define FRAMES 8
#define PTR_CAP (1u << 22)  /* tracked live blocks (4M) */
#define SITE_CAP (1u << 16) /* distinct stacks */

typedef struct { uintptr_t ptr; uint64_t size; uint32_t site; uint32_t used; } PtrEnt;
typedef struct { void *frames[FRAMES]; uint64_t live; uint64_t count; uint32_t used; } Site;

static PtrEnt *g_ptrs;
static Site *g_sites;
static uint32_t g_nptrs, g_nsites;
static int g_overflow;
static SRWLOCK g_lock = SRWLOCK_INIT;
static uintptr_t g_exe_lo, g_exe_hi;

typedef LPVOID(WINAPI *HeapAlloc_t)(HANDLE, DWORD, SIZE_T);
typedef LPVOID(WINAPI *HeapReAlloc_t)(HANDLE, DWORD, LPVOID, SIZE_T);
typedef BOOL(WINAPI *HeapFree_t)(HANDLE, DWORD, LPVOID);
typedef LPVOID(WINAPI *VirtualAlloc_t)(LPVOID, SIZE_T, DWORD, DWORD);
typedef BOOL(WINAPI *VirtualFree_t)(LPVOID, SIZE_T, DWORD);
static HeapAlloc_t r_HeapAlloc;
static HeapReAlloc_t r_HeapReAlloc;
static HeapFree_t r_HeapFree;
static VirtualAlloc_t r_VirtualAlloc;
static VirtualFree_t r_VirtualFree;

static uint32_t hash_ptr(uintptr_t p) { return (uint32_t)((p >> 4) * 2654435761u) & (PTR_CAP - 1); }

static uint32_t site_of(void **fr) {
  uint64_t h = 1469598103934665603ull;
  for (int i = 0; i < FRAMES; i++) h = (h ^ (uintptr_t)fr[i]) * 1099511628211ull;
  uint32_t i = (uint32_t)h & (SITE_CAP - 1);
  for (uint32_t n = 0; n < SITE_CAP; n++, i = (i + 1) & (SITE_CAP - 1)) {
    Site *s = &g_sites[i];
    if (!s->used) {
      if (g_nsites > SITE_CAP * 3 / 4) { g_overflow = 1; return UINT32_MAX; }
      s->used = 1;
      memcpy(s->frames, fr, sizeof s->frames);
      g_nsites++;
      return i;
    }
    if (!memcmp(s->frames, fr, sizeof s->frames)) return i;
  }
  return UINT32_MAX;
}

static void track(void *p, uint64_t size, void **fr) {
  if (!p) return;
  AcquireSRWLockExclusive(&g_lock);
  uint32_t site = site_of(fr);
  if (site != UINT32_MAX && g_nptrs < PTR_CAP * 7 / 10) {
    uint32_t i = hash_ptr((uintptr_t)p);
    while (g_ptrs[i].used && g_ptrs[i].ptr != (uintptr_t)p) i = (i + 1) & (PTR_CAP - 1);
    if (g_ptrs[i].used) { /* same address already present: replace it */
      g_sites[g_ptrs[i].site].live -= g_ptrs[i].size;
      g_sites[g_ptrs[i].site].count--;
    } else {
      g_nptrs++;
    }
    g_ptrs[i] = (PtrEnt){(uintptr_t)p, size, site, 1};
    g_sites[site].live += size;
    g_sites[site].count++;
  } else {
    g_overflow = 1;
  }
  ReleaseSRWLockExclusive(&g_lock);
}

/* removal with backward shift (no tombstones) */
static void untrack(void *p) {
  if (!p) return;
  AcquireSRWLockExclusive(&g_lock);
  uint32_t i = hash_ptr((uintptr_t)p);
  while (g_ptrs[i].used && g_ptrs[i].ptr != (uintptr_t)p) i = (i + 1) & (PTR_CAP - 1);
  if (g_ptrs[i].used) {
    g_sites[g_ptrs[i].site].live -= g_ptrs[i].size;
    g_sites[g_ptrs[i].site].count--;
    g_nptrs--;
    uint32_t j = i;
    for (;;) {
      g_ptrs[i].used = 0;
      for (;;) {
        j = (j + 1) & (PTR_CAP - 1);
        if (!g_ptrs[j].used) goto done;
        uint32_t k = hash_ptr(g_ptrs[j].ptr);
        if (i <= j ? (i < k && k <= j) : (i < k || k <= j)) continue;
        break;
      }
      g_ptrs[i] = g_ptrs[j];
      i = j;
    }
  }
done:
  ReleaseSRWLockExclusive(&g_lock);
}

#define CAPTURE(fr) void *fr[FRAMES] = {0}; RtlCaptureStackBackTrace(1, FRAMES, fr, NULL)

static LPVOID WINAPI h_HeapAlloc(HANDLE h, DWORD f, SIZE_T n) {
  CAPTURE(fr);
  LPVOID p = r_HeapAlloc(h, f, n);
  track(p, n, fr);
  return p;
}
static LPVOID WINAPI h_HeapReAlloc(HANDLE h, DWORD f, LPVOID old, SIZE_T n) {
  CAPTURE(fr);
  LPVOID p = r_HeapReAlloc(h, f, old, n);
  if (p) { untrack(old); track(p, n, fr); }
  return p;
}
static BOOL WINAPI h_HeapFree(HANDLE h, DWORD f, LPVOID p) {
  untrack(p);
  return r_HeapFree(h, f, p);
}
static LPVOID WINAPI h_VirtualAlloc(LPVOID a, SIZE_T n, DWORD type, DWORD prot) {
  CAPTURE(fr);
  LPVOID p = r_VirtualAlloc(a, n, type, prot);
  /* only committed memory is counted; a commit inside a reservation has the same base address
   * only if it starts at the beginning, the other commits are recorded at their own address */
  if (p && (type & MEM_COMMIT)) track(p, n, fr);
  return p;
}
static BOOL WINAPI h_VirtualFree(LPVOID a, SIZE_T n, DWORD type) {
  if (type & MEM_RELEASE) untrack(a);
  return r_VirtualFree(a, n, type);
}

/* Replaces the "dll!name" import in the exe's IAT with repl; returns the original */
static void *patch_iat(const char *dll, const char *name, void *repl) {
  BYTE *base = (BYTE *)GetModuleHandleA(NULL);
  IMAGE_NT_HEADERS64 *nt = (IMAGE_NT_HEADERS64 *)(base + ((IMAGE_DOS_HEADER *)base)->e_lfanew);
  IMAGE_DATA_DIRECTORY dir = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
  for (IMAGE_IMPORT_DESCRIPTOR *d = (IMAGE_IMPORT_DESCRIPTOR *)(base + dir.VirtualAddress); d->Name; d++) {
    if (_stricmp((char *)(base + d->Name), dll)) continue;
    IMAGE_THUNK_DATA64 *names = (IMAGE_THUNK_DATA64 *)(base + d->OriginalFirstThunk);
    IMAGE_THUNK_DATA64 *iat = (IMAGE_THUNK_DATA64 *)(base + d->FirstThunk);
    for (; names->u1.AddressOfData; names++, iat++) {
      if (IMAGE_SNAP_BY_ORDINAL64(names->u1.Ordinal)) continue;
      IMAGE_IMPORT_BY_NAME *ibn = (IMAGE_IMPORT_BY_NAME *)(base + names->u1.AddressOfData);
      if (strcmp((char *)ibn->Name, name)) continue;
      void *orig = (void *)iat->u1.Function;
      DWORD old;
      VirtualProtect(&iat->u1.Function, sizeof(void *), PAGE_READWRITE, &old);
      iat->u1.Function = (ULONGLONG)(uintptr_t)repl;
      VirtualProtect(&iat->u1.Function, sizeof(void *), old, &old);
      return orig;
    }
  }
  return NULL;
}

static int cmp_site(const void *a, const void *b) {
  const Site *x = *(const Site *const *)a, *y = *(const Site *const *)b;
  return x->live < y->live ? 1 : x->live > y->live ? -1 : 0;
}

static void dump(void) {
  char path[MAX_PATH * 2];
  snprintf(path, sizeof path, "%s\\rf2hook-alloc.txt", rf2_log_dir());
  HANDLE f = CreateFileA(path, GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (f == INVALID_HANDLE_VALUE) { rf2_log("profile: cannot write %s", path); return; }
  Site **list = r_VirtualAlloc(NULL, SITE_CAP * sizeof(Site *), MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  char line[1024];
  DWORD w;
  AcquireSRWLockExclusive(&g_lock);
  uint32_t n = 0;
  uint64_t total = 0;
  for (uint32_t i = 0; i < SITE_CAP; i++)
    if (g_sites[i].used && g_sites[i].live) { list[n++] = &g_sites[i]; total += g_sites[i].live; }
  qsort(list, n, sizeof *list, cmp_site);
  int k = snprintf(line, sizeof line, "# live %.1f MB in %u blocks, %u stacks, overflow=%d\r\n",
                   total / 1048576.0, g_nptrs, n, g_overflow);
  WriteFile(f, line, k, &w, NULL);
  for (uint32_t i = 0; i < n && list[i]->live >= 65536; i++) {
    k = snprintf(line, sizeof line, "%10.3f MB %8llu", list[i]->live / 1048576.0, (unsigned long long)list[i]->count);
    for (int j = 0; j < FRAMES; j++) {
      uintptr_t a = (uintptr_t)list[i]->frames[j];
      if (!a) break;
      k += a >= g_exe_lo && a < g_exe_hi ? snprintf(line + k, sizeof line - k, " +%#llx", (unsigned long long)(a - g_exe_lo))
                                         : snprintf(line + k, sizeof line - k, " %#llx", (unsigned long long)a);
    }
    line[k++] = '\r';
    line[k++] = '\n';
    WriteFile(f, line, k, &w, NULL);
  }
  ReleaseSRWLockExclusive(&g_lock);
  CloseHandle(f);
  rf2_log("profile written: %.1f MB live in %u stacks -> %s", total / 1048576.0, n, path);
}

static DWORD WINAPI dump_thread(LPVOID secs) {
  Sleep((DWORD)(uintptr_t)secs * 1000);
  dump();
  return 0;
}

void alloc_prof_install(void) {
  char v[16];
  if (!GetEnvironmentVariableA("RF2HOOK_PROFILE", v, sizeof v)) return;
  int secs = atoi(v);
  if (secs <= 0) return;
  BYTE *base = (BYTE *)GetModuleHandleA(NULL);
  IMAGE_NT_HEADERS64 *nt = (IMAGE_NT_HEADERS64 *)(base + ((IMAGE_DOS_HEADER *)base)->e_lfanew);
  g_exe_lo = (uintptr_t)base;
  g_exe_hi = g_exe_lo + nt->OptionalHeader.SizeOfImage;
  g_ptrs = VirtualAlloc(NULL, (SIZE_T)PTR_CAP * sizeof(PtrEnt), MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  g_sites = VirtualAlloc(NULL, (SIZE_T)SITE_CAP * sizeof(Site), MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!g_ptrs || !g_sites) { rf2_log("profile: out of memory"); return; }
  /* the originals are the pointers found in the IAT; in DllMain only this thread runs */
  void *p;
  int ok = 0;
  if ((p = patch_iat("KERNEL32.dll", "HeapAlloc", (void *)h_HeapAlloc))) { r_HeapAlloc = (HeapAlloc_t)p; ok++; }
  if ((p = patch_iat("KERNEL32.dll", "HeapReAlloc", (void *)h_HeapReAlloc))) { r_HeapReAlloc = (HeapReAlloc_t)p; ok++; }
  if ((p = patch_iat("KERNEL32.dll", "HeapFree", (void *)h_HeapFree))) { r_HeapFree = (HeapFree_t)p; ok++; }
  if ((p = patch_iat("KERNEL32.dll", "VirtualAlloc", (void *)h_VirtualAlloc))) { r_VirtualAlloc = (VirtualAlloc_t)p; ok++; }
  if ((p = patch_iat("KERNEL32.dll", "VirtualFree", (void *)h_VirtualFree))) { r_VirtualFree = (VirtualFree_t)p; ok++; }
  if (!r_VirtualAlloc) r_VirtualAlloc = VirtualAlloc; /* also used by dump() */
  rf2_log("allocation profiler active: %d/5 imports hooked, report in %d s", ok, secs);
  CloseHandle(CreateThread(NULL, 0, dump_thread, (LPVOID)(uintptr_t)secs, 0, NULL));
}
