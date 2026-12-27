import type { AdaptiveQualityTier } from '../types';

export interface QualityProfile {
  tier: AdaptiveQualityTier;
  label: string;
  maxBitrate: number;
  scaleResolutionDownBy: number;
  maxFramerate: number;
}

export const QUALITY_PROFILES: Record<AdaptiveQualityTier, QualityProfile> = {
  high: {
    tier: 'high',
    label: 'HD',
    maxBitrate: 3_500_000,
    scaleResolutionDownBy: 1,
    maxFramerate: 30,
  },
  medium: {
    tier: 'medium',
    label: 'SD',
    maxBitrate: 1_200_000,
    scaleResolutionDownBy: 1.5,
    maxFramerate: 24,
  },
  low: {
    tier: 'low',
    label: 'Low',
    maxBitrate: 450_000,
    scaleResolutionDownBy: 2.5,
    maxFramerate: 15,
  },
};

export interface NetworkQualitySample {
  rttMs: number | null;
  packetLossPct: number | null;
  bandwidthLimited: boolean;
  buffering?: boolean;
}

const TIER_ORDER: AdaptiveQualityTier[] = ['low', 'medium', 'high'];

/**
 * Per-viewer adaptive quality controller with hysteresis so video quality
 * automatically drops on poor internet and climbs back up once stable.
 */
export class AdaptiveQualityController {
  private tier: AdaptiveQualityTier;
  private badStreak = 0;
  private severeStreak = 0;
  private goodStreak = 0;
  private readonly downThreshold: number;
  private readonly upThreshold: number;

  constructor(
    initialTier: AdaptiveQualityTier = 'high',
    options: { downThreshold?: number; upThreshold?: number } = {},
  ) {
    this.tier = initialTier;
    this.downThreshold = options.downThreshold ?? 2;
    this.upThreshold = options.upThreshold ?? 5;
  }

  getTier(): AdaptiveQualityTier {
    return this.tier;
  }

  getGoodStreak(): number {
    return this.goodStreak;
  }

  forceTier(tier: AdaptiveQualityTier): void {
    this.tier = tier;
    this.badStreak = 0;
    this.severeStreak = 0;
    this.goodStreak = 0;
  }

  reset(initialTier: AdaptiveQualityTier = 'high'): void {
    this.forceTier(initialTier);
  }

  recordSample(sample: NetworkQualitySample): { tier: AdaptiveQualityTier; changed: boolean } {
    const rtt = sample.rttMs;
    const loss = sample.packetLossPct;

    const isSevere =
      (rtt !== null && rtt > 450) || (loss !== null && loss > 10);
    const isPoor =
      isSevere ||
      (rtt !== null && rtt > 250) ||
      (loss !== null && loss > 4) ||
      sample.bandwidthLimited ||
      Boolean(sample.buffering);
    const isClean =
      (rtt === null || rtt < 170) &&
      (loss === null || loss < 1.5) &&
      !sample.bandwidthLimited &&
      !sample.buffering;

    const idx = TIER_ORDER.indexOf(this.tier);
    const prev = this.tier;

    if (isPoor) {
      this.badStreak += 1;
      this.severeStreak = isSevere ? this.severeStreak + 1 : 0;
      this.goodStreak = 0;

      if (this.severeStreak >= this.downThreshold && this.tier !== 'low') {
        this.tier = 'low';
        this.badStreak = 0;
        this.severeStreak = 0;
      } else if (this.badStreak >= this.downThreshold && idx > 0) {
        this.tier = TIER_ORDER[idx - 1];
        this.badStreak = 0;
        this.severeStreak = 0;
      }
    } else if (isClean) {
      this.badStreak = 0;
      this.severeStreak = 0;
      this.goodStreak += 1;

      if (this.goodStreak >= this.upThreshold && idx < TIER_ORDER.length - 1) {
        this.tier = TIER_ORDER[idx + 1];
        this.goodStreak = 0;
      }
    } else {
      // Neutral sample: gently decay streaks without flipping
      this.badStreak = 0;
      this.severeStreak = 0;
      this.goodStreak = 0;
    }

    return { tier: this.tier, changed: this.tier !== prev };
  }
}

export function computeDeltaLossPct(
  prevReceived: number,
  prevLost: number,
  currReceived: number,
  currLost: number,
): number | null {
  const dRecv = Math.max(0, currReceived - prevReceived);
  const dLost = Math.max(0, currLost - prevLost);
  const total = dRecv + dLost;
  if (total === 0) return null;
  return Number(((dLost / total) * 100).toFixed(2));
}
