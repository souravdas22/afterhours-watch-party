# Afterhours — Implementation Plan

## 1. Current State Audit
- **Project Root**: `C:\Users\Sourav\OneDrive\Desktop\Watch Party`
- **Existing Files**: None (empty directory, not a git repository).
- **Environment**: Windows, Node.js `v24.12.0`, `npm.cmd` `11.6.2` (PowerShell `npm.ps1` blocked by ExecutionPolicy; use `npm.cmd`). `cloudflared` and `ffmpeg` are not currently on PATH.
- **Completed**: Nothing yet.
- **Missing**: Full backend, frontend, WebRTC streaming engine, playback sync, voice chat, UI, tests, and documentation.

## 2. Architecture & Design Decisions

### Stack
- **Backend**: Node.js + TypeScript + Express + Socket.IO (lightweight, single-process, in-memory rooms, serves built React app on `http://127.0.0.1:3000`).
- **Frontend**: React + Vite + TypeScript + Tailwind CSS + Lucide icons (`lucide-react`).
- **Media Streaming**:
  - WebRTC `RTCDataChannel` (64 KB chunks, `bufferedAmountLowThreshold` backpressure, per-guest request queue, range prioritization, cancellation on seek/movie change).
  - Guest progressive playback via Service Worker virtual HTTP Range streaming (`/stream/:roomId/:fileId`) + `mp4box` for MP4 codec/moov inspection and MSE fallback/support.
- **Voice Chat**: WebRTC audio tracks (mesh among up to 3 participants), mic disabled by default, echoCancellation/noiseSuppression/autoGainControl, Web Audio API speaking detection + smooth audio ducking (reduces movie volume to ~35% while someone speaks, never synced across peers).
- **NAT Traversal**: Public STUN (`stun:stun.l.google.com:19302`, `stun:stun.cloudflare.com:3478`) + configurable TURN via `.env` (e.g., Cloudflare Realtime TURN free tier or Metered/self-hosted coturn).

### Security & Room Rules
- Max 3 concurrent participants (1 host + 2 guests).
- Cryptographically random room IDs, separate `hostToken` (never included in guest invite links) and `inviteToken`.
- Server-side validation of all Socket.IO & WebRTC signaling payloads, display name sanitization, rate limiting, and host-only privileges (change movie, kick guest, regenerate invite).
- Host file reader restricts reads strictly to the currently selected `File` object and valid byte ranges.

## 3. Milestones & Phases
- **Phase 0 – Audit & Planning**: Inspect directory, create `PLAN.md` and `TASKS.md`, request dependency installation approval.
- **Phase 1 – Working MVP**: Root/server/client scaffold, room creation/joining, 3-peer WebRTC mesh, P2P file chunk streaming, progressive playback, authoritative play/pause/seek sync, basic voice chat.
- **Phase 2 – Reliability**: Clock offset estimation (NTP-style RTT), drift correction (<100ms ignore, 100–500ms playbackRate, >500ms seek), buffering coordination (auto-pause/resume), ICE restart & Socket.IO recovery, bounded memory/eviction, diagnostics panel, bandwidth estimator.
- **Phase 3 – Premium Experience**: Dark cinematic UI (Afterhours), responsive desktop + mobile layout, collapsible participant sidebar, audio ducking, speaking indicators, per-peer volume, SRT/VTT subtitles + delay offset, fullscreen/theatre/PiP, keyboard shortcuts.
- **Phase 4 – Testing & Release**: Unit/integration tests (Vitest), 3-browser Playwright E2E tests (host + 2 guests), long-session/memory/throttled network tests, Windows `watch-party` launcher, `README.md`, `.env.example`.

## 4. Acceptance Criteria
- 3 isolated browser contexts (1 host, 2 guests) join via invite link; 4th participant and invalid tokens rejected.
- Original movie bytes stream P2P without server storage or full pre-download.
- Play/pause/seek sync across all 3 peers within <300ms drift under normal network conditions.
- Buffering pauses room and resumes when ready; voice chat stays live throughout.
- Mic disabled by default; mute/unmute, push-to-talk, speaking indicators, and audio ducking work locally.
- Clean teardown on leave, movie change, or host disconnect.
