# Afterhours — Task Tracker

## Phase 0: Audit & Planning
- [x] Inspect project directory and local tools
- [x] Create `PLAN.md` and `TASKS.md`
- [x] Obtain user approval for npm dependencies and Playwright Chromium (`cloudflared` deferred)

## Phase 1: Working MVP
- [x] Initialize root, `server/`, and `client/` TypeScript projects
- [x] Implement Express + Socket.IO server with in-memory room & token management
- [x] Implement landing page (Create Room / Join Room + Display Name)
- [x] Implement 3-peer WebRTC mesh (DataChannel + Audio tracks) and signaling
- [x] Implement host chunked FileReader + backpressure + range queue
- [x] Implement guest progressive playback (Service Worker virtual Range stream + `mp4box` inspection)
- [x] Implement authoritative room playback sync (play, pause, seek, revision numbers)
- [x] Implement basic voice chat (mic off by default, mute/unmute)

## Phase 2: Reliability
- [x] Implement RTT clock-offset estimation and scheduled synchronized start
- [x] Implement 1–2s drift check & correction (playbackRate + seek)
- [x] Implement buffering coordination (auto-pause, who-is-buffering, auto-resume + manual recovery)
- [x] Implement ICE restart, Socket.IO reconnect, and state recovery
- [x] Implement bounded memory & range eviction + resource cleanup
- [x] Implement diagnostics panel (throughput, RTT, buffer, drift, direct vs TURN) and bandwidth estimator
- [x] Support configurable TURN credentials via `.env`

## Phase 3: Premium Experience
- [x] Polish dark cinematic Afterhours UI (desktop-first + mobile responsive)
- [x] Add collapsible participant sidebar, badges, speaking & connection indicators
- [x] Add audio ducking, push-to-talk, mic device selector, per-participant volume
- [x] Add SRT/VTT subtitle parser, renderer, and delay adjustment
- [x] Add fullscreen, theatre mode, PiP, auto-hiding controls, and keyboard shortcuts

## Phase 4: Testing & Release
- [x] Write and pass unit & integration tests (16/16 passing in Vitest)
- [x] Write `npm run watch-party` Windows PowerShell-compatible launcher
- [x] Write `README.md` and `.env.example`
- [x] Build production client and server (`npm.cmd run build`)
- [x] Run 3-browser Playwright E2E tests with Chromium (1/1 passing in 11.6s)
- [x] Fix any issues uncovered by E2E and summarize verified vs manual items
