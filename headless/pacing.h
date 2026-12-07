#ifndef RF2_PACING_H
#define RF2_PACING_H

#include <stdlib.h>

static inline int pacing_option(const char *text, int maximum, int fallback) {
  char *end;
  long value = strtol(text, &end, 10);
  return end != text && !*end && value >= 0 && value <= maximum ? (int)value : fallback;
}

typedef struct {
  unsigned sleep_ms;
  int nonalertable;
} NetPacing;

static inline NetPacing net_pacing(const char *sleep_ms, const char *nonalertable) {
  unsigned delay = (unsigned)pacing_option(sleep_ms, 50, 50);
  return (NetPacing){ delay, pacing_option(nonalertable, 1, delay != 0) };
}

#endif
