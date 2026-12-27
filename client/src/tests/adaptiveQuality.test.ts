import { describe, expect, it } from 'vitest';
import {
  AdaptiveQualityController,
  QUALITY_PROFILES,
  computeDeltaLossPct,
} from '../lib/adaptiveQuality';

describe('AdaptiveQualityController', () => {
  it('ignores single blips and steps down after consecutive poor samples', () => {
    const ctrl = new AdaptiveQualityController('high');
    expect(ctrl.recordSample({ rttMs: 300, packetLossPct: 2, bandwidthLimited: false })).toEqual({
      tier: 'high',
      changed: false,
    });
    expect(ctrl.recordSample({ rttMs: 310, packetLossPct: 1, bandwidthLimited: false })).toEqual({
      tier: 'medium',
      changed: true,
    });
    expect(ctrl.recordSample({ rttMs: 280, packetLossPct: 5, bandwidthLimited: false })).toEqual({
      tier: 'medium',
      changed: false,
    });
    expect(ctrl.recordSample({ rttMs: 290, packetLossPct: 5, bandwidthLimited: false })).toEqual({
      tier: 'low',
      changed: true,
    });
  });

  it('drops straight to low on sustained severe packet loss or RTT', () => {
    const ctrl = new AdaptiveQualityController('high');
    ctrl.recordSample({ rttMs: 600, packetLossPct: 14, bandwidthLimited: true });
    const res = ctrl.recordSample({ rttMs: 550, packetLossPct: 12, bandwidthLimited: true });
    expect(res).toEqual({ tier: 'low', changed: true });
  });

  it('steps back up gradually after clean samples', () => {
    const ctrl = new AdaptiveQualityController('low', { upThreshold: 3 });
    expect(ctrl.recordSample({ rttMs: 80, packetLossPct: 0, bandwidthLimited: false }).tier).toBe('low');
    expect(ctrl.recordSample({ rttMs: 75, packetLossPct: 0.2, bandwidthLimited: false }).tier).toBe('low');
    expect(ctrl.recordSample({ rttMs: 70, packetLossPct: 0, bandwidthLimited: false })).toEqual({
      tier: 'medium',
      changed: true,
    });
    ctrl.recordSample({ rttMs: 65, packetLossPct: 0, bandwidthLimited: false });
    ctrl.recordSample({ rttMs: 60, packetLossPct: 0, bandwidthLimited: false });
    expect(ctrl.recordSample({ rttMs: 55, packetLossPct: 0, bandwidthLimited: false })).toEqual({
      tier: 'high',
      changed: true,
    });
  });

  it('computes delta packet loss percentage safely and orders profiles monotonically', () => {
    expect(computeDeltaLossPct(100, 5, 200, 15)).toBeCloseTo(9.09, 1);
    expect(computeDeltaLossPct(100, 5, 100, 5)).toBeNull();
    expect(QUALITY_PROFILES.high.maxBitrate).toBeGreaterThan(QUALITY_PROFILES.medium.maxBitrate);
    expect(QUALITY_PROFILES.medium.maxBitrate).toBeGreaterThan(QUALITY_PROFILES.low.maxBitrate);
    expect(QUALITY_PROFILES.high.scaleResolutionDownBy).toBeLessThan(
      QUALITY_PROFILES.low.scaleResolutionDownBy,
    );
  });
});
