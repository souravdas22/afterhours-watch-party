/**
 * NTP-style clock offset estimation and playback drift correction helpers.
 */
export interface ClockSample {
  rttMs: number;
  offsetMs: number; // serverTime - localTime
  at: number;
}

export class ClockSync {
  private samples: ClockSample[] = [];
  private readonly maxSamples = 9;
  offsetMs = 0;
  rttMs = 0;

  addSample(clientSentAt: number, serverTime: number, clientReceivedAt = Date.now()): void {
    const rttMs = Math.max(0, clientReceivedAt - clientSentAt);
    const midpoint = clientSentAt + rttMs / 2;
    const offsetMs = serverTime - midpoint;

    this.samples.push({ rttMs, offsetMs, at: clientReceivedAt });
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }

    // Use the median offset of the lowest-RTT half of samples to reject network spikes
    const sortedByRtt = [...this.samples].sort((a, b) => a.rttMs - b.rttMs);
    const bestCount = Math.max(1, Math.ceil(sortedByRtt.length / 2));
    const best = sortedByRtt.slice(0, bestCount);
    const offsets = best.map((s) => s.offsetMs).sort((a, b) => a - b);
    const mid = Math.floor(offsets.length / 2);

    this.offsetMs =
      offsets.length % 2 === 0 ? (offsets[mid - 1] + offsets[mid]) / 2 : offsets[mid];
    this.rttMs = best.reduce((acc, s) => acc + s.rttMs, 0) / best.length;
  }

  nowServerTime(localNow = Date.now()): number {
    return localNow + this.offsetMs;
  }

  reset(): void {
    this.samples = [];
    this.offsetMs = 0;
    this.rttMs = 0;
  }
}

export type DriftAction =
  | { kind: 'none'; driftMs: number; playbackRate: 1 }
  | { kind: 'rate'; driftMs: number; playbackRate: number }
  | { kind: 'seek'; driftMs: number; targetSec: number; playbackRate: 1 };

/**
 * Drift correction thresholds:
 * - |drift| < 100 ms: ignore (keep 1.0x)
 * - 100 ms <= |drift| <= 500 ms: gently nudge playbackRate (0.94x - 1.06x)
 * - |drift| > 500 ms: hard seek to target position
 */
export function computeDriftCorrection(localSec: number, targetSec: number): DriftAction {
  const driftMs = (localSec - targetSec) * 1000;
  const abs = Math.abs(driftMs);

  if (abs < 100) {
    return { kind: 'none', driftMs, playbackRate: 1 };
  }

  if (abs <= 500) {
    // If local is behind (driftMs < 0), speed up slightly; if ahead, slow down slightly
    const adjustment = Math.min(0.06, Math.max(0.025, abs / 8000));
    const playbackRate = driftMs < 0 ? 1 + adjustment : 1 - adjustment;
    return { kind: 'rate', driftMs, playbackRate: Number(playbackRate.toFixed(3)) };
  }

  return { kind: 'seek', driftMs, targetSec: Math.max(0, targetSec), playbackRate: 1 };
}
