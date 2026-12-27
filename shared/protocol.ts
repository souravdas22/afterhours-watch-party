export type ParticipantRole = 'host' | 'guest';

export type ConnectionQuality = 'good' | 'fair' | 'poor' | 'connecting' | 'disconnected';

export type PlaybackStatus = 'idle' | 'playing' | 'paused' | 'buffering' | 'ended';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type MovieSourceType = 'file' | 'youtube' | 'screen';

export type AdaptiveQualityTier = 'high' | 'medium' | 'low';

export interface MovieMetadata {
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  duration: number;
  sourceType?: MovieSourceType;
  youtubeId?: string;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
  isFastStart?: boolean;
  compatibilityStatus: 'compatible' | 'warning' | 'unsupported';
  compatibilityNote?: string;
  estimatedBitrateBps: number;
  selectedAt: number;
}

export interface SubtitleCue {
  id: number;
  start: number;
  end: number;
  text: string;
}

export interface SubtitleTrackMeta {
  id: string;
  label: string;
  language: string;
  cues: SubtitleCue[];
}

export interface ParticipantPublic {
  id: string;
  name: string;
  role: ParticipantRole;
  avatarColor: string;
  connected: boolean;
  ready: boolean;
  buffering: boolean;
  bufferSeconds: number;
  micEnabled: boolean;
  camEnabled?: boolean;
  speaking: boolean;
  connectionQuality: ConnectionQuality;
  joinedAt: number;
  lastSeenAt: number;
}

export interface PlaybackState {
  status: PlaybackStatus;
  /** Playback position in seconds at `anchorServerTime` */
  position: number;
  /** Server epoch ms when `position` was recorded */
  anchorServerTime: number;
  /** Future server epoch ms for scheduled synchronized play start */
  scheduledStartServerTime: number | null;
  /** Playback rate (normally 1.0) */
  playbackRate: number;
  /** Monotonically increasing revision number for conflict resolution */
  revision: number;
  /** Participant who triggered the last state change */
  updatedBy: string | null;
  /** Who is currently buffering (participant IDs) */
  bufferingParticipants: string[];
  /** Whether pause was intentional (user pressed pause) vs auto-paused for buffering */
  pauseReason:
    | 'user'
    | 'buffering'
    | 'movie_changed'
    | 'ended'
    | 'host_disconnected'
    | 'movie_source_lost'
    | null;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  avatarColor: string;
  text: string;
  sentAt: number;
}

export interface RoomSnapshot {
  roomId: string;
  /** Only included in host snapshots; never sent to guests */
  inviteToken?: string;
  publicUrl: string | null;
  maxParticipants: number;
  movie: MovieMetadata | null;
  /** Participant ID who provided the active movie/link/screen share (defaults to host if unset) */
  sourceOwnerId?: string | null;
  playback: PlaybackState;
  participants: ParticipantPublic[];
  chatMessages?: ChatMessage[];
  hostConnected: boolean;
  /** True only when the connected host currently has the matching local movie file selected */
  hostSourceAvailable: boolean;
  hostGraceEndsAt: number | null;
  iceServers: IceServerConfig[];
  createdAt: number;
  serverTime: number;
}

export interface CreateRoomResponse {
  ok: true;
  roomId: string;
  participantId: string;
  role: 'host';
  hostToken: string;
  inviteToken: string;
  sessionToken: string;
  snapshot: RoomSnapshot;
}

export interface JoinRoomResponse {
  ok: true;
  roomId: string;
  participantId: string;
  role: ParticipantRole;
  hostToken?: string;
  sessionToken: string;
  snapshot: RoomSnapshot;
}

export interface ErrorResponse {
  ok: false;
  error: string;
  code:
    | 'INVALID_PAYLOAD'
    | 'ROOM_NOT_FOUND'
    | 'INVALID_INVITE'
    | 'ROOM_FULL'
    | 'UNAUTHORIZED'
    | 'RATE_LIMITED'
    | 'PARTICIPANT_REMOVED'
    | 'INTERNAL_ERROR';
}

export type AckResponse<T> = T | ErrorResponse;

export interface WebRTCSignalPayload {
  targetId: string;
  kind: 'offer' | 'answer' | 'ice';
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

export interface PlaybackCommandPayload {
  action: 'play' | 'pause' | 'seek' | 'ended' | 'resume_force';
  position?: number;
  clientRevision?: number;
}

export interface ClientStatusPayload {
  ready?: boolean;
  buffering?: boolean;
  bufferSeconds?: number;
  micEnabled?: boolean;
  camEnabled?: boolean;
  speaking?: boolean;
  connectionQuality?: ConnectionQuality;
}

/** DataChannel control messages (JSON frames) */
export type MediaControlMessage =
  | {
      type: 'range_request';
      reqId: string;
      fileId: string;
      start: number;
      end: number; // inclusive
      priority: 'high' | 'normal';
    }
  | {
      type: 'range_cancel';
      reqId: string;
    }
  | {
      type: 'range_cancel_all';
      fileId?: string;
    }
  | {
      type: 'range_start';
      reqId: string;
      fileId: string;
      start: number;
      end: number; // inclusive
      totalSize: number;
      mimeType: string;
    }
  | {
      type: 'range_end';
      reqId: string;
      fileId?: string;
    }
  | {
      type: 'range_error';
      reqId: string;
      fileId?: string;
      error: string;
    }
  | {
      type: 'subtitle_share';
      fileId: string;
      track: SubtitleTrackMeta;
    }
  | {
      type: 'subtitle_clear';
      fileId: string;
    }
  | {
      type: 'screen_meta';
      streamId: string | null;
    }
  | {
      type: 'quality_state';
      tier: AdaptiveQualityTier;
      mode: 'screen' | 'file' | 'adaptive_live';
      fileId?: string;
    }
  | {
      type: 'movie_stall_hint';
      fileId: string;
      buffering: boolean;
    }
  | {
      type: 'ping';
      t: number;
    }
  | {
      type: 'pong';
      t: number;
    };

export const STREAM_BINARY_HEADER_BYTES = 16; // 4-byte magic 'AHC1' + 4-byte reqHash + 8-byte offset (BigUint64)
export const STREAM_CHUNK_SIZE = 64 * 1024; // 64 KB
export const STREAM_MAX_HTTP_RANGE_BYTES = 2 * 1024 * 1024; // 2 MB bounded HTTP 206 window
export const MAX_CONTROL_MESSAGE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_SUBTITLE_CUES = 20_000;
export const MAX_SUBTITLE_TEXT_LEN = 512;
export const MAX_DISPLAY_NAME_LENGTH = 32;
export const MAX_CHAT_MESSAGE_LENGTH = 500;
export const MAX_CHAT_HISTORY = 100;
export const SCHEDULED_START_DELAY_MS = 650;

export function getEffectivePosition(playback: PlaybackState, nowServerTime: number): number {
  if (playback.status !== 'playing') {
    return Math.max(0, playback.position);
  }
  const startAt = playback.scheduledStartServerTime ?? playback.anchorServerTime;
  if (nowServerTime < startAt) {
    return Math.max(0, playback.position);
  }
  const elapsedSec = (nowServerTime - startAt) / 1000;
  return Math.max(0, playback.position + elapsedSec * playback.playbackRate);
}

export function hashRequestId(reqId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < reqId.length; i++) {
    hash ^= reqId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
