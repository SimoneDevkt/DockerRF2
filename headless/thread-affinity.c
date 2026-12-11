#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int number(const char *text, int min, int max) {
  char *end;
  long value = strtol(text, &end, 10);
  return end != text && !*end && value >= min && value <= max ? (int)value : -1;
}

static int named_thread(int pid, int tid, const char *name) {
  char path[80], comm[32];
  snprintf(path, sizeof path, "/proc/%d/task/%d/comm", pid, tid);
  FILE *file = fopen(path, "r");
  if (!file) return 0;
  int matches = 0;
  if (fgets(comm, sizeof comm, file)) {
    comm[strcspn(comm, "\n")] = '\0';
    matches = strcmp(comm, name) == 0;
  }
  fclose(file);
  return matches;
}

/* The launcher is the group leader even when a launch prefix wraps Wine. */
static int find_dedicated(int group) {
  if (named_thread(group, group, "rf2-main")) return group;
  DIR *proc = opendir("/proc");
  if (!proc) return 0;
  int dedicated = 0;
  for (struct dirent *entry; (entry = readdir(proc));) {
    int pid = number(entry->d_name, 1, INT_MAX);
    if (pid > 0 && getpgid(pid) == group && named_thread(pid, pid, "rf2-main")) {
      dedicated = pid;
      break;
    }
  }
  closedir(proc);
  return dedicated;
}

static int wine_prefix(int pid, struct stat *info) {
  char path[PATH_MAX], prefix[PATH_MAX] = "", home[PATH_MAX] = "";
  snprintf(path, sizeof path, "/proc/%d/environ", pid);
  FILE *file = fopen(path, "r");
  if (!file) return 0;
  char *entry = NULL;
  size_t size = 0;
  ssize_t length;
  while ((length = getdelim(&entry, &size, '\0', file)) > 0) {
    if (length > 11 && !strncmp(entry, "WINEPREFIX=", 11) && length - 11 <= PATH_MAX)
      memcpy(prefix, entry + 11, (size_t)length - 11);
    if (length > 5 && !strncmp(entry, "HOME=", 5) && length - 5 <= PATH_MAX)
      memcpy(home, entry + 5, (size_t)length - 5);
  }
  free(entry);
  fclose(file);
  if (prefix[0]) return prefix[0] == '/' && stat(prefix, info) == 0;
  if (home[0] != '/') return 0;
  int len = snprintf(path, sizeof path, "%s/.wine", home);
  return len < (int)sizeof path && stat(path, info) == 0;
}

static int is_wineserver(int pid) {
  return named_thread(pid, pid, "wineserver") || named_thread(pid, pid, "wineserver64") ||
         named_thread(pid, pid, "wineserver32");
}

static int find_wineserver(int dedicated) {
  struct stat target;
  if (!wine_prefix(dedicated, &target)) return 0;
  DIR *proc = opendir("/proc");
  if (!proc) return 0;
  int server = 0;
  for (struct dirent *entry; (entry = readdir(proc));) {
    int pid = number(entry->d_name, 1, INT_MAX);
    if (pid <= 0 || !is_wineserver(pid)) continue;
    struct stat candidate;
    if (!wine_prefix(pid, &candidate) ||
        candidate.st_dev != target.st_dev || candidate.st_ino != target.st_ino) continue;
    if (server) { server = 0; break; }
    server = pid;
  }
  closedir(proc);
  return server;
}

static DIR *open_threads(int pid) {
  char path[48];
  snprintf(path, sizeof path, "/proc/%d/task", pid);
  return opendir(path);
}

static int find_network_thread(DIR *threads, int pid) {
  /* The build 1134 ISI start routine, named by rf2hook. Keep the existing affinity if ambiguous. */
  int network = 0;
  for (struct dirent *entry; (entry = readdir(threads));) {
    int tid = number(entry->d_name, 1, INT_MAX);
    if (tid <= 0 || !named_thread(pid, tid, "rf2+5c74a0")) continue;
    if (network) { network = 0; break; }
    network = tid;
  }
  rewinddir(threads);
  return network;
}

static void apply_affinity(int tid, const cpu_set_t *cpus, int *reported_error) {
  cpu_set_t current;
  if (sched_getaffinity(tid, sizeof current, &current) == -1) return;
  if (CPU_EQUAL(&current, cpus)) return;
  if (sched_setaffinity(tid, sizeof current, cpus) == -1 && errno != ESRCH && !*reported_error) {
    fprintf(stderr, "Thread affinity: could not pin TID %d: %s\n", tid, strerror(errno));
    *reported_error = 1;
  }
}

static void pin_threads(DIR *threads, int pid, int network, const cpu_set_t *hot,
                        const cpu_set_t *workers, int *reported_error) {
  for (struct dirent *entry; (entry = readdir(threads));) {
    int tid = number(entry->d_name, 1, INT_MAX);
    if (tid > 0) apply_affinity(tid, tid == pid || tid == network ? hot : workers, reported_error);
  }
}

int main(int argc, char **argv) {
  int group = argc == 3 ? number(argv[1], 1, INT_MAX) : -1;
  int cpu = argc == 3 ? number(argv[2], 0, CPU_SETSIZE - 1) : -1;
  cpu_set_t hot, workers;
  if (group < 0 || cpu < 0 || sched_getaffinity(0, sizeof workers, &workers) == -1 ||
      !CPU_ISSET(cpu, &workers) || CPU_COUNT(&workers) < 2) {
    fprintf(stderr, "Thread affinity disabled: RF2_THREAD_CPU must select an allowed CPU and leave at least one other CPU available.\n");
    return 1;
  }
  CPU_ZERO(&hot);
  CPU_SET(cpu, &hot);
  CPU_CLR(cpu, &workers);

  int pid = 0, network = 0, server = 0, scans = 0, reported_error = 0;
  while (getpgid(group) == group) {
    if (!pid) pid = find_dedicated(group);
    DIR *threads = pid && named_thread(pid, pid, "rf2-main") ? open_threads(pid) : NULL;
    if (threads) {
      if (!network || !named_thread(pid, network, "rf2+5c74a0")) {
        network = find_network_thread(threads, pid);
        if (network)
          fprintf(stderr, "Thread affinity: dedicated PID %d and ISI network TID %d on CPU %d; other dedicated threads use remaining CPUs.\n",
                  pid, network, cpu);
      }
      if (network) {
        pin_threads(threads, pid, network, &hot, &workers, &reported_error);
        if (server && !is_wineserver(server)) server = 0;
        if (!server && scans % 4 == 0) {
          server = find_wineserver(pid);
          if (server) fprintf(stderr, "Thread affinity: wineserver PID %d on CPU %d.\n", server, cpu);
        }
        DIR *wine_threads = server ? open_threads(server) : NULL;
        if (wine_threads) {
          pin_threads(wine_threads, 0, 0, &hot, &hot, &reported_error);
          closedir(wine_threads);
        } else server = 0;
      }
      closedir(threads);
    } else {
      pid = network = server = 0;
    }
    if (++scans == 120 && (!network || !server)) {
      fprintf(stderr, "Thread affinity: still waiting to identify %s.\n", network ? "the matching wineserver" : "the dedicated and ISI network threads");
    }
    usleep(500000);
  }
  return 0;
}
