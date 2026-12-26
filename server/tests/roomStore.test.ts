import { describe, expect, it } from 'vitest';
import { RoomStore } from '../src/roomStore.js';
import {
  RateLimiter,
  sanitizeDisplayName,
  validateClientStatus,
  validateMovieMetadata,
  validatePlaybackCommand,
} from '../src/validation.js';
import { getEffectivePosition } from '../../shared/protocol.js';

function makeStore() {
  return new RoomStore({
    maxParticipants: 3,
    roomTtlMs: 60_000,
    hostReconnectGraceMs: 10_000,
    publicUrl: null,
    iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
  });
}

describe('validation', () => {
  it('sanitizes display names and strips HTML/control chars', () => {
    expect(sanitizeDisplayName('  <b>Alice</b> \n\t ')).toBe('bAlice/b');
    expect(sanitizeDisplayName('A'.repeat(60)).length).toBe(32);
    expect(sanitizeDisplayName('')).toBe('');
    expect(sanitizeDisplayName(123)).toBe('');
  });

  it('strips local filesystem paths from movie metadata', () => {
    const meta = validateMovieMetadata({
      fileId: 'movie-1234',
      name: 'C:\\Users\\Secret\\Movies\\Interstellar.mp4',
      size: 1024 * 1024,
      duration: 7200,
      mimeType: 'video/mp4',
      compatibilityStatus: 'compatible',
    });
    expect(meta?.name).toBe('Interstellar.mp4');
    expect(meta?.name).not.toContain('Secret');
  });

  it('validates playback commands and client status', () => {
    expect(validatePlaybackCommand({ action: 'play', position: 12.5 })).toEqual({
      action: 'play',
      position: 12.5,
      clientRevision: undefined,
    });
    expect(validatePlaybackCommand({ action: 'invalid' })).toBeNull();
    expect(validatePlaybackCommand({ action: 'seek', position: -5 })).toEqual({
      action: 'seek',
      position: undefined,
      clientRevision: undefined,
    });
    expect(validateClientStatus({ buffering: true, bufferSeconds: 2.5 })).toEqual({
      buffering: true,
      bufferSeconds: 2.5,
    });
  });

  it('rate limits requests per window', () => {
    const limiter = new RateLimiter();
    expect(limiter.allow('k', 2, 1000, 0)).toBe(true);
    expect(limiter.allow('k', 2, 1000, 100)).toBe(true);
    expect(limiter.allow('k', 2, 1000, 200)).toBe(false);
    expect(limiter.allow('k', 2, 1000, 1000)).toBe(true);
  });
});

