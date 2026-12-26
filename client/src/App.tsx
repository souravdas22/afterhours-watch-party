import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { LandingPage } from './components/LandingPage';
import { WatchRoom } from './components/WatchRoom';
import { createRoomSocket } from './lib/roomSocket';
import type {
  AckResponse,
  CreateRoomResponse,
  JoinRoomResponse,
  ParticipantRole,
  RoomSnapshot,
} from './types';

interface ActiveSession {
  roomId: string;
  participantId: string;
  role: ParticipantRole;
  hostToken?: string;
  sessionToken: string;
  snapshot: RoomSnapshot;
}

const SESSION_STORAGE_KEY = 'afterhours:session';

function saveSession(session: {
  roomId: string;
  name: string;
  sessionToken: string;
  hostToken?: string;
}) {
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // ignore storage quota errors
  }
}

function clearSession() {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function App() {
  const urlParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const initialRoomId = urlParams.get('room') || '';
  const initialInviteToken = urlParams.get('invite') || '';

  const socketRef = useRef<Socket | null>(null);
  const pendingActionRef = useRef(false);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<ActiveSession | null>(null);

  useEffect(() => {
    const socket = createRoomSocket();
    socketRef.current = socket;

    const onConnect = () => {
      setConnected(true);
      // Auto-recover session after socket reconnect
      try {
        const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw) as {
          roomId: string;
          name: string;
          sessionToken: string;
          hostToken?: string;
        };
        if (saved.roomId && saved.sessionToken) {
          socket.emit(
            'room:join',
            {
              roomId: saved.roomId,
              name: saved.name,
              sessionToken: saved.sessionToken,
              hostToken: saved.hostToken,
            },
            (res: AckResponse<JoinRoomResponse>) => {
              if (res?.ok) {
                setSession({
                  roomId: res.roomId,
                  participantId: res.participantId,
                  role: res.role,
                  hostToken: res.hostToken,
                  sessionToken: res.sessionToken,
                  snapshot: res.snapshot,
                });
              } else if (res?.code === 'ROOM_NOT_FOUND' || res?.code === 'PARTICIPANT_REMOVED') {
                clearSession();
              }
            },
          );
        }
      } catch {
        // ignore
      }
    };

    const onDisconnect = () => setConnected(false);

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    if (socket.connected) setConnected(true);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.disconnect();
      socketRef.current = null;
    };
  }, []);

  const handleCreateRoom = useCallback((name: string) => {
    const socket = socketRef.current;
    if (!socket || pendingActionRef.current) return;
    pendingActionRef.current = true;
    setBusy(true);
    setError(null);
    socket.emit('room:create', { name }, (res: AckResponse<CreateRoomResponse>) => {
      pendingActionRef.current = false;
      setBusy(false);
      if (!res?.ok) {
        setError(res?.error || 'Could not create room.');
        return;
      }
      saveSession({
        roomId: res.roomId,
        name,
        sessionToken: res.sessionToken,
        hostToken: res.hostToken,
      });
      setSession({
        roomId: res.roomId,
        participantId: res.participantId,
        role: res.role,
        hostToken: res.hostToken,
        sessionToken: res.sessionToken,
        snapshot: res.snapshot,
      });
    });
  }, []);

  const handleJoinRoom = useCallback((roomId: string, inviteToken: string, name: string) => {
    const socket = socketRef.current;
    if (!socket || pendingActionRef.current) return;
    pendingActionRef.current = true;
    setBusy(true);
    setError(null);
    socket.emit(
      'room:join',
      { roomId, inviteToken, name },
      (res: AckResponse<JoinRoomResponse>) => {
        pendingActionRef.current = false;
        setBusy(false);
        if (!res?.ok) {
          setError(res?.error || 'Could not join room.');
          return;
        }
        saveSession({
          roomId: res.roomId,
          name,
          sessionToken: res.sessionToken,
          hostToken: res.hostToken,
        });
        setSession({
          roomId: res.roomId,
          participantId: res.participantId,
          role: res.role,
          hostToken: res.hostToken,
          sessionToken: res.sessionToken,
          snapshot: res.snapshot,
        });
      },
    );
  }, []);

  const handleLeave = useCallback((reason?: string) => {
    clearSession();
    setSession(null);
    setError(reason || null);
  }, []);

  if (session && socketRef.current) {
    return (
      <WatchRoom
        socket={socketRef.current}
        initialSnapshot={session.snapshot}
        selfId={session.participantId}
        role={session.role}
        hostToken={session.hostToken}
        sessionToken={session.sessionToken}
        onLeave={handleLeave}
      />
    );
  }

  return (
    <LandingPage
      initialRoomId={initialRoomId}
      initialInviteToken={initialInviteToken}
      connected={connected}
      busy={busy}
      error={error}
      onCreateRoom={handleCreateRoom}
      onJoinRoom={handleJoinRoom}
    />
  );
}
export default App;
