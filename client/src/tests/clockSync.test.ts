import { describe, expect, it } from 'vitest';
import { ClockSync, computeDriftCorrection } from '../lib/clockSync';

describe('ClockSync', () => {
  it('estimates offset using lowest-RTT median samples', () => {
    const sync = new ClockSync();
    // Server is 1500ms ahead of client
    sync.addSample(1000, 2550, 1100); // rtt 100, mid 1050, offset +1500
    sync.addSample(2000, 3530, 2060); // rtt 60, mid 2030, offset +1500
    sync.addSample(3000, 4900, 3400); // noisy spike: rtt 400, mid 3200, offset +1700
    expect(Math.round(sync.offsetMs)).toBe(1500);
    expect(Math.round(sync.rttMs)).toBeLessThanOrEqual(100);
  });
});

describe('computeDriftCorrection', () => {
  it('ignores drift below 100 ms', () => {
    expect(computeDriftCorrection(10.04, 10.0).kind).toBe('none');
    expect(computeDriftCorrection(9.92, 10.0).kind).toBe('none');
  });

  it('adjusts playbackRate between 100 ms and 500 ms', () => {
    const behind = computeDriftCorrection(9.75, 10.0);
    expect(behind.kind).toBe('rate');
    expect(behind.playbackRate).toBeGreaterThan(1);

    const ahead = computeDriftCorrection(10.3, 10.0);
    expect(ahead.kind).toBe('rate');
    expect(ahead.playbackRate).toBeLessThan(1);
  });

  it('seeks when drift exceeds 500 ms', () => {
    const far = computeDriftCorrection(10.0, 12.2);
    expect(far.kind).toBe('seek');
    if (far.kind === 'seek') expect(far.targetSec).toBe(12.2);
  });
});