describe('RoomStore', () => {
  it('enforces invite validation and max 3 participants', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);

    // Reject invalid invite
    const bad = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Mallory',
      socketId: 's-bad',
      inviteToken: 'wrong-token',
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('INVALID_INVITE');

    // Accept guest 1 & 2
    const g1 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Friend 1',
      socketId: 's-g1',
      inviteToken: created.inviteToken,
    });
    const g2 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Friend 2',
      socketId: 's-g2',
      inviteToken: created.inviteToken,
    });
    expect(g1.ok).toBe(true);
    expect(g2.ok).toBe(true);

    // Reject 4th participant
    const g3 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Extra',
      socketId: 's-g3',
      inviteToken: created.inviteToken,
    });
    expect(g3.ok).toBe(false);
    if (!g3.ok) expect(g3.code).toBe('ROOM_FULL');
  });

  it('restricts movie selection, kick, and invite regeneration to host', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    const g1 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Guest',
      socketId: 's-g1',
      inviteToken: created.inviteToken,
    });
    expect(g1.ok).toBe(true);

    const movie = validateMovieMetadata({
      fileId: 'film-abc1',
      name: 'Demo.mp4',
      size: 10_000_000,
      duration: 120,
      compatibilityStatus: 'compatible',
    })!;

    // Any room member can set a movie
    expect(store.setMovie(created.room.roomId, 's-g1', movie).ok).toBe(true);
    // Guest cannot regenerate invite
    expect(store.regenerateInvite(created.room.roomId, 's-g1').ok).toBe(false);
    // Outsider socket not in room cannot set movie
    expect(store.setMovie(created.room.roomId, 's-outsider', movie).ok).toBe(false);
    // Host can set movie
    expect(store.setMovie(created.room.roomId, 's-host', movie).ok).toBe(true);

    // Host regenerates invite; old invite fails
    const regen = store.regenerateInvite(created.room.roomId, 's-host');
    expect(regen.ok).toBe(true);
    if (regen.ok) {
      expect(regen.inviteToken).not.toBe(created.inviteToken);
      const oldJoin = store.joinRoom({
        roomId: created.room.roomId,
        name: 'Late',
        socketId: 's-g2',
        inviteToken: created.inviteToken,
      });
      expect(oldJoin.ok).toBe(false);
    }

    // Host removes guest
    if (g1.ok) {
      const kick = store.removeParticipant(created.room.roomId, 's-host', g1.participant.id);
      expect(kick.ok).toBe(true);
      const rejoin = store.joinRoom({
        roomId: created.room.roomId,
        name: 'Guest',
        socketId: 's-g1-new',
        sessionToken: g1.sessionToken,
      });
      expect(rejoin.ok).toBe(false);
      if (!rejoin.ok) expect(rejoin.code).toBe('PARTICIPANT_REMOVED');
    }
  });

  it('coordinates playback revisions, buffering pause/resume, and host disconnect grace', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    const g1 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Guest 1',
      socketId: 's-g1',
      inviteToken: created.inviteToken,
    });
    expect(g1.ok).toBe(true);

    const movie = validateMovieMetadata({
      fileId: 'film-sync',
      name: 'Sync.mp4',
      size: 5_000_000,
      duration: 600,
      compatibilityStatus: 'compatible',
    })!;
    store.setMovie(created.room.roomId, 's-host', movie, 1000);

    // Play at t=10
    const play = store.applyPlaybackCommand('s-g1', { action: 'play', position: 10 }, 2000);
    expect(play.ok).toBe(true);
    if (play.ok) {
      expect(play.playback.status).toBe('playing');
      expect(play.playback.scheduledStartServerTime).toBeGreaterThan(2000);
      // Effective position before scheduled start stays at 10
      expect(getEffectivePosition(play.playback, 2100)).toBe(10);
      // After scheduled start advances smoothly
      expect(getEffectivePosition(play.playback, play.playback.scheduledStartServerTime! + 3000)).toBeCloseTo(13, 1);
    }

    // Buffering pauses the room
    const bufStart = store.updateParticipantStatus('s-g1', { buffering: true }, 4000);
    expect(bufStart?.playbackChanged).toBe(true);
    expect(bufStart?.room.playback.status).toBe('buffering');

    // Recovery resumes automatically
    const bufEnd = store.updateParticipantStatus('s-g1', { buffering: false }, 5500);
    expect(bufEnd?.playbackChanged).toBe(true);
    expect(bufEnd?.room.playback.status).toBe('playing');

    // Host disconnects -> paused with grace period
    const disc = store.disconnectSocket('s-host', 6000);
    expect(disc?.room.playback.status).toBe('paused');
    expect(disc?.room.playback.pauseReason).toBe('host_disconnected');
    expect(disc?.room.hostGraceEndsAt).toBe(16000);

    // Expired after grace period
    expect(store.cleanupExpired(17000)).toContain(created.room.roomId);
    expect(store.getRoomCount()).toBe(0);
  });

  it('supports guest reconnection and duplicate tab replacement via sessionToken', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    const g1 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Sam',
      socketId: 's-tab1',
      inviteToken: created.inviteToken,
    });
    expect(g1.ok).toBe(true);
    if (!g1.ok) return;

    const g1Tab2 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Sam',
      socketId: 's-tab2',
      sessionToken: g1.sessionToken,
    });
    expect(g1Tab2.ok).toBe(true);
    if (!g1Tab2.ok) return;
    expect(g1Tab2.reconnected).toBe(true);
    expect(g1Tab2.previousSocketId).toBe('s-tab1');
    expect(g1Tab2.participant.id).toBe(g1.participant.id);
  });

  it('H1: rejects a returning disconnected guest when another viewer took their seat (max 3)', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    const a = store.joinRoom({
      roomId: created.room.roomId,
      name: 'A',
      socketId: 's-a',
      inviteToken: created.inviteToken,
    });
    const b = store.joinRoom({
      roomId: created.room.roomId,
      name: 'B',
      socketId: 's-b',
      inviteToken: created.inviteToken,
    });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    // Disconnect A, admit C shortly afterward (within 5-min stale-record TTL)
    store.disconnectSocket('s-a', 2000);
    const c = store.joinRoom({
      roomId: created.room.roomId,
      name: 'C',
      socketId: 's-c',
      inviteToken: created.inviteToken,
      now: 2500,
    });
    expect(c.ok).toBe(true);

    // A attempts to return using saved sessionToken -> must be rejected as ROOM_FULL
    const aReturn = store.joinRoom({
      roomId: created.room.roomId,
      name: 'A',
      socketId: 's-a-2',
      sessionToken: a.sessionToken,
      now: 3000,
    });
    expect(aReturn.ok).toBe(false);
    if (!aReturn.ok) expect(aReturn.code).toBe('ROOM_FULL');

    // Duplicate-tab replacement for currently connected B still succeeds without exceeding 3
    const bDup = store.joinRoom({
      roomId: created.room.roomId,
      name: 'B',
      socketId: 's-b-2',
      sessionToken: b.sessionToken,
      now: 3500,
    });
    expect(bDup.ok).toBe(true);
    const connectedCount = store
      .buildSnapshot(created.room, 3000, 'host')
      .participants.filter((p) => p.connected).length;
    expect(connectedCount).toBe(3);
  });

  it('H2: rotates invite on kick and hides inviteToken from guest snapshots', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    const originalInvite = created.inviteToken;

    const a = store.joinRoom({
      roomId: created.room.roomId,
      name: 'A',
      socketId: 's-a',
      inviteToken: originalInvite,
    });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    // Guest snapshot must never contain inviteToken
    expect(a.snapshot.inviteToken).toBeUndefined();
    expect(store.buildSnapshot(created.room, 1100, 'guest').inviteToken).toBeUndefined();
    expect(store.buildSnapshot(created.room, 1100, 'host').inviteToken).toBe(originalInvite);

    const kick = store.removeParticipant(created.room.roomId, 's-host', a.participant.id, 2000);
    expect(kick.ok).toBe(true);
    if (!kick.ok) return;
    expect(kick.inviteToken).not.toBe(originalInvite);

    // Original invite must fail in a fresh session
    const rejoinOldLink = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Intruder',
      socketId: 's-new',
      inviteToken: originalInvite,
    });
    expect(rejoinOldLink.ok).toBe(false);
    if (!rejoinOldLink.ok) expect(rejoinOldLink.code).toBe('INVALID_INVITE');

    // New rotated invite still works for a legitimate friend
    const fresh = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Friend',
      socketId: 's-friend',
      inviteToken: kick.inviteToken,
    });
    expect(fresh.ok).toBe(true);
    if (fresh.ok) expect(fresh.snapshot.inviteToken).toBeUndefined();
  });

  it('M1: resolves coordinated buffering when kicking the last stalled guest while preserving intentional pauses', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    const movie = validateMovieMetadata({
      fileId: 'film-buf1',
      name: 'Buf.mp4',
      size: 5_000_000,
      duration: 120,
      compatibilityStatus: 'compatible',
    })!;
    store.setMovie(created.room.roomId, 's-host', movie, 1000);

    const g1 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'G1',
      socketId: 's-g1',
      inviteToken: created.inviteToken,
    });
    expect(g1.ok).toBe(true);
    if (!g1.ok) return;

    store.applyPlaybackCommand('s-host', { action: 'play', position: 10 }, 2000);
    const stall = store.updateParticipantStatus('s-g1', { buffering: true }, 3000);
    expect(stall?.room.playback.status).toBe('buffering');
    expect(stall?.room.playback.bufferingParticipants).toEqual([g1.participant.id]);

    // Kick the sole buffering guest -> room must resume to playing with zero blockers
    const kick = store.removeParticipant(created.room.roomId, 's-host', g1.participant.id, 4000);
    expect(kick.ok).toBe(true);
    if (!kick.ok) return;
    expect(kick.playbackChanged).toBe(true);
    expect(kick.room.playback.status).toBe('playing');
    expect(kick.room.playback.bufferingParticipants).toEqual([]);

    // Intentional user pause must NOT auto-resume when a guest leaves/is kicked
    const g2 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'G2',
      socketId: 's-g2',
      inviteToken: kick.inviteToken,
    });
    expect(g2.ok).toBe(true);
    if (!g2.ok) return;
    store.applyPlaybackCommand('s-host', { action: 'pause', position: 15 }, 5000);
    store.updateParticipantStatus('s-g2', { buffering: true }, 5200);
    const kick2 = store.removeParticipant(created.room.roomId, 's-host', g2.participant.id, 5500);
    expect(kick2.ok).toBe(true);
    if (!kick2.ok) return;
    expect(kick2.room.playback.status).toBe('paused');
    expect(kick2.room.playback.pauseReason).toBe('user');
  });

  it('M2 & H3: enforces host-only ended/resume_force, stale revisions, and hostSourceAvailable after host refresh', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    const movie = validateMovieMetadata({
      fileId: 'film-auth',
      name: 'Auth.mp4',
      size: 5_000_000,
      duration: 120,
      compatibilityStatus: 'compatible',
    })!;
    store.setMovie(created.room.roomId, 's-host', movie, 1000);

    const g1 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'G1',
      socketId: 's-g1',
      inviteToken: created.inviteToken,
    });
    expect(g1.ok).toBe(true);

    const play = store.applyPlaybackCommand('s-host', { action: 'play', position: 10 }, 2000);
    expect(play.ok).toBe(true);
    if (!play.ok) return;

    // Guest cannot mark ended or force resume
    const guestEnd = store.applyPlaybackCommand('s-g1', { action: 'ended' }, 2500);
    expect(guestEnd.ok).toBe(false);
    if (!guestEnd.ok) expect(guestEnd.code).toBe('UNAUTHORIZED');

    const guestForce = store.applyPlaybackCommand('s-g1', { action: 'resume_force' }, 2500);
    expect(guestForce.ok).toBe(false);
    if (!guestForce.ok) expect(guestForce.code).toBe('UNAUTHORIZED');

    // Stale revision pause command is ignored deterministically
    const stale = store.applyPlaybackCommand('s-g1', { action: 'pause', position: 1, clientRevision: 0 }, 2600);
    expect(stale.ok).toBe(true);
    if (stale.ok) expect(stale.ignored).toBe(true);

    // Host refresh (new socketId with hostToken) pauses everyone and marks hostSourceAvailable = false
    const hostRefresh = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Host',
      socketId: 's-host-2',
      hostToken: created.hostToken,
      now: 5000,
    });
    expect(hostRefresh.ok).toBe(true);
    if (!hostRefresh.ok) return;
    expect(hostRefresh.room.hostSourceAvailable).toBe(false);
    expect(hostRefresh.room.playback.status).toBe('paused');
    expect(hostRefresh.room.playback.pauseReason).toBe('movie_source_lost');

    // Play blocked while host hasn't reselected the movie file
    const blockedPlay = store.applyPlaybackCommand('s-host-2', { action: 'play' }, 5500);
    expect(blockedPlay.ok).toBe(false);

    // Host confirms matching file restored -> play succeeds at saved position
    const restored = store.setHostSourceAvailable('s-host-2', 'film-auth', true, 6000);
    expect(restored.ok).toBe(true);
    const okPlay = store.applyPlaybackCommand('s-host-2', { action: 'play' }, 6100);
    expect(okPlay.ok).toBe(true);

    // Host can mark movie ended
    const hostEnd = store.applyPlaybackCommand('s-host-2', { action: 'ended' }, 7000);
    expect(hostEnd.ok).toBe(true);
    if (hostEnd.ok) expect(hostEnd.playback.status).toBe('ended');
  });

  it('H5: rejects unsupported movie metadata server-side', () => {
    expect(
      validateMovieMetadata({
        fileId: 'bad-avi',
        name: 'bad.avi',
        size: 1000,
        duration: 0,
        compatibilityStatus: 'unsupported',
      }),
    ).toBeNull();
  });

  it('validates YouTube movie metadata and keeps YouTube available across host refresh', () => {
    expect(
      validateMovieMetadata({
        fileId: 'yt-invalid',
        name: 'YouTube Video',
        size: 1,
        duration: 0,
        sourceType: 'youtube',
        youtubeId: 'too-short',
        compatibilityStatus: 'compatible',
      }),
    ).toBeNull();

    const yt = validateMovieMetadata({
      fileId: 'yt-dQw4w9WgXcQ-1',
      name: 'YouTube Video',
      size: 1,
      mimeType: 'video/youtube',
      duration: 0,
      sourceType: 'youtube',
      youtubeId: 'dQw4w9WgXcQ',
      compatibilityStatus: 'compatible',
    });
    expect(yt).not.toBeNull();
    if (!yt) return;

    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    expect(store.setMovie(created.room.roomId, 's-host', yt, 2000).ok).toBe(true);
    expect(store.applyPlaybackCommand('s-host', { action: 'play', position: 10 }, 2500).ok).toBe(true);

    // Host refresh should NOT mark YouTube as lost local source
    const refreshed = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Host',
      socketId: 's-host-2',
      sessionToken: created.sessionToken,
      now: 4000,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.room.hostSourceAvailable).toBe(true);
    expect(refreshed.room.playback.status).toBe('playing');
  });

  it('allows any room member to set a movie/YouTube link and tracks sourceOwnerId', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    const g1 = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Guest',
      socketId: 's-g1',
      inviteToken: created.inviteToken,
      now: 1100,
    });
    expect(g1.ok).toBe(true);
    if (!g1.ok) return;

    const movie = validateMovieMetadata({
      fileId: 'guest-file-1',
      name: 'GuestMovie.mp4',
      size: 2_000_000,
      duration: 60,
      compatibilityStatus: 'compatible',
    })!;
    const setRes = store.setMovie(created.room.roomId, 's-g1', movie, 1200);
    expect(setRes.ok).toBe(true);
    expect(created.room.sourceOwnerId).toBe(g1.participant.id);
    expect(store.buildSnapshot(created.room, 1300, 'guest').sourceOwnerId).toBe(g1.participant.id);

    expect(store.applyPlaybackCommand('s-g1', { action: 'play', position: 5 }, 1400).ok).toBe(true);

    // Source-owning guest refresh pauses everyone until that guest restores the file
    const gRefresh = store.joinRoom({
      roomId: created.room.roomId,
      name: 'Guest',
      socketId: 's-g1-2',
      sessionToken: g1.sessionToken,
      now: 2500,
    });
    expect(gRefresh.ok).toBe(true);
    expect(created.room.hostSourceAvailable).toBe(false);
    expect(created.room.playback.status).toBe('paused');

    // Host cannot restore guest's file; source-owning guest can
    expect(store.setHostSourceAvailable('s-host', 'guest-file-1', true, 2600).ok).toBe(false);
    expect(store.setHostSourceAvailable('s-g1-2', 'guest-file-1', true, 2700).ok).toBe(true);
    expect(created.room.hostSourceAvailable).toBe(true);

    // Source-owning guest can also mark their own movie ended
    expect(store.applyPlaybackCommand('s-g1-2', { action: 'ended' }, 3000).ok).toBe(true);
  });

  it('stores bounded in-memory room chat messages and rejects outsiders', () => {
    const store = makeStore();
    const created = store.createRoom('Host', 's-host', 1000);
    expect(store.addChatMessage('s-outsider', 'hi', 1100).ok).toBe(false);

    for (let i = 1; i <= 105; i++) {
      const res = store.addChatMessage('s-host', `msg-${i}`, 1100 + i);
      expect(res.ok).toBe(true);
    }

    const snap = store.buildSnapshot(created.room, 2000, 'guest');
    expect(snap.chatMessages?.length).toBe(100);
    expect(snap.chatMessages?.[0].text).toBe('msg-6');
    expect(snap.chatMessages?.[99].text).toBe('msg-105');
  });

  it('allows unlimited participants when maxParticipants is 0', () => {
    const unlimited = new RoomStore({
      maxParticipants: 0,
      roomTtlMs: 60_000,
      hostReconnectGraceMs: 10_000,
      publicUrl: null,
      iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    });
    const created = unlimited.createRoom('Host', 's-host', 1000);
    for (let i = 1; i <= 5; i++) {
      const joined = unlimited.joinRoom({
        roomId: created.room.roomId,
        name: `Guest${i}`,
        socketId: `s-g${i}`,
        inviteToken: created.inviteToken,
        now: 1000 + i * 10,
      });
      expect(joined.ok).toBe(true);
    }
    const snap = unlimited.buildSnapshot(created.room, 2000, 'host');
    expect(snap.maxParticipants).toBe(0);
    expect(snap.participants.filter((p) => p.connected).length).toBe(6);
  });
});
