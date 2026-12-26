import { describe, expect, it } from 'vitest';
import { findActiveCue, parseSubtitles } from '../lib/subtitles';
import { encodeChunkFrame } from '../lib/fileSender';
import { decodeChunkFrame } from '../lib/streamBridge';
import { evaluateCodecCompatibility } from '../lib/mediaInspector';
import { estimateRequiredUploadMbps } from '../lib/formatters';

describe('subtitles', () => {
  it('parses SRT and VTT cues and handles delay offset', () => {
    const srt = `1
00:00:01,000 --> 00:00:03,500
<i>Hello</i> world

2
00:00:05,000 --> 00:00:08,000
Second line
`;
    const cues = parseSubtitles(srt);
    expect(cues).toHaveLength(2);
    expect(cues[0].text).toBe('Hello world');
    expect(findActiveCue(cues, 2.0, 0)?.id).toBe(1);
    // Delayed by +2s means cue 1 appears at t=3..5.5
    expect(findActiveCue(cues, 4.0, 2.0)?.id).toBe(1);
    expect(findActiveCue(cues, 1.5, 2.0)).toBeNull();

    const vtt = `WEBVTT

00:02.000 --> 00:04.000 align:center
Welcome to Afterhours
`;
    const vttCues = parseSubtitles(vtt);
    expect(vttCues).toHaveLength(1);
    expect(vttCues[0].start).toBe(2);
  });
});

describe('binary chunk framing', () => {
  it('round-trips header, request hash, large offset, and payload bytes identically', () => {
    const payload = new Uint8Array([1, 2, 3, 250, 254, 255]);
    const bigOffset = 5 * 1024 * 1024 * 1024; // 5 GB offset
    const frame = encodeChunkFrame(0xdeadbeef, bigOffset, payload);
    const decoded = decodeChunkFrame(frame);
    expect(decoded).not.toBeNull();
    expect(decoded!.reqHash).toBe(0xdeadbeef);
    expect(decoded!.offset).toBe(bigOffset);
    expect(Array.from(decoded!.payload)).toEqual(Array.from(payload));
  });
});

describe('codec compatibility & bandwidth estimator', () => {
  it('flags compatible, warning, and unsupported formats clearly', () => {
    expect(evaluateCodecCompatibility({ ext: 'mp4', mimeType: 'video/mp4', videoCodec: 'avc1.640028', audioCodec: 'mp4a.40.2' }).status).toBe('compatible');
    expect(evaluateCodecCompatibility({ ext: 'mkv', mimeType: 'video/x-matroska' }).status).toBe('warning');
    expect(evaluateCodecCompatibility({ ext: 'mp4', mimeType: 'video/mp4', videoCodec: 'hev1.1.6' }).status).toBe('warning');
    expect(evaluateCodecCompatibility({ ext: 'mp4', mimeType: 'video/mp4', audioCodec: 'ac-3' }).status).toBe('warning');
    expect(evaluateCodecCompatibility({ ext: 'avi', mimeType: 'video/x-msvideo' }).status).toBe('unsupported');
  });

  it('estimates ~18 Mbps avg and ~30 Mbps recommended for 8 GB 2-hour movie with 2 guests', () => {
    const est = estimateRequiredUploadMbps(8 * 1024 * 1024 * 1024, 2 * 3600, 2);
    expect(est.avgMbps).toBeGreaterThan(18);
    expect(est.avgMbps).toBeLessThan(20.5);
    expect(est.recommendedMbps).toBeGreaterThan(29);
    expect(est.recommendedMbps).toBeLessThan(34);
  });
});
