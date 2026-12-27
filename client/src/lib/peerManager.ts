import {
  AdaptiveQualityController,
  QUALITY_PROFILES,
  computeDeltaLossPct,
} from './adaptiveQuality';
import { parseAndValidateControlMessage } from './peerValidation';
import type {
  AdaptiveQualityTier,
  IceServerConfig,
  MediaControlMessage,
  ParticipantPublic,
  PeerDiagnostics,
  WebRTCSignalPayload,
} from '../types';

interface PeerEntry {
  peerId: string;
  peerName: string;
  pc: RTCPeerConnection;
  dataChannel: RTCDataChannel | null;
  audioTransceiver: RTCRtpTransceiver | null;
  screenVideoTransceiver: RTCRtpTransceiver | null;
  screenAudioTransceiver: RTCRtpTransceiver | null;
  camVideoTransceiver: RTCRtpTransceiver | null;
  remoteVoiceStream: MediaStream | null;
  remoteScreenStream: MediaStream | null;
  remoteCamStream: MediaStream | null;
  remoteScreenStreamId: string | null;
  pendingCandidates: RTCIceCandidateInit[];
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  polite: boolean;
  lastBytesSent: number;
  lastBytesReceived: number;
  lastStatsAt: number;
  lastPacketsReceived: number;
  lastPacketsLost: number;
  adaptiveCtrl: AdaptiveQualityController;
  adaptiveLiveActive: boolean;
  adaptiveHighStableTicks: number;
  iceRestartTimer: number | null;
}

export interface PeerManagerCallbacks {
  sendSignal: (payload: WebRTCSignalPayload) => void;
  onDataChannelOpen?: (peerId: string, channel: RTCDataChannel) => void;
  onDataChannelClose?: (peerId: string) => void;
  onControlMessage?: (peerId: string, msg: MediaControlMessage) => void;
  onBinaryMessage?: (peerId: string, buf: ArrayBuffer) => void;
  onRemoteAudioTrack?: (peerId: string, stream: MediaStream) => void;
  onRemoteScreenStream?: (peerId: string, stream: MediaStream | null) => void;
  onRemoteCamStream?: (peerId: string, stream: MediaStream | null) => void;
  onPeerStateChange?: (peerId: string, state: RTCPeerConnectionState) => void;
}

/**
 * Manages the WebRTC mesh (max 2 remote peers in a 3-person room).
 * Uses polite/impolite glare handling, reliable ordered DataChannel for original file streaming,
 * and a dedicated audio transceiver for live voice chat.
 */
export class PeerManager {
  private peers = new Map<string, PeerEntry>();
  private selfId = '';
  private iceServers: IceServerConfig[] = [];
  private localAudioTrack: MediaStreamTrack | null = null;
  private localScreenStream: MediaStream | null = null;
  private localCamTrack: MediaStreamTrack | null = null;

  constructor(private readonly callbacks: PeerManagerCallbacks) {}

