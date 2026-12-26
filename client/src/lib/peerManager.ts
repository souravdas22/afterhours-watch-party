import { parseAndValidateControlMessage } from './peerValidation';
import type {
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
  screenSenders: RTCRtpSender[];
  remoteScreenStreamId: string | null;
  pendingCandidates: RTCIceCandidateInit[];
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  polite: boolean;
  lastBytesSent: number;
  lastBytesReceived: number;
  lastStatsAt: number;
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

  setRemoteScreenStreamId(peerId: string, streamId: string | null): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    entry.remoteScreenStreamId = streamId;
    if (!streamId) {
      this.callbacks.onRemoteScreenStream?.(peerId, null);
    }
  }

  private syncScreenSenders(entry: PeerEntry, stream: MediaStream | null): void {
    // Remove previous screen-share senders cleanly
    for (const sender of entry.screenSenders) {
      try {
        entry.pc.removeTrack(sender);
      } catch {
        // ignore if already removed/closed
      }
    }
    entry.screenSenders = [];

    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        const sender = entry.pc.addTrack(track, stream);
        entry.screenSenders.push(sender);
      } catch {
        // ignore transient error
      }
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
      screenSenders: [],
      remoteScreenStreamId: null,
      pendingCandidates: [],
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      polite,
      lastBytesSent: 0,
      lastBytesReceived: 0,
      lastStatsAt: Date.now(),
      iceRestartTimer: null,
    };

    this.peers.set(peerId, entry);

    // Impolite peer exclusively creates the single bidirectional audio transceiver and DataChannel.
    // The polite peer adopts that exact transceiver on offer and flips it to sendrecv before answering.
    // This eliminates duplicate m=audio transceivers, glare loops, and sendonly/recvonly mismatches.
    if (!polite) {
      try {
        entry.audioTransceiver = pc.addTransceiver(this.localAudioTrack ?? 'audio', {
          direction: 'sendrecv',
        });
      } catch {
        // fallback if browser rejects string kind
      }
      const dc = pc.createDataChannel('afterhours-media', { ordered: true });
      this.bindDataChannel(entry, dc);
    }

    // If a screen share is already active when a new peer connects/reconnects, attach it
    if (this.localScreenStream) {
      this.syncScreenSenders(entry, this.localScreenStream);
    }

    pc.ondatachannel = (ev) => {
      if (ev.channel.label === 'afterhours-media') {
        this.bindDataChannel(entry, ev.channel);
      }
    };

    pc.ontrack = (ev) => {
      if (this.peers.get(peerId) !== entry) return;
      const stream = ev.streams?.[0] ?? new MediaStream([ev.track]);
      const isScreenAudio =
        ev.track.kind === 'audio' &&
        Boolean(entry.remoteScreenStreamId && stream.id === entry.remoteScreenStreamId);

      if (ev.track.kind === 'video' || isScreenAudio) {
        this.callbacks.onRemoteScreenStream?.(peerId, stream);
        ev.track.onended = () => {
          if (ev.track.kind === 'video') {
            this.callbacks.onRemoteScreenStream?.(peerId, null);
          }
        };
        return;
      }

      if (ev.track.kind === 'audio') {
        if (!entry.audioTransceiver && ev.transceiver) {
          entry.audioTransceiver = ev.transceiver;
        }
        this.callbacks.onRemoteAudioTrack?.(peerId, stream);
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

        // Bind the negotiated audio transceiver as bidirectional sendrecv and attach our local
        // mic track (if enabled) BEFORE generating the answer so both directions work immediately.
        const screenTrackIds = new Set(
          this.localScreenStream?.getAudioTracks().map((t) => t.id) ?? [],
        );
        const audioTx =
          entry.audioTransceiver ??
          pc.getTransceivers().find((t) => {
            if (t.receiver.track.kind !== 'audio') return false;
            if (t.sender.track && screenTrackIds.has(t.sender.track.id)) return false;
            return true;
          }) ??
          null;
        if (audioTx) {
          entry.audioTransceiver = audioTx;
          if (audioTx.direction !== 'sendrecv') {
            try {
              audioTx.direction = 'sendrecv';
            } catch {
              // ignore if browser forbids changing stopped transceiver
            }
          }
          if (this.localAudioTrack && audioTx.sender.track !== this.localAudioTrack) {
            await audioTx.sender.replaceTrack(this.localAudioTrack).catch(() => {});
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
