import {
  MAX_CONTROL_MESSAGE_BYTES,
  MAX_SUBTITLE_CUES,
  MAX_SUBTITLE_TEXT_LEN,
  STREAM_MAX_HTTP_RANGE_BYTES,
  type MediaControlMessage,
  type SubtitleCue,
} from '../types';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isSafeId(v: unknown, minLen = 1, maxLen = 128): v is string {
  return typeof v === 'string' && v.length >= minLen && v.length <= maxLen && /^[a-zA-Z0-9._-]+$/.test(v);
}

function isFiniteNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && Number.isFinite(v) && v >= 0;
}

/**
 * Strictly validates an incoming WebRTC DataChannel JSON control frame.
 * Returns null if the message exceeds limits or violates the protocol schema.
 */
export function parseAndValidateControlMessage(rawText: string): MediaControlMessage | null {
  if (typeof rawText !== 'string' || rawText.length === 0 || rawText.length > MAX_CONTROL_MESSAGE_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || typeof parsed.type !== 'string') return null;

  switch (parsed.type) {
    case 'ping':
    case 'pong': {
      if (typeof parsed.t !== 'number' || !Number.isFinite(parsed.t) || parsed.t < 0) return null;
      return { type: parsed.type, t: parsed.t };
    }

    case 'range_request': {
      if (!isSafeId(parsed.reqId, 1, 96) || !isSafeId(parsed.fileId, 4, 128)) return null;
      if (!isFiniteNonNegInt(parsed.start) || !isFiniteNonNegInt(parsed.end)) return null;
      if (parsed.end < parsed.start) return null;
      if (parsed.end - parsed.start + 1 > STREAM_MAX_HTTP_RANGE_BYTES) return null;
      const priority = parsed.priority === 'normal' ? 'normal' : parsed.priority === 'high' ? 'high' : null;
      if (!priority) return null;
      return {
        type: 'range_request',
        reqId: parsed.reqId,
        fileId: parsed.fileId,
        start: parsed.start,
        end: parsed.end,
        priority,
      };
    }

    case 'range_cancel': {
      if (!isSafeId(parsed.reqId, 1, 96)) return null;
      return { type: 'range_cancel', reqId: parsed.reqId };
    }

    case 'range_cancel_all': {
      if (parsed.fileId !== undefined && !isSafeId(parsed.fileId, 4, 128)) return null;
      return {
        type: 'range_cancel_all',
        ...(parsed.fileId !== undefined ? { fileId: parsed.fileId } : {}),
      };
    }

    case 'range_start': {
      if (!isSafeId(parsed.reqId, 1, 96) || !isSafeId(parsed.fileId, 4, 128)) return null;
      if (!isFiniteNonNegInt(parsed.start) || !isFiniteNonNegInt(parsed.end)) return null;
      if (!isFiniteNonNegInt(parsed.totalSize) || parsed.totalSize <= 0) return null;
      if (parsed.end < parsed.start || parsed.end >= parsed.totalSize) return null;
      if (parsed.end - parsed.start + 1 > STREAM_MAX_HTTP_RANGE_BYTES) return null;
      if (typeof parsed.mimeType !== 'string' || parsed.mimeType.length > 100) return null;
      return {
        type: 'range_start',
        reqId: parsed.reqId,
        fileId: parsed.fileId,
        start: parsed.start,
        end: parsed.end,
        totalSize: parsed.totalSize,
        mimeType: parsed.mimeType.trim() || 'video/mp4',
      };
    }

    case 'range_end': {
      if (!isSafeId(parsed.reqId, 1, 96)) return null;
      if (parsed.fileId !== undefined && !isSafeId(parsed.fileId, 4, 128)) return null;
      return {
        type: 'range_end',
        reqId: parsed.reqId,
        ...(parsed.fileId !== undefined ? { fileId: parsed.fileId } : {}),
      };
    }

    case 'range_error': {
      if (!isSafeId(parsed.reqId, 1, 96)) return null;
      if (parsed.fileId !== undefined && !isSafeId(parsed.fileId, 4, 128)) return null;
      if (typeof parsed.error !== 'string') return null;
      return {
        type: 'range_error',
        reqId: parsed.reqId,
        ...(parsed.fileId !== undefined ? { fileId: parsed.fileId } : {}),
        error: parsed.error.slice(0, 240),
      };
    }

    case 'subtitle_clear': {
      if (!isSafeId(parsed.fileId, 4, 128)) return null;
      return { type: 'subtitle_clear', fileId: parsed.fileId };
    }

    case 'screen_meta': {
      if (parsed.streamId !== null && (typeof parsed.streamId !== 'string' || parsed.streamId.length > 160)) {
        return null;
      }
      return { type: 'screen_meta', streamId: parsed.streamId };
    }

    case 'quality_state': {
      if (parsed.tier !== 'high' && parsed.tier !== 'medium' && parsed.tier !== 'low') return null;
      if (parsed.mode !== 'screen' && parsed.mode !== 'file' && parsed.mode !== 'adaptive_live') {
        return null;
      }
      if (parsed.fileId !== undefined && !isSafeId(parsed.fileId, 4, 128)) return null;
      return {
        type: 'quality_state',
        tier: parsed.tier,
        mode: parsed.mode,
        ...(parsed.fileId !== undefined ? { fileId: parsed.fileId } : {}),
      };
    }

    case 'movie_stall_hint': {
      if (!isSafeId(parsed.fileId, 4, 128) || typeof parsed.buffering !== 'boolean') return null;
      return {
        type: 'movie_stall_hint',
        fileId: parsed.fileId,
        buffering: parsed.buffering,
      };
    }

    case 'subtitle_share': {
      if (!isSafeId(parsed.fileId, 4, 128)) return null;
      if (!isPlainObject(parsed.track)) return null;
      const t = parsed.track;
      if (typeof t.id !== 'string' || t.id.length === 0 || t.id.length > 96) return null;
      if (typeof t.label !== 'string' || t.label.length === 0 || t.label.length > 120) return null;
      if (typeof t.language !== 'string' || t.language.length > 32) return null;
      if (!Array.isArray(t.cues) || t.cues.length === 0 || t.cues.length > MAX_SUBTITLE_CUES) return null;
      const cues: SubtitleCue[] = [];
      for (const rawCue of t.cues) {
        if (!isPlainObject(rawCue)) return null;
        if (!isFiniteNonNegInt(rawCue.id)) return null;
        if (
          typeof rawCue.start !== 'number' ||
          typeof rawCue.end !== 'number' ||
          !Number.isFinite(rawCue.start) ||
          !Number.isFinite(rawCue.end) ||
          rawCue.start < 0 ||
          rawCue.end <= rawCue.start
        ) {
          return null;
        }
        if (typeof rawCue.text !== 'string' || rawCue.text.length > MAX_SUBTITLE_TEXT_LEN) return null;
        cues.push({
          id: rawCue.id,
          start: rawCue.start,
          end: rawCue.end,
          text: rawCue.text.replace(/<[^>]+>/g, ''),
        });
      }
      return {
        type: 'subtitle_share',
        fileId: parsed.fileId,
        track: {
          id: t.id,
          label: t.label.slice(0, 120),
          language: t.language.slice(0, 32),
          cues,
        },
      };
    }

    default:
      return null;
  }
}
