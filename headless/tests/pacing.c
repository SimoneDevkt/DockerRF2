#include <assert.h>
#include "../pacing.h"

static void check_net(const char *sleep, const char *mode, unsigned ms, int nonalertable) {
  NetPacing policy = net_pacing(sleep, mode);
  assert(policy.sleep_ms == ms && policy.nonalertable == nonalertable);
}

int main(void) {
  check_net("", "", 50, 1);
  check_net("0", "", 0, 0);
  check_net("0", "0", 0, 0);
  check_net("0", "1", 0, 1);
  check_net("1", "", 1, 1);
  check_net("2", "0", 2, 0);
  check_net("50", "1", 50, 1);
  check_net("51", "", 50, 1);
  check_net("-1", "", 50, 1);
  check_net("2ms", "", 50, 1);
  check_net("99999999999999999", "2", 50, 1);
  check_net("0", "1bad", 0, 0);
  assert(pacing_option("0", 1, 1) == 0);
  assert(pacing_option("1", 1, 1) == 1);
  assert(pacing_option("invalid", 1, 1) == 1);
  /* RF2HOOK_NET_RECV_MAX (0..1024, default 0) and RF2HOOK_NET_GSN_CACHE (0..1, default 0) */
  assert(pacing_option("", 1024, 0) == 0);
  assert(pacing_option("0", 1024, 0) == 0);
  assert(pacing_option("16", 1024, 0) == 16);
  assert(pacing_option("1024", 1024, 0) == 1024);
  assert(pacing_option("1025", 1024, 0) == 0);
  assert(pacing_option("-5", 1024, 0) == 0);
  assert(pacing_option("", 1, 0) == 0);
  assert(pacing_option("1", 1, 0) == 1);
  assert(pacing_option("2", 1, 0) == 0);
  return 0;
}
