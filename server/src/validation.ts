import { MAX_CHAT_MESSAGE_LENGTH, MAX_DISPLAY_NAME_LENGTH } from '../../shared/protocol.js';
import type {
  ClientStatusPayload,
  MovieMetadata,
  PlaybackCommandPayload,
  WebRTCSignalPayload,
} from '../../shared/protocol.js';

export function sanitizeDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // Remove control chars, angle brackets, and collapse whitespace
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, MAX_DISPLAY_NAME_LENGTH);
}

export function validateChatMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_CHAT_MESSAGE_LENGTH);
}

export function isValidId(raw: unknown, minLen = 6, maxLen = 128): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length >= minLen &&
    raw.length <= maxLen &&
    /^[a-zA-Z0-9_-]+$/.test(raw)
  );
}

export function validateMovieMetadata(raw: unknown): MovieMetadata | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.fileId !== 'string' || !isValidId(m.fileId, 4, 128)) return null;
  if (typeof m.name !== 'string' || m.name.trim().length === 0) return null;
  if (typeof m.size !== 'number' || !Number.isFinite(m.size) || m.size <= 0) return null;
  if (typeof m.duration !== 'number' || !Number.isFinite(m.duration) || m.duration < 0) return null;

  // Strip any path segments so local filesystem paths are never exposed
  const safeBaseName = m.name
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/[\u0000-\u001F\u007F<>]/g, '')
    .trim()
    .slice(0, 180);
  if (!safeBaseName) return null;

  const mimeType =
    typeof m.mimeType === 'string' && m.mimeType.length <= 100
      ? m.mimeType.trim()
      : 'video/mp4';

  const status = m.compatibilityStatus;
  if (status === 'unsupported') return null;
  const compatibilityStatus: MovieMetadata['compatibilityStatus'] =
    status === 'compatible' || status === 'warning' ? status : 'warning';

  const estimatedBitrateBps =
    typeof m.estimatedBitrateBps === 'number' && Number.isFinite(m.estimatedBitrateBps) && m.estimatedBitrateBps > 0
      ? m.estimatedBitrateBps
      : m.duration > 0
        ? (m.size * 8) / m.duration
        : 0;

  const sourceType: MovieMetadata['sourceType'] =
    m.sourceType === 'youtube' || m.sourceType === 'screen' || m.sourceType === 'file'
      ? m.sourceType
      : 'file';

  let youtubeId: string | undefined;
  if (sourceType === 'youtube') {
    if (typeof m.youtubeId !== 'string' || !/^[a-zA-Z0-9_-]{11}$/.test(m.youtubeId)) {
      return null;
    }
    youtubeId = m.youtubeId;
  }

  return {
    fileId: m.fileId,
    name: safeBaseName,
    size: Math.floor(m.size),
    mimeType,
    duration: m.duration,
    sourceType,
    ...(youtubeId ? { youtubeId } : {}),
    width: typeof m.width === 'number' && Number.isFinite(m.width) && m.width > 0 ? Math.floor(m.width) : undefined,
    height: typeof m.height === 'number' && Number.isFinite(m.height) && m.height > 0 ? Math.floor(m.height) : undefined,
    videoCodec: typeof m.videoCodec === 'string' ? m.videoCodec.slice(0, 64) : undefined,
    audioCodec: typeof m.audioCodec === 'string' ? m.audioCodec.slice(0, 64) : undefined,
    isFastStart: typeof m.isFastStart === 'boolean' ? m.isFastStart : undefined,
    compatibilityStatus,
    compatibilityNote:
      typeof m.compatibilityNote === 'string' ? m.compatibilityNote.slice(0, 300) : undefined,
    estimatedBitrateBps,
    selectedAt: Date.now(),
  };
}

export function validatePlaybackCommand(raw: unknown): PlaybackCommandPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const action = p.action;
  if (
    action !== 'play' &&
    action !== 'pause' &&
    action !== 'seek' &&
    action !== 'ended' &&
    action !== 'resume_force'
  ) {
    return null;
  }
  const position =
    typeof p.position === 'number' && Number.isFinite(p.position) && p.position >= 0
      ? p.position
      : undefined;
  const clientRevision =
    typeof p.clientRevision === 'number' && Number.isInteger(p.clientRevision) && p.clientRevision >= 0
      ? p.clientRevision
      : undefined;
  return { action, position, clientRevision };
}

export function validateClientStatus(raw: unknown): ClientStatusPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const out: ClientStatusPayload = {};
  if (typeof s.ready === 'boolean') out.ready = s.ready;
  if (typeof s.buffering === 'boolean') out.buffering = s.buffering;
  if (typeof s.bufferSeconds === 'number' && Number.isFinite(s.bufferSeconds) && s.bufferSeconds >= 0) {
    out.bufferSeconds = Math.min(36000, s.bufferSeconds);
  }
  if (typeof s.micEnabled === 'boolean') out.micEnabled = s.micEnabled;
  if (typeof s.camEnabled === 'boolean') out.camEnabled = s.camEnabled;
  if (typeof s.speaking === 'boolean') out.speaking = s.speaking;
  if (
    s.connectionQuality === 'good' ||
    s.connectionQuality === 'fair' ||
    s.connectionQuality === 'poor' ||
    s.connectionQuality === 'connecting' ||
    s.connectionQuality === 'disconnected'
  ) {
    out.connectionQuality = s.connectionQuality;
  }
  return out;
}

export function validateWebRTCSignal(raw: unknown): WebRTCSignalPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (!isValidId(s.targetId, 4, 128)) return null;
  if (s.kind !== 'offer' && s.kind !== 'answer' && s.kind !== 'ice') return null;
  if ((s.kind === 'offer' || s.kind === 'answer') && (!s.sdp || typeof s.sdp !== 'object')) {
    return null;
  }
  if (s.kind === 'ice' && (!s.candidate || typeof s.candidate !== 'object')) {
    return null;
  }
  return {
    targetId: s.targetId,
    kind: s.kind,
    sdp: s.sdp as RTCSessionDescriptionInit | undefined,
    candidate: s.candidate as RTCIceCandidateInit | undefined,
  };
}

/** Simple sliding-window rate limiter per socket/key */
export class RateLimiter {
  private buckets = new Map<string, { count: number; resetAt: number }>();

  allow(key: string, maxRequests: number, windowMs: number, now = Date.now()): boolean {
    const existing = this.buckets.get(key);
    if (!existing || now >= existing.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (existing.count >= maxRequests) return false;
    existing.count += 1;
    return true;
  }

  cleanup(keyPrefix?: string, now = Date.now()): void {
    for (const [k, v] of this.buckets.entries()) {
      if (now >= v.resetAt || (keyPrefix && k.startsWith(keyPrefix))) {
        this.buckets.delete(k);
      }
    }
  }
}
