import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  Activity,
  Check,
  Copy,
  Film,
  LogOut,
  MessageSquare,
  Mic,
  MicOff,
  Play,
  Sliders,
  Users,
  Video,
  VideoOff,
  WifiOff,
  AlertTriangle,
} from 'lucide-react';
import { ClockSync, computeDriftCorrection } from '../lib/clockSync';
import { HostFileSender } from '../lib/fileSender';
import { buildInviteUrl, formatBytes, formatTime } from '../lib/formatters';
import { inspectMovieFile } from '../lib/mediaInspector';
import { PeerManager } from '../lib/peerManager';
import { GuestStreamBridge } from '../lib/streamBridge';
import { parseSubtitles } from '../lib/subtitles';
import { DEFAULT_VOICE_SETTINGS, VoiceEngine } from '../lib/voiceEngine';
import {
  getEffectivePosition,
  type AdaptiveQualityTier,
  type ChatMessage,
  type MediaControlMessage,
  type MovieMetadata,
  type ParticipantRole,
  type PlaybackState,
  type RoomDiagnostics,
  type RoomSnapshot,
  type SubtitleTrackMeta,
  type VoiceSettings,
} from '../types';
import { DiagnosticsModal } from './DiagnosticsModal';
import { MemberCams } from './MemberCams';
import { MoviePickerModal } from './MoviePickerModal';
import { ParticipantSidebar } from './ParticipantSidebar';
import { RoomChat } from './RoomChat';
import { ToastContainer } from './ToastContainer';
import { VideoStage } from './VideoStage';
import { VoiceSettingsModal } from './VoiceSettingsModal';
import { YouTubeStage } from './YouTubeStage';
import type { ToastItem } from '../types';

interface Props {
  socket: Socket;
  initialSnapshot: RoomSnapshot;
  selfId: string;
  role: ParticipantRole;
  hostToken?: string;
  sessionToken: string;
  onLeave: (reason?: string) => void;
}

function getSourceOwnerId(snap: RoomSnapshot): string | null {
  if (snap.sourceOwnerId) return snap.sourceOwnerId;
  return snap.participants.find((p) => p.role === 'host')?.id ?? null;
}

