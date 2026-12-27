import crypto from 'node:crypto';
import {
  MAX_CHAT_HISTORY,
  SCHEDULED_START_DELAY_MS,
  getEffectivePosition,
} from '../../shared/protocol.js';
import type {
  ChatMessage,
  ClientStatusPayload,
  ErrorResponse,
  IceServerConfig,
  MovieMetadata,
  ParticipantPublic,
  ParticipantRole,
  PlaybackCommandPayload,
  PlaybackState,
  RoomSnapshot,
} from '../../shared/protocol.js';

const AVATAR_COLORS = ['#f97316', '#a855f7', '#06b6d4', '#ec4899', '#10b981', '#eab308'];

export interface InternalParticipant extends ParticipantPublic {
  socketId: string | null;
  sessionToken: string;
  removed: boolean;
}

export interface InternalRoom {
  roomId: string;
  hostToken: string;
  inviteToken: string;
  hostId: string;
  participants: Map<string, InternalParticipant>;
  chatMessages: ChatMessage[];
  movie: MovieMetadata | null;
  sourceOwnerId: string | null;
  hostSourceAvailable: boolean;
  playback: PlaybackState;
  createdAt: number;
  lastActivityAt: number;
  hostGraceEndsAt: number | null;
}

function randomToken(bytes = 18): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

function randomRoomId(): string {
  // Short, unguessable, URL-safe ID (128 bits of entropy)
  return crypto.randomBytes(12).toString('base64url');
}

