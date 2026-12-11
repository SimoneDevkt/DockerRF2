# Multiplayer performance benchmark

The benchmark runs inside an existing container. It reads CPU counters, affinity and optional
standings from the local WebUI. It leaves the running configuration untouched. From the repository
root, with a session already running:

```sh
docker compose exec -T rfactor2 node --input-type=module - baseline 120 5 jsonl 5397 \
  < manager/benchmark.mjs > baseline.jsonl
docker compose exec -T rfactor2 node --input-type=module - baseline 120 5 csv 5397 \
  < manager/benchmark.mjs > baseline.csv
```

The arguments are label, total seconds, interval seconds, format and optional local WebUI port
(`0` skips standings). Use one output format per run. Each row represents a sampling interval.
CPU percentages are per logical CPU. The container figure includes the manager, Wine and the
benchmark process. Track the busiest dedicated thread alongside total CPU. JSON Lines includes
steal per vCPU and thread IDs. Compare the steal for the actual cpuset. Empty CSV fields and JSON
nulls mean unavailable counters. The sampler identifies the dedicated and Wine by their Linux
process names. Process rates are unavailable for intervals with process restarts. The optional
vehicle count includes AI and may also include spectators in standings.
`cpuPressurePct` is the share of the interval when at least one task in the container was stalled
waiting for CPU, from cgroup v2 PSI where available.

## Test order

1. Record the image revision, Wine version, NTSync usage, allowed CPUs, CPU quota, event, plugins
   and effective `CPU pacing:` entries in `UserData/Log/rf2hook-*.log`. Run the same track and
   session with no drivers, two drivers and enough drivers to reproduce the symptom. Have drivers
   record UTC timestamps when cars jump.
2. Keep `RF2HOOK_MAIN_BATCH_MS=0`. Compare the current wait with `RF2HOOK_NET_SLEEP_MS=0` using
   the same explicit `RF2HOOK_NET_NONALERTABLE` value for both runs. Then change only
   `RF2HOOK_NET_NONALERTABLE` to compare APC delivery at the original 0/1 ms wait. When testing
   the relay, use `RF2HOOK_IOCP_POLL_MS=0` in both runs. With a one-CPU cpuset, compare a wider
   cpuset separately and check the impact on both CPU usage and packet timing.
3. Give each run time to settle. Interleave variants such as A/B/A and use comparable windows.
   Start with short windows to screen variants, then repeat with drivers in motion for 30 minutes.
   Include join/leave, a session transition and shutdown.
4. Compare UDP inter-packet intervals per endpoint and direction on the server's outbound
   interface. Save timestamps and lengths only where possible. If server timing is regular
   during a reported jump, compare with a client capture to localize the jitter. Match driver
   timestamps against gap spikes, thread load, vCPU steal and throttling. Prioritize fewer
   jumps and stable packet timing, then compare CPU use.

For one test client, set `client_ip` and `game_port` to the actual IPv4 address and UDP
port. This example records packet metadata for two minutes on the VPS:

```sh
iface=$(ip route get "$client_ip" | awk '{for (i=1;i<NF;i++) if ($i=="dev") {print $(i+1); exit}}')
sudo timeout 120 tcpdump -p -i "$iface" -nn -tt -q -s 96 \
  "udp and src port $game_port and dst host $client_ip" > udp-server-to-client.txt
```

Use the destination port to distinguish clients behind the same address. Compare the time
between successive outgoing datagrams for each client and retain the capture locally.

`RF2HOOK_PACING_STATS=1` adds a log line roughly every 15 seconds per networking thread.
`gap_buckets` counts intervals between successive ISI wait returns with inclusive limits of 1, 2, 5,
10, 25 and 50 ms, followed by a bucket for gaps above 50 ms. `max_gap_us` and `apc_returns`
report the longest observed interval and the number of `WAIT_IO_COMPLETION` returns.
`max_gap_age_ms` is the time between the end of that interval and the log line.
`max_gap_wait_us` is the portion of the longest interval spent inside `SleepEx`,
including any scheduling delay before the call returns. Subtract it from `max_gap_us`
for the elapsed time between the preceding return and the next call.
`recv_pkts`, `recv_max_batch`, `recv_capped` and `gsn_hits` count received ISI UDP datagrams,
the largest single-pass receive batch, iterations capped by `RF2HOOK_NET_RECV_MAX` and
`getsockname()` cache hits.
Intervals cover the work between waits, including scheduling and diagnostic logging.
Run matched windows with the probe on for timing and off for CPU. Packet arrivals and
sends require their own measurements.

## Per-thread CPU affinity

`RF2_THREAD_CPU=1` in `.env` enables the experiment and selects Linux CPU 1. Leave it empty for
the baseline. Use the same container CPU allowance in both runs and allow at least two CPUs.
Remove a single-CPU Compose override or a `taskset` launch prefix from both runs.

The helper puts the rF2 main and ISI network threads and the matching Wine prefix's
`wineserver` on the selected CPU. Other dedicated threads, including JVM and Steam, use the
remaining CPUs available to the manager. The manager keeps its existing affinity. The helper
checks for new threads twice per second. Instances in the same container share this setting
and may share a `wineserver`.

Check the `Thread affinity` lines in the instance log and the actual masks in
`/proc/<pid>/task/<tid>/status` under `Cpus_allowed_list`. Compare the UDP p99 and the counts
of gaps over 100 ms and 1 s, including the join phase. Clear `RF2_THREAD_CPU` and recreate
the container to restore the baseline, including the affinity of any shared `wineserver`.

## Apply and roll back

Use the Compose project and overrides for the test deployment. Build the candidate once
with `docker compose build rfactor2` and recreate with
`docker compose up -d --force-recreate --no-build --pull never rfactor2`.
When only pacing flags change, use the same recreate command and image. Carry over the NTSync and cpuset
overrides if they are part of the deployment. Set `RF2_CPUSET` in the test environment to vary
affinity. Keep the prior image ID or tag and the prior settings before testing.

To roll back, restore the previous environment and image reference, then recreate the test
container without building or pulling. If testing only the new switches on the same image,
unset `RF2HOOK_NET_NONALERTABLE`, `RF2HOOK_MAIN_NOSPIN` and `RF2HOOK_PACING_STATS` to restore
their legacy behavior, and restore the previous values of any other options used in the test.
