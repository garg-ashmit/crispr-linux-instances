import { describe, expect, it } from 'vitest';
import { AbuseTracker, CONFIRM_GAP_MS, suspicions } from '../src/usage.js';
import type { Plan } from '../src/incus/policy.js';

const PLAN: Plan = { cpu_millicores: 1000, memory_mib: 1024, storage_gib: 10, max_processes: 512, egress_mbps: 20 };
const ABUSE = { hours: 6, cpuShare: 0.9, packetsPerSecond: 40 };

describe('abuse detection and two-check confirmation', () => {
  it('does not flag a normal 30-minute compile job at 100% CPU', () => {
    const hits = suspicions([{ rental_id: 'r1', seconds: 1800, cpu: 1800, txPackets: 100, rxPackets: 100, egressBytes: 50000 }], new Map([['r1', PLAN]]), ABUSE);
    expect(hits).toEqual([]);
  });

  it('requires two suspicious checks at least 10 minutes apart before restricting', () => {
    const tracker = new AbuseTracker();
    const plans = new Map([['r1', PLAN]]);
    const hits = suspicions([{ rental_id: 'r1', seconds: 6 * 3600, cpu: 6 * 3600 * 0.95, txPackets: 10, rxPackets: 10, egressBytes: 2000 }], plans, ABUSE);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.kind).toBe('mining');

    const t0 = 1_700_000_000_000;
    // First high reading: only records firstSeen, does nothing.
    expect(tracker.check(hits, t0)).toEqual([]);
    // Second reading only 5 minutes later: still does nothing.
    expect(tracker.check(hits, t0 + 5 * 60_000)).toEqual([]);
    // Clean check resets the tracker.
    expect(tracker.check([], t0 + 8 * 60_000)).toEqual([]);
    expect(tracker.check(hits, t0 + 12 * 60_000)).toEqual([]);
    // Sustained for >= 10 minutes from the new firstSeen: confirmed!
    const confirmed = tracker.check(hits, t0 + 12 * 60_000 + CONFIRM_GAP_MS);
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]).toMatchObject({ rental_id: 'r1', kind: 'mining', facts: { window_hours: 6 } });
  });

  it('flags sustained small-packet scanning after two checks', () => {
    const tracker = new AbuseTracker();
    const plans = new Map([['r2', PLAN]]);
    const hits = suspicions([{ rental_id: 'r2', seconds: 900, cpu: 50, txPackets: 900 * 60, rxPackets: 100, egressBytes: 900 * 60 * 60 }], plans, ABUSE);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.kind).toBe('scanning');
    expect(tracker.check(hits, 1000)).toEqual([]);
    expect(tracker.check(hits, 1000 + CONFIRM_GAP_MS)).toHaveLength(1);
  });
});
