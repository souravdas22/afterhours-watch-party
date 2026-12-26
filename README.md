# Afterhours — Private Peer-to-Peer Watch Party

Afterhours is a private, browser-based cinema for up to **three friends** watching local movies together in original quality over **encrypted WebRTC DataChannels**, with synchronized playback and live voice chat.

- **No cloud movie uploads** — the movie stays on the host's laptop.
- **Progressive playback** — guests buffer incrementally via a Service Worker virtual HTTP Range stream without downloading the whole file first.
- **No accounts, no database, zero mandatory hosting cost** — runs locally on Windows.
- **Responsive desktop & mobile UI** — collapsible sidebar on desktop, slide-over drawer on mobile.

---

## Architecture & Data Flow

```text
Host Browser (React + Vite)
 ├── Plays local file directly via URL.createObjectURL(file)
 ├── HostFileSender reads bounded 64 KB File.slice() chunks with backpressure
 └── WebRTC Mesh (DataChannel + Audio Track) ◄──► Guest 1 & Guest 2 Browsers
                                                   ├── GuestStreamBridge + /sw.js (virtual HTTP 206 Range stream)
                                                   ├── 48 MB bounded LRU range cache
                                                   └── VoiceEngine (mic off by default, speaking ring, audio ducking)

Local Node.js Server (Express + Socket.IO @ http://127.0.0.1:3000)
 ├── Serves built React client
 ├── In-memory room store (max 3 viewers, crypto-random room & invite tokens, host-only actions)
 ├── Authoritative playback state, RTT clock-offset sync & buffering coordination
 └── WebRTC signaling relay (never touches movie bytes)
```

---

## Windows Setup & Commands

> Note: If PowerShell blocks `npm.ps1` due to execution policy, use `npm.cmd` and `npx.cmd`.

```powershell
# 1. Install dependencies (one-time)
npm.cmd install

# 2. Optional: configure environment variables
Copy-Item .env.example .env

# 3. Build client + server
npm.cmd run build

# 4. Launch Afterhours (local-only mode)
npm.cmd run watch-party
```

Other scripts:
- `npm.cmd run dev` — Run Express/Socket.IO (`3000`) + Vite dev server (`5173`) with live reload.
- `npm.cmd start` — Run the production server directly (`http://127.0.0.1:3000`).
- `npm.cmd test` — Run Vitest unit & integration tests.
- `npm.cmd run test:e2e` — Run Playwright 3-browser end-to-end tests.
- `npm.cmd run typecheck` — Type-check both server and client.

---

## Hosting & Inviting Friends

### Local-only testing
1. Open `http://127.0.0.1:3000` in Chrome or Edge.
2. Enter your display name and click **Create Private Room**.
3. Click **Select Movie** and pick a local **MP4 (H.264 + AAC)** or **WebM** file.
4. Click **Copy Guest Invite Link** and share it with up to two friends.

### Remote friends via Cloudflare Quick Tunnel (when you're ready)
1. Install `cloudflared` (free, Apache-2.0) and run:
   ```powershell
   cloudflared tunnel --url http://127.0.0.1:3000
   ```
2. Copy the temporary `https://<random>.trycloudflare.com` URL printed by Cloudflare.
3. Set `PUBLIC_URL=https://<random>.trycloudflare.com` in `.env` and restart Afterhours.
4. Temporary Quick Tunnel URLs expire when `cloudflared` stops. The tunnel only carries signaling and the web app — **movie bytes stay peer-to-peer**.

---

## Bandwidth & TURN Notes

- **Example**: An 8 GB, 2-hour movie averages **~9.5 Mbps per guest** (**~19 Mbps combined** for two guests). Plan for **~30 Mbps+ upload** for peaks and voice chat headroom.
- **STUN**: Uses free, unlimited `stun.cloudflare.com:3478` and `stun.l.google.com:19302` by default.
- **TURN fallback**: Only needed when direct P2P fails behind strict NAT/CGNAT. Configure `TURN_URLS`, `TURN_USERNAME`, and `TURN_CREDENTIAL` in `.env`. Cloudflare Realtime TURN currently includes **1,000 GB/month free shared egress** ($0.05/GB thereafter).
- **TURN credential visibility & deployment note**: Currently, configured static `TURN_*` credentials are included in room snapshots sent to **authorized room participants** (never on the public `/api/health` endpoint). Before any public/production deployment using TURN, switch to short-lived ephemeral credentials (e.g., Cloudflare Realtime TURN temporary token generation or coturn REST `use-auth-secret`) — requires your approval and account/credential configuration.
- **Invite token privacy**: Room `inviteToken` values are delivered **only to the host** (never included in guest snapshots or room-wide broadcasts) and are automatically rotated whenever a guest is removed.

---

## Keyboard Shortcuts

| Key | Action |
|---|---|
| `Space` | Play / Pause |
| `←` / `→` | Seek -10s / +10s |
| `F` | Fullscreen |
| `M` | Mute / Unmute movie |
| `V` | Toggle microphone |
| `Esc` | Exit fullscreen |

Shortcuts are ignored while typing in input fields.

---

## Troubleshooting

- **Guest stuck buffering or won't connect**: Open **Diagnostics** (pulse icon) to check `DC: open`, Direct P2P vs TURN Relay, RTT, and throughput. If behind strict NAT/CGNAT, configure TURN in `.env`.
- **No audio or black screen**: Check file codec compatibility. Prefer **MP4 (H.264 + AAC)** or **WebM (VP9 + Opus)**. MKV, HEVC, AC-3, and DTS may fail in Chrome/Edge.
- **Microphone error**: Browsers require `localhost` or `https://` for `getUserMedia`. Check site permissions if denied.
- **Service Worker error**: Progressive streaming requires Chrome/Edge on `http://127.0.0.1` / `localhost` or HTTPS. Hard-refresh once if an old tab was open before the Service Worker registered.
- **Stop the server**: Press `Ctrl+C` in the terminal running `npm.cmd run watch-party`.
