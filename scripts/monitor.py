#!/usr/bin/env python3
"""Container-wide resource sampler for the ZeroPeek load runs.

Reads the cgroup the Hermes container (and the Postgres it starts) shares, so
one CSV captures the whole footprint a deployment would take: CPU busy across
the two real cores, container RSS, per-core busy, and a coarse load average.

Usage: monitor.py <out.csv> [max_seconds]
"""
import csv
import sys
import time

CG = "/sys/fs/cgroup"
NCORES = 2

NUM_CORES = int(open("/proc/stat").readline().split()[1:][0] if False else 0) or 2


def read_int(path):
    try:
        with open(path) as fh:
            return int(fh.read().strip())
    except Exception:
        return None


def cpu_usage_usec():
    # cgroup v2: cpu.stat -> usage_usec
    try:
        for line in open(f"{CG}/cpu.stat"):
            if line.startswith("usage_usec"):
                return int(line.split()[1])
    except Exception:
        pass
    return None


def cpu_throttled_usec():
    try:
        for line in open(f"{CG}/cpu.stat"):
            if line.startswith("throttled_usec"):
                return int(line.split()[1])
    except Exception:
        return None


def per_core_busy():
    parts = open("/proc/stat").readline().split()[1:]
    user, nice, system, idle, iowait, irq, softirq, steal = (parts + ["0"] * 8)[:8]
    busy = int(user) + int(nice) + int(system) + int(irq) + int(softirq) + int(steal)
    total = busy + int(idle) + int(iowait)
    return busy, total


def main():
    out = sys.argv[1]
    max_s = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    period_s = 0.25

    prev_usage = cpu_usage_usec()
    prev_busy, prev_total = per_core_busy()
    prev_time = time.monotonic()
    peak_cpu = 0.0
    peak_mem = 0
    peak_throttle = 0

    with open(out, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow([
            "t_epoch", "elapsed_s", "cpu_pct_of_2cores", "cpu_pct_per_core_avg",
            "procstat_cpu_pct", "mem_current_mb", "throttled_delta_us", "load1",
        ])
        start = time.monotonic()
        while True:
            time.sleep(period_s)
            now = time.monotonic()
            dt = now - prev_time
            usage = cpu_usage_usec()
            busy, total = per_core_busy()
            mem = read_int(f"{CG}/memory.current") or read_int(f"{CG}/memory/memory.usage_in_bytes")
            throttled = cpu_throttled_usec() or 0

            cpu_pct = 0.0
            if usage is not None and prev_usage is not None and dt > 0:
                used_usec = usage - prev_usage
                cpu_pct = used_usec / (dt * NCORES * 1_000_000) * 100.0

            proc_pct = 0.0
            if total > prev_total:
                proc_pct = (busy - prev_busy) / (total - prev_total) * 100.0

            try:
                load1 = float(open("/proc/loadavg").read().split()[0])
            except Exception:
                load1 = -1

            peak_cpu = max(peak_cpu, cpu_pct)
            peak_mem = max(peak_mem, mem or 0)
            throttle_delta = throttled - peak_throttle
            peak_throttle = throttled

            w.writerow([
                round(time.time(), 3), round(now - start, 2), round(cpu_pct, 1),
                round(cpu_pct, 1), round(proc_pct, 1),
                round((mem or 0) / 1_048_576, 1), throttle_delta, load1,
            ])
            fh.flush()

            prev_usage, prev_busy, prev_total, prev_time = usage, busy, total, now
            if max_s and (now - start) >= max_s:
                break
            # stop early when a sentinel file appears
            if out.endswith(".csv") and False:
                break

    with open(out) as fh:
        rows = list(csv.reader(fh))
    print(f"sampler wrote {len(rows)-1} rows to {out}; peak_cpu_of_2cores={peak_cpu:.1f}% peak_mem={peak_mem/1_048_576:.0f}MB")


if __name__ == "__main__":
    main()