function createInitialPlayback(now: number): PlaybackState {
  return {
    status: 'idle',
    position: 0,
    anchorServerTime: now,
    scheduledStartServerTime: null,
    playbackRate: 1,
    revision: 0,
    updatedBy: null,
    bufferingParticipants: [],
    pauseReason: null,
  };
}

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class RoomStore {
  private rooms = new Map<string, InternalRoom>();
  private socketIndex = new Map<string, { roomId: string; participantId: string }>();

  constructor(
    private readonly options: {
      maxParticipants: number;
      roomTtlMs: number;
      hostReconnectGraceMs: number;
      publicUrl: string | null;
      iceServers: IceServerConfig[];
    },
  ) {}

  getRoomCount(): number {
    return this.rooms.size;
  }

  getRoom(roomId: string): InternalRoom | undefined {
    return this.rooms.get(roomId);
  }

  getBySocketId(socketId: string): { room: InternalRoom; participant: InternalParticipant } | null {
    const ref = this.socketIndex.get(socketId);
    if (!ref) return null;
    const room = this.rooms.get(ref.roomId);
    if (!room) {
      this.socketIndex.delete(socketId);
      return null;
    }
    const participant = room.participants.get(ref.participantId);
    if (!participant || participant.removed) {
      this.socketIndex.delete(socketId);
      return null;
    }
    return { room, participant };
  }

  createRoom(hostName: string, socketId: string, now = Date.now()) {
    const roomId = randomRoomId();
    const hostToken = randomToken(24);
    const inviteToken = randomToken(18);
    const hostId = randomToken(9);
    const sessionToken = randomToken(20);

    const host: InternalParticipant = {
      id: hostId,
      name: hostName,
      role: 'host',
      avatarColor: AVATAR_COLORS[0],
      connected: true,
      ready: false,
      buffering: false,
      bufferSeconds: 0,
      micEnabled: false,
      camEnabled: false,
      speaking: false,
      connectionQuality: 'good',
      joinedAt: now,
      lastSeenAt: now,
      socketId,
      sessionToken,
      removed: false,
    };

    const room: InternalRoom = {
      roomId,
      hostToken,
      inviteToken,
      hostId,
      participants: new Map([[hostId, host]]),
      chatMessages: [],
      movie: null,
      sourceOwnerId: null,
      hostSourceAvailable: false,
      playback: createInitialPlayback(now),
      createdAt: now,
      lastActivityAt: now,
      hostGraceEndsAt: null,
    };

    this.rooms.set(roomId, room);
    this.socketIndex.set(socketId, { roomId, participantId: hostId });

    return {
      room,
      participant: host,
      hostToken,
      inviteToken,
      sessionToken,
      snapshot: this.buildSnapshot(room, now, 'host'),
    };
  }

  private countConnectedGuests(room: InternalRoom, excludeParticipantId?: string): number {
    let count = 0;
    for (const p of room.participants.values()) {
      if (!p.removed && p.role === 'guest' && p.connected && p.id !== excludeParticipantId) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Single shared helper to keep buffering state consistent across
   * disconnect, leave, kick, and status updates.
   * Never overrides intentional user pauses, host-disconnect pauses, or remaining blockers.
   */
  private reconcileBufferingState(room: InternalRoom, now: number, updatedBy: string | null = null): boolean {
    const validBlockers = room.playback.bufferingParticipants.filter((id) => {
      const p = room.participants.get(id);
      return Boolean(p && !p.removed && p.connected && p.buffering);
    });
    const listChanged =
      validBlockers.length !== room.playback.bufferingParticipants.length ||
      validBlockers.some((id, idx) => id !== room.playback.bufferingParticipants[idx]);

    if (room.playback.status !== 'buffering') {
      if (listChanged) {
        room.playback = { ...room.playback, bufferingParticipants: validBlockers };
      }
      return false;
    }

    if (validBlockers.length === 0 && room.playback.pauseReason === 'buffering') {
      const host = room.participants.get(room.hostId);
      const canResume = Boolean(host?.connected && (!room.movie || room.hostSourceAvailable));
      if (canResume) {
        room.playback = {
          ...room.playback,
          status: 'playing',
          anchorServerTime: now,
          scheduledStartServerTime: now + SCHEDULED_START_DELAY_MS,
          revision: room.playback.revision + 1,
          updatedBy: updatedBy ?? room.playback.updatedBy,
          bufferingParticipants: [],
          pauseReason: null,
        };
      } else {
        room.playback = {
          ...room.playback,
          status: 'paused',
          anchorServerTime: now,
          scheduledStartServerTime: null,
          revision: room.playback.revision + 1,
          updatedBy: updatedBy ?? room.playback.updatedBy,
          bufferingParticipants: [],
          pauseReason: !host?.connected ? 'host_disconnected' : 'movie_source_lost',
        };
      }
      return true;
    }

    if (listChanged) {
      room.playback = { ...room.playback, bufferingParticipants: validBlockers };
      return true;
    }
    return false;
  }

  private isSourceOwner(room: InternalRoom, participantId: string): boolean {
    return room.sourceOwnerId ? room.sourceOwnerId === participantId : participantId === room.hostId;
  }

  private pauseForLostHostSource(room: InternalRoom, now: number, reason: 'host_disconnected' | 'movie_source_lost'): boolean {
    if (!room.movie) return false;
    // YouTube links don't depend on a local file held by the host's browser tab.
    if (room.movie.sourceType === 'youtube') return false;
    const prevAvailable = room.hostSourceAvailable;
    room.hostSourceAvailable = false;
    if (room.playback.status === 'playing' || room.playback.status === 'buffering') {
      room.playback = {
        ...room.playback,
        position: getEffectivePosition(room.playback, now),
        status: 'paused',
        anchorServerTime: now,
        scheduledStartServerTime: null,
        revision: room.playback.revision + 1,
        pauseReason: reason,
        bufferingParticipants: [],
      };
      for (const p of room.participants.values()) p.buffering = false;
      return true;
    }
    return prevAvailable;
  }

  joinRoom(params: {
    roomId: string;
    name: string;
    socketId: string;
    inviteToken?: string;
    hostToken?: string;
    sessionToken?: string;
    now?: number;
  }):
    | {
        ok: true;
        room: InternalRoom;
        participant: InternalParticipant;
        role: ParticipantRole;
        hostToken?: string;
        sessionToken: string;
        snapshot: RoomSnapshot;
        reconnected: boolean;
        previousSocketId: string | null;
      }
    | ErrorResponse {
    const now = params.now ?? Date.now();
    const room = this.rooms.get(params.roomId);
    if (!room) {
      return { ok: false, error: 'Room not found or has expired.', code: 'ROOM_NOT_FOUND' };
    }

    // Attempt reconnection via existing sessionToken (duplicate tab replaces previous socket)
    if (params.sessionToken) {
      for (const participant of room.participants.values()) {
        if (safeCompare(participant.sessionToken, params.sessionToken)) {
          if (participant.removed) {
            return {
              ok: false,
              error: 'You were removed from this room by the host.',
              code: 'PARTICIPANT_REMOVED',
            };
          }

          // Enforce room capacity when configured (maxParticipants > 0) and a DISCONNECTED guest returns after someone took their seat.
          // Duplicate-tab replacement for an already-connected guest does not count as a second person.
          if (this.options.maxParticipants > 0 && participant.role === 'guest' && !participant.connected) {
            const activeOtherGuests = this.countConnectedGuests(room, participant.id);
            if (1 + activeOtherGuests >= this.options.maxParticipants) {
              return {
                ok: false,
                error: `This room is full (maximum ${this.options.maxParticipants} participants). Another viewer took your seat while you were disconnected.`,
                code: 'ROOM_FULL',
              };
            }
          }

          const prevSocketId = participant.socketId;
          const wasDisconnected = !participant.connected;
          if (prevSocketId && prevSocketId !== params.socketId) {
            this.socketIndex.delete(prevSocketId);
          }
          participant.socketId = params.socketId;
          participant.connected = true;
          participant.name = params.name || participant.name;
          participant.lastSeenAt = now;
          this.socketIndex.set(params.socketId, { roomId: room.roomId, participantId: participant.id });

          if (participant.role === 'host') {
            room.hostGraceEndsAt = null;
          }
          // On source-owner reconnect/refresh with an active local file or screen share, the new tab has lost its source
          // until that member explicitly reselects the matching file (YouTube links need no reselection).
          if (room.movie && this.isSourceOwner(room, participant.id) && (wasDisconnected || prevSocketId !== params.socketId)) {
            if (this.pauseForLostHostSource(room, now, 'movie_source_lost')) {
              participant.ready = false;
            }
          }
          room.lastActivityAt = now;

          return {
            ok: true,
            room,
            participant,
            role: participant.role,
            hostToken: participant.role === 'host' ? room.hostToken : undefined,
            sessionToken: participant.sessionToken,
            snapshot: this.buildSnapshot(room, now, participant.role),
            reconnected: true,
            previousSocketId: prevSocketId && prevSocketId !== params.socketId ? prevSocketId : null,
          };
        }
      }
    }

    // Host joining with hostToken
    if (params.hostToken && safeCompare(room.hostToken, params.hostToken)) {
      const host = room.participants.get(room.hostId);
      if (host && !host.removed) {
        const prevSocketId = host.socketId;
        const wasDisconnected = !host.connected;
        if (prevSocketId && prevSocketId !== params.socketId) {
          this.socketIndex.delete(prevSocketId);
        }
        host.socketId = params.socketId;
        host.connected = true;
        host.name = params.name || host.name;
        host.lastSeenAt = now;
        room.hostGraceEndsAt = null;
        if (room.movie && this.isSourceOwner(room, host.id) && (wasDisconnected || prevSocketId !== params.socketId)) {
          if (this.pauseForLostHostSource(room, now, 'movie_source_lost')) {
            host.ready = false;
          }
        }
        room.lastActivityAt = now;
        this.socketIndex.set(params.socketId, { roomId: room.roomId, participantId: host.id });
        return {
          ok: true,
          room,
          participant: host,
          role: 'host',
          hostToken: room.hostToken,
          sessionToken: host.sessionToken,
          snapshot: this.buildSnapshot(room, now, 'host'),
          reconnected: true,
          previousSocketId: prevSocketId && prevSocketId !== params.socketId ? prevSocketId : null,
        };
      }
    }

    // New guest join requires valid inviteToken
    if (!params.inviteToken || !safeCompare(room.inviteToken, params.inviteToken)) {
      return {
        ok: false,
        error: 'Invalid or expired invitation link.',
        code: 'INVALID_INVITE',
      };
    }

    // Enforce max concurrent participants only when a positive cap is configured (0 = unlimited)
    if (this.options.maxParticipants > 0) {
      const totalActive = 1 + this.countConnectedGuests(room);
      if (totalActive >= this.options.maxParticipants) {
        return {
          ok: false,
          error: `This room is full (maximum ${this.options.maxParticipants} participants).`,
          code: 'ROOM_FULL',
        };
      }
    }

    // Clean up disconnected stale guest records if room hits capacity in map
    for (const [pid, p] of room.participants.entries()) {
      if (p.role === 'guest' && !p.connected && now - p.lastSeenAt > 5 * 60 * 1000) {
        room.participants.delete(pid);
      }
    }

    const usedColors = new Set(Array.from(room.participants.values()).filter((p) => !p.removed && p.connected).map((p) => p.avatarColor));
    const avatarColor =
      AVATAR_COLORS.find((c) => !usedColors.has(c)) ??
      AVATAR_COLORS[room.participants.size % AVATAR_COLORS.length];

    const participantId = randomToken(9);
    const sessionToken = randomToken(20);
    const guest: InternalParticipant = {
      id: participantId,
      name: params.name,
      role: 'guest',
      avatarColor,
      connected: true,
      ready: false,
      buffering: false,
      bufferSeconds: 0,
      micEnabled: false,
      camEnabled: false,
      speaking: false,
      connectionQuality: 'connecting',
      joinedAt: now,
      lastSeenAt: now,
      socketId: params.socketId,
      sessionToken,
      removed: false,
    };

    room.participants.set(participantId, guest);
    room.lastActivityAt = now;
    this.socketIndex.set(params.socketId, { roomId: room.roomId, participantId });

    return {
      ok: true,
      room,
      participant: guest,
      role: 'guest',
      sessionToken,
      snapshot: this.buildSnapshot(room, now, 'guest'),
      reconnected: false,
      previousSocketId: null,
    };
  }

  disconnectSocket(socketId: string, now = Date.now()) {
    const ref = this.socketIndex.get(socketId);
    if (!ref) return null;
    this.socketIndex.delete(socketId);

    const room = this.rooms.get(ref.roomId);
    if (!room) return null;
    const participant = room.participants.get(ref.participantId);
    if (!participant) return null;

    if (participant.socketId === socketId) {
      participant.socketId = null;
      participant.connected = false;
      participant.speaking = false;
      participant.buffering = false;
      participant.ready = false;
      participant.connectionQuality = 'disconnected';
      participant.lastSeenAt = now;
    }

    let playbackChanged = false;
    if (participant.role === 'host') {
      room.hostGraceEndsAt = now + this.options.hostReconnectGraceMs;
      if (this.isSourceOwner(room, participant.id)) {
        playbackChanged = this.pauseForLostHostSource(room, now, 'host_disconnected');
      }
    } else if (this.isSourceOwner(room, participant.id) && room.movie && room.movie.sourceType !== 'youtube') {
      playbackChanged = this.pauseForLostHostSource(room, now, 'movie_source_lost');
    } else {
      playbackChanged = this.reconcileBufferingState(room, now, participant.id);
    }

    room.lastActivityAt = now;
    return { room, participant, playbackChanged };
  }

  leaveRoom(socketId: string, now = Date.now()) {
    const found = this.getBySocketId(socketId);
    if (!found) return null;
    const { room, participant } = found;
    this.socketIndex.delete(socketId);
    room.lastActivityAt = now;

    if (participant.role === 'host') {
      this.closeRoom(room.roomId);
      return { room, participant, roomClosed: true, playbackChanged: false };
    }

    room.participants.delete(participant.id);
    let playbackChanged = false;
    if (room.sourceOwnerId === participant.id && room.movie && room.movie.sourceType !== 'youtube') {
      playbackChanged = this.pauseForLostHostSource(room, now, 'movie_source_lost');
    }
    playbackChanged = this.reconcileBufferingState(room, now, participant.id) || playbackChanged;
    return { room, participant, roomClosed: false, playbackChanged };
  }

  removeParticipant(roomId: string, hostSocketId: string, targetId: string, now = Date.now()) {
    const found = this.getBySocketId(hostSocketId);
    if (!found || found.room.roomId !== roomId || found.participant.role !== 'host') {
      return { ok: false as const, error: 'Only the host can remove participants.', code: 'UNAUTHORIZED' as const };
    }
    const target = found.room.participants.get(targetId);
    if (!target || target.role === 'host') {
      return { ok: false as const, error: 'Participant not found.', code: 'INVALID_PAYLOAD' as const };
    }
    const targetSocketId = target.socketId;
    target.removed = true;
    target.connected = false;
    target.buffering = false;
    target.speaking = false;
    target.ready = false;
    target.socketId = null;
    if (targetSocketId) {
      this.socketIndex.delete(targetSocketId);
    }

    // Rotate the invitation link on removal so the kicked viewer cannot immediately rejoin with the old URL.
    found.room.inviteToken = randomToken(18);
    let playbackChanged = false;
    if (found.room.sourceOwnerId === target.id && found.room.movie && found.room.movie.sourceType !== 'youtube') {
      playbackChanged = this.pauseForLostHostSource(found.room, now, 'movie_source_lost');
    }
    playbackChanged = this.reconcileBufferingState(found.room, now, found.participant.id) || playbackChanged;
    found.room.lastActivityAt = now;
    return {
      ok: true as const,
      room: found.room,
      target,
      targetSocketId,
      inviteToken: found.room.inviteToken,
      playbackChanged,
    };
  }

  regenerateInvite(roomId: string, hostSocketId: string, now = Date.now()) {
    const found = this.getBySocketId(hostSocketId);
    if (!found || found.room.roomId !== roomId || found.participant.role !== 'host') {
      return { ok: false as const, error: 'Only the host can regenerate invitations.', code: 'UNAUTHORIZED' as const };
    }
    found.room.inviteToken = randomToken(18);
    found.room.lastActivityAt = now;
    return { ok: true as const, room: found.room, inviteToken: found.room.inviteToken };
  }

  setMovie(roomId: string, actorSocketId: string, movie: MovieMetadata | null, now = Date.now()) {
    const found = this.getBySocketId(actorSocketId);
    if (!found || found.room.roomId !== roomId) {
      return { ok: false as const, error: 'Join the room before picking something to watch.', code: 'UNAUTHORIZED' as const };
    }
    const { room, participant } = found;
    room.movie = movie;
    room.sourceOwnerId = movie ? participant.id : null;
    room.hostSourceAvailable = Boolean(movie);
    room.lastActivityAt = now;
    for (const p of room.participants.values()) {
      p.ready = p.id === participant.id && Boolean(movie);
      p.buffering = false;
      p.bufferSeconds = 0;
    }
    room.playback = {
      status: movie ? 'paused' : 'idle',
      position: 0,
      anchorServerTime: now,
      scheduledStartServerTime: null,
      playbackRate: 1,
      revision: room.playback.revision + 1,
      updatedBy: participant.id,
      bufferingParticipants: [],
      pauseReason: movie ? 'movie_changed' : null,
    };
    return { ok: true as const, room, snapshot: this.buildSnapshot(room, now, 'host') };
  }

  setHostSourceAvailable(actorSocketId: string, fileId: string, available: boolean, now = Date.now()) {
    const found = this.getBySocketId(actorSocketId);
    if (!found || !this.isSourceOwner(found.room, found.participant.id)) {
      return { ok: false as const, error: 'Only the person sharing this file can restore it.', code: 'UNAUTHORIZED' as const };
    }
    const { room, participant } = found;
    if (!room.movie || room.movie.fileId !== fileId) {
      return { ok: false as const, error: 'File ID does not match the active room movie.', code: 'INVALID_PAYLOAD' as const };
    }
    room.hostSourceAvailable = available;
    participant.ready = available;
    room.lastActivityAt = now;

    let playbackChanged = false;
    if (!available) {
      playbackChanged = this.pauseForLostHostSource(room, now, 'movie_source_lost');
    } else if (room.playback.pauseReason === 'movie_source_lost' || room.playback.pauseReason === 'host_disconnected') {
      // Clear the lost-source reason so host or guests can explicitly resume, keeping current position intact.
      room.playback = {
        ...room.playback,
        status: 'paused',
        anchorServerTime: now,
        scheduledStartServerTime: null,
        revision: room.playback.revision + 1,
        updatedBy: participant.id,
        pauseReason: 'user',
      };
      playbackChanged = true;
    }

    return { ok: true as const, room, playbackChanged };
  }

  applyPlaybackCommand(
    socketId: string,
    cmd: PlaybackCommandPayload,
    now = Date.now(),
  ):
    | { ok: true; room: InternalRoom; playback: PlaybackState; ignored?: boolean }
    | ErrorResponse {
    const found = this.getBySocketId(socketId);
    if (!found) {
      return { ok: false, error: 'Not in a room.', code: 'UNAUTHORIZED' };
    }
    const { room, participant } = found;
    if (!room.movie) {
      return { ok: false, error: 'No movie is currently selected.', code: 'INVALID_PAYLOAD' };
    }

    // Source owner or host can mark completion; host-only for forced resume
    if (cmd.action === 'ended' && participant.role !== 'host' && !this.isSourceOwner(room, participant.id)) {
      return { ok: false, error: 'Only the host or person sharing can mark the movie as ended.', code: 'UNAUTHORIZED' };
    }
    if (cmd.action === 'resume_force' && participant.role !== 'host') {
      return { ok: false, error: 'Only the host can force resume during buffering.', code: 'UNAUTHORIZED' };
    }

    // Block playback resume when the host has not reselected the local movie file
    if ((cmd.action === 'play' || cmd.action === 'resume_force') && !room.hostSourceAvailable) {
      return {
        ok: false,
        error: 'Waiting for the host to reselect the movie file before resuming.',
        code: 'INVALID_PAYLOAD',
      };
    }

    // Reject stale revisions deterministically so older in-flight commands cannot clobber newer state
    if (cmd.clientRevision !== undefined && cmd.clientRevision < room.playback.revision) {
      return { ok: true, room, playback: room.playback, ignored: true };
    }

    const duration = room.movie.duration > 0 ? room.movie.duration : Number.MAX_SAFE_INTEGER;
    const currentEffective = Math.min(duration, getEffectivePosition(room.playback, now));
    const nextPos =
      cmd.position !== undefined ? Math.max(0, Math.min(duration, cmd.position)) : currentEffective;

    room.lastActivityAt = now;

    switch (cmd.action) {
      case 'play':
      case 'resume_force': {
        room.playback = {
          ...room.playback,
          status: 'playing',
          position: nextPos,
          anchorServerTime: now,
          scheduledStartServerTime: now + SCHEDULED_START_DELAY_MS,
          revision: room.playback.revision + 1,
          updatedBy: participant.id,
          bufferingParticipants: cmd.action === 'resume_force' ? [] : room.playback.bufferingParticipants,
          pauseReason: null,
        };
        if (cmd.action === 'resume_force') {
          for (const p of room.participants.values()) p.buffering = false;
        }
        break;
      }
      case 'pause': {
        room.playback = {
          ...room.playback,
          status: 'paused',
          position: nextPos,
          anchorServerTime: now,
          scheduledStartServerTime: null,
          revision: room.playback.revision + 1,
          updatedBy: participant.id,
          pauseReason: 'user',
        };
        break;
      }
      case 'seek': {
        const keepPlaying = room.playback.status === 'playing' && room.hostSourceAvailable;
        room.playback = {
          ...room.playback,
          status: keepPlaying ? 'playing' : room.playback.status === 'ended' ? 'paused' : room.playback.status,
          position: nextPos,
          anchorServerTime: now,
          scheduledStartServerTime: keepPlaying ? now + SCHEDULED_START_DELAY_MS : null,
          revision: room.playback.revision + 1,
          updatedBy: participant.id,
          bufferingParticipants: [],
          pauseReason: keepPlaying ? null : room.playback.pauseReason === 'ended' ? 'user' : room.playback.pauseReason,
        };
        break;
      }
      case 'ended': {
        const endPos =
          duration < Number.MAX_SAFE_INTEGER ? duration : nextPos;
        room.playback = {
          ...room.playback,
          status: 'ended',
          position: endPos,
          anchorServerTime: now,
          scheduledStartServerTime: null,
          revision: room.playback.revision + 1,
          updatedBy: participant.id,
          bufferingParticipants: [],
          pauseReason: 'ended',
        };
        break;
      }
    }

    return { ok: true, room, playback: room.playback };
  }

  updateParticipantStatus(socketId: string, status: ClientStatusPayload, now = Date.now()) {
    const found = this.getBySocketId(socketId);
    if (!found) return null;
    const { room, participant } = found;

    const prevBuffering = participant.buffering;
    if (status.ready !== undefined) participant.ready = status.ready;
    if (status.buffering !== undefined) participant.buffering = status.buffering;
    if (status.bufferSeconds !== undefined) participant.bufferSeconds = status.bufferSeconds;
    if (status.micEnabled !== undefined) participant.micEnabled = status.micEnabled;
    if (status.camEnabled !== undefined) participant.camEnabled = status.camEnabled;
    if (status.speaking !== undefined) participant.speaking = status.speaking;
    if (status.connectionQuality !== undefined) participant.connectionQuality = status.connectionQuality;
    participant.lastSeenAt = now;
    room.lastActivityAt = now;

    let playbackChanged = false;
    if (status.buffering !== undefined && status.buffering !== prevBuffering && room.movie) {
      if (status.buffering && room.playback.status === 'playing') {
        const pos = getEffectivePosition(room.playback, now);
        room.playback = {
          ...room.playback,
          status: 'buffering',
          position: pos,
          anchorServerTime: now,
          scheduledStartServerTime: null,
          revision: room.playback.revision + 1,
          updatedBy: participant.id,
          bufferingParticipants: Array.from(
            new Set([...room.playback.bufferingParticipants, participant.id]),
          ),
          pauseReason: 'buffering',
        };
        this.reconcileBufferingState(room, now, participant.id);
        playbackChanged = true;
      } else {
        if (status.buffering && !room.playback.bufferingParticipants.includes(participant.id)) {
          room.playback = {
            ...room.playback,
            bufferingParticipants: [...room.playback.bufferingParticipants, participant.id],
          };
        }
        playbackChanged = this.reconcileBufferingState(room, now, participant.id);
      }
    }

    return { room, participant, playbackChanged };
  }

  addChatMessage(socketId: string, text: string, now = Date.now()) {
    const found = this.getBySocketId(socketId);
    if (!found) {
      return { ok: false as const, error: 'Join the room to chat.', code: 'UNAUTHORIZED' as const };
    }
    const { room, participant } = found;
    const message: ChatMessage = {
      id: randomToken(6),
      senderId: participant.id,
      senderName: participant.name,
      avatarColor: participant.avatarColor,
      text,
      sentAt: now,
    };
    room.chatMessages.push(message);
    if (room.chatMessages.length > MAX_CHAT_HISTORY) {
      room.chatMessages.splice(0, room.chatMessages.length - MAX_CHAT_HISTORY);
    }
    room.lastActivityAt = now;
    return { ok: true as const, room, message };
  }

  closeRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    for (const p of room.participants.values()) {
      if (p.socketId) this.socketIndex.delete(p.socketId);
    }
    this.rooms.delete(roomId);
  }

  cleanupExpired(now = Date.now()): string[] {
    const closed: string[] = [];
    for (const [roomId, room] of this.rooms.entries()) {
      const hostExpired = room.hostGraceEndsAt !== null && now >= room.hostGraceEndsAt;
      const idleExpired = now - room.lastActivityAt >= this.options.roomTtlMs;
      if (hostExpired || idleExpired) {
        this.closeRoom(roomId);
        closed.push(roomId);
      }
    }
    return closed;
  }

  buildSnapshot(room: InternalRoom, now = Date.now(), forRole: ParticipantRole = 'guest'): RoomSnapshot {
    const host = room.participants.get(room.hostId);
    const participants: ParticipantPublic[] = Array.from(room.participants.values())
      .filter((p) => !p.removed)
      .map(({ socketId: _s, sessionToken: _t, removed: _r, ...pub }) => pub);

    return {
      roomId: room.roomId,
      ...(forRole === 'host' ? { inviteToken: room.inviteToken } : {}),
      publicUrl: this.options.publicUrl,
      maxParticipants: this.options.maxParticipants,
      movie: room.movie,
      sourceOwnerId: room.sourceOwnerId,
      playback: { ...room.playback, bufferingParticipants: [...room.playback.bufferingParticipants] },
      participants,
      chatMessages: [...room.chatMessages],
      hostConnected: Boolean(host?.connected),
      hostSourceAvailable: room.hostSourceAvailable,
      hostGraceEndsAt: room.hostGraceEndsAt,
      iceServers: this.options.iceServers,
      createdAt: room.createdAt,
      serverTime: now,
    };
  }
}
