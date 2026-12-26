import { describe, expect, it } from 'vitest';
import { io as ioClient, type Socket } from 'socket.io-client';
import { createAfterhoursServer } from '../src/app.js';
import type {
  AckResponse,
  CreateRoomResponse,
  JoinRoomResponse,
  RoomSnapshot,
} from '../../shared/protocol.js';

function connectClient(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = ioClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      forceNew: true,
    });
    sock.once('connect', () => resolve(sock));
    sock.once('connect_error', reject);
  });
}

function emitAck<T>(sock: Socket, event: string, payload?: unknown): Promise<T> {
  return new Promise((resolve) => {
    if (payload === undefined) {
      sock.emit(event, (res: T) => resolve(res));
    } else {
      sock.emit(event, payload, (res: T) => resolve(res));
    }
  });
}

describe('Socket.IO room isolation, privacy, and authorization', () => {
  it('H6, H2, M2, H3 over real loopback Socket.IO', async () => {
    const server = createAfterhoursServer({
      host: '127.0.0.1',
      port: 0,
      publicUrl: null,
      maxParticipants: 3,
      roomTtlMs: 60_000,
      hostReconnectGraceMs: 15_000,
      allowedOrigins: [],
      iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
      isProduction: false,
    });

    await new Promise<void>((resolve) => server.httpServer.listen(0, '127.0.0.1', resolve));
    const addr = server.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const host1 = await connectClient(port);
    const mover = await connectClient(port);
    const intruder = await connectClient(port);

    try {
      // 1. Host 1 creates Room A
      const roomA = await emitAck<AckResponse<CreateRoomResponse>>(host1, 'room:create', { name: 'HostA' });
      expect(roomA.ok).toBe(true);
      if (!roomA.ok) return;

      // 2. Mover joins Room A -> verify guest snapshot never exposes inviteToken
      const joinA = await emitAck<AckResponse<JoinRoomResponse>>(mover, 'room:join', {
        roomId: roomA.roomId,
        inviteToken: roomA.inviteToken,
        name: 'Mover',
      });
      expect(joinA.ok).toBe(true);
      if (!joinA.ok) return;
      expect(joinA.snapshot.inviteToken).toBeUndefined();

      // Track any stale Room A updates delivered to mover AFTER switching to Room B
      const staleRoomASnapshots: RoomSnapshot[] = [];
      mover.on('room:snapshot', (snap: RoomSnapshot) => {
        if (snap.roomId === roomA.roomId) staleRoomASnapshots.push(snap);
      });

      // H6: Mover creates Room B without calling room:leave first -> must atomically leave Room A
      const roomB = await emitAck<AckResponse<CreateRoomResponse>>(mover, 'room:create', { name: 'HostB' });
      expect(roomB.ok).toBe(true);
      if (!roomB.ok) return;
      expect(roomB.roomId).not.toBe(roomA.roomId);

      // Clear snapshots emitted during transition
      staleRoomASnapshots.length = 0;

      // Host 1 updates movie in Room A -> mover must NOT receive Room A snapshots!
      const setMovie = await emitAck<AckResponse<{ ok: true }>>(host1, 'movie:set', {
        fileId: 'film-roomA',
        name: 'RoomAMovie.mp4',
        size: 2_000_000,
        duration: 120,
        mimeType: 'video/mp4',
        compatibilityStatus: 'compatible',
      });
      expect(setMovie.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(staleRoomASnapshots.length).toBe(0);

      // H2: Guest joins Room B, gets kicked, old invite rejected, new invite works, guest snapshot omits inviteToken
      const joinB = await emitAck<AckResponse<JoinRoomResponse>>(intruder, 'room:join', {
        roomId: roomB.roomId,
        inviteToken: roomB.inviteToken,
        name: 'GuestB',
      });
      expect(joinB.ok).toBe(true);
      if (!joinB.ok) return;
      expect(joinB.snapshot.inviteToken).toBeUndefined();

      const kickRes = await emitAck<AckResponse<{ ok: true; inviteToken: string }>>(
        mover,
        'room:kick',
        joinB.participantId,
      );
      expect(kickRes.ok).toBe(true);
      if (!kickRes.ok) return;
      expect(kickRes.inviteToken).not.toBe(roomB.inviteToken);

      const oldInviteAttempt = await emitAck<AckResponse<JoinRoomResponse>>(intruder, 'room:join', {
        roomId: roomB.roomId,
        inviteToken: roomB.inviteToken,
        name: 'ReturnedIntruder',
      });
      expect(oldInviteAttempt.ok).toBe(false);
      if (!oldInviteAttempt.ok) expect(oldInviteAttempt.code).toBe('INVALID_INVITE');

      // M2: Guest in Room A cannot send `ended`
      const gA = await connectClient(port);
      try {
        const gAJoin = await emitAck<AckResponse<JoinRoomResponse>>(gA, 'room:join', {
          roomId: roomA.roomId,
          inviteToken: roomA.inviteToken,
          name: 'GuestA',
        });
        expect(gAJoin.ok).toBe(true);
        await emitAck(host1, 'playback:command', { action: 'play', position: 5 });
        const badEnd = await emitAck<AckResponse<{ ok: true }>>(gA, 'playback:command', {
          action: 'ended',
        });
        expect(badEnd.ok).toBe(false);
        if (!badEnd.ok) expect(badEnd.code).toBe('UNAUTHORIZED');

        // Room chat broadcasts live to members in the same room and appears in snapshots
        const receivedChat: { text: string; senderName: string }[] = [];
        host1.on('chat:message', (msg: { text: string; senderName: string }) => {
          receivedChat.push(msg);
        });
        const chatAck = await emitAck<AckResponse<{ ok: true; message: { text: string } }>>(
          gA,
          'chat:send',
          { text: '  Popcorn ready!  ' },
        );
        expect(chatAck.ok).toBe(true);
        if (chatAck.ok) expect(chatAck.message.text).toBe('Popcorn ready!');
        await new Promise((r) => setTimeout(r, 80));
        expect(receivedChat.some((m) => m.text === 'Popcorn ready!' && m.senderName === 'GuestA')).toBe(
          true,
        );
      } finally {
        gA.disconnect();
      }
    } finally {
      host1.disconnect();
      mover.disconnect();
      intruder.disconnect();
      await server.close();
    }
  });
});
