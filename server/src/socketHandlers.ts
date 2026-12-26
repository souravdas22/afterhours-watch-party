import type { Server, Socket } from 'socket.io';
import type {
  AckResponse,
  CreateRoomResponse,
  JoinRoomResponse,
} from '../../shared/protocol.js';
import type { RoomStore } from './roomStore.js';
import {
  RateLimiter,
  isValidId,
  sanitizeDisplayName,
  validateChatMessage,
  validateClientStatus,
  validateMovieMetadata,
  validatePlaybackCommand,
  validateWebRTCSignal,
} from './validation.js';

export function attachSocketHandlers(io: Server, store: RoomStore): () => void {
  const limiter = new RateLimiter();

  const cleanupTimer = setInterval(() => {
    const closedRooms = store.cleanupExpired();
    for (const roomId of closedRooms) {
      io.to(roomId).emit('room:closed', { reason: 'Room expired or host did not reconnect in time.' });
      io.in(roomId).socketsLeave(roomId);
    }
    limiter.cleanup();
  }, 30_000);
  cleanupTimer.unref?.();

  const broadcastRoomSnapshot = (room: import('./roomStore.js').InternalRoom, now = Date.now()) => {
    const hostSnapshot = store.buildSnapshot(room, now, 'host');
    const guestSnapshot = store.buildSnapshot(room, now, 'guest');
    for (const p of room.participants.values()) {
      if (p.removed || !p.connected || !p.socketId) continue;
      const targetSock = io.sockets.sockets.get(p.socketId);
      if (!targetSock) continue;
      targetSock.emit('room:snapshot', p.role === 'host' ? hostSnapshot : guestSnapshot);
    }
  };

  /**
   * Atomically retire a socket from any prior room before creating or joining another room,
   * guaranteeing at most one active room subscription and membership per socket.
   */
  const retirePriorRoom = (socket: Socket, nextRoomId?: string) => {
    const existing = store.getBySocketId(socket.id);
    if (!existing) return;
    if (nextRoomId && existing.room.roomId === nextRoomId) return;

    const prevRes = store.leaveRoom(socket.id);
    if (!prevRes) return;
    socket.leave(prevRes.room.roomId);
    if (prevRes.roomClosed) {
      io.to(prevRes.room.roomId).emit('room:closed', { reason: 'The host ended the watch party.' });
      io.in(prevRes.room.roomId).socketsLeave(prevRes.room.roomId);
    } else {
      broadcastRoomSnapshot(prevRes.room);
      io.to(prevRes.room.roomId).emit('room:participant-left', {
        participantId: prevRes.participant.id,
        name: prevRes.participant.name,
      });
      if (prevRes.playbackChanged) {
        io.to(prevRes.room.roomId).emit('playback:state', {
          playback: prevRes.room.playback,
          serverTime: Date.now(),
        });
      }
    }
  };

  io.on('connection', (socket: Socket) => {
    const rateKey = (ev: string) => `${socket.id}:${ev}`;

    socket.on('clock:ping', (clientSentAt: unknown, ack?: (res: { clientSentAt: number; serverTime: number }) => void) => {
      if (typeof ack !== 'function') return;
      if (!limiter.allow(rateKey('clock'), 30, 10_000)) return;
      ack({
        clientSentAt: typeof clientSentAt === 'number' ? clientSentAt : Date.now(),
        serverTime: Date.now(),
      });
    });

    socket.on('room:create', (payload: unknown, ack?: (res: AckResponse<CreateRoomResponse>) => void) => {
      if (typeof ack !== 'function') return;
      if (!limiter.allow(rateKey('create'), 10, 60_000)) {
        ack({ ok: false, error: 'Too many room creation attempts.', code: 'RATE_LIMITED' });
        return;
      }

      const raw = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
      const name = sanitizeDisplayName(raw.name);
      if (!name) {
        ack({ ok: false, error: 'Please enter a valid display name.', code: 'INVALID_PAYLOAD' });
        return;
      }

      // Atomically leave any prior room before creating a new room
      retirePriorRoom(socket);

      const created = store.createRoom(name, socket.id);
      socket.join(created.room.roomId);

      ack({
        ok: true,
        roomId: created.room.roomId,
        participantId: created.participant.id,
        role: 'host',
        hostToken: created.hostToken,
        inviteToken: created.inviteToken,
        sessionToken: created.sessionToken,
        snapshot: created.snapshot,
      });
    });

    socket.on('room:join', (payload: unknown, ack?: (res: AckResponse<JoinRoomResponse>) => void) => {
      if (typeof ack !== 'function') return;
      if (!limiter.allow(rateKey('join'), 20, 60_000)) {
        ack({ ok: false, error: 'Too many join attempts. Please wait a moment.', code: 'RATE_LIMITED' });
        return;
      }

      const raw = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
      const roomId = raw.roomId;
      const name = sanitizeDisplayName(raw.name);
      if (!isValidId(roomId, 6, 128) || !name) {
        ack({ ok: false, error: 'Invalid room ID or display name.', code: 'INVALID_PAYLOAD' });
        return;
      }

      // Only retire a prior room if the target room actually exists (prevents typo/invalid room ID from dropping current room).
      const prevEntry = store.getBySocketId(socket.id);
      if (prevEntry && prevEntry.room.roomId !== roomId) {
        const targetExists = Boolean(store.getRoom(roomId));
        if (!targetExists) {
          ack({ ok: false, error: 'Room not found or has expired.', code: 'ROOM_NOT_FOUND' });
          return;
        }
        retirePriorRoom(socket, roomId);
      }

      const res = store.joinRoom({
        roomId,
        name,
        socketId: socket.id,
        inviteToken: typeof raw.inviteToken === 'string' ? raw.inviteToken : undefined,
        hostToken: typeof raw.hostToken === 'string' ? raw.hostToken : undefined,
        sessionToken: typeof raw.sessionToken === 'string' ? raw.sessionToken : undefined,
      });

      if (!res.ok) {
        ack(res);
        return;
      }

      if (res.previousSocketId) {
        const oldSock = io.sockets.sockets.get(res.previousSocketId);
        if (oldSock) {
          oldSock.emit('room:replaced', { reason: 'Opened in another tab or window.' });
          oldSock.leave(roomId);
        }
      }

      socket.join(roomId);
      if (res.reconnected) {
        socket.to(roomId).emit('room:participant-joined', {
          participantId: res.participant.id,
          name: res.participant.name,
          role: res.role,
          reconnected: true,
        });
      }
      broadcastRoomSnapshot(res.room);
      if (
        res.reconnected &&
        (res.role === 'host' || res.room.sourceOwnerId === res.participant.id)
      ) {
        io.to(roomId).emit('playback:state', {
          playback: res.room.playback,
          serverTime: Date.now(),
        });
      }
      if (!res.reconnected) {
        socket.to(roomId).emit('room:participant-joined', {
          participantId: res.participant.id,
          name: res.participant.name,
          role: res.role,
          reconnected: false,
        });
      }

      ack({
        ok: true,
        roomId: res.room.roomId,
        participantId: res.participant.id,
        role: res.role,
        hostToken: res.hostToken,
        sessionToken: res.sessionToken,
        snapshot: res.snapshot,
      });
    });

    socket.on('room:leave', () => {
      const res = store.leaveRoom(socket.id);
      if (!res) return;
      socket.leave(res.room.roomId);
      if (res.roomClosed) {
        io.to(res.room.roomId).emit('room:closed', { reason: 'The host ended the watch party.' });
        io.in(res.room.roomId).socketsLeave(res.room.roomId);
      } else {
        broadcastRoomSnapshot(res.room);
        io.to(res.room.roomId).emit('room:participant-left', {
          participantId: res.participant.id,
          name: res.participant.name,
        });
        if (res.playbackChanged) {
          io.to(res.room.roomId).emit('playback:state', {
            playback: res.room.playback,
            serverTime: Date.now(),
          });
        }
      }
    });

    socket.on('room:kick', (targetId: unknown, ack?: (res: AckResponse<{ ok: true; inviteToken: string }>) => void) => {
      const found = store.getBySocketId(socket.id);
      if (!found || !isValidId(targetId, 4, 128)) {
        ack?.({ ok: false, error: 'Invalid kick request.', code: 'INVALID_PAYLOAD' });
        return;
      }
      const res = store.removeParticipant(found.room.roomId, socket.id, targetId);
      if (!res.ok) {
        ack?.(res);
        return;
      }
      if (res.targetSocketId) {
        const targetSock = io.sockets.sockets.get(res.targetSocketId);
        if (targetSock) {
          targetSock.emit('room:kicked', { reason: 'You were removed from the room by the host.' });
          targetSock.leave(found.room.roomId);
        }
      }
      broadcastRoomSnapshot(res.room);
      io.to(found.room.roomId).emit('room:participant-left', {
        participantId: res.target.id,
        name: res.target.name,
      });
      if (res.playbackChanged) {
        io.to(found.room.roomId).emit('playback:state', {
          playback: res.room.playback,
          serverTime: Date.now(),
        });
      }
      ack?.({ ok: true, inviteToken: res.inviteToken });
    });

    socket.on('room:regenerate-invite', (ack?: (res: AckResponse<{ ok: true; inviteToken: string }>) => void) => {
      const found = store.getBySocketId(socket.id);
      if (!found) {
        ack?.({ ok: false, error: 'Not in a room.', code: 'UNAUTHORIZED' });
        return;
      }
      const res = store.regenerateInvite(found.room.roomId, socket.id);
      if (!res.ok) {
        ack?.(res);
        return;
      }
      // Only send updated snapshot containing the new inviteToken to the host
      broadcastRoomSnapshot(res.room);
      ack?.({ ok: true, inviteToken: res.inviteToken });
    });

    socket.on('movie:set', (payload: unknown, ack?: (res: AckResponse<{ ok: true }>) => void) => {
      if (!limiter.allow(rateKey('movie'), 15, 30_000)) {
        ack?.({ ok: false, error: 'Rate limit exceeded.', code: 'RATE_LIMITED' });
        return;
      }
      const found = store.getBySocketId(socket.id);
      if (!found) {
        ack?.({ ok: false, error: 'Not in a room.', code: 'UNAUTHORIZED' });
        return;
      }
      const movie = payload === null ? null : validateMovieMetadata(payload);
      if (payload !== null && !movie) {
        ack?.({ ok: false, error: 'Invalid or unsupported movie metadata.', code: 'INVALID_PAYLOAD' });
        return;
      }
      const res = store.setMovie(found.room.roomId, socket.id, movie);
      if (!res.ok) {
        ack?.(res);
        return;
      }
      broadcastRoomSnapshot(res.room);
      io.to(res.room.roomId).emit('playback:state', {
        playback: res.room.playback,
        serverTime: Date.now(),
      });
      ack?.({ ok: true });
    });

    socket.on('movie:source-available', (payload: unknown, ack?: (res: AckResponse<{ ok: true }>) => void) => {
      const raw = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
      if (!isValidId(raw.fileId, 4, 128) || typeof raw.available !== 'boolean') {
        ack?.({ ok: false, error: 'Invalid source availability payload.', code: 'INVALID_PAYLOAD' });
        return;
      }
      const res = store.setHostSourceAvailable(socket.id, raw.fileId, raw.available);
      if (!res.ok) {
        ack?.(res);
        return;
      }
      broadcastRoomSnapshot(res.room);
      if (res.playbackChanged) {
        io.to(res.room.roomId).emit('playback:state', {
          playback: res.room.playback,
          serverTime: Date.now(),
        });
      }
      ack?.({ ok: true });
    });

    socket.on('playback:command', (payload: unknown, ack?: (res: AckResponse<{ ok: true; revision: number }>) => void) => {
      if (!limiter.allow(rateKey('playback'), 30, 10_000)) {
        ack?.({ ok: false, error: 'Too many playback commands.', code: 'RATE_LIMITED' });
        return;
      }
      const cmd = validatePlaybackCommand(payload);
      if (!cmd) {
        ack?.({ ok: false, error: 'Invalid playback command.', code: 'INVALID_PAYLOAD' });
        return;
      }
      const res = store.applyPlaybackCommand(socket.id, cmd);
      if (!res.ok) {
        ack?.(res);
        return;
      }
      if (!res.ignored) {
        io.to(res.room.roomId).emit('playback:state', {
          playback: res.playback,
          serverTime: Date.now(),
        });
      }
      ack?.({ ok: true, revision: res.playback.revision });
    });

    socket.on('participant:status', (payload: unknown) => {
      if (!limiter.allow(rateKey('status'), 60, 10_000)) return;
      const status = validateClientStatus(payload);
      if (!status) return;
      const res = store.updateParticipantStatus(socket.id, status);
      if (!res) return;
      broadcastRoomSnapshot(res.room);
      if (res.playbackChanged) {
        io.to(res.room.roomId).emit('playback:state', {
          playback: res.room.playback,
          serverTime: Date.now(),
        });
      }
    });

    socket.on('webrtc:ready', () => {
      const found = store.getBySocketId(socket.id);
      if (!found) return;
      socket.to(found.room.roomId).emit('webrtc:peer-ready', {
        participantId: found.participant.id,
        name: found.participant.name,
      });
    });

    socket.on('webrtc:signal', (payload: unknown) => {
      if (!limiter.allow(rateKey('signal'), 180, 10_000)) return;
      const signal = validateWebRTCSignal(payload);
      if (!signal) return;
      const found = store.getBySocketId(socket.id);
      if (!found) return;
      const target = found.room.participants.get(signal.targetId);
      if (!target || !target.socketId || target.removed) return;

      io.to(target.socketId).emit('webrtc:signal', {
        fromId: found.participant.id,
        kind: signal.kind,
        sdp: signal.sdp,
        candidate: signal.candidate,
      });
    });

    socket.on(
      'chat:send',
      (
        payload: unknown,
        ack?: (res: AckResponse<{ ok: true; message: import('../../shared/protocol.js').ChatMessage }>) => void,
      ) => {
        if (!limiter.allow(rateKey('chat'), 12, 10_000)) {
          ack?.({ ok: false, error: 'You’re sending messages too fast. Wait a moment.', code: 'RATE_LIMITED' });
          return;
        }
        const raw = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
        const text = validateChatMessage(raw.text);
        if (!text) {
          ack?.({ ok: false, error: 'Type a message first.', code: 'INVALID_PAYLOAD' });
          return;
        }
        const res = store.addChatMessage(socket.id, text);
        if (!res.ok) {
          ack?.(res);
          return;
        }
        io.to(res.room.roomId).emit('chat:message', res.message);
        ack?.({ ok: true, message: res.message });
      },
    );

    socket.on('disconnect', () => {
      const res = store.disconnectSocket(socket.id);
      if (res) {
        broadcastRoomSnapshot(res.room);
        if (res.playbackChanged || res.participant.role === 'host') {
          io.to(res.room.roomId).emit('playback:state', {
            playback: res.room.playback,
            serverTime: Date.now(),
          });
        }
      }
      limiter.cleanup(`${socket.id}:`);
    });
  });

  return () => {
    clearInterval(cleanupTimer);
  };
}