export function WatchRoom({
  socket,
  initialSnapshot,
  selfId,
  role,
  onLeave,
}: Props) {
  const isHost = role === 'host';

  const [snapshot, setSnapshot] = useState<RoomSnapshot>(initialSnapshot);
  const [socketConnected, setSocketConnected] = useState(socket.connected);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );
  const [theatreMode, setTheatreMode] = useState(false);
  const [moviePickerOpen, setMoviePickerOpen] = useState(false);
  const [pickerInitialTab, setPickerInitialTab] = useState<'file' | 'youtube' | 'screen'>('file');
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [voiceSettingsOpen, setVoiceSettingsOpen] = useState(false);
  const [inspectingMovie, setInspectingMovie] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);

  // Playback UI state
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(initialSnapshot.movie?.duration || 0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [isPlayingLocal, setIsPlayingLocal] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaErrorKind, setMediaErrorKind] = useState<'transport' | 'decode' | null>(null);
  const [moviePickerError, setMoviePickerError] = useState<string | null>(null);
  const [hostHasLocalFile, setHostHasLocalFile] = useState(false);
  const [screenSharingActive, setScreenSharingActive] = useState(false);
  const [screenShareHasAudio, setScreenShareHasAudio] = useState(false);
  const [adaptiveQuality, setAdaptiveQuality] = useState<AdaptiveQualityTier>('high');
  const [adaptiveLiveMode, setAdaptiveLiveMode] = useState(false);

  // Personal audio state (never synced across participants)
  const [movieVolume, setMovieVolume] = useState(0.9);
  const [movieMuted, setMovieMuted] = useState(false);
  const [someoneSpeaking, setSomeoneSpeaking] = useState(false);
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const [micEnabled, setMicEnabled] = useState(false);
  const [camEnabled, setCamEnabled] = useState(false);
  const [localCamStream, setLocalCamStream] = useState<MediaStream | null>(null);
  const [remoteCamStreams, setRemoteCamStreams] = useState<Record<string, MediaStream | null>>({});
  const [mobilePanelTab, setMobilePanelTab] = useState<'chat' | 'cams'>('chat');
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings>(DEFAULT_VOICE_SETTINGS);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [peerVolumes, setPeerVolumes] = useState<Record<string, number>>({});

  // Subtitles (strictly bound to active movie fileId)
  const [subtitleBinding, setSubtitleBinding] = useState<{ fileId: string; track: SubtitleTrackMeta } | null>(null);
  const [subtitlesEnabled, setSubtitlesEnabled] = useState(true);
  const [subtitleDelaySec, setSubtitleDelaySec] = useState(0);
  const subtitleTrack =
    subtitleBinding && snapshot.movie && subtitleBinding.fileId === snapshot.movie.fileId
      ? subtitleBinding.track
      : null;

  // Room chat (in-memory, synced across all members and reconnects)
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>(
    initialSnapshot.chatMessages ?? [],
  );

  // Toasts
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // Diagnostics
  const [diagnostics, setDiagnostics] = useState<RoomDiagnostics>({
    clockOffsetMs: 0,
    clockRttMs: 0,
    driftMs: 0,
    playbackRate: 1,
    bufferSeconds: 0,
    cacheBytes: 0,
    activeTransfers: 0,
    streamMode: 'idle',
    peers: [],
  });

  // Refs for stable imperative engines
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const snapshotRef = useRef<RoomSnapshot>(initialSnapshot);
  const clockRef = useRef(new ClockSync());
  const fileSenderRef = useRef(new HostFileSender());
  const streamBridgeRef = useRef(new GuestStreamBridge());
  const voiceRef = useRef(new VoiceEngine());
  const peerManagerRef = useRef<PeerManager | null>(null);
  const hostObjectUrlRef = useRef<string | null>(null);
  const hostLocalFileRef = useRef<File | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const remoteScreenStreamRef = useRef<MediaStream | null>(null);
  const localCamStreamRef = useRef<MediaStream | null>(null);
  const movieCaptureStreamRef = useRef<MediaStream | null>(null);
  const adaptiveLiveModeRef = useRef(false);
  const viewerStallTimestampsRef = useRef<Map<string, number[]>>(new Map());
  const activeFileIdRef = useRef<string | null>(null);
  const lastDriftMsRef = useRef(0);
  const scheduledPlayTimerRef = useRef<number | null>(null);
  const bufferingDebounceRef = useRef<number | null>(null);
  const localBufferingRef = useRef(false);
  const duckedVolumeRef = useRef<number | null>(null);
  const lastResumeAttemptAtRef = useRef(0);
  const subtitleBindingRef = useRef<{ fileId: string; track: SubtitleTrackMeta } | null>(null);
  const sidebarBeforeTheatreRef = useRef(true);
  const needsPlaybackSyncRef = useRef(!isHost && Boolean(initialSnapshot.movie));
  const pendingReconnectSyncRef = useRef(false);
  const lastAppliedRevisionRef = useRef<number>(initialSnapshot.playback.revision);

  useEffect(() => {
    subtitleBindingRef.current = subtitleBinding;
  }, [subtitleBinding]);

  const pushToast = useCallback((kind: ToastItem['kind'], message: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = () => setIsDesktop(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Helper to get buffered seconds ahead of currentTime
  const getBufferAhead = useCallback((video: HTMLVideoElement): { ahead: number; end: number } => {
    const ct = video.currentTime;
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      if (ct >= start - 0.5 && ct <= end + 0.5) {
        return { ahead: Math.max(0, end - ct), end };
      }
    }
    return { ahead: 0, end: 0 };
  }, []);

  // Apply authoritative playback state to local <video>
  const applyAuthoritativePlayback = useCallback(
    (pb: PlaybackState, serverNow?: number) => {
      const video = videoRef.current;
      if (!video || !snapshotRef.current.movie) return;

      // Never pause or seek a live WebRTC screen share or adaptive live movie fallback
      if (snapshotRef.current.movie.sourceType === 'screen' || adaptiveLiveModeRef.current) {
        needsPlaybackSyncRef.current = false;
        lastAppliedRevisionRef.current = pb.revision;
        if (video.srcObject && video.paused) {
          void video.play().catch(() => {});
        }
        return;
      }

      if (scheduledPlayTimerRef.current !== null) {
        clearTimeout(scheduledPlayTimerRef.current);
        scheduledPlayTimerRef.current = null;
      }

      const nowServer = serverNow ?? clockRef.current.nowServerTime();
      const targetPos = getEffectivePosition(pb, nowServer);

      // If metadata isn't loaded yet, keep the sync pending so loadedmetadata/canplay applies it
      if (video.readyState < 1) {
        needsPlaybackSyncRef.current = true;
        return;
      }

      if (video.readyState >= 2) {
        needsPlaybackSyncRef.current = false;
      }
      lastAppliedRevisionRef.current = pb.revision;

      if (pb.status === 'playing') {
        const startAt = pb.scheduledStartServerTime ?? nowServer;
        const delayMs = startAt - nowServer;

        const doPlay = () => {
          if (!videoRef.current) return;
          const v = videoRef.current;
          const posNow = getEffectivePosition(pb, clockRef.current.nowServerTime());
          if (Math.abs(v.currentTime - posNow) > 0.35) {
            try {
              v.currentTime = posNow;
            } catch {
              // ignore if metadata not yet loaded
            }
          }
          v.playbackRate = 1;
          void v.play().catch(() => {
            // Autoplay blocked until user clicks
          });
        };

        if (delayMs > 40 && delayMs < 4000) {
          if (Math.abs(video.currentTime - pb.position) > 0.25) {
            try {
              video.currentTime = pb.position;
            } catch {
              // ignore
            }
          }
          video.pause();
          scheduledPlayTimerRef.current = window.setTimeout(doPlay, delayMs);
        } else {
          doPlay();
        }
      } else {
        video.pause();
        video.playbackRate = 1;
        if (Math.abs(video.currentTime - targetPos) > 0.35 && pb.status !== 'buffering') {
          try {
            video.currentTime = targetPos;
          } catch {
            // ignore
          }
        }
      }
    },
    [],
  );

  const stopLocalScreenTracks = useCallback((notifyPeers = true) => {
    const stream = screenStreamRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.onended = null;
        track.stop();
      }
      screenStreamRef.current = null;
    }
    setScreenSharingActive(false);
    setScreenShareHasAudio(false);
    if (notifyPeers) {
      peerManagerRef.current?.setScreenStream(null);
    }
  }, []);

  const openMoviePicker = useCallback((tab: 'file' | 'youtube' | 'screen' = 'file') => {
    setPickerInitialTab(tab);
    setMoviePickerError(null);
    setMoviePickerOpen(true);
  }, []);

  // Smooth audio ducking on personal video volume (never synced!)
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const isOwnScreen =
      Boolean(snapshot.movie?.sourceType === 'screen') && getSourceOwnerId(snapshot) === selfId;
    video.muted = isOwnScreen ? true : movieMuted;
    const targetVolume =
      voiceSettings.duckingEnabled && someoneSpeaking
        ? Math.min(movieVolume, voiceSettings.duckingLevel)
        : movieVolume;

    const startVol = duckedVolumeRef.current ?? video.volume;
    duckedVolumeRef.current = targetVolume;

    let frame = 0;
    const steps = 10;
    const delta = (targetVolume - startVol) / steps;
    const timer = window.setInterval(() => {
      frame += 1;
      if (!videoRef.current) {
        clearInterval(timer);
        return;
      }
      if (frame >= steps) {
        videoRef.current.volume = Math.max(0, Math.min(1, targetVolume));
        clearInterval(timer);
      } else {
        videoRef.current.volume = Math.max(0, Math.min(1, startVol + delta * frame));
      }
    }, 28);
    return () => clearInterval(timer);
  }, [
    movieVolume,
    movieMuted,
    someoneSpeaking,
    voiceSettings.duckingEnabled,
    voiceSettings.duckingLevel,
    isHost,
    selfId,
    snapshot.movie?.sourceType,
    snapshot.sourceOwnerId,
  ]);

  // Initialize PeerManager, VoiceEngine, GuestStreamBridge, and Socket listeners
  useEffect(() => {
    const voice = voiceRef.current;
    voice.onSpeakingChange = (peerId, speaking) => {
      if (peerId === 'local') {
        setLocalSpeaking(speaking);
        socket.emit('participant:status', { speaking });
      }
    };
    voice.onAnySpeakingChange = (any) => {
      setSomeoneSpeaking(any);
    };

    const applyPlaybackRef = applyAuthoritativePlayback;
    const isSourceOwnerId = (peerId: string) =>
      Boolean(snapshotRef.current.movie && getSourceOwnerId(snapshotRef.current) === peerId);
    const iOwnCurrentMovie = () =>
      Boolean(snapshotRef.current.movie && getSourceOwnerId(snapshotRef.current) === selfId);
    const isValidPeer = (peerId: string) =>
      peerId !== selfId &&
      snapshotRef.current.participants.some((p) => p.id === peerId && p.connected);

    streamBridgeRef.current.onTransportError = (msg) => {
      if (!iOwnCurrentMovie()) {
        setMediaErrorKind('transport');
        setMediaError(msg || 'Connection to the video stream was interrupted. Retrying automatically…');
      }
    };

    const peerManager = new PeerManager({
      sendSignal: (payload) => socket.emit('webrtc:signal', payload),
      onDataChannelOpen: (peerId, dc) => {
        // Attach every peer channel so any member can serve a movie file they choose
        fileSenderRef.current.attachPeer(peerId, dc);

        if (iOwnCurrentMovie()) {
          // Share active subtitle track with newly connected/reconnected viewer only if bound to current movie
          const binding = subtitleBindingRef.current;
          const activeMovieId = snapshotRef.current.movie?.fileId;
          if (binding && activeMovieId && binding.fileId === activeMovieId) {
            peerManager.sendControlMessage(peerId, {
              type: 'subtitle_share',
              fileId: binding.fileId,
              track: binding.track,
            });
          }
        } else if (isSourceOwnerId(peerId)) {
          streamBridgeRef.current.clearTransportError();
          streamBridgeRef.current.setHostSender((msg) =>
            peerManager.sendControlMessage(peerId, msg),
          );
          const activeMovie = snapshotRef.current.movie;
          const isFileMovie = activeMovie && (!activeMovie.sourceType || activeMovie.sourceType === 'file');
          const v = videoRef.current;
          if (isFileMovie && v && v.error) {
            setMediaError(null);
            setMediaErrorKind(null);
            needsPlaybackSyncRef.current = true;
            v.src = streamBridgeRef.current.buildStreamUrl(activeMovie);
            v.load();
          } else if (isFileMovie) {
            setMediaError(null);
            setMediaErrorKind(null);
            needsPlaybackSyncRef.current = true;
            if (v && v.readyState >= 1) {
              applyPlaybackRef(snapshotRef.current.playback);
            }
          }
        }
        socket.emit('participant:status', { connectionQuality: 'good' });
      },
      onDataChannelClose: (peerId) => {
        fileSenderRef.current.detachPeer(peerId);
        if (isSourceOwnerId(peerId)) {
          streamBridgeRef.current.setHostSender(null);
        }
      },
      onControlMessage: (peerId, msg: MediaControlMessage) => {
        if (msg.type === 'ping') {
          peerManager.sendControlMessage(peerId, { type: 'pong', t: msg.t });
          return;
        }
        if (msg.type === 'pong') {
          return;
        }
        if (msg.type === 'subtitle_share') {
          // Only accept shared subtitles from the current source owner and matching active movie fileId
          if (iOwnCurrentMovie() || !isSourceOwnerId(peerId)) return;
          if (!snapshotRef.current.movie || msg.fileId !== snapshotRef.current.movie.fileId) return;
          setSubtitleBinding({ fileId: msg.fileId, track: msg.track });
          setSubtitlesEnabled(true);
          pushToast('info', `Subtitles loaded: ${msg.track.label}`);
          return;
        }
        if (msg.type === 'subtitle_clear') {
          if (iOwnCurrentMovie() || !isSourceOwnerId(peerId)) return;
          if (snapshotRef.current.movie && msg.fileId !== snapshotRef.current.movie.fileId) return;
          setSubtitleBinding(null);
          setSubtitleDelaySec(0);
          return;
        }
        if (msg.type === 'screen_meta') {
          if (iOwnCurrentMovie() || !isSourceOwnerId(peerId)) return;
          peerManager.setRemoteScreenStreamId(peerId, msg.streamId);
          return;
        }
        if (msg.type === 'quality_state') {
          if (iOwnCurrentMovie() || !isSourceOwnerId(peerId)) return;
          const activeMovie = snapshotRef.current.movie;
          if (msg.fileId && activeMovie && msg.fileId !== activeMovie.fileId) return;
          setAdaptiveQuality(msg.tier);

          if (
            msg.mode === 'adaptive_live' &&
            activeMovie &&
            (!activeMovie.sourceType || activeMovie.sourceType === 'file')
          ) {
            const liveStream = peerManager.getRemoteScreenStream(peerId);
            if (liveStream && videoRef.current) {
              adaptiveLiveModeRef.current = true;
              setAdaptiveLiveMode(true);
              setMediaError(null);
              setMediaErrorKind(null);
              videoRef.current.removeAttribute('src');
              if (videoRef.current.srcObject !== liveStream) {
                videoRef.current.srcObject = liveStream;
              }
              void videoRef.current.play().catch(() => {});
            }
          } else if (
            msg.mode === 'file' &&
            adaptiveLiveModeRef.current &&
            activeMovie &&
            (!activeMovie.sourceType || activeMovie.sourceType === 'file')
          ) {
            adaptiveLiveModeRef.current = false;
            setAdaptiveLiveMode(false);
            setAdaptiveQuality('high');
            if (videoRef.current) {
              videoRef.current.srcObject = null;
              needsPlaybackSyncRef.current = true;
              videoRef.current.src = streamBridgeRef.current.buildStreamUrl(activeMovie);
              videoRef.current.load();
            }
          }
          return;
        }
        if (msg.type === 'movie_stall_hint') {
          const activeMovie = snapshotRef.current.movie;
          if (
            !iOwnCurrentMovie() ||
            !isValidPeer(peerId) ||
            !activeMovie ||
            (activeMovie.sourceType && activeMovie.sourceType !== 'file') ||
            msg.fileId !== activeMovie.fileId ||
            !msg.buffering
          ) {
            return;
          }
          const now = Date.now();
          const prev = (viewerStallTimestampsRef.current.get(peerId) ?? []).filter(
            (t) => now - t < 45_000,
          );
          prev.push(now);
          viewerStallTimestampsRef.current.set(peerId, prev);

          // Only switch THIS slow viewer onto adaptive live capture after repeated stalls
          const v = videoRef.current as
            | (HTMLVideoElement & { captureStream?: () => MediaStream })
            | null;
          if (
            prev.length >= 2 &&
            !peerManager.hasPeerAdaptiveStream(peerId) &&
            v &&
            v.readyState >= 2 &&
            typeof v.captureStream === 'function'
          ) {
            try {
              if (!movieCaptureStreamRef.current) {
                movieCaptureStreamRef.current = v.captureStream();
              }
              const cap = movieCaptureStreamRef.current;
              if (cap.getVideoTracks().length > 0) {
                peerManager.setPeerAdaptiveVideoStream(peerId, cap, 'medium');
                peerManager.sendControlMessage(peerId, {
                  type: 'quality_state',
                  tier: 'medium',
                  mode: 'adaptive_live',
                  fileId: activeMovie.fileId,
                });
              }
            } catch {
              // captureStream unavailable/blocked — keep normal P2P transfer
            }
          }
          return;
        }
        if (
          msg.type === 'range_request' ||
          msg.type === 'range_cancel' ||
          msg.type === 'range_cancel_all'
        ) {
          // Only the current movie file owner accepts range requests from connected room members
          if (!iOwnCurrentMovie() || !isValidPeer(peerId)) return;
          fileSenderRef.current.handleControlMessage(peerId, msg);
          return;
        }
        if (
          msg.type === 'range_start' ||
          msg.type === 'range_end' ||
          msg.type === 'range_error'
        ) {
          // Viewers only accept range responses from the current source owner
          if (iOwnCurrentMovie() || !isSourceOwnerId(peerId)) return;
          streamBridgeRef.current.handleControlMessage(msg);
        }
      },
      onBinaryMessage: (peerId, buf) => {
        // Viewers only accept binary movie frames from the current source owner
        if (!iOwnCurrentMovie() && isSourceOwnerId(peerId)) {
          streamBridgeRef.current.handleBinaryFrame(buf);
        }
      },
      onRemoteAudioTrack: (peerId, stream) => {
        voice.attachRemoteStream(peerId, stream);
      },
      onRemoteScreenStream: (peerId, stream) => {
        if (iOwnCurrentMovie() || !isSourceOwnerId(peerId)) return;
        remoteScreenStreamRef.current = stream;
        if (snapshotRef.current.movie?.sourceType === 'screen' && videoRef.current) {
          if (videoRef.current.srcObject !== stream) {
            videoRef.current.srcObject = stream;
          }
          if (stream && videoRef.current.paused) {
            void videoRef.current.play().catch(() => {});
          }
        }
      },
      onRemoteCamStream: (peerId, stream) => {
        setRemoteCamStreams((prev) => (prev[peerId] === stream ? prev : { ...prev, [peerId]: stream }));
      },
      onPeerStateChange: (_peerId, state) => {
        if (state === 'connected') {
          socket.emit('participant:status', { connectionQuality: 'good' });
        } else if (state === 'failed' || state === 'disconnected') {
          socket.emit('participant:status', { connectionQuality: 'poor' });
        }
      },
    });

    peerManager.configure(selfId, initialSnapshot.iceServers);
    peerManagerRef.current = peerManager;
    peerManager.syncParticipants(initialSnapshot.participants);

    // Initialize Service Worker bridge for everyone so any member can watch a file shared by someone else
    void streamBridgeRef.current.init().then((ready) => {
      if (!ready && !isHost) {
        pushToast('warning', 'Open this in Chrome or Edge to play movies together.');
      }
    });

    // NTP-style clock sync loop
    const pingClock = () => {
      if (!socket.connected) return;
      const sentAt = Date.now();
      socket.emit('clock:ping', sentAt, (res?: { clientSentAt: number; serverTime: number }) => {
        if (res) clockRef.current.addSample(res.clientSentAt, res.serverTime, Date.now());
      });
    };
    pingClock();
    const burst1 = window.setTimeout(pingClock, 400);
    const burst2 = window.setTimeout(pingClock, 900);
    const clockInterval = window.setInterval(pingClock, 15_000);

    // Socket event handlers
    const onConnect = () => {
      setSocketConnected(true);
      pingClock();
    };
    const onDisconnect = () => {
      setSocketConnected(false);
      pendingReconnectSyncRef.current = true;
      pushToast('warning', 'Connection interrupted — reconnecting automatically…');
    };
    const onSnapshot = (next: RoomSnapshot) => {
      const prevMovieId = snapshotRef.current.movie?.fileId ?? null;
      const nextMovieId = next.movie?.fileId ?? null;
      const wasReconnecting = pendingReconnectSyncRef.current;
      snapshotRef.current = next;
      setSnapshot(next);
      if (next.chatMessages) {
        setChatMessages(next.chatMessages);
      }
      peerManager.configure(selfId, next.iceServers);

      // Clear subtitles, delay, adaptive fallback state, and stale local sources whenever the active movie changes
      if (prevMovieId !== nextMovieId) {
        const nextOwnerId = getSourceOwnerId(next);
        peerManager.clearAllAdaptiveStreams();
        movieCaptureStreamRef.current = null;
        viewerStallTimestampsRef.current.clear();
        adaptiveLiveModeRef.current = false;
        setAdaptiveLiveMode(false);
        setAdaptiveQuality('high');
        setSubtitleBinding(null);
        setSubtitleDelaySec(0);
        setMediaError(null);
        setMediaErrorKind(null);
        setIsPlayingLocal(false);
        if (nextOwnerId !== selfId) {
          fileSenderRef.current.setFile(null, null);
          stopLocalScreenTracks(true);
          if (hostObjectUrlRef.current) {
            URL.revokeObjectURL(hostObjectUrlRef.current);
            hostObjectUrlRef.current = null;
          }
          hostLocalFileRef.current = null;
          setHostHasLocalFile(false);
          if (nextOwnerId && next.movie && (!next.movie.sourceType || next.movie.sourceType === 'file')) {
            streamBridgeRef.current.setHostSender((msg) =>
              peerManager.sendControlMessage(nextOwnerId, msg),
            );
          } else {
            streamBridgeRef.current.setHostSender(null);
          }
        } else {
          streamBridgeRef.current.setHostSender(null);
        }
        if (next.movie?.sourceType !== 'screen') {
          remoteScreenStreamRef.current = null;
          if (videoRef.current && videoRef.current.srcObject) {
            videoRef.current.srcObject = null;
          }
        }
      }

      if (wasReconnecting) {
        peerManager.resetAllPeers(next.participants);
      } else {
        peerManager.syncParticipants(next.participants);
      }

      const shouldSync =
        wasReconnecting ||
        prevMovieId !== nextMovieId ||
        next.playback.revision !== lastAppliedRevisionRef.current;

      if (shouldSync && next.movie) {
        pendingReconnectSyncRef.current = false;
        needsPlaybackSyncRef.current = true;
        applyAuthoritativePlayback(next.playback, next.serverTime);
      } else if (wasReconnecting) {
        pendingReconnectSyncRef.current = false;
      }
    };
    const onPlayback = (payload: { playback: PlaybackState; serverTime: number }) => {
      snapshotRef.current = { ...snapshotRef.current, playback: payload.playback };
      setSnapshot((prev) => ({ ...prev, playback: payload.playback }));
      applyAuthoritativePlayback(payload.playback, payload.serverTime);
    };
    const onSignal = (payload: {
      fromId: string;
      kind: 'offer' | 'answer' | 'ice';
      sdp?: RTCSessionDescriptionInit;
      candidate?: RTCIceCandidateInit;
    }) => {
      const sender = snapshotRef.current.participants.find((p) => p.id === payload.fromId);
      void peerManager.handleSignal(
        payload.fromId,
        sender?.name || 'Viewer',
        payload.kind,
        payload.sdp,
        payload.candidate,
      );
    };
    const onJoined = (ev: { participantId: string; name: string; reconnected: boolean }) => {
      if (ev.reconnected && ev.participantId !== selfId) {
        peerManager.resetPeer(ev.participantId, ev.name);
      }
      pushToast('info', ev.reconnected ? `${ev.name} reconnected.` : `${ev.name} joined the room.`);
    };
    const onPeerReady = (ev: { participantId: string; name: string }) => {
      if (ev.participantId === selfId) return;
      // Ensure peer connection is freshly negotiated once the peer's WatchRoom signaling listener is mounted
      if (!peerManager.isDataChannelOpen(ev.participantId)) {
        peerManager.resetPeer(ev.participantId, ev.name);
      }
    };
    const onLeft = (ev: { participantId: string; name: string }) => {
      pushToast('info', `${ev.name} left the room.`);
      voice.detachRemoteStream(ev.participantId);
      setRemoteCamStreams((prev) => {
        if (!(ev.participantId in prev)) return prev;
        const next = { ...prev };
        delete next[ev.participantId];
        return next;
      });
    };
    const onClosed = (ev: { reason?: string }) => {
      onLeave(ev.reason || 'The watch party has ended.');
    };
    const onKicked = (ev: { reason?: string }) => {
      onLeave(ev.reason || 'You were removed from the room.');
    };
    const onReplaced = (ev: { reason?: string }) => {
      onLeave(ev.reason || 'Session opened in another tab.');
    };
    const onChatMessage = (msg: ChatMessage) => {
      setChatMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('room:snapshot', onSnapshot);
    socket.on('playback:state', onPlayback);
    socket.on('webrtc:signal', onSignal);
    socket.on('room:participant-joined', onJoined);
    socket.on('webrtc:peer-ready', onPeerReady);
    socket.on('room:participant-left', onLeft);
    socket.on('room:closed', onClosed);
    socket.on('room:kicked', onKicked);
    socket.on('room:replaced', onReplaced);
    socket.on('chat:message', onChatMessage);

    // Notify existing room peers that this tab's signaling listener is now mounted
    if (socket.connected) {
      socket.emit('webrtc:ready');
    }

    return () => {
      clearTimeout(burst1);
      clearTimeout(burst2);
      clearInterval(clockInterval);
      if (scheduledPlayTimerRef.current !== null) clearTimeout(scheduledPlayTimerRef.current);
      if (bufferingDebounceRef.current !== null) clearTimeout(bufferingDebounceRef.current);

      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('room:snapshot', onSnapshot);
      socket.off('playback:state', onPlayback);
      socket.off('webrtc:signal', onSignal);
      socket.off('room:participant-joined', onJoined);
      socket.off('webrtc:peer-ready', onPeerReady);
      socket.off('room:participant-left', onLeft);
      socket.off('room:closed', onClosed);
      socket.off('room:kicked', onKicked);
      socket.off('room:replaced', onReplaced);
      socket.off('chat:message', onChatMessage);

      peerManager.dispose();
      fileSenderRef.current.dispose();
      streamBridgeRef.current.dispose();
      streamBridgeRef.current.onTransportError = undefined;
      voice.dispose();
      stopLocalScreenTracks(false);
      if (localCamStreamRef.current) {
        for (const t of localCamStreamRef.current.getTracks()) t.stop();
        localCamStreamRef.current = null;
      }
      remoteScreenStreamRef.current = null;
      hostLocalFileRef.current = null;
      if (hostObjectUrlRef.current) {
        URL.revokeObjectURL(hostObjectUrlRef.current);
        hostObjectUrlRef.current = null;
      }
    };
  }, [socket, selfId, isHost, applyAuthoritativePlayback, pushToast, onLeave, stopLocalScreenTracks]);

  // Attach local or remote video source when movie, sourceType, or sourceOwnerId changes
  useEffect(() => {
    const movie = snapshot.movie;
    const video = videoRef.current;
    const iOwnMovie = Boolean(movie && getSourceOwnerId(snapshotRef.current) === selfId);

    if (!movie) {
      activeFileIdRef.current = null;
      streamBridgeRef.current.setMovie(null);
      setMediaError(null);
      setMediaErrorKind(null);
      setDuration(0);
      setCurrentTime(0);
      setBufferedEnd(0);
      if (video) {
        video.srcObject = null;
        video.removeAttribute('src');
        video.load();
      }
      return;
    }

    if (movie.sourceType === 'youtube') {
      activeFileIdRef.current = movie.fileId;
      streamBridgeRef.current.setMovie(null);
      setMediaError(null);
      setMediaErrorKind(null);
      setDuration(movie.duration || 0);
      setCurrentTime(0);
      setBufferedEnd(0);
      return;
    }

    if (movie.sourceType === 'screen') {
      activeFileIdRef.current = movie.fileId;
      streamBridgeRef.current.setMovie(null);
      setMediaError(null);
      setMediaErrorKind(null);
      setDuration(0);
      setCurrentTime(0);
      setBufferedEnd(0);
      if (video) {
        video.removeAttribute('src');
        const ownerId = getSourceOwnerId(snapshotRef.current);
        const stream = iOwnMovie
          ? screenStreamRef.current
          : (ownerId ? peerManagerRef.current?.getRemoteScreenStream(ownerId) : null) ??
            remoteScreenStreamRef.current;
        if (video.srcObject !== stream) {
          video.srcObject = stream;
        }
        if (iOwnMovie) video.muted = true;
        if (stream) {
          void video.play().catch(() => {});
        }
      }
      return;
    }

    // Standard local file / P2P movie mode
    if (iOwnMovie) {
      activeFileIdRef.current = movie.fileId;
      streamBridgeRef.current.setMovie(null);
      if (video && hostObjectUrlRef.current) {
        video.srcObject = null;
        if (video.getAttribute('src') !== hostObjectUrlRef.current) {
          video.src = hostObjectUrlRef.current;
          video.load();
        }
      }
      return;
    }

    if (activeFileIdRef.current === movie.fileId && video?.getAttribute('src')) return;
    activeFileIdRef.current = movie.fileId;
    setMediaError(null);
    setMediaErrorKind(null);
    setDuration(movie.duration || 0);
    setCurrentTime(0);
    setBufferedEnd(0);

    streamBridgeRef.current.setMovie(movie);

    const startStream = async () => {
      await streamBridgeRef.current.init();
      const ownerId = getSourceOwnerId(snapshotRef.current);
      if (ownerId && ownerId !== selfId && peerManagerRef.current) {
        streamBridgeRef.current.setHostSender((msg) =>
          peerManagerRef.current!.sendControlMessage(ownerId, msg),
        );
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
        videoRef.current.src = streamBridgeRef.current.buildStreamUrl(movie);
        videoRef.current.load();
      }
    };
    void startStream();
  }, [selfId, snapshot.movie?.fileId, snapshot.movie?.sourceType, snapshot.sourceOwnerId]);

  // Bind HTML5 <video> lifecycle events
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onTimeUpdate = () => {
      setCurrentTime(video.currentTime);
      const buf = getBufferAhead(video);
      setBufferedEnd(buf.end);
    };
    const onDurationChange = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        setDuration(video.duration);
      }
    };
    const onPlay = () => setIsPlayingLocal(true);
    const onPause = () => setIsPlayingLocal(false);
    const onLoadedMetadata = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        setDuration(video.duration);
      }
      if (needsPlaybackSyncRef.current && snapshotRef.current.movie) {
        applyAuthoritativePlayback(snapshotRef.current.playback);
      }
    };
    const onCanPlay = () => {
      setMediaError(null);
      setMediaErrorKind(null);
      const buf = getBufferAhead(video);
      socket.emit('participant:status', { ready: true, bufferSeconds: buf.ahead });
      if (localBufferingRef.current) {
        localBufferingRef.current = false;
        if (bufferingDebounceRef.current !== null) clearTimeout(bufferingDebounceRef.current);
        socket.emit('participant:status', { buffering: false, bufferSeconds: buf.ahead });
      }
      if (needsPlaybackSyncRef.current && snapshotRef.current.movie) {
        applyAuthoritativePlayback(snapshotRef.current.playback);
      }
    };
    const onWaiting = () => {
      if (!snapshotRef.current.movie) return;
      if (snapshotRef.current.playback.status !== 'playing') return;
      if (bufferingDebounceRef.current !== null) clearTimeout(bufferingDebounceRef.current);
      bufferingDebounceRef.current = window.setTimeout(() => {
        if (!videoRef.current) return;
        const buf = getBufferAhead(videoRef.current);
        if (buf.ahead < 1.5 && snapshotRef.current.playback.status === 'playing') {
          localBufferingRef.current = true;
          socket.emit('participant:status', { buffering: true, bufferSeconds: buf.ahead });
          const activeMovie = snapshotRef.current.movie;
          const ownerId = getSourceOwnerId(snapshotRef.current);
          if (
            activeMovie &&
            (!activeMovie.sourceType || activeMovie.sourceType === 'file') &&
            ownerId &&
            ownerId !== selfId &&
            !adaptiveLiveModeRef.current
          ) {
            peerManagerRef.current?.sendControlMessage(ownerId, {
              type: 'movie_stall_hint',
              fileId: activeMovie.fileId,
              buffering: true,
            });
          }
        }
      }, 900);
    };
    const onEnded = () => {
      const iOwn = getSourceOwnerId(snapshotRef.current) === selfId;
      if ((isHost || iOwn) && snapshotRef.current.playback.status === 'playing') {
        socket.emit('playback:command', { action: 'ended' });
      }
    };
    const onError = () => {
      const movie = snapshotRef.current.movie;
      if (!movie) return;
      const code = video.error?.code;
      const iOwn = getSourceOwnerId(snapshotRef.current) === selfId;
      const isTransportIssue =
        !iOwn &&
        (code === MediaError.MEDIA_ERR_NETWORK ||
          !streamBridgeRef.current.hasHostSender() ||
          streamBridgeRef.current.hasRecentTransportError(8_000));

      if (isTransportIssue) {
        setMediaErrorKind('transport');
        setMediaError('Lost connection to the video stream for a moment. Trying again…');
        return;
      }

      setMediaErrorKind('decode');
      setMediaError(
        movie.compatibilityNote && movie.compatibilityStatus !== 'compatible'
          ? movie.compatibilityNote
          : 'Your browser couldn’t play this video. MP4 or WebM files work best.',
      );
    };

    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('durationchange', onDurationChange);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);

    return () => {
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('durationchange', onDurationChange);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
    };
  }, [getBufferAhead, isHost, selfId, socket, snapshot.movie?.sourceType]);

  // Drift check & diagnostics collection loop (every 1.5s)
  useEffect(() => {
    const timer = window.setInterval(async () => {
      const video = videoRef.current;
      const pb = snapshotRef.current.playback;
      let driftMs = lastDriftMsRef.current;
      let bufferSeconds = 0;

      if (
        video &&
        snapshotRef.current.movie &&
        (!snapshotRef.current.movie.sourceType || snapshotRef.current.movie.sourceType === 'file') &&
        !adaptiveLiveModeRef.current
      ) {
        const buf = getBufferAhead(video);
        bufferSeconds = buf.ahead;
        setBufferedEnd(buf.end);

        if (pb.status === 'playing' && !video.paused && !video.seeking) {
          const target = getEffectivePosition(pb, clockRef.current.nowServerTime());
          const action = computeDriftCorrection(video.currentTime, target);
          driftMs = action.driftMs;
          lastDriftMsRef.current = driftMs;

          if (action.kind === 'none') {
            if (video.playbackRate !== 1) video.playbackRate = 1;
          } else if (action.kind === 'rate') {
            video.playbackRate = action.playbackRate;
          } else if (action.kind === 'seek') {
            video.playbackRate = 1;
            try {
              video.currentTime = action.targetSec;
            } catch {
              // ignore
            }
          }
        } else if (
          getSourceOwnerId(snapshotRef.current) !== selfId &&
          video.error &&
          streamBridgeRef.current.hasHostSender() &&
          snapshotRef.current.hostSourceAvailable &&
          Date.now() - lastResumeAttemptAtRef.current > 2500
        ) {
          // Recover a viewer whose <video> errored during a transient transport drop once the sender channel is back
          lastResumeAttemptAtRef.current = Date.now();
          setMediaError(null);
          setMediaErrorKind(null);
          needsPlaybackSyncRef.current = true;
          video.src = streamBridgeRef.current.buildStreamUrl(snapshotRef.current.movie);
          video.load();
        } else if (
          pb.status === 'playing' &&
          snapshotRef.current.hostSourceAvailable &&
          video.paused &&
          !video.seeking &&
          video.readyState >= 2 &&
          scheduledPlayTimerRef.current === null &&
          Date.now() - lastResumeAttemptAtRef.current > 2500
        ) {
          // Recover a guest or peer that ended up paused after a network interruption
          lastResumeAttemptAtRef.current = Date.now();
          applyAuthoritativePlayback(pb);
        } else if (video.playbackRate !== 1) {
          video.playbackRate = 1;
        }
      }

      const peers = peerManagerRef.current
        ? await peerManagerRef.current.collectDiagnostics()
        : [];
      const activeMovieNow = snapshotRef.current.movie;
      const iOwnNow = Boolean(activeMovieNow && getSourceOwnerId(snapshotRef.current) === selfId);

      // Automatic per-viewer adaptive quality for BOTH screen share and slow movie-file viewers
      if (iOwnNow && activeMovieNow && peerManagerRef.current) {
        const mode =
          activeMovieNow.sourceType === 'screen'
            ? 'screen'
            : !activeMovieNow.sourceType || activeMovieNow.sourceType === 'file'
              ? 'file'
              : null;
        if (mode) {
          const bufferingByPeer: Record<string, boolean> = {};
          for (const p of snapshotRef.current.participants) {
            if (p.buffering) bufferingByPeer[p.id] = true;
          }
          const changes = await peerManagerRef.current.evaluateAdaptiveQuality({
            mode,
            bufferingByPeer,
          });
          for (const ch of changes) {
            peerManagerRef.current.sendControlMessage(ch.peerId, {
              type: 'quality_state',
              tier: ch.tier,
              mode: mode === 'screen' ? 'screen' : ch.restoreToFile ? 'file' : 'adaptive_live',
              ...(mode === 'file' ? { fileId: activeMovieNow.fileId } : {}),
            });
          }
        }
      }

      setDiagnostics({
        clockOffsetMs: clockRef.current.offsetMs,
        clockRttMs: clockRef.current.rttMs,
        driftMs,
        playbackRate: video?.playbackRate ?? 1,
        bufferSeconds,
        cacheBytes: iOwnNow ? 0 : streamBridgeRef.current.getCacheBytes(),
        activeTransfers: iOwnNow
          ? fileSenderRef.current.getActiveTransferCount()
          : streamBridgeRef.current.getActiveTransferCount(),
        streamMode: !snapshotRef.current.movie ? 'idle' : iOwnNow ? 'host-local' : 'p2p-sw',
        peers,
      });
    }, 1500);

    return () => clearInterval(timer);
  }, [getBufferAhead, selfId]);

  // Actions
  const handlePlayPause = useCallback(
    (intent?: 'play' | 'pause') => {
      const movie = snapshotRef.current.movie;
      if (!movie || movie.sourceType === 'screen') return;
      voiceRef.current.resumePlayback();
      const pb = snapshotRef.current.playback;
      const pos =
        videoRef.current?.currentTime ??
        getEffectivePosition(pb, clockRef.current.nowServerTime());

      if (intent === 'pause') {
        if (pb.status === 'playing' || pb.status === 'buffering') {
          socket.emit('playback:command', {
            action: 'pause',
            position: pos,
            clientRevision: pb.revision,
          });
        }
        return;
      }

      if (intent === 'play') {
        if (pb.status !== 'playing') {
          socket.emit('playback:command', {
            action: 'play',
            position: pb.status === 'ended' ? 0 : pos,
            clientRevision: pb.revision,
          });
        }
        return;
      }

      if (pb.status === 'playing') {
        socket.emit('playback:command', {
          action: 'pause',
          position: pos,
          clientRevision: pb.revision,
        });
      } else {
        socket.emit('playback:command', {
          action: 'play',
          position: pb.status === 'ended' ? 0 : pos,
          clientRevision: pb.revision,
        });
      }
    },
    [socket],
  );

  const handleSeek = useCallback(
    (targetSec: number) => {
      const movie = snapshotRef.current.movie;
      if (!movie || movie.sourceType === 'screen') return;
      const iOwn = getSourceOwnerId(snapshotRef.current) === selfId;
      if (!iOwn && (!movie.sourceType || movie.sourceType === 'file')) {
        streamBridgeRef.current.cancelAll();
      }
      if (videoRef.current) {
        try {
          videoRef.current.currentTime = targetSec;
        } catch {
          // ignore
        }
      }
      setCurrentTime(targetSec);
      socket.emit('playback:command', {
        action: 'seek',
        position: targetSec,
        clientRevision: snapshotRef.current.playback.revision,
      });
    },
    [selfId, socket],
  );

  const handleForceResume = useCallback(() => {
    socket.emit('playback:command', {
      action: 'resume_force',
      position: videoRef.current?.currentTime ?? snapshotRef.current.playback.position,
    });
  }, [socket]);

  const handleSelectMovieFile = useCallback(
    async (file: File) => {
      setInspectingMovie(true);
      setMoviePickerError(null);
      let stagedUrl: string | null = null;
      try {
        // Stage and validate candidate BEFORE touching the active movie or broadcasting to guests
        const meta: MovieMetadata = await inspectMovieFile(file);
        stagedUrl = URL.createObjectURL(file);

        const currentMovie = snapshotRef.current.movie;
        const iOwnCurrent = Boolean(currentMovie && getSourceOwnerId(snapshotRef.current) === selfId);
        const isReselectFlow = Boolean(
          iOwnCurrent &&
            currentMovie &&
            (!currentMovie.sourceType || currentMovie.sourceType === 'file') &&
            !hostLocalFileRef.current,
        );

        // If host refreshed and reselected the SAME file, restore streaming without resetting playback position
        if (isReselectFlow && currentMovie) {
          const durationClose =
            currentMovie.duration === 0 ||
            meta.duration === 0 ||
            Math.abs(currentMovie.duration - meta.duration) <= 1.5;
          const matchesExisting =
            currentMovie.name === meta.name && currentMovie.size === meta.size && durationClose;

          if (matchesExisting) {
            const urlToCommit = stagedUrl;
            stagedUrl = null;
            if (hostObjectUrlRef.current) {
              URL.revokeObjectURL(hostObjectUrlRef.current);
            }
            hostObjectUrlRef.current = urlToCommit;
            hostLocalFileRef.current = file;
            setHostHasLocalFile(true);
            fileSenderRef.current.setFile(file, currentMovie.fileId, meta.mimeType);

            if (videoRef.current) {
              needsPlaybackSyncRef.current = true;
              videoRef.current.src = urlToCommit;
              videoRef.current.load();
            }
            setMediaError(null);
            setMediaErrorKind(null);

            socket.emit(
              'movie:source-available',
              { fileId: currentMovie.fileId, available: true },
              (res?: { ok: boolean; error?: string }) => {
                if (!res?.ok) {
                  pushToast('error', res?.error || 'Could not restore movie availability.');
                } else {
                  pushToast(
                    'success',
                    `Restored "${currentMovie.name}" at ${formatTime(snapshotRef.current.playback.position)}.`,
                  );
                }
              },
            );
            return;
          }
        }

        // Pre-stage on fileSender before emitting movie:set so viewers receiving room:snapshot
        // ahead of our ack don't hit a transient "movie no longer active" range_error.
        const prevLocalFile = hostLocalFileRef.current;
        const prevMovieMeta = currentMovie;
        fileSenderRef.current.setFile(file, meta.fileId, meta.mimeType);

        // Request server approval; restore previous movie sender if rejected
        const ack = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
          socket.emit('movie:set', meta, (res?: { ok: boolean; error?: string }) => {
            resolve(res ?? { ok: false, error: 'No response from server.' });
          });
        });

        if (!ack.ok) {
          fileSenderRef.current.setFile(
            prevLocalFile,
            prevMovieMeta?.fileId ?? null,
            prevMovieMeta?.mimeType ?? 'video/mp4',
          );
          if (stagedUrl) {
            URL.revokeObjectURL(stagedUrl);
            stagedUrl = null;
          }
          const msg = ack.error || 'Could not update room movie.';
          setMoviePickerError(msg);
          pushToast('error', msg);
          return;
        }

        // Commit only after validation AND server approval succeeded
        stopLocalScreenTracks(true);
        const prevFileId = currentMovie?.fileId;
        const urlToCommit = stagedUrl;
        stagedUrl = null;

        if (hostObjectUrlRef.current) {
          URL.revokeObjectURL(hostObjectUrlRef.current);
        }
        hostObjectUrlRef.current = urlToCommit;
        hostLocalFileRef.current = file;
        setHostHasLocalFile(true);

        // Clear previous movie subtitles & delay and notify guests
        setSubtitleBinding(null);
        setSubtitleDelaySec(0);
        if (prevFileId) {
          peerManagerRef.current?.broadcastControlMessage({
            type: 'subtitle_clear',
            fileId: prevFileId,
          });
        }

        if (videoRef.current) {
          videoRef.current.srcObject = null;
          videoRef.current.src = urlToCommit;
          videoRef.current.load();
        }
        setDuration(meta.duration || 0);
        setCurrentTime(0);
        setIsPlayingLocal(false);
        setMediaError(null);
        setMediaErrorKind(null);

        if (isReselectFlow && currentMovie) {
          pushToast('info', `Replaced "${currentMovie.name}" with "${meta.name}" starting at 0:00.`);
        } else {
          pushToast('success', `Ready to stream: ${meta.name}`);
        }
        if (meta.compatibilityStatus === 'warning' && meta.compatibilityNote) {
          pushToast('warning', meta.compatibilityNote);
        }
      } catch (err) {
        if (stagedUrl) {
          URL.revokeObjectURL(stagedUrl);
        }
        const message =
          err instanceof Error ? err.message : 'Failed to validate the selected movie file.';
        setMoviePickerError(message);
        pushToast('error', message);
      } finally {
        setInspectingMovie(false);
      }
    },
    [pushToast, selfId, socket, stopLocalScreenTracks],
  );

  const handleSelectYouTube = useCallback(
    async (videoId: string) => {
      const meta: MovieMetadata = {
        fileId: `yt-${videoId}-${Date.now().toString(36)}`,
        name: 'YouTube Video',
        size: 1,
        mimeType: 'video/youtube',
        duration: 0,
        sourceType: 'youtube',
        youtubeId: videoId,
        compatibilityStatus: 'compatible',
        estimatedBitrateBps: 0,
        selectedAt: Date.now(),
      };

      const prevFileId = snapshotRef.current.movie?.fileId;
      const ack = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        socket.emit('movie:set', meta, (res?: { ok: boolean; error?: string }) => {
          resolve(res ?? { ok: false, error: 'No response from server.' });
        });
      });
      if (!ack.ok) {
        pushToast('error', ack.error || 'Couldn’t load that YouTube video.');
        return;
      }

      stopLocalScreenTracks(true);
      if (hostObjectUrlRef.current) {
        URL.revokeObjectURL(hostObjectUrlRef.current);
        hostObjectUrlRef.current = null;
      }
      hostLocalFileRef.current = null;
      setHostHasLocalFile(false);
      setSubtitleBinding(null);
      setSubtitleDelaySec(0);
      if (prevFileId) {
        peerManagerRef.current?.broadcastControlMessage({
          type: 'subtitle_clear',
          fileId: prevFileId,
        });
      }
      setMediaError(null);
      setMediaErrorKind(null);
      setDuration(0);
      setCurrentTime(0);
      setIsPlayingLocal(false);
      pushToast('success', 'YouTube video ready for everyone.');
    },
    [pushToast, socket, stopLocalScreenTracks],
  );

  const handleStopScreenShare = useCallback(() => {
    const iOwn = getSourceOwnerId(snapshotRef.current) === selfId;
    stopLocalScreenTracks(true);
    if (videoRef.current && iOwn) {
      videoRef.current.srcObject = null;
    }
    if (iOwn && snapshotRef.current.movie?.sourceType === 'screen') {
      socket.emit('movie:set', null);
      pushToast('info', 'Stopped sharing your screen.');
    }
  }, [pushToast, selfId, socket, stopLocalScreenTracks]);

  const handleStartScreenShare = useCallback(async (includeAudio = true) => {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      pushToast('error', 'Screen sharing isn’t supported in this browser. Try Chrome or Edge.');
      return;
    }

    let stream: MediaStream;
    try {
      const displayOptions = includeAudio
        ? ({
            video: { frameRate: 30 },
            audio: {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
            systemAudio: 'include',
          } as DisplayMediaStreamOptions)
        : { video: { frameRate: 30 }, audio: false };
      stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
    } catch (err) {
      if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
        return;
      }
      pushToast('error', 'Couldn’t start screen sharing. Check your browser permissions.');
      return;
    }

    const meta: MovieMetadata = {
      fileId: `screen-${Date.now().toString(36)}`,
      name: 'Shared screen',
      size: 1,
      mimeType: 'video/screen',
      duration: 0,
      sourceType: 'screen',
      compatibilityStatus: 'compatible',
      estimatedBitrateBps: 0,
      selectedAt: Date.now(),
    };

    const prevFileId = snapshotRef.current.movie?.fileId;
    const ack = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      socket.emit('movie:set', meta, (res?: { ok: boolean; error?: string }) => {
        resolve(res ?? { ok: false, error: 'No response from server.' });
      });
    });

    if (!ack.ok) {
      for (const t of stream.getTracks()) t.stop();
      pushToast('error', ack.error || 'Couldn’t start sharing your screen.');
      return;
    }

    stopLocalScreenTracks(false);
    if (hostObjectUrlRef.current) {
      URL.revokeObjectURL(hostObjectUrlRef.current);
      hostObjectUrlRef.current = null;
    }
    hostLocalFileRef.current = null;
    setHostHasLocalFile(false);
    setSubtitleBinding(null);
    setSubtitleDelaySec(0);
    if (prevFileId) {
      peerManagerRef.current?.broadcastControlMessage({
        type: 'subtitle_clear',
        fileId: prevFileId,
      });
    }

    const hasAudioTrack = stream.getAudioTracks().length > 0;
    screenStreamRef.current = stream;
    setScreenSharingActive(true);
    setScreenShareHasAudio(hasAudioTrack);
    setMediaError(null);
    setMediaErrorKind(null);

    for (const track of stream.getVideoTracks()) {
      track.onended = () => {
        handleStopScreenShare();
      };
    }

    peerManagerRef.current?.setScreenStream(stream);
    if (videoRef.current) {
      videoRef.current.removeAttribute('src');
      videoRef.current.srcObject = stream;
      videoRef.current.muted = true;
      void videoRef.current.play().catch(() => {});
    }
    if (includeAudio && !hasAudioTrack) {
      pushToast(
        'warning',
        'Sharing video only. Next time, check “Also share system audio” or “Also share tab audio” in the picker.',
      );
    } else {
      pushToast('success', hasAudioTrack ? 'Sharing your screen with sound.' : 'Sharing your screen.');
    }
  }, [handleStopScreenShare, pushToast, socket, stopLocalScreenTracks]);

  const handleCast = useCallback(async () => {
    const movie = snapshotRef.current.movie;
    if (movie?.sourceType === 'youtube') {
      pushToast(
        'info',
        'To cast YouTube to your TV, open Chrome’s menu (⋮) → Cast, or use YouTube’s Cast button.',
      );
      return;
    }
    const video = videoRef.current as
      | (HTMLVideoElement & {
          remote?: { prompt?: () => Promise<void> };
          webkitShowPlaybackTargetPicker?: () => void;
        })
      | null;
    if (!video) {
      pushToast('info', 'Play a video first, then click Cast.');
      return;
    }
    if (video.remote?.prompt) {
      try {
        await video.remote.prompt();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        pushToast(
          'info',
          'No TV found right now. You can also cast this tab from Chrome’s menu (⋮) → Cast.',
        );
      }
      return;
    }
    if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
      try {
        video.webkitShowPlaybackTargetPicker();
      } catch {
        pushToast('info', 'Couldn’t open AirPlay right now.');
      }
      return;
    }
    pushToast(
      'info',
      'Your browser doesn’t show a direct cast button here. Try Chrome’s menu (⋮) → Cast to send this tab to your TV.',
    );
  }, [pushToast]);

  const handleSelectSubtitle = useCallback(
    async (file: File) => {
      const activeMovie = snapshotRef.current.movie;
      if (!activeMovie) {
        pushToast('warning', 'Select a movie before loading subtitles.');
        return;
      }
      try {
        const text = await file.text();
        const cues = parseSubtitles(text);
        if (cues.length === 0) {
          pushToast('warning', 'No valid subtitle cues found in that file.');
          return;
        }
        const track: SubtitleTrackMeta = {
          id: `${Date.now()}`,
          label: file.name.replace(/\.(srt|vtt)$/i, ''),
          language: 'und',
          cues,
        };
        setSubtitleBinding({ fileId: activeMovie.fileId, track });
        setSubtitlesEnabled(true);
        setSubtitleDelaySec(0);
        if (getSourceOwnerId(snapshotRef.current) === selfId) {
          peerManagerRef.current?.broadcastControlMessage({
            type: 'subtitle_share',
            fileId: activeMovie.fileId,
            track,
          });
        }
        pushToast('success', `Loaded ${cues.length} subtitle lines from ${file.name}`);
      } catch {
        pushToast('error', 'Could not read subtitle file.');
      }
    },
    [pushToast, selfId],
  );

  const handleToggleMic = useCallback(async () => {
    voiceRef.current.resumePlayback();
    const next = !micEnabled;
    const res = await voiceRef.current.enableMicrophone(next);
    if (!res.ok) {
      pushToast('error', res.error || 'Could not access microphone.');
      setMicEnabled(false);
      socket.emit('participant:status', { micEnabled: false, speaking: false });
      return;
    }
    peerManagerRef.current?.setLocalAudioTrack(res.track);
    setMicEnabled(next);
    socket.emit('participant:status', { micEnabled: next });
    if (next) {
      const devs = await voiceRef.current.listMicrophones();
      setMicrophones(devs);
    }
  }, [micEnabled, pushToast, socket]);

  const handleToggleCam = useCallback(async () => {
    if (camEnabled) {
      if (localCamStreamRef.current) {
        for (const t of localCamStreamRef.current.getTracks()) t.stop();
        localCamStreamRef.current = null;
      }
      setLocalCamStream(null);
      setCamEnabled(false);
      peerManagerRef.current?.setLocalCamTrack(null);
      socket.emit('participant:status', { camEnabled: false });
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      pushToast('error', 'Camera isn’t available in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 426, max: 480 },
          height: { ideal: 240, max: 270 },
          frameRate: { ideal: 15, max: 15 },
        },
        audio: false,
      });
      const track = stream.getVideoTracks()[0];
      if (!track) {
        for (const t of stream.getTracks()) t.stop();
        pushToast('error', 'No camera found.');
        return;
      }
      track.onended = () => {
        if (localCamStreamRef.current === stream) {
          localCamStreamRef.current = null;
          setLocalCamStream(null);
          setCamEnabled(false);
          peerManagerRef.current?.setLocalCamTrack(null);
          socket.emit('participant:status', { camEnabled: false });
        }
      };
      localCamStreamRef.current = stream;
      setLocalCamStream(stream);
      setCamEnabled(true);
      peerManagerRef.current?.setLocalCamTrack(track);
      socket.emit('participant:status', { camEnabled: true });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        pushToast('error', 'Camera permission denied. Allow camera access to turn it on.');
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        pushToast('error', 'No camera found on this device.');
      } else {
        pushToast('error', 'Couldn’t turn on camera.');
      }
    }
  }, [camEnabled, pushToast, socket]);

  const handleVoiceSettingsChange = useCallback(
    async (patch: Partial<VoiceSettings>) => {
      setVoiceSettings((prev) => ({ ...prev, ...patch }));
      await voiceRef.current.updateSettings(patch);
      const track = voiceRef.current.getLocalTrack();
      if (track) peerManagerRef.current?.setLocalAudioTrack(track);
    },
    [],
  );

  const handleRefreshMicrophones = useCallback(async () => {
    const devs = await voiceRef.current.listMicrophones();
    setMicrophones(devs);
  }, []);

  const handleCopyInvite = useCallback(async () => {
    if (!isHost || !snapshot.inviteToken) return;
    const url = buildInviteUrl({
      roomId: snapshot.roomId,
      inviteToken: snapshot.inviteToken,
      publicUrl: snapshot.publicUrl,
    });
    try {
      await navigator.clipboard.writeText(url);
      setInviteCopied(true);
      pushToast('success', 'Invite link copied.');
      window.setTimeout(() => setInviteCopied(false), 2500);
    } catch {
      pushToast('info', url);
    }
  }, [isHost, snapshot.roomId, snapshot.inviteToken, snapshot.publicUrl, pushToast]);

  const handleRegenerateInvite = useCallback(() => {
    socket.emit('room:regenerate-invite', (res?: { ok: boolean; error?: string }) => {
      if (res?.ok) {
        pushToast('success', 'Made a new invite link. The old one won’t work anymore.');
      } else {
        pushToast('error', res?.error || 'Could not regenerate invite.');
      }
    });
  }, [pushToast, socket]);

  const handleKick = useCallback(
    (id: string) => {
      socket.emit('room:kick', id, (res?: { ok: boolean; error?: string }) => {
        if (!res?.ok) pushToast('error', res?.error || 'Could not remove participant.');
      });
    },
    [pushToast, socket],
  );

  const handleSendChat = useCallback(
    async (text: string): Promise<{ ok: boolean; error?: string }> => {
      if (!socket.connected) {
        pushToast('warning', 'Wait until you’re reconnected to send a message.');
        return { ok: false, error: 'Disconnected' };
      }
      const res = await new Promise<{ ok: boolean; message?: ChatMessage; error?: string }>(
        (resolve) => {
          socket.emit(
            'chat:send',
            { text },
            (ack?: { ok: boolean; message?: ChatMessage; error?: string }) => {
              resolve(ack ?? { ok: false, error: 'Message didn’t send. Try again.' });
            },
          );
        },
      );
      if (!res.ok) {
        pushToast('error', res.error || 'Couldn’t send message.');
        return { ok: false, error: res.error };
      }
      if (res.message) {
        const sentMsg = res.message;
        setChatMessages((prev) => (prev.some((m) => m.id === sentMsg.id) ? prev : [...prev, sentMsg]));
      }
      return { ok: true };
    },
    [pushToast, socket],
  );

  const handleLeave = useCallback(() => {
    socket.emit('room:leave');
    onLeave();
  }, [onLeave, socket]);

  // Keyboard shortcuts & Push-to-Talk
  useEffect(() => {
    const isTyping = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isTyping(e.target)) return;

      if (voiceSettings.pushToTalk && e.code === voiceSettings.pushToTalkKey && micEnabled) {
        voiceRef.current.setPushToTalkPressed(true);
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        handlePlayPause();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        handleSeek(Math.max(0, (videoRef.current?.currentTime ?? 0) - 10));
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        const max = duration || snapshotRef.current.movie?.duration || Infinity;
        handleSeek(Math.min(max, (videoRef.current?.currentTime ?? 0) + 10));
      } else if (e.code === 'KeyF') {
        e.preventDefault();
        const el = document.fullscreenElement;
        if (el) {
          void document.exitFullscreen().catch(() => {});
        } else {
          void videoRef.current?.parentElement?.requestFullscreen().catch(() => {});
        }
      } else if (e.code === 'KeyM') {
        e.preventDefault();
        setMovieMuted((m) => !m);
      } else if (e.code === 'KeyV') {
        e.preventDefault();
        void handleToggleMic();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (voiceSettings.pushToTalk && e.code === voiceSettings.pushToTalkKey) {
        voiceRef.current.setPushToTalkPressed(false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [duration, handlePlayPause, handleSeek, handleToggleMic, micEnabled, voiceSettings.pushToTalk, voiceSettings.pushToTalkKey]);

  const bufferingNames = useMemo(() => {
    const ids = new Set(snapshot.playback.bufferingParticipants);
    return snapshot.participants.filter((p) => ids.has(p.id)).map((p) => p.name);
  }, [snapshot.playback.bufferingParticipants, snapshot.participants]);

  const guestCount = useMemo(
    () => snapshot.participants.filter((p) => p.role === 'guest' && p.connected).length,
    [snapshot.participants],
  );

  const sourceOwnerId = getSourceOwnerId(snapshot);
  const isSourceOwner = Boolean(snapshot.movie && sourceOwnerId === selfId);
  const sourceOwnerName = snapshot.participants.find((p) => p.id === sourceOwnerId)?.name;

  return (
    <div className="min-h-dvh h-dvh bg-[#08080b] text-zinc-100 flex flex-col overflow-hidden">
      {/* Top Bar */}
      <header className="h-14 shrink-0 px-3 sm:px-5 border-b border-white/8 bg-[#0b0b10]/90 backdrop-blur-md flex items-center justify-between gap-2 z-20">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-orange-500 to-purple-600 flex items-center justify-center shrink-0">
            <Play className="w-3.5 h-3.5 text-white fill-white ml-0.5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-sm text-white">Afterhours</span>
              {!socketConnected && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-medium">
                  <WifiOff className="w-2.5 h-2.5" /> Reconnecting
                </span>
              )}
              {!snapshot.hostConnected && !isHost && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 text-[10px] font-medium">
                  <AlertTriangle className="w-2.5 h-2.5" /> Host Disconnected
                </span>
              )}
            </div>
            <div className="text-[11px] text-zinc-400 truncate max-w-[36vw] sm:max-w-[280px]">
              {snapshot.movie ? snapshot.movie.name : 'No movie picked'}
            </div>
          </div>
        </div>

        {/* Right actions */}
        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => openMoviePicker('file')}
            className="inline-flex items-center gap-1.5 rounded-xl bg-white/8 hover:bg-white/14 border border-white/10 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-white transition"
          >
            <Film className="w-3.5 h-3.5 text-orange-400" />
            <span className="hidden sm:inline">{snapshot.movie ? 'Change movie' : 'Pick a movie'}</span>
          </button>

          {isHost && snapshot.inviteToken && (
            <button
              type="button"
              onClick={() => void handleCopyInvite()}
              className="hidden md:inline-flex items-center gap-1.5 rounded-xl bg-orange-500/15 hover:bg-orange-500/25 border border-orange-500/30 px-3 py-1.5 text-xs font-medium text-orange-200 transition"
            >
              {inviteCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{inviteCopied ? 'Copied' : 'Invite'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setDiagnosticsOpen(true)}
            className="p-2 rounded-xl text-zinc-400 hover:text-white hover:bg-white/10 transition"
            title="Diagnostics"
            aria-label="Open diagnostics"
          >
            <Activity className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              if (window.innerWidth < 1024) {
                setMobileDrawerOpen((v) => !v);
              } else {
                setSidebarOpen((v) => !v);
              }
            }}
            className="inline-flex items-center gap-1.5 p-2 sm:px-2.5 sm:py-1.5 rounded-xl text-zinc-300 hover:text-white hover:bg-white/10 transition text-xs"
            aria-label="Toggle participants sidebar"
          >
            <Users className="w-4 h-4" />
            <span className="font-mono-num text-[11px] sm:text-xs">
              {snapshot.maxParticipants > 0
                ? `${snapshot.participants.filter((p) => p.connected).length}/${snapshot.maxParticipants}`
                : snapshot.participants.filter((p) => p.connected).length}
            </span>
          </button>

          <button
            type="button"
            onClick={handleLeave}
            className="p-2 rounded-xl text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10 transition"
            title="Leave room"
            aria-label="Leave room"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Content Area */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Stage column */}
        <main
          className={`flex-1 flex flex-col min-w-0 overflow-y-auto cinema-backdrop ${
            theatreMode ? 'p-0' : 'p-2.5 sm:p-5 lg:p-6'
          }`}
        >
          <div
            className={`w-full mx-auto flex-1 flex flex-col ${
              theatreMode
                ? 'max-w-none justify-between gap-0'
                : isDesktop
                  ? 'max-w-6xl justify-center gap-4'
                  : 'max-w-6xl justify-start gap-3 pb-2'
            }`}
          >
            {snapshot.movie?.sourceType === 'youtube' && snapshot.movie.youtubeId ? (
              <YouTubeStage
                videoId={snapshot.movie.youtubeId}
                playback={snapshot.playback}
                getServerNow={() => clockRef.current.nowServerTime()}
                volume={movieVolume}
                muted={movieMuted}
                ducked={voiceSettings.duckingEnabled && someoneSpeaking}
                isHost={isHost}
                onUserPlay={(pos) => {
                  voiceRef.current.resumePlayback();
                  socket.emit('playback:command', {
                    action: 'play',
                    position: pos,
                    clientRevision: snapshotRef.current.playback.revision,
                  });
                }}
                onUserPause={(pos) => {
                  socket.emit('playback:command', {
                    action: 'pause',
                    position: pos,
                    clientRevision: snapshotRef.current.playback.revision,
                  });
                }}
                onUserSeek={(pos) => {
                  socket.emit('playback:command', {
                    action: 'seek',
                    position: pos,
                    clientRevision: snapshotRef.current.playback.revision,
                  });
                }}
                onVolumeChange={(v) => {
                  setMovieVolume(v);
                  if (v > 0 && movieMuted) setMovieMuted(false);
                }}
                onToggleMute={() => setMovieMuted((m) => !m)}
                onEnded={() => {
                  if ((isHost || isSourceOwner) && snapshotRef.current.playback.status === 'playing') {
                    socket.emit('playback:command', { action: 'ended' });
                  }
                }}
                onDurationChange={(dur) => {
                  if (dur > 0) setDuration(dur);
                }}
                onCastHint={() => void handleCast()}
              />
            ) : (
              <VideoStage
                videoRef={videoRef}
                isHost={isHost}
                isSourceOwner={isSourceOwner}
                sourceOwnerName={sourceOwnerName}
                movie={snapshot.movie}
                playback={snapshot.playback}
                bufferingNames={bufferingNames}
                currentTime={currentTime}
                duration={duration}
                bufferedEnd={bufferedEnd}
                isPlayingLocal={isPlayingLocal}
                movieVolume={movieVolume}
                movieMuted={movieMuted}
                ducked={voiceSettings.duckingEnabled && someoneSpeaking}
                subtitleTrack={subtitleTrack}
                subtitlesEnabled={subtitlesEnabled}
                subtitleDelaySec={subtitleDelaySec}
                mediaError={mediaError}
                mediaErrorKind={mediaErrorKind}
                hostSourceAvailable={
                  isSourceOwner
                    ? !snapshot.movie ||
                      snapshot.movie.sourceType === 'youtube' ||
                      (snapshot.hostSourceAvailable && hostHasLocalFile)
                    : snapshot.hostSourceAvailable
                }
                onPlayPause={handlePlayPause}
                onSeek={handleSeek}
                onVolumeChange={(v) => {
                  setMovieVolume(v);
                  if (v > 0 && movieMuted) setMovieMuted(false);
                }}
                onToggleMute={() => setMovieMuted((m) => !m)}
                onOpenMoviePicker={() => openMoviePicker('file')}
                onOpenYouTubePicker={() => openMoviePicker('youtube')}
                onStartScreenShare={() => openMoviePicker('screen')}
                onStopScreenShare={isSourceOwner ? handleStopScreenShare : undefined}
                screenShareHasAudio={screenShareHasAudio}
                adaptiveQuality={adaptiveQuality}
                adaptiveLiveMode={adaptiveLiveMode}
                onCast={() => void handleCast()}
                onToggleSubtitles={() => setSubtitlesEnabled((s) => !s)}
                onSubtitleDelayChange={(d) => setSubtitleDelaySec((cur) => Number((cur + d).toFixed(1)))}
                onLoadSubtitleFile={(f) => void handleSelectSubtitle(f)}
                onForceResume={handleForceResume}
                theatreMode={theatreMode}
                onToggleTheatre={() => {
                  const next = !theatreMode;
                  setTheatreMode(next);
                  if (next) {
                    sidebarBeforeTheatreRef.current = sidebarOpen;
                    setSidebarOpen(false);
                  } else {
                    setSidebarOpen(sidebarBeforeTheatreRef.current);
                  }
                }}
                onUserInteraction={() => {
                  voiceRef.current.resumePlayback();
                  if (
                    snapshotRef.current.movie?.sourceType === 'screen' &&
                    videoRef.current?.paused &&
                    videoRef.current.srcObject
                  ) {
                    void videoRef.current.play().catch(() => {});
                  }
                }}
              />
            )}

            {/* Bottom Voice & Room Dock */}
            <div
              className={`glass-panel px-3.5 sm:px-5 py-3 flex flex-wrap items-center justify-between gap-3 ${
                theatreMode ? 'rounded-none border-x-0 border-b-0' : 'rounded-2xl'
              }`}
            >
              {/* Voice controls */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleToggleMic()}
                  className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-xs font-medium transition ${
                    micEnabled
                      ? localSpeaking
                        ? 'bg-orange-500 text-zinc-950 shadow-lg shadow-orange-500/30'
                        : 'bg-emerald-500/20 border border-emerald-500/35 text-emerald-200 hover:bg-emerald-500/30'
                      : 'bg-white/8 hover:bg-white/14 border border-white/10 text-zinc-200'
                  }`}
                >
                  {micEnabled ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4 text-zinc-400" />}
                  <span>
                    {micEnabled
                      ? voiceSettings.pushToTalk
                        ? `PTT (${voiceSettings.pushToTalkKey})`
                        : 'Mic On'
                      : 'Mic Off'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleToggleCam()}
                  className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-xs font-medium transition ${
                    camEnabled
                      ? 'bg-emerald-500/20 border border-emerald-500/35 text-emerald-200 hover:bg-emerald-500/30'
                      : 'bg-white/8 hover:bg-white/14 border border-white/10 text-zinc-200'
                  }`}
                >
                  {camEnabled ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4 text-zinc-400" />}
                  <span>{camEnabled ? 'Cam On' : 'Cam Off'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setVoiceSettingsOpen(true)}
                  className="p-2 rounded-xl bg-white/5 hover:bg-white/12 border border-white/8 text-zinc-300 hover:text-white transition"
                  title="Voice & Audio Ducking Settings"
                  aria-label="Open voice settings"
                >
                  <Sliders className="w-4 h-4" />
                </button>
              </div>

              {/* Movie meta / shortcut hint */}
              <div className="flex items-center gap-3 text-xs text-zinc-400">
                {snapshot.movie ? (
                  <span className="font-mono-num hidden sm:inline">
                    {snapshot.movie.sourceType === 'youtube'
                      ? `YouTube${duration > 0 ? ` · ${formatTime(duration)}` : ''}`
                      : snapshot.movie.sourceType === 'screen'
                        ? 'Live screen'
                        : `${formatBytes(snapshot.movie.size)}${
                            snapshot.movie.duration > 0 ? ` · ${formatTime(snapshot.movie.duration)}` : ''
                          }`}
                  </span>
                ) : (
                  <span className="hidden sm:inline">Space pause · M mute · V mic · F fullscreen</span>
                )}
                {snapshot.movie?.sourceType !== 'screen' && (
                  <span className="px-2 py-0.5 rounded-full bg-white/5 text-[11px] font-mono-num text-zinc-300">
                    {Math.abs(diagnostics.driftMs) < 100
                      ? 'In sync'
                      : `Sync ${diagnostics.driftMs >= 0 ? '+' : ''}${Math.round(diagnostics.driftMs)}ms`}
                  </span>
                )}
              </div>
            </div>

            {/* Inline Chat | Cams panel below the movie on mobile/tablet (< lg) */}
            {!isDesktop && (
              <div className="glass-panel rounded-2xl overflow-hidden flex flex-col shrink-0">
                <div className="flex p-1.5 gap-1 border-b border-white/8 bg-[#0b0b10]/80" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mobilePanelTab === 'chat'}
                    onClick={() => setMobilePanelTab('chat')}
                    className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition ${
                      mobilePanelTab === 'chat'
                        ? 'bg-white/12 text-white'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <MessageSquare className="w-3.5 h-3.5 text-orange-400" />
                    <span>Chat</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mobilePanelTab === 'cams'}
                    onClick={() => setMobilePanelTab('cams')}
                    className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition ${
                      mobilePanelTab === 'cams'
                        ? 'bg-white/12 text-white'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <Video className="w-3.5 h-3.5 text-purple-400" />
                    <span>Cams</span>
                  </button>
                </div>

                {mobilePanelTab === 'chat' ? (
                  <RoomChat
                    messages={chatMessages}
                    selfId={selfId}
                    disabled={!socketConnected}
                    variant="below"
                    hideHeader
                    onSend={handleSendChat}
                  />
                ) : (
                  <div className="h-64 flex flex-col">
                    <MemberCams
                      participants={snapshot.participants}
                      selfId={selfId}
                      localCamStream={localCamStream}
                      remoteCamStreams={remoteCamStreams}
                      localSpeaking={localSpeaking}
                      localCamEnabled={camEnabled}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        </main>

        {/* Desktop collapsible sidebar (people + live Chat | Cams beside the movie) */}
        <ParticipantSidebar
          open={sidebarOpen}
          selfId={selfId}
          isHost={isHost}
          participants={snapshot.participants}
          maxParticipants={snapshot.maxParticipants}
          hasInviteToken={Boolean(snapshot.inviteToken)}
          inviteCopied={inviteCopied}
          peerVolumes={peerVolumes}
          localSpeaking={localSpeaking}
          chatMessages={chatMessages}
          chatDisabled={!socketConnected}
          showChat={isDesktop}
          localCamStream={localCamStream}
          remoteCamStreams={remoteCamStreams}
          localCamEnabled={camEnabled}
          onSendChat={handleSendChat}
          onCopyInvite={() => void handleCopyInvite()}
          onRegenerateInvite={handleRegenerateInvite}
          onKickParticipant={handleKick}
          onPeerVolumeChange={(id, vol) => {
            voiceRef.current.setPeerVolume(id, vol);
            setPeerVolumes((prev) => ({ ...prev, [id]: vol }));
          }}
          onClose={() => setSidebarOpen(false)}
        />
      </div>

      {/* Mobile slide-over participant drawer (Chat | Cams sits inline below the movie) */}
      <ParticipantSidebar
        open={mobileDrawerOpen}
        isMobileDrawer
        selfId={selfId}
        isHost={isHost}
        participants={snapshot.participants}
        maxParticipants={snapshot.maxParticipants}
        hasInviteToken={Boolean(snapshot.inviteToken)}
        inviteCopied={inviteCopied}
        peerVolumes={peerVolumes}
        localSpeaking={localSpeaking}
        chatMessages={chatMessages}
        chatDisabled={!socketConnected}
        showChat={false}
        localCamStream={localCamStream}
        remoteCamStreams={remoteCamStreams}
        localCamEnabled={camEnabled}
        onSendChat={handleSendChat}
        onCopyInvite={() => void handleCopyInvite()}
        onRegenerateInvite={handleRegenerateInvite}
        onKickParticipant={handleKick}
        onPeerVolumeChange={(id, vol) => {
          voiceRef.current.setPeerVolume(id, vol);
          setPeerVolumes((prev) => ({ ...prev, [id]: vol }));
        }}
        onClose={() => setMobileDrawerOpen(false)}
      />

      {/* Modals */}
      <MoviePickerModal
        open={moviePickerOpen}
        inspecting={inspectingMovie}
        selectedMovie={snapshot.movie}
        initialTab={pickerInitialTab}
        needsReselect={
          isSourceOwner &&
          Boolean(snapshot.movie) &&
          (!snapshot.movie?.sourceType || snapshot.movie.sourceType === 'file') &&
          !hostHasLocalFile
        }
        selectionError={moviePickerError}
        guestCount={guestCount}
        screenSharingActive={screenSharingActive}
        onSelectFile={(f) => void handleSelectMovieFile(f)}
        onSelectYouTube={(id) => void handleSelectYouTube(id)}
        onStartScreenShare={(includeAudio) => void handleStartScreenShare(includeAudio)}
        onStopScreenShare={handleStopScreenShare}
        onSelectSubtitle={(f) => void handleSelectSubtitle(f)}
        onClose={() => {
          setMoviePickerError(null);
          setMoviePickerOpen(false);
        }}
      />

      <VoiceSettingsModal
        open={voiceSettingsOpen}
        settings={voiceSettings}
        microphones={microphones}
        onChange={(p) => void handleVoiceSettingsChange(p)}
        onRefreshDevices={() => void handleRefreshMicrophones()}
        onClose={() => setVoiceSettingsOpen(false)}
      />

      <DiagnosticsModal
        open={diagnosticsOpen}
        diagnostics={diagnostics}
        movie={snapshot.movie}
        guestCount={guestCount}
        onClose={() => setDiagnosticsOpen(false)}
      />

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
