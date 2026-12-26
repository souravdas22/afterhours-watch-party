export * from '../../shared/protocol';

export interface PeerDiagnostics {
  peerId: string;
  peerName: string;
  connectionState: RTCPeerConnectionState;
  dataChannelState: RTCDataChannelState | 'none';
  candidateType: 'direct' | 'relay' | 'unknown';
  localCandidateType: string;
  remoteCandidateType: string;
  rttMs: number | null;
  packetLossPct: number | null;
  bytesSent: number;
  bytesReceived: number;
  uploadBps: number;
  downloadBps: number;
}

export interface RoomDiagnostics {
  clockOffsetMs: number;
  clockRttMs: number;
  driftMs: number;
  playbackRate: number;
  bufferSeconds: number;
  cacheBytes: number;
  activeTransfers: number;
  streamMode: 'host-local' | 'p2p-sw' | 'idle';
  peers: PeerDiagnostics[];
}

export interface ToastItem {
  id: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface VoiceSettings {
  micDeviceId: string;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  pushToTalk: boolean;
  pushToTalkKey: string;
  duckingEnabled: boolean;
  duckingLevel: number; // 0.1 - 0.8 (default 0.35)
}
