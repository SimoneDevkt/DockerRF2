/*
 * rf2hook control channel: admin commands and chat without the server window.
 *
 * Active only if RF2HOOK_CTL_PORT is set. Listens ONLY on 127.0.0.1 and expects as first line
 * "auth <RF2HOOK_CTL_TOKEN>". Then one command per line, answer "ok" or "err <reason>":
 *   next_session | restart_race | restart_warmup | restart_event | next_event
 *   boot <slot> | ban <slot> | move_up <slot> | move_down <slot>
 *   chat <text>             (max 127 characters, like the window)
 *   ping
 * The command types are those of the WIN32 window buttons (docs/technical-notes.md, "Admin commands").
 */
#include <winsock2.h>
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void rf2_log(const char *fmt, ...);
int rf2_cmd(int type, int slot);   /* 0 = ok, otherwise error */
int rf2_chat(const char *text);    /* 0 = ok, 1 = channel not available, 2 = busy */

static char g_token[128];
static int g_port;

typedef struct { const char *name; int type; int needs_slot; } Cmd;
static const Cmd CMDS[] = {
  {"restart_race", 1, 0},  {"restart_warmup", 2, 0}, {"restart_event", 3, 0},
  {"next_session", 4, 0},  {"next_event", 5, 0},
  {"boot", 0x18, 1}, {"ban", 0x19, 1}, {"move_up", 0x1a, 1}, {"move_down", 0x1b, 1},
};

static void reply(SOCKET s, const char *msg) {
  char buf[256];
  int n = snprintf(buf, sizeof buf, "%s\n", msg);
  send(s, buf, n, 0);
}

static void handle_line(SOCKET s, char *line, int *authed) {
  size_t len = strlen(line);
  while (len && (line[len - 1] == '\r' || line[len - 1] == ' ')) line[--len] = 0;
  char *arg = strchr(line, ' ');
  if (arg) *arg++ = 0;
  if (!*authed) {
    if (!strcmp(line, "auth") && arg && (!g_token[0] || !strcmp(arg, g_token))) { *authed = 1; reply(s, "ok"); }
    else reply(s, "err auth");
    return;
  }
  if (!strcmp(line, "ping")) { reply(s, "ok"); return; }
  if (!strcmp(line, "chat")) {
    if (!arg || !*arg) { reply(s, "err empty text"); return; }
    int r = rf2_chat(arg);
    reply(s, r == 0 ? "ok" : r == 2 ? "err chat busy" : "err chat not available");
    if (r == 0) rf2_log("ctl: chat \"%s\"", arg);
    return;
  }
  for (size_t i = 0; i < sizeof CMDS / sizeof CMDS[0]; i++) {
    if (strcmp(line, CMDS[i].name)) continue;
    int slot = 0;
    if (CMDS[i].needs_slot) {
      char *end;
      long v = arg ? strtol(arg, &end, 10) : -1;
      if (!arg || *end || v < 0 || v > 103) { reply(s, "err invalid slot (0-103)"); return; }
      slot = (int)v;
    }
    int r = rf2_cmd(CMDS[i].type, slot);
    reply(s, r == 0 ? "ok" : "err command not available");
    if (r == 0) rf2_log("ctl: %s%s%s", CMDS[i].name, CMDS[i].needs_slot ? " " : "", CMDS[i].needs_slot ? arg : "");
    return;
  }
  reply(s, "err unknown command");
}

static DWORD WINAPI ctl_thread(LPVOID unused) {
  (void)unused;
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa)) { rf2_log("ctl: WSAStartup failed"); return 0; }
  SOCKET ls = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_port = htons((u_short)g_port);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  BOOL yes = TRUE;
  setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, (const char *)&yes, sizeof yes);
  if (ls == INVALID_SOCKET || bind(ls, (struct sockaddr *)&a, sizeof a) || listen(ls, 4)) {
    rf2_log("ctl: cannot listen on 127.0.0.1:%d (error %d)", g_port, WSAGetLastError());
    return 0;
  }
  rf2_log("ctl: listening on 127.0.0.1:%d", g_port);
  for (;;) {
    SOCKET s = accept(ls, NULL, NULL);
    if (s == INVALID_SOCKET) { Sleep(200); continue; }
    DWORD tmo = 30000;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char *)&tmo, sizeof tmo);
    char buf[1024];
    int used = 0, authed = 0;
    for (;;) {
      int n = recv(s, buf + used, (int)sizeof buf - 1 - used, 0);
      if (n <= 0) break;
      used += n;
      buf[used] = 0;
      char *nl;
      while ((nl = memchr(buf, '\n', used))) {
        *nl = 0;
        handle_line(s, buf, &authed);
        int rest = used - (int)(nl + 1 - buf);
        memmove(buf, nl + 1, rest);
        used = rest;
        buf[used] = 0;
      }
      if (used >= (int)sizeof buf - 1) { reply(s, "err line too long"); break; }
    }
    closesocket(s);
  }
  return 0;
}

void ctl_start(void) {
  char v[16];
  if (!GetEnvironmentVariableA("RF2HOOK_CTL_PORT", v, sizeof v)) return;
  g_port = atoi(v);
  if (g_port <= 0 || g_port > 65535) { rf2_log("ctl: invalid RF2HOOK_CTL_PORT"); return; }
  if (!GetEnvironmentVariableA("RF2HOOK_CTL_TOKEN", g_token, sizeof g_token)) g_token[0] = 0;
  if (!g_token[0]) rf2_log("ctl: warning, no RF2HOOK_CTL_TOKEN (any auth accepted)");
  CloseHandle(CreateThread(NULL, 0, ctl_thread, NULL, 0, NULL));
}