  configure(selfId: string, iceServers: IceServerConfig[]): void {
    this.selfId = selfId;
    this.iceServers = iceServers.length
      ? iceServers
      : [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  }

  setLocalAudioTrack(track: MediaStreamTrack | null): void {
    this.localAudioTrack = track;
    for (const entry of this.peers.values()) {
      const sender = entry.audioTransceiver?.sender;
      if (sender) {
        void sender.replaceTrack(track).catch(() => {});
      } else if (track && !entry.polite) {
        try {
          entry.audioTransceiver = entry.pc.addTransceiver(track, { direction: 'sendrecv' });
        } catch {
          // ignore
        }
      }
    }
  }

  setLocalCamTrack(track: MediaStreamTrack | null): void {
    this.localCamTrack = track;
    for (const entry of this.peers.values()) {
      const sender = entry.camVideoTransceiver?.sender;
      if (sender) {
        void sender.replaceTrack(track).catch(() => {});
        if (track) {
          this.capCamSenderBitrate(sender);
        }
      }
    }
  }

  private capCamSenderBitrate(sender: RTCRtpSender): void {
    if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
      return;
    }
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0] = {
        ...params.encodings[0],
        maxBitrate: 220_000,
        maxFramerate: 15,
      };
      void sender.setParameters(params).catch(() => {});
    } catch {
      // ignore unsupported constraint
    }
  }

  setScreenStream(stream: MediaStream | null): void {
    this.localScreenStream = stream;
    for (const entry of this.peers.values()) {
      this.syncScreenSenders(entry, stream);
      this.sendControlMessage(entry.peerId, {
        type: 'screen_meta',
        streamId: stream?.id ?? null,
      });
    }
  }

  getRemoteScreenStream(peerId: string): MediaStream | null {
    const entry = this.peers.get(peerId);
    if (!entry) return null;
    this.bindTransceiverRoles(entry);
    return this.ensureRemoteScreenStream(entry);
  }

  setRemoteScreenStreamId(peerId: string, streamId: string | null): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    entry.remoteScreenStreamId = streamId;
    if (!streamId) {
      this.callbacks.onRemoteScreenStream?.(peerId, null);
    } else {
      this.bindTransceiverRoles(entry);
      const stream = this.ensureRemoteScreenStream(entry);
      if (stream) {
        this.callbacks.onRemoteScreenStream?.(peerId, stream);
      }
    }
  }

  private bindTransceiverRoles(entry: PeerEntry): void {
    const txs = entry.pc.getTransceivers();
    const audioTxs = txs.filter((t) => t.receiver.track.kind === 'audio');
    const videoTxs = txs.filter((t) => t.receiver.track.kind === 'video');
    // Fixed SDP order:
    //   audio[0] = voice chat, video[0] = screen share video,
    //   audio[1] = screen share audio, video[1] = member webcam (240p/15fps)
    if (!entry.audioTransceiver && audioTxs[0]) entry.audioTransceiver = audioTxs[0];
    if (!entry.screenVideoTransceiver && videoTxs[0]) entry.screenVideoTransceiver = videoTxs[0];
    if (!entry.screenAudioTransceiver && audioTxs[1]) entry.screenAudioTransceiver = audioTxs[1];
    if (!entry.camVideoTransceiver && videoTxs[1]) entry.camVideoTransceiver = videoTxs[1];
  }

  private ensureRemoteScreenStream(entry: PeerEntry): MediaStream | null {
    const tracks: MediaStreamTrack[] = [];
    if (entry.screenVideoTransceiver?.receiver.track) {
      tracks.push(entry.screenVideoTransceiver.receiver.track);
    }
    if (entry.screenAudioTransceiver?.receiver.track) {
      tracks.push(entry.screenAudioTransceiver.receiver.track);
    }
    if (tracks.length === 0) return null;
    if (!entry.remoteScreenStream) {
      entry.remoteScreenStream = new MediaStream(tracks);
    } else {
      const existing = new Set(entry.remoteScreenStream.getTracks().map((t) => t.id));
      for (const track of tracks) {
        if (!existing.has(track.id)) {
          entry.remoteScreenStream.addTrack(track);
        }
      }
    }
    return entry.remoteScreenStream;
  }

  private syncScreenSenders(entry: PeerEntry, stream: MediaStream | null): void {
    const videoTrack = stream?.getVideoTracks()[0] ?? null;
    const audioTrack = stream?.getAudioTracks()[0] ?? null;
    if (entry.screenVideoTransceiver?.sender) {
      void entry.screenVideoTransceiver.sender.replaceTrack(videoTrack).catch(() => {});
    }
    if (entry.screenAudioTransceiver?.sender) {
      void entry.screenAudioTransceiver.sender.replaceTrack(audioTrack).catch(() => {});
    }
  }

  syncParticipants(participants: ParticipantPublic[]): void {
    const activeRemote = participants.filter((p) => p.id !== this.selfId && p.connected);
    const activeIds = new Set(activeRemote.map((p) => p.id));

    // Remove departed peers
    for (const peerId of Array.from(this.peers.keys())) {
      if (!activeIds.has(peerId)) {
        this.removePeer(peerId);
      }
    }

    // Ensure connections exist for all connected remote peers
    for (const p of activeRemote) {
      const existing = this.peers.get(p.id);
      if (existing) {
        existing.peerName = p.name;
        continue;
      }
      this.createPeer(p.id, p.name);
    }
  }

  sendControlMessage(peerId: string, msg: MediaControlMessage): boolean {
    const entry = this.peers.get(peerId);
    if (!entry?.dataChannel || entry.dataChannel.readyState !== 'open') return false;
    try {
      entry.dataChannel.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  broadcastControlMessage(msg: MediaControlMessage): void {
    for (const entry of this.peers.values()) {
      if (entry.dataChannel?.readyState === 'open') {
        try {
          entry.dataChannel.send(JSON.stringify(msg));
        } catch {
          // ignore
        }
      }
    }
  }

  getDataChannel(peerId: string): RTCDataChannel | null {
    return this.peers.get(peerId)?.dataChannel ?? null;
  }

  isDataChannelOpen(peerId: string): boolean {
    return this.peers.get(peerId)?.dataChannel?.readyState === 'open';
  }

  private createPeer(peerId: string, peerName: string): PeerEntry {
    const polite = this.selfId.localeCompare(peerId) < 0;
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
    });

    const entry: PeerEntry = {
      peerId,
      peerName,
      pc,
      dataChannel: null,
      audioTransceiver: null,
      screenVideoTransceiver: null,
      screenAudioTransceiver: null,
      camVideoTransceiver: null,
      remoteVoiceStream: null,
      remoteScreenStream: null,
      remoteCamStream: null,
      remoteScreenStreamId: null,
      pendingCandidates: [],
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      polite,
      lastBytesSent: 0,
      lastBytesReceived: 0,
      lastStatsAt: Date.now(),
      lastPacketsReceived: 0,
      lastPacketsLost: 0,
      adaptiveCtrl: new AdaptiveQualityController('high'),
      adaptiveLiveActive: false,
      adaptiveHighStableTicks: 0,
      iceRestartTimer: null,
    };

    this.peers.set(peerId, entry);

    // Impolite peer exclusively pre-allocates 4 permanent sendrecv transceivers + DataChannel:
    //   audio[0] = voice chat, video[0] = screen share video,
    //   audio[1] = screen share audio, video[1] = member webcam (240p/15fps)
    // Starting/stopping mic, screen share, or camera uses replaceTrack() with ZERO mid-call SDP renegotiation.
    if (!polite) {
      try {
        entry.audioTransceiver = pc.addTransceiver(this.localAudioTrack ?? 'audio', {
          direction: 'sendrecv',
        });
        entry.screenVideoTransceiver = pc.addTransceiver(
          this.localScreenStream?.getVideoTracks()[0] ?? 'video',
          { direction: 'sendrecv' },
        );
        entry.screenAudioTransceiver = pc.addTransceiver(
          this.localScreenStream?.getAudioTracks()[0] ?? 'audio',
          { direction: 'sendrecv' },
        );
        entry.camVideoTransceiver = pc.addTransceiver(this.localCamTrack ?? 'video', {
          direction: 'sendrecv',
        });
        if (this.localCamTrack) {
          this.capCamSenderBitrate(entry.camVideoTransceiver.sender);
        }
      } catch {
        // fallback if browser rejects string kind
      }
      const dc = pc.createDataChannel('afterhours-media', { ordered: true });
      this.bindDataChannel(entry, dc);
    }

    pc.ondatachannel = (ev) => {
      if (ev.channel.label === 'afterhours-media') {
        this.bindDataChannel(entry, ev.channel);
      }
    };

    pc.ontrack = (ev) => {
      if (this.peers.get(peerId) !== entry) return;
      this.bindTransceiverRoles(entry);

      if (ev.transceiver === entry.camVideoTransceiver) {
        if (!entry.remoteCamStream) {
          entry.remoteCamStream = new MediaStream([ev.track]);
        }
        this.callbacks.onRemoteCamStream?.(peerId, entry.remoteCamStream);
        return;
      }

      if (
        ev.transceiver === entry.screenVideoTransceiver ||
        ev.transceiver === entry.screenAudioTransceiver
      ) {
        const screenStream = this.ensureRemoteScreenStream(entry);
        if (screenStream) {
          this.callbacks.onRemoteScreenStream?.(peerId, screenStream);
        }
        return;
      }

      if (ev.transceiver === entry.audioTransceiver || ev.track.kind === 'audio') {
        if (!entry.remoteVoiceStream) {
          entry.remoteVoiceStream = new MediaStream([ev.track]);
        }
        this.callbacks.onRemoteAudioTrack?.(peerId, entry.remoteVoiceStream);
      }
    };

    pc.onicecandidate = (ev) => {
      if (this.peers.get(peerId) !== entry) return;
      if (ev.candidate) {
        this.callbacks.sendSignal({
          targetId: peerId,
          kind: 'ice',
          candidate: ev.candidate.toJSON(),
        });
      }
    };

    pc.onnegotiationneeded = async () => {
      if (this.peers.get(peerId) !== entry || pc.signalingState === 'closed') return;
      // Avoid unsolicited offers from the polite peer before initial offer/answer completes
      if (entry.polite && !pc.currentRemoteDescription) return;
      try {
        entry.makingOffer = true;
        await pc.setLocalDescription();
        if (this.peers.get(peerId) !== entry) return;
        if (pc.localDescription) {
          this.callbacks.sendSignal({
            targetId: peerId,
            kind: 'offer',
            sdp: pc.localDescription.toJSON(),
          });
        }
      } catch {
        // ignore transient negotiation error
      } finally {
        entry.makingOffer = false;
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.peers.get(peerId) !== entry) return;
      const state = pc.connectionState;
      this.callbacks.onPeerStateChange?.(peerId, state);

      if (state === 'connected') {
        if (entry.iceRestartTimer !== null) {
          clearTimeout(entry.iceRestartTimer);
          entry.iceRestartTimer = null;
        }
      } else if (state === 'failed' || state === 'disconnected') {
        if (entry.iceRestartTimer === null && !entry.polite) {
          entry.iceRestartTimer = window.setTimeout(() => {
            entry.iceRestartTimer = null;
            if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
              try {
                pc.restartIce();
              } catch {
                // ignore
              }
            }
          }, state === 'failed' ? 500 : 3500);
        }
      }
    };

    return entry;
  }

  private bindDataChannel(entry: PeerEntry, dc: RTCDataChannel): void {
    dc.binaryType = 'arraybuffer';
    entry.dataChannel = dc;

    dc.onopen = () => {
      if (this.peers.get(entry.peerId) !== entry || entry.dataChannel !== dc) return;
      if (this.localScreenStream) {
        this.sendControlMessage(entry.peerId, {
          type: 'screen_meta',
          streamId: this.localScreenStream.id,
        });
      }
      this.callbacks.onDataChannelOpen?.(entry.peerId, dc);
    };

    dc.onclose = () => {
      const isActiveEntry = this.peers.get(entry.peerId) === entry;
      if (!isActiveEntry || entry.dataChannel !== dc) return;
      entry.dataChannel = null;
      this.callbacks.onDataChannelClose?.(entry.peerId);
    };

    dc.onmessage = (ev) => {
      if (this.peers.get(entry.peerId) !== entry || entry.dataChannel !== dc) return;
      if (ev.data instanceof ArrayBuffer) {
        this.callbacks.onBinaryMessage?.(entry.peerId, ev.data);
      } else if (typeof ev.data === 'string') {
        const parsed = parseAndValidateControlMessage(ev.data);
        if (parsed) {
          this.callbacks.onControlMessage?.(entry.peerId, parsed);
        }
      } else if (ev.data instanceof Blob) {
        void ev.data.arrayBuffer().then((buf) => {
          this.callbacks.onBinaryMessage?.(entry.peerId, buf);
        });
      }
    };
  }

  async handleSignal(
    fromId: string,
    peerName: string,
    kind: 'offer' | 'answer' | 'ice',
    sdp?: RTCSessionDescriptionInit,
    candidate?: RTCIceCandidateInit,
  ): Promise<void> {
    let entry = this.peers.get(fromId);
    if (!entry) {
      entry = this.createPeer(fromId, peerName);
    }
    const { pc } = entry;

    try {
      if (kind === 'offer' && sdp) {
        const readyForOffer =
          !entry.makingOffer &&
          (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
        const offerCollision = !readyForOffer;

        entry.ignoreOffer = !entry.polite && offerCollision;
        if (entry.ignoreOffer) {
          return;
        }
        entry.isSettingRemoteAnswerPending = false;

        await pc.setRemoteDescription(sdp);
        for (const c of entry.pendingCandidates) {
          await pc.addIceCandidate(c).catch(() => {});
        }
        entry.pendingCandidates = [];

        // Bind all 4 fixed transceivers (voice, screen video, screen audio, member cam) as sendrecv
        // and attach any active local tracks BEFORE generating the answer.
        this.bindTransceiverRoles(entry);
        const rolePairs: Array<[RTCRtpTransceiver | null, MediaStreamTrack | null]> = [
          [entry.audioTransceiver, this.localAudioTrack],
          [entry.screenVideoTransceiver, this.localScreenStream?.getVideoTracks()[0] ?? null],
          [entry.screenAudioTransceiver, this.localScreenStream?.getAudioTracks()[0] ?? null],
          [entry.camVideoTransceiver, this.localCamTrack],
        ];
        for (const [tx, localTrack] of rolePairs) {
          if (!tx) continue;
          if (tx.direction !== 'sendrecv') {
            try {
              tx.direction = 'sendrecv';
            } catch {
              // ignore if browser forbids changing stopped transceiver
            }
          }
          if (localTrack && tx.sender.track !== localTrack) {
            await tx.sender.replaceTrack(localTrack).catch(() => {});
            if (tx === entry.camVideoTransceiver) {
              this.capCamSenderBitrate(tx.sender);
            }
          }
        }

        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.callbacks.sendSignal({
            targetId: fromId,
            kind: 'answer',
            sdp: pc.localDescription.toJSON(),
          });
        }
      } else if (kind === 'answer' && sdp) {
        if (pc.signalingState === 'have-local-offer') {
          entry.ignoreOffer = false;
          entry.isSettingRemoteAnswerPending = true;
          try {
            await pc.setRemoteDescription(sdp);
          } finally {
            entry.isSettingRemoteAnswerPending = false;
          }
          for (const c of entry.pendingCandidates) {
            await pc.addIceCandidate(c).catch(() => {});
          }
          entry.pendingCandidates = [];
        }
      } else if (kind === 'ice' && candidate) {
        try {
          if (pc.remoteDescription) {
            await pc.addIceCandidate(candidate);
          } else {
            entry.pendingCandidates.push(candidate);
          }
        } catch {
          if (!entry.ignoreOffer) {
            // ignore stale candidate from superseded offer
          }
        }
      }
    } catch {
      // swallow transient signaling races cleanly
    }
  }

  async applyPeerVideoQuality(peerId: string, tier: AdaptiveQualityTier): Promise<boolean> {
    const entry = this.peers.get(peerId);
    const sender = entry?.screenVideoTransceiver?.sender;
    if (!entry || !sender || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
      return false;
    }
    const profile = QUALITY_PROFILES[tier];
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0] = {
        ...params.encodings[0],
        maxBitrate: profile.maxBitrate,
        scaleResolutionDownBy: profile.scaleResolutionDownBy,
        maxFramerate: profile.maxFramerate,
      };
      await sender.setParameters(params);
      return true;
    } catch {
      return false;
    }
  }

  setPeerAdaptiveVideoStream(peerId: string, stream: MediaStream | null, tier: AdaptiveQualityTier = 'medium'): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    entry.adaptiveLiveActive = Boolean(stream);
    entry.adaptiveHighStableTicks = 0;
    const videoTrack = stream?.getVideoTracks()[0] ?? null;
    const audioTrack = stream?.getAudioTracks()[0] ?? null;
    if (entry.screenVideoTransceiver?.sender) {
      void entry.screenVideoTransceiver.sender.replaceTrack(videoTrack).catch(() => {});
    }
    if (entry.screenAudioTransceiver?.sender) {
      void entry.screenAudioTransceiver.sender.replaceTrack(audioTrack).catch(() => {});
    }
    if (stream) {
      entry.adaptiveCtrl.forceTier(tier);
      void this.applyPeerVideoQuality(peerId, tier);
    } else {
      entry.adaptiveCtrl.reset('high');
      void this.applyPeerVideoQuality(peerId, 'high');
    }
  }

  hasPeerAdaptiveStream(peerId: string): boolean {
    return Boolean(this.peers.get(peerId)?.adaptiveLiveActive);
  }

  getPeerAdaptiveTier(peerId: string): AdaptiveQualityTier {
    return this.peers.get(peerId)?.adaptiveCtrl.getTier() ?? 'high';
  }

  clearAllAdaptiveStreams(): string[] {
    const cleared: string[] = [];
    for (const entry of this.peers.values()) {
      if (entry.adaptiveLiveActive) {
        this.setPeerAdaptiveVideoStream(entry.peerId, null);
        cleared.push(entry.peerId);
      } else {
        entry.adaptiveCtrl.reset('high');
        void this.applyPeerVideoQuality(entry.peerId, 'high');
      }
    }
    return cleared;
  }

  async evaluateAdaptiveQuality(options: {
    mode: 'screen' | 'file';
    bufferingByPeer?: Record<string, boolean>;
  }): Promise<Array<{ peerId: string; tier: AdaptiveQualityTier; restoreToFile?: boolean }>> {
    const changes: Array<{ peerId: string; tier: AdaptiveQualityTier; restoreToFile?: boolean }> = [];
    for (const entry of this.peers.values()) {
      if (entry.pc.connectionState !== 'connected') continue;
      if (options.mode === 'file' && !entry.adaptiveLiveActive) continue;

      let rttMs: number | null = null;
      let packetLossPct: number | null = null;
      let bandwidthLimited = false;

      try {
        const stats = await entry.pc.getStats();
        let activePair: Record<string, unknown> | null = null;
        let currRecv = 0;
        let currLost = 0;

        stats.forEach((report) => {
          const r = report as unknown as Record<string, unknown>;
          if (report.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || !activePair)) {
            activePair = r;
          } else if (report.type === 'inbound-rtp' && r.kind === 'audio') {
            currRecv += Number(r.packetsReceived || 0);
            currLost += Number(r.packetsLost || 0);
          } else if (report.type === 'remote-inbound-rtp' && r.kind === 'video') {
            if (typeof r.roundTripTime === 'number') {
              rttMs = Math.round(r.roundTripTime * 1000);
            }
          } else if (report.type === 'outbound-rtp' && r.kind === 'video') {
            if (r.qualityLimitationReason === 'bandwidth') {
              bandwidthLimited = true;
            }
          }
        });

        if (rttMs === null && activePair) {
          const pair = activePair as Record<string, unknown>;
          if (typeof pair.currentRoundTripTime === 'number') {
            rttMs = Math.round(pair.currentRoundTripTime * 1000);
          }
        }

        packetLossPct = computeDeltaLossPct(
          entry.lastPacketsReceived,
          entry.lastPacketsLost,
          currRecv,
          currLost,
        );
        entry.lastPacketsReceived = currRecv;
        entry.lastPacketsLost = currLost;
      } catch {
        continue;
      }

      const buffering = Boolean(options.bufferingByPeer?.[entry.peerId]);
      const result = entry.adaptiveCtrl.recordSample({
        rttMs,
        packetLossPct,
        bandwidthLimited,
        buffering,
      });

      if (result.changed) {
        await this.applyPeerVideoQuality(entry.peerId, result.tier);
        entry.adaptiveHighStableTicks = 0;
        changes.push({ peerId: entry.peerId, tier: result.tier });
        continue;
      }

      // If a slow movie-file viewer climbed back to 'high' and stayed stable, return them to raw P2P bytes
      if (options.mode === 'file' && entry.adaptiveLiveActive && result.tier === 'high') {
        if (!buffering && (rttMs === null || rttMs < 170) && (packetLossPct === null || packetLossPct < 1.5)) {
          entry.adaptiveHighStableTicks += 1;
          if (entry.adaptiveHighStableTicks >= 5) {
            this.setPeerAdaptiveVideoStream(entry.peerId, null);
            changes.push({ peerId: entry.peerId, tier: 'high', restoreToFile: true });
          }
        } else {
          entry.adaptiveHighStableTicks = 0;
        }
      }
    }
    return changes;
  }

  async collectDiagnostics(): Promise<PeerDiagnostics[]> {
    const out: PeerDiagnostics[] = [];
    const now = Date.now();

    for (const entry of this.peers.values()) {
      let candidateType: PeerDiagnostics['candidateType'] = 'unknown';
      let localCandidateType = 'unknown';
      let remoteCandidateType = 'unknown';
      let rttMs: number | null = null;
      let packetLossPct: number | null = null;
      let bytesSent = 0;
      let bytesReceived = 0;

      try {
        const stats = await entry.pc.getStats();
        let activePair: Record<string, unknown> | null = null;
        const candidates = new Map<string, Record<string, unknown>>();
        let packetsLost = 0;
        let packetsReceived = 0;

        stats.forEach((report) => {
          const r = report as unknown as Record<string, unknown>;
          if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
            candidates.set(report.id, r);
          } else if (report.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || !activePair)) {
            activePair = r;
          } else if (report.type === 'inbound-rtp' && r.kind === 'audio') {
            packetsLost += Number(r.packetsLost || 0);
            packetsReceived += Number(r.packetsReceived || 0);
          } else if (report.type === 'data-channel') {
            bytesSent += Number(r.bytesSent || 0);
            bytesReceived += Number(r.bytesReceived || 0);
          }
        });

        if (activePair) {
          const pair = activePair as Record<string, unknown>;
          if (typeof pair.currentRoundTripTime === 'number') {
            rttMs = Math.round(pair.currentRoundTripTime * 1000);
          }
          if (bytesSent === 0 && typeof pair.bytesSent === 'number') bytesSent = pair.bytesSent;
          if (bytesReceived === 0 && typeof pair.bytesReceived === 'number') bytesReceived = pair.bytesReceived;

          const localCand = candidates.get(String(pair.localCandidateId || ''));
          const remoteCand = candidates.get(String(pair.remoteCandidateId || ''));
          localCandidateType = String(localCand?.candidateType || 'unknown');
          remoteCandidateType = String(remoteCand?.candidateType || 'unknown');
          if (localCandidateType === 'relay' || remoteCandidateType === 'relay') {
            candidateType = 'relay';
          } else if (localCandidateType !== 'unknown') {
            candidateType = 'direct';
          }
        }

        if (packetsReceived + packetsLost > 0) {
          packetLossPct = Number(((packetsLost / (packetsReceived + packetsLost)) * 100).toFixed(2));
        }
      } catch {
        // ignore stats error
      }

      const dtSec = Math.max(0.25, (now - entry.lastStatsAt) / 1000);
      const uploadBps = Math.max(0, ((bytesSent - entry.lastBytesSent) * 8) / dtSec);
      const downloadBps = Math.max(0, ((bytesReceived - entry.lastBytesReceived) * 8) / dtSec);
      entry.lastBytesSent = bytesSent;
      entry.lastBytesReceived = bytesReceived;
      entry.lastStatsAt = now;

      out.push({
        peerId: entry.peerId,
        peerName: entry.peerName,
        connectionState: entry.pc.connectionState,
        dataChannelState: entry.dataChannel?.readyState ?? 'none',
        candidateType,
        localCandidateType,
        remoteCandidateType,
        rttMs,
        packetLossPct,
        bytesSent,
        bytesReceived,
        uploadBps,
        downloadBps,
      });
    }

    return out;
  }

  removePeer(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    if (entry.iceRestartTimer !== null) {
      clearTimeout(entry.iceRestartTimer);
      entry.iceRestartTimer = null;
    }
    try {
      entry.dataChannel?.close();
    } catch {
      // ignore
    }
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
    this.peers.delete(peerId);
    this.callbacks.onDataChannelClose?.(peerId);
  }

  resetPeer(peerId: string, peerName?: string): void {
    const existingName = peerName || this.peers.get(peerId)?.peerName || 'Viewer';
    this.removePeer(peerId);
    this.createPeer(peerId, existingName);
  }

  resetAllPeers(participants: ParticipantPublic[]): void {
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
    this.syncParticipants(participants);
  }

  dispose(): void {
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
  }
}
