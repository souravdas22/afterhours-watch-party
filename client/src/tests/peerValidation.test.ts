import { describe, expect, it } from 'vitest';
import { parseAndValidateControlMessage } from '../lib/peerValidation';
import { MAX_SUBTITLE_CUES, STREAM_MAX_HTTP_RANGE_BYTES } from '../../../shared/protocol';

describe('parseAndValidateControlMessage', () => {
  it('accepts valid range_request and rejects oversized or malformed ranges', () => {
    const valid = parseAndValidateControlMessage(
      JSON.stringify({
        type: 'range_request',
        reqId: 'req-1',
        fileId: 'movie-123',
        start: 0,
        end: 65535,
        priority: 'high',
      }),
    );
    expect(valid).not.toBeNull();

    // Exceeds STREAM_MAX_HTTP_RANGE_BYTES
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({
          type: 'range_request',
          reqId: 'req-big',
          fileId: 'movie-123',
          start: 0,
          end: STREAM_MAX_HTTP_RANGE_BYTES + 100,
          priority: 'high',
        }),
      ),
    ).toBeNull();

    // Negative / inverted range
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({
          type: 'range_request',
          reqId: 'req-inv',
          fileId: 'movie-123',
          start: 500,
          end: 100,
          priority: 'high',
        }),
      ),
    ).toBeNull();
  });

  it('requires fileId and cue limits on subtitle_share and strips HTML tags', () => {
    // Missing fileId rejected
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({
          type: 'subtitle_share',
          track: { id: 't1', label: 'EN', language: 'en', cues: [{ id: 1, start: 0, end: 2, text: 'hi' }] },
        }),
      ),
    ).toBeNull();

    // Valid subtitle message strips HTML tags
    const ok = parseAndValidateControlMessage(
      JSON.stringify({
        type: 'subtitle_share',
        fileId: 'movie-abc1',
        track: {
          id: 't1',
          label: 'English',
          language: 'en',
          cues: [{ id: 1, start: 0.5, end: 3, text: '<b>Hello</b> world' }],
        },
      }),
    );
    expect(ok?.type).toBe('subtitle_share');
    if (ok?.type === 'subtitle_share') {
      expect(ok.track.cues[0].text).toBe('Hello world');
    }

    // Over cue count limit rejected
    const tooMany = Array.from({ length: MAX_SUBTITLE_CUES + 1 }, (_, i) => ({
      id: i,
      start: i,
      end: i + 0.5,
      text: 'x',
    }));
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({
          type: 'subtitle_share',
          fileId: 'movie-abc1',
          track: { id: 't1', label: 'Huge', language: 'en', cues: tooMany },
        }),
      ),
    ).toBeNull();
  });

  it('validates screen_meta messages', () => {
    expect(
      parseAndValidateControlMessage(JSON.stringify({ type: 'screen_meta', streamId: 'stream-123' })),
    ).toEqual({ type: 'screen_meta', streamId: 'stream-123' });

    expect(
      parseAndValidateControlMessage(JSON.stringify({ type: 'screen_meta', streamId: null })),
    ).toEqual({ type: 'screen_meta', streamId: null });

    expect(
      parseAndValidateControlMessage(JSON.stringify({ type: 'screen_meta', streamId: 123 })),
    ).toBeNull();
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({ type: 'screen_meta', streamId: 'x'.repeat(200) }),
      ),
    ).toBeNull();
  });

  it('validates quality_state and movie_stall_hint messages', () => {
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({ type: 'quality_state', tier: 'low', mode: 'screen' }),
      ),
    ).toEqual({ type: 'quality_state', tier: 'low', mode: 'screen' });
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({ type: 'quality_state', tier: 'ultra', mode: 'screen' }),
      ),
    ).toBeNull();
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({ type: 'movie_stall_hint', fileId: 'movie-123', buffering: true }),
      ),
    ).toEqual({ type: 'movie_stall_hint', fileId: 'movie-123', buffering: true });
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({ type: 'movie_stall_hint', fileId: 'bad', buffering: 'yes' }),
      ),
    ).toBeNull();
  });

  it('rejects invalid JSON, unknown types, and malformed range_start', () => {
    expect(parseAndValidateControlMessage('not-json')).toBeNull();
    expect(parseAndValidateControlMessage(JSON.stringify({ type: 'evil_cmd' }))).toBeNull();
    expect(
      parseAndValidateControlMessage(
        JSON.stringify({
          type: 'range_start',
          reqId: 'r1',
          fileId: 'movie-1',
          start: 0,
          end: 999,
          totalSize: 500, // end >= totalSize
          mimeType: 'video/mp4',
        }),
      ),
    ).toBeNull();
  });
});
