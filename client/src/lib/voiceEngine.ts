import type { VoiceSettings } from '../types';

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  micDeviceId: 'default',
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  pushToTalk: false,
  pushToTalkKey: 'KeyT',
  duckingEnabled: true,
  duckingLevel: 0.35,
};

interface SpeakingMonitor {
  analyser: AnalyserNode;
  source: MediaStreamAudioSourceNode;
  data: Uint8Array<ArrayBuffer>;
  speaking: boolean;
  lastVoiceAt: number;
}

/**
 * Manages local microphone capture, remote audio playback elements,
 * per-participant volume control, speaking detection, and audio ducking callbacks.
 */
export class VoiceEngine {
  private audioCtx: AudioContext | null = null;
  private localStream: MediaStream | null = null;
  private localTrack: MediaStreamTrack | null = null;
  private remoteElements = new Map<string, HTMLAudioElement>();
  private peerVolumes = new Map<string, number>();
  private monitors = new Map<string, SpeakingMonitor>();
  private monitorTimer: number | null = null;
  private micEnabled = false;
  private pttPressed = false;
  private settings: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS };

  onSpeakingChange?: (peerId: string | 'local', speaking: boolean) => void;
  onAnySpeakingChange?: (someoneSpeaking: boolean) => void;
  private lastAnySpeaking = false;

  getSettings(): VoiceSettings {
    return { ...this.settings };
  }

  getLocalTrack(): MediaStreamTrack | null {
    return this.localTrack;
  }

  isMicActive(): boolean {
    return this.micEnabled && (!this.settings.pushToTalk || this.pttPressed);
  }

  async listMicrophones(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audioinput');
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.audioCtx) {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (Ctx) {
        this.audioCtx = new Ctx();
      }
    }
    if (this.audioCtx?.state === 'suspended') {
      void this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  async updateSettings(next: Partial<VoiceSettings>): Promise<void> {
    const prevDevice = this.settings.micDeviceId;
    const prevConstraints = `${this.settings.echoCancellation}-${this.settings.noiseSuppression}-${this.settings.autoGainControl}`;
    this.settings = { ...this.settings, ...next };
    const nextConstraints = `${this.settings.echoCancellation}-${this.settings.noiseSuppression}-${this.settings.autoGainControl}`;

    if (this.localTrack) {
      this.localTrack.enabled = this.isMicActive();
    }

    if (this.localStream && (prevDevice !== this.settings.micDeviceId || prevConstraints !== nextConstraints)) {
      await this.enableMicrophone(this.micEnabled);
    }
  }

  async enableMicrophone(enabled: boolean): Promise<{ ok: boolean; track: MediaStreamTrack | null; error?: string }> {
    this.micEnabled = enabled;

    if (!enabled) {
      if (this.localTrack) {
        this.localTrack.enabled = false;
      }
      this.updateMonitorSpeaking('local', false);
      return { ok: true, track: this.localTrack };
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      this.micEnabled = false;
      return { ok: false, track: null, error: 'Microphone access is not supported in this browser context (requires HTTPS or localhost).' };
    }

    try {
      // Capture or re-capture if missing or device changed
      const needsNewStream =
        !this.localStream ||
        !this.localTrack ||
        this.localTrack.readyState === 'ended' ||
        (this.settings.micDeviceId !== 'default' &&
          this.localTrack.getSettings().deviceId !== this.settings.micDeviceId);

      if (needsNewStream) {
        this.stopLocalStream();
        const audioConstraints: MediaTrackConstraints = {
          echoCancellation: this.settings.echoCancellation,
          noiseSuppression: this.settings.noiseSuppression,
          autoGainControl: this.settings.autoGainControl,
          ...(this.settings.micDeviceId && this.settings.micDeviceId !== 'default'
            ? { deviceId: { exact: this.settings.micDeviceId } }
            : {}),
        };
        this.localStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
        this.localTrack = this.localStream.getAudioTracks()[0] ?? null;
        if (this.localTrack) {
          this.attachSpeakingMonitor('local', this.localStream);
        }
      }

      if (this.localTrack) {
        this.localTrack.enabled = this.isMicActive();
      }
      this.startMonitorLoop();
      return { ok: true, track: this.localTrack };
    } catch (err) {
      this.micEnabled = false;
      const name = err instanceof Error ? err.name : '';
      let message = 'Unable to access microphone.';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        message = 'Microphone permission denied. Allow microphone access in your browser site settings to speak.';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        message = 'No microphone was found on this device.';
      } else if (name === 'NotReadableError') {
        message = 'Microphone is currently in use by another application.';
      }
      return { ok: false, track: null, error: message };
    }
  }

  setPushToTalkPressed(pressed: boolean): void {
    this.pttPressed = pressed;
    if (this.localTrack) {
      this.localTrack.enabled = this.isMicActive();
    }
    if (!this.isMicActive()) {
      this.updateMonitorSpeaking('local', false);
    }
  }

  attachRemoteStream(peerId: string, stream: MediaStream): void {
    let audio = this.remoteElements.get(peerId);
    if (!audio) {
      audio = document.createElement('audio');
      audio.autoplay = true;
      audio.setAttribute('playsinline', 'true');
      audio.style.display = 'none';
      document.body.appendChild(audio);
      this.remoteElements.set(peerId, audio);
    }
    audio.srcObject = stream;
    audio.volume = this.peerVolumes.get(peerId) ?? 1;
    void audio.play().catch(() => {
      // Autoplay policies may require user gesture; will play on next interaction
    });

    this.attachSpeakingMonitor(peerId, stream);
    this.startMonitorLoop();
  }

  detachRemoteStream(peerId: string): void {
    const audio = this.remoteElements.get(peerId);
    if (audio) {
      audio.srcObject = null;
      audio.remove();
      this.remoteElements.delete(peerId);
    }
    this.detachSpeakingMonitor(peerId);
  }

  setPeerVolume(peerId: string, volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.peerVolumes.set(peerId, clamped);
    const audio = this.remoteElements.get(peerId);
    if (audio) {
      audio.volume = clamped;
    }
  }

  getPeerVolume(peerId: string): number {
    return this.peerVolumes.get(peerId) ?? 1;
  }

  resumePlayback(): void {
    this.ensureContext();
    for (const audio of this.remoteElements.values()) {
      if (audio.paused && audio.srcObject) {
        void audio.play().catch(() => {});
      }
    }
  }

  private attachSpeakingMonitor(key: string, stream: MediaStream): void {
    this.detachSpeakingMonitor(key);
    const ctx = this.ensureContext();
    if (!ctx) return;
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);
      const data = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      this.monitors.set(key, {
        analyser,
        source,
        data,
        speaking: false,
        lastVoiceAt: 0,
      });
    } catch {
      // ignore if stream has no audio track yet
    }
  }

  private detachSpeakingMonitor(key: string): void {
    const mon = this.monitors.get(key);
    if (!mon) return;
    try {
      mon.source.disconnect();
      mon.analyser.disconnect();
    } catch {
      // ignore
    }
    const wasSpeaking = mon.speaking;
    this.monitors.delete(key);
    if (wasSpeaking) {
      this.onSpeakingChange?.(key, false);
      this.recomputeAnySpeaking();
    }
  }

  private updateMonitorSpeaking(key: string, speaking: boolean): void {
    const mon = this.monitors.get(key);
    if (!mon || mon.speaking === speaking) return;
    mon.speaking = speaking;
    this.onSpeakingChange?.(key, speaking);
    this.recomputeAnySpeaking();
  }

  private recomputeAnySpeaking(): void {
    let any = false;
    for (const [key, mon] of this.monitors.entries()) {
      // Only duck movie volume when OTHER participants speak, never on your own mic noise
      if (key === 'local') continue;
      if (mon.speaking) {
        any = true;
        break;
      }
    }
    if (any !== this.lastAnySpeaking) {
      this.lastAnySpeaking = any;
      this.onAnySpeakingChange?.(any);
    }
  }

  private startMonitorLoop(): void {
    if (this.monitorTimer !== null) return;
    this.monitorTimer = window.setInterval(() => {
      const now = performance.now();
      for (const [key, mon] of this.monitors.entries()) {
        if (key === 'local' && !this.isMicActive()) {
          if (mon.speaking) {
            mon.speaking = false;
            this.onSpeakingChange?.('local', false);
          }
          continue;
        }
        mon.analyser.getByteTimeDomainData(mon.data);
        let sumSq = 0;
        for (let i = 0; i < mon.data.length; i++) {
          const centered = (mon.data[i] - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / mon.data.length);
        if (rms > 0.035) {
          mon.lastVoiceAt = now;
          if (!mon.speaking) {
            mon.speaking = true;
            this.onSpeakingChange?.(key, true);
          }
        } else if (mon.speaking && now - mon.lastVoiceAt > 420) {
          mon.speaking = false;
          this.onSpeakingChange?.(key, false);
        }
      }
      this.recomputeAnySpeaking();
    }, 100);
  }

  private stopLocalStream(): void {
    this.detachSpeakingMonitor('local');
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) track.stop();
      this.localStream = null;
      this.localTrack = null;
    }
  }

  dispose(): void {
    if (this.monitorTimer !== null) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    this.stopLocalStream();
    for (const id of Array.from(this.remoteElements.keys())) {
      this.detachRemoteStream(id);
    }
    for (const key of Array.from(this.monitors.keys())) {
      this.detachSpeakingMonitor(key);
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}
