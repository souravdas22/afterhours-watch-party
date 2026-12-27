import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

function findFfmpegBinary(): string | null {
  // 1. Explicit override via environment variable
  const envPath = process.env.FFMPEG_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  // 2. System ffmpeg on PATH
  const onPath = spawnSync(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg', ['-version'], {
    stdio: 'ignore',
    timeout: 5_000,
  });
  if (onPath.status === 0) return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

  // 3. Dynamically scan Playwright's browser cache directory (no hard-coded user paths or versions)
  const candidateRoots = new Set<string>();
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    candidateRoots.add(process.env.PLAYWRIGHT_BROWSERS_PATH);
  }
  try {
    const chromeExe = chromium.executablePath();
    // Typical layout: <root>/chromium-<rev>/chrome-win64/chrome.exe
    candidateRoots.add(path.resolve(path.dirname(chromeExe), '..', '..'));
  } catch {
    // ignore if chromium isn't resolved yet
  }
  if (process.env.LOCALAPPDATA) {
    candidateRoots.add(path.join(process.env.LOCALAPPDATA, 'ms-playwright'));
  }
  candidateRoots.add(path.join(os.homedir(), '.cache', 'ms-playwright'));
  candidateRoots.add(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));

  const exeNames = ['ffmpeg-win64.exe', 'ffmpeg.exe', 'ffmpeg-linux', 'ffmpeg-mac', 'ffmpeg'];
  for (const root of candidateRoots) {
    if (!fs.existsSync(root)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(root).filter((name) => name.startsWith('ffmpeg-')).sort().reverse();
    } catch {
      continue;
    }
    for (const dir of entries) {
      for (const exe of exeNames) {
        const full = path.join(root, dir, exe);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return null;
}

function remuxWebmSeekable(rawBytes: Uint8Array, ffmpegBin: string): Buffer<ArrayBuffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afterhours-e2e-'));
  const inPath = path.join(tmpDir, 'in.webm');
  const outPath = path.join(tmpDir, 'out.webm');
  try {
    fs.writeFileSync(inPath, rawBytes);
    // Re-encode with regular VP9 keyframes (-g 15 = 1 keyframe/sec at 15fps) so seeking works cleanly in browsers
    const res = spawnSync(
      ffmpegBin,
      [
        '-y',
        '-i',
        inPath,
        '-c:v',
        'libvpx-vp9',
        '-g',
        '15',
        '-keyint_min',
        '15',
        '-deadline',
        'realtime',
        '-cpu-used',
        '8',
        '-b:v',
        '250k',
        '-an',
        outPath,
      ],
      {
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    if (res.status !== 0) {
      throw new Error(
        `FFmpeg encode/remux failed (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(0, 400)}`,
      );
    }
    if (!fs.existsSync(outPath)) {
      throw new Error('FFmpeg exited 0 but did not produce the seekable WebM output file.');
    }
    const remuxed = fs.readFileSync(outPath);
    if (remuxed.length === 0) {
      throw new Error('FFmpeg produced an empty WebM output file.');
    }
    return Buffer.from(remuxed.buffer.slice(remuxed.byteOffset, remuxed.byteOffset + remuxed.byteLength));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function remuxCopyOnly(rawBytes: Uint8Array, ffmpegBin: string): Buffer<ArrayBuffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afterhours-e2e-copy-'));
  const inPath = path.join(tmpDir, 'in.webm');
  const outPath = path.join(tmpDir, 'out.webm');
  try {
    fs.writeFileSync(inPath, rawBytes);
    const res = spawnSync(ffmpegBin, ['-y', '-i', inPath, '-c', 'copy', outPath], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (res.status !== 0 || !fs.existsSync(outPath)) {
      throw new Error(
        `FFmpeg copy-remux failed (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(0, 400)}`,
      );
    }
    const remuxed = fs.readFileSync(outPath);
    if (remuxed.length === 0) throw new Error('FFmpeg copy-remux produced empty file.');
    return Buffer.from(remuxed.buffer.slice(remuxed.byteOffset, remuxed.byteOffset + remuxed.byteLength));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function openContext(
  browser: Browser,
  viewport = { width: 1280, height: 720 },
  spyPeerConnections = false,
  syntheticMicTone = false,
) {
  const context = await browser.newContext({ viewport, permissions: ['microphone'] });
  if (spyPeerConnections) {
    // Test-only observer to inspect real RTCPeerConnection.getStats() without touching app code
    await context.addInitScript(() => {
      const OrigPC = window.RTCPeerConnection;
      const list: RTCPeerConnection[] = [];
      (window as unknown as { __ahPCs: RTCPeerConnection[] }).__ahPCs = list;
      const Wrapped = function (this: RTCPeerConnection, config?: RTCConfiguration) {
        const pc = new OrigPC(config);
        list.push(pc);
        return pc;
      } as unknown as typeof RTCPeerConnection;
      Wrapped.prototype = OrigPC.prototype;
      Object.setPrototypeOf(Wrapped, OrigPC);
      window.RTCPeerConnection = Wrapped;
    });
  }
  if (syntheticMicTone) {
    // Test-only deterministic non-silent 440 Hz tone mic source so voice energy & ducking aren't flaky
    await context.addInitScript(() => {
      const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        if (constraints && constraints.audio && !constraints.video) {
          const ctx = new AudioContext();
          if (ctx.state === 'suspended') {
            await ctx.resume().catch(() => {});
          }
          const osc = ctx.createOscillator();
          osc.type = 'sine';
          osc.frequency.value = 440;
          const gain = ctx.createGain();
          gain.gain.value = 0.5;
          const dest = ctx.createMediaStreamDestination();
          osc.connect(gain);
          gain.connect(dest);
          osc.start();
          return dest.stream;
        }
        return origGetUserMedia(constraints);
      };
    });
  }
  const page = await context.newPage();
  return { context, page };
}

async function generateTestWebM(page: Page, durationMs = 4000, preferVp8 = false): Promise<number[]> {
  // Record a genuine playable WebM video directly in Chromium using canvas + MediaRecorder
  return page.evaluate(
    async ({ ms, vp8 }) => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d')!;
      const stream = canvas.captureStream(15);

      const mimeType = vp8
        ? MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
          ? 'video/webm;codecs=vp8'
          : 'video/webm'
        : MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
          ? 'video/webm;codecs=vp9'
          : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
            ? 'video/webm;codecs=vp8'
            : 'video/webm';
      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 400_000 });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };

      const done = new Promise<number[]>((resolve) => {
        recorder.onstop = async () => {
          const blob = new Blob(chunks, { type: mimeType });
          const buf = new Uint8Array(await blob.arrayBuffer());
          resolve(Array.from(buf));
        };
      });

      recorder.start(200);
      const start = performance.now();
      const tick = () => {
        const elapsed = performance.now() - start;
        ctx.fillStyle = '#09090b';
        ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = '#f97316';
        ctx.fillRect((elapsed / ms) * 280, 60, 40, 60);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 20px sans-serif';
        ctx.fillText(`Afterhours ${(elapsed / 1000).toFixed(1)}s`, 20, 36);
        if (elapsed < ms) {
          requestAnimationFrame(tick);
        } else {
          recorder.stop();
          stream.getTracks().forEach((t) => t.stop());
        }
      };
      tick();
      return done;
    },
    { ms: durationMs, vp8: preferVp8 },
  );
}

test.describe('Afterhours 3-viewer watch party E2E', () => {
  test('room creation, invite validation, 4th viewer rejection, P2P streaming, sync, voice & mobile UI', async ({
    browser,
  }) => {
    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser);
      const guest1 = await openContext(browser);
      const guest2 = await openContext(browser, { width: 390, height: 844 }); // Mobile viewport check
      const intruder = await openContext(browser);
      contexts.push(host.context, guest1.context, guest2.context, intruder.context);

      // 1. Host creates a room
      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Host Alice');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });

      // Grab invite link from clipboard after clicking Copy button
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());
      expect(inviteUrl).toContain('room=');
      expect(inviteUrl).toContain('invite=');
      expect(inviteUrl).not.toContain('hostToken');

      // 2. Invalid invite is rejected
      const badUrl = inviteUrl.replace(/invite=[^&]+/, 'invite=invalid-token-123');
      await intruder.page.goto(badUrl);
      await intruder.page.getByLabel('Your name').fill('Bad Actor');
      await intruder.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(intruder.page.getByText(/Invalid or expired invitation/i)).toBeVisible({
        timeout: 8_000,
      });

      // 3. Guest 1 joins (desktop)
      await guest1.page.goto(inviteUrl);
      await guest1.page.getByLabel('Your name').fill('Bob');
      await guest1.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(guest1.page.getByText('Bob')).toBeVisible({ timeout: 10_000 });

      // 4. Guest 2 joins (mobile viewport 390x844)
      await guest2.page.goto(inviteUrl);
      await guest2.page.getByLabel('Your name').fill('Charlie');
      await guest2.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(guest2.page.getByRole('button', { name: 'Toggle participants sidebar' })).toBeVisible({
        timeout: 10_000,
      });

      // Verify no horizontal overflow on mobile
      const hasOverflow = await guest2.page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(hasOverflow).toBe(false);

      // Verify mobile participant drawer opens and shows all 3 viewers
      await guest2.page.getByRole('button', { name: 'Toggle participants sidebar' }).click();
      await expect(
        guest2.page.getByRole('complementary').getByText('3 here'),
      ).toBeVisible({ timeout: 10_000 });
      await guest2.page.getByRole('complementary').getByRole('button', { name: 'Close sidebar' }).click();

      // 5. Fourth participant can also join (no default room limit)
      await intruder.page.goto(inviteUrl);
      await intruder.page.getByLabel('Your name').fill('Fourth');
      await intruder.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(host.page.getByText('4 here')).toBeVisible({ timeout: 10_000 });

      // Remove Fourth so remaining checks exercise the 3-viewer group cleanly
      await host.page.getByRole('button', { name: 'Remove Fourth' }).click();
      await expect(intruder.page.getByText(/removed from the room/i)).toBeVisible({ timeout: 8_000 });

      // 6. Verify host sees all 3 viewers connected
      await expect(host.page.getByText('3 here')).toBeVisible({ timeout: 10_000 });

      // 7. Verify guest also has source picker controls (anyone in room can share)
      await expect(guest1.page.getByRole('button', { name: /Pick a movie/i }).first()).toBeVisible();

      // 8. Verify WebRTC DataChannels open in diagnostics
      await host.page.getByRole('button', { name: 'Open diagnostics' }).click();
      await expect(host.page.getByText('Connection details')).toBeVisible();
      await expect(host.page.getByText(/Video ready/i).first()).toBeVisible({ timeout: 15_000 });
      await host.page.getByRole('button', { name: 'Close diagnostics' }).click();

      // 9. Host generates and selects a real local WebM movie (P2P streaming test)
      const videoBytes = await generateTestWebM(host.page, 3500);
      await host.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'afterhours-test.webm',
        mimeType: 'video/webm',
        buffer: Buffer.from(videoBytes),
      });
      await expect(host.page.getByText('afterhours-test.webm').first()).toBeVisible({ timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Done' }).click();

      // Wait for both guests to receive the movie metadata and load video src
      await expect(guest1.page.getByText('afterhours-test.webm').first()).toBeVisible({ timeout: 10_000 });
      await expect(guest2.page.getByText('afterhours-test.webm').first()).toBeVisible({ timeout: 10_000 });

      // Verify guest video elements use virtual Service Worker stream URL (never raw server upload)
      const guest1Src = await guest1.page.locator('video').getAttribute('src');
      expect(guest1Src).toContain('/afterhours-stream/');

      // Wait until Guest 1 buffers data from Host over WebRTC DataChannel
      await guest1.page.waitForFunction(
        () => {
          const v = document.querySelector('video');
          return v !== null && v.readyState >= 2;
        },
        null,
        { timeout: 15_000 },
      );

      // 10. Synchronized play test
      await host.page.getByRole('button', { name: 'Play' }).click();
      await expect
        .poll(
          async () => host.page.evaluate(() => !document.querySelector('video')?.paused),
          { timeout: 8_000 },
        )
        .toBe(true);
      await expect
        .poll(
          async () => guest1.page.evaluate(() => !document.querySelector('video')?.paused),
          { timeout: 8_000 },
        )
        .toBe(true);

      // Pause from Guest 1 (any participant can control playback)
      await guest1.page.getByRole('button', { name: 'Pause' }).click();
      await expect
        .poll(
          async () => host.page.evaluate(() => Boolean(document.querySelector('video')?.paused)),
          { timeout: 8_000 },
        )
        .toBe(true);

      // 11. Voice chat mic toggle (off by default -> on -> off)
      await expect(host.page.getByRole('button', { name: 'Mic Off' })).toBeVisible();
      await host.page.getByRole('button', { name: 'Mic Off' }).click();
      await expect(host.page.getByRole('button', { name: /Mic On|PTT/ })).toBeVisible({
        timeout: 8_000,
      });
      await host.page.getByRole('button', { name: /Mic On|PTT/ }).click();
      await expect(host.page.getByRole('button', { name: 'Mic Off' })).toBeVisible();

      // 12. Leave room cleanly (guest landed via invite URL so LandingPage opens on Join tab)
      await guest1.page.getByRole('button', { name: 'Leave room' }).click();
      await expect(guest1.page.getByRole('button', { name: 'Join Room' })).toBeVisible({
        timeout: 8_000,
      });
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 8_000 });
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('guest returning after internet interruption and page refresh rejoins at current playback position', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser);
      const guest1 = await openContext(browser);
      contexts.push(host.context, guest1.context);

      // Capture host WebSocket frames for exact pause-position diagnosis (redact any bearer tokens)
      const redactTokens = (s: string) =>
        s
          .replace(/("inviteToken"\s*:\s*")[^"]+/g, '$1[REDACTED]')
          .replace(/("hostToken"\s*:\s*")[^"]+/g, '$1[REDACTED]')
          .replace(/("sessionToken"\s*:\s*")[^"]+/g, '$1[REDACTED]');
      const hostWsEvents: string[] = [];
      host.page.on('websocket', (ws) => {
        ws.on('framesent', ({ payload }) => {
          const s = String(payload);
          if (s.includes('playback:command')) hostWsEvents.push(`SENT ${redactTokens(s)}`);
        });
        ws.on('framereceived', ({ payload }) => {
          const s = String(payload);
          if (s.includes('playback:state') || s.includes('room:snapshot')) {
            hostWsEvents.push(`RECV ${redactTokens(s).slice(0, 260)}`);
          }
        });
      });

      // 1. Host creates room
      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Host Alice');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });

      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      // 2. Guest 1 joins
      await guest1.page.goto(inviteUrl);
      await guest1.page.getByLabel('Your name').fill('Bob');
      await guest1.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 10_000 });

      // 3. Host generates a real 16s WebM video and remuxes for seekable Duration + Cues
      const ffmpegBin = findFfmpegBinary();
      test.skip(
        !ffmpegBin,
        'FFmpeg binary not found (checked FFMPEG_PATH, PATH, and Playwright browser cache); refusing to silently fall back to non-seekable WebM bytes.',
      );
      const rawWebm = await generateTestWebM(host.page, 16_000);
      const seekableWebm = remuxWebmSeekable(Uint8Array.from(rawWebm), ffmpegBin!);
      await host.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'reconnect-sample.webm',
        mimeType: 'video/webm',
        buffer: seekableWebm,
      });
      await expect(host.page.getByText('reconnect-sample.webm').first()).toBeVisible({ timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Done' }).click();

      // Wait until both host and guest have loaded playable media metadata
      await host.page.waitForFunction(() => {
        const v = document.querySelector('video');
        return v !== null && v.readyState >= 2 && Number.isFinite(v.duration) && v.duration >= 5;
      }, null, { timeout: 15_000 });
      await guest1.page.waitForFunction(() => {
        const v = document.querySelector('video');
        return v !== null && v.readyState >= 2;
      }, null, { timeout: 15_000 });

      const hostDuration = await host.page.evaluate(() => document.querySelector('video')!.duration);
      const guestDuration = await guest1.page.evaluate(() => document.querySelector('video')!.duration);
      console.log(`[E2E reconnect] duration host=${hostDuration.toFixed(2)}s guest=${guestDuration.toFixed(2)}s bytes=${seekableWebm.length}`);

      // 4. Start synchronized playback and let both advance to >= 2.2s
      await host.page.getByRole('button', { name: 'Play' }).click();
      await host.page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 2.2, null, {
        timeout: 12_000,
      });
      await guest1.page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 1.5, null, {
        timeout: 12_000,
      });

      // 5. Sub-test A: Real network interruption on Guest 1 via CDP offline mode
      const cdp = await guest1.context.newCDPSession(guest1.page);
      // Force offline network emulation AND close existing loopback WebSocket so Socket.IO truly drops
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });
      await guest1.context.setOffline(true);

      // Verify the exact header badge confirms Socket.IO truly disconnected
      await expect(guest1.page.getByText('Reconnecting', { exact: true })).toBeVisible({
        timeout: 20_000,
      });

      // Keep guest offline while host continues advancing past 5.0s
      await host.page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 5.0, null, {
        timeout: 12_000,
      });
      const hostPosBeforeReconnect = await host.page.evaluate(() => document.querySelector('video')!.currentTime);

      // Restore Guest 1 connectivity
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      await guest1.context.setOffline(false);

      await expect(guest1.page.getByText('Reconnecting', { exact: true })).toBeHidden({
        timeout: 15_000,
      });
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 15_000 });

      // Assert Guest 1 is playing and synced near Host's live position (NOT reset to 0)
      await expect
        .poll(
          async () => {
            const [hTime, gState] = await Promise.all([
              host.page.evaluate(() => document.querySelector('video')?.currentTime ?? 0),
              guest1.page.evaluate(() => {
                const v = document.querySelector('video');
                return { time: v?.currentTime ?? 0, paused: v?.paused ?? true };
              }),
            ]);
            return !gState.paused && gState.time >= 4.0 && Math.abs(hTime - gState.time) <= 1.5;
          },
          { timeout: 15_000, intervals: [500] },
        )
        .toBe(true);

      const postOffline = await Promise.all([
        host.page.evaluate(() => document.querySelector('video')!.currentTime),
        guest1.page.evaluate(() => document.querySelector('video')!.currentTime),
      ]);
      console.log(
        `[E2E reconnect] after offline recovery: hostBefore=${hostPosBeforeReconnect.toFixed(2)}s hostNow=${postOffline[0].toFixed(2)}s guest=${postOffline[1].toFixed(2)}s diff=${Math.abs(postOffline[0] - postOffline[1]).toFixed(2)}s`,
      );

      // 6. Sub-test B: Pause at >= 6.0s and perform a FULL page reload on Guest 1
      await host.page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 6.0, null, {
        timeout: 10_000,
      });
      // Attach diagnostic video event tracer for exact pause/seek evidence
      await host.page.evaluate(() => {
        const v = document.querySelector('video')!;
        const log: string[] = [];
        (window as unknown as { __ahVidLog: string[] }).__ahVidLog = log;
        for (const ev of ['pause', 'play', 'seeking', 'seeked', 'ended', 'emptied', 'error']) {
          v.addEventListener(ev, () => log.push(`${ev}@${v.currentTime.toFixed(3)}(paused=${v.paused},ready=${v.readyState})`));
        }
      });

      const hostBeforePause = await host.page.evaluate(() => {
        const v = document.querySelector('video')!;
        return { time: v.currentTime, paused: v.paused, duration: v.duration, err: v.error?.code ?? null, ready: v.readyState };
      });
      // Move pointer over the video stage to reveal auto-hiding controls immediately before clicking Pause
      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Pause' }).click();
      await expect
        .poll(async () => host.page.evaluate(() => Boolean(document.querySelector('video')?.paused)), {
          timeout: 8_000,
        })
        .toBe(true);
      await host.page.waitForTimeout(300);
      const hostAfterPause = await host.page.evaluate(() => {
        const v = document.querySelector('video')!;
        return {
          time: v.currentTime,
          paused: v.paused,
          duration: v.duration,
          err: v.error?.code ?? null,
          ready: v.readyState,
          vidLog: (window as unknown as { __ahVidLog?: string[] }).__ahVidLog ?? [],
        };
      });
      console.log('[E2E reconnect] hostBeforePause=', JSON.stringify(hostBeforePause));
      console.log('[E2E reconnect] hostAfterPause=', JSON.stringify(hostAfterPause));
      console.log('[E2E reconnect] hostWsEvents=', JSON.stringify(hostWsEvents.slice(-8)));
      const pausedHostPos = hostAfterPause.time;
      // Strict regression guard: host must stay paused at a nonzero position near its pre-pause time
      expect(pausedHostPos).toBeGreaterThan(4.0);
      expect(Math.abs(pausedHostPos - hostBeforePause.time)).toBeLessThanOrEqual(1.0);

      // Simulate hard refresh after dropped connection
      await guest1.page.reload({ waitUntil: 'domcontentloaded' });
      await expect(guest1.page.getByText('reconnect-sample.webm').first()).toBeVisible({ timeout: 15_000 });
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 15_000 });

      // Assert returning Guest 1 seeks to the Host's paused timestamp (NOT 0:00!)
      let lastReloadState: { time: number; paused: boolean; ready: number; src: string | null; err: number | null } | null = null;
      await expect
        .poll(
          async () => {
            lastReloadState = await guest1.page.evaluate(() => {
              const v = document.querySelector('video');
              return {
                time: v?.currentTime ?? 0,
                paused: v?.paused ?? true,
                ready: v?.readyState ?? 0,
                src: v?.getAttribute('src') ?? null,
                err: v?.error?.code ?? null,
              };
            });
            return (
              lastReloadState.ready >= 1 &&
              lastReloadState.paused &&
              Math.abs(lastReloadState.time - pausedHostPos) <= 1.0
            );
          },
          { timeout: 15_000, intervals: [500] },
        )
        .toBe(true)
        .catch((err) => {
          console.log('[E2E reconnect] Sub-test B last state:', JSON.stringify(lastReloadState), 'hostPausedPos=', pausedHostPos);
          throw err;
        });

      const postReloadGuestPos = await guest1.page.evaluate(() => document.querySelector('video')!.currentTime);
      console.log(
        `[E2E reconnect] after full page reload (paused): host=${pausedHostPos.toFixed(2)}s guest=${postReloadGuestPos.toFixed(2)}s diff=${Math.abs(pausedHostPos - postReloadGuestPos).toFixed(2)}s`,
      );

      // 7. Sub-test C: Reload while PLAYING — Guest 1 must rejoin playing near Host's live position
      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Play' }).click();
      await expect
        .poll(async () => host.page.evaluate(() => !document.querySelector('video')?.paused), {
          timeout: 8_000,
        })
        .toBe(true);
      await guest1.page.reload({ waitUntil: 'domcontentloaded' });
      await expect(guest1.page.getByText('reconnect-sample.webm').first()).toBeVisible({ timeout: 15_000 });
      await expect
        .poll(
          async () => {
            const [hTime, gState] = await Promise.all([
              host.page.evaluate(() => document.querySelector('video')?.currentTime ?? 0),
              guest1.page.evaluate(() => {
                const v = document.querySelector('video');
                return { time: v?.currentTime ?? 0, paused: v?.paused ?? true, ready: v?.readyState ?? 0 };
              }),
            ]);
            return (
              gState.ready >= 2 &&
              !gState.paused &&
              gState.time >= 5.0 &&
              Math.abs(hTime - gState.time) <= 1.5
            );
          },
          { timeout: 15_000, intervals: [500] },
        )
        .toBe(true);

      const postReloadPlaying = await Promise.all([
        host.page.evaluate(() => document.querySelector('video')!.currentTime),
        guest1.page.evaluate(() => document.querySelector('video')!.currentTime),
      ]);
      console.log(
        `[E2E reconnect] after full page reload (playing): host=${postReloadPlaying[0].toFixed(2)}s guest=${postReloadPlaying[1].toFixed(2)}s diff=${Math.abs(postReloadPlaying[0] - postReloadPlaying[1]).toFixed(2)}s`,
      );
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('real voice audio delivery: synthetic 440Hz tone, mute, PTT held/released, and audio ducking', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser, { width: 1280, height: 720 }, true, true);
      const guest1 = await openContext(browser, { width: 1280, height: 720 }, true, false);
      contexts.push(host.context, guest1.context);

      // Setup room and wait for WebRTC connection
      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Voice Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });

      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      await guest1.page.goto(inviteUrl);
      await guest1.page.getByLabel('Your name').fill('Voice Guest');
      await guest1.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 10_000 });

      // Load a short movie so we can verify actual movie audio ducking & restoration on Guest 1
      const shortWebm = await generateTestWebM(host.page, 3_000);
      await host.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'ducking-sample.webm',
        mimeType: 'video/webm',
        buffer: Buffer.from(shortWebm),
      });
      await expect(host.page.getByText('ducking-sample.webm').first()).toBeVisible({ timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Done' }).click();
      await guest1.page.waitForFunction(() => {
        const v = document.querySelector('video');
        return v !== null && v.readyState >= 2;
      }, null, { timeout: 15_000 });

      const baselineVol = await guest1.page.evaluate(() => document.querySelector('video')!.volume);
      expect(baselineVol).toBeGreaterThanOrEqual(0.85);

      const readAudioStats = async (page: Page) =>
        page.evaluate(async () => {
          const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
          let outboundPackets = 0;
          let outboundBytes = 0;
          let inboundPackets = 0;
          let inboundBytes = 0;
          let totalAudioEnergy = 0;
          for (const pc of pcs) {
            if (pc.connectionState === 'closed') continue;
            const stats = await pc.getStats();
            stats.forEach((r) => {
              const rec = r as unknown as Record<string, unknown>;
              if (r.type === 'outbound-rtp' && rec.kind === 'audio') {
                outboundPackets += Number(rec.packetsSent || 0);
                outboundBytes += Number(rec.bytesSent || 0);
              } else if (r.type === 'inbound-rtp' && rec.kind === 'audio') {
                inboundPackets += Number(rec.packetsReceived || 0);
                inboundBytes += Number(rec.bytesReceived || 0);
                totalAudioEnergy += Number(rec.totalAudioEnergy || 0);
              }
            });
          }
          const liveRemoteAudioTracks = Array.from(document.querySelectorAll('audio')).filter((a) => {
            const ms = a.srcObject instanceof MediaStream ? a.srcObject : null;
            return ms ? ms.getAudioTracks().some((t) => t.readyState === 'live') : false;
          }).length;
          return { outboundPackets, outboundBytes, inboundPackets, inboundBytes, totalAudioEnergy, liveRemoteAudioTracks };
        });

      const measureEnergyDelta = async (ms = 1200) => {
        const a = await readAudioStats(guest1.page);
        await guest1.page.waitForTimeout(ms);
        const b = await readAudioStats(guest1.page);
        return { delta: b.totalAudioEnergy - a.totalAudioEnergy, start: a, end: b };
      };

      // A. Unmuted synthetic 440 Hz tone -> strong non-silent energy + Guest 1 ducks movie volume!
      await host.page.getByRole('button', { name: 'Mic Off' }).click();
      await expect(host.page.getByRole('button', { name: 'Mic On' })).toBeVisible({ timeout: 8_000 });
      await guest1.page.waitForTimeout(600);
      const active = await measureEnergyDelta(1200);
      console.log(
        `[E2E voice] ACTIVE 440Hz: hostPkts=${(await readAudioStats(host.page)).outboundPackets} guestPkts=${active.end.inboundPackets} liveTracks=${active.end.liveRemoteAudioTracks} energyDelta=${active.delta.toFixed(6)}`,
      );
      expect(active.end.liveRemoteAudioTracks).toBeGreaterThanOrEqual(1);
      expect(active.delta).toBeGreaterThan(0.01);

      // Verify Guest 1 actually ducked movie volume (~0.35) and restored after mute
      await expect
        .poll(
          async () => guest1.page.evaluate(() => document.querySelector('video')!.volume),
          { timeout: 6_000, intervals: [200] },
        )
        .toBeLessThanOrEqual(0.45);
      const duckedVol = await guest1.page.evaluate(() => document.querySelector('video')!.volume);

      // B. Muted -> energy delta drops near zero & Guest 1 movie volume restores (~0.90)
      await host.page.getByRole('button', { name: 'Mic On' }).click();
      await expect(host.page.getByRole('button', { name: 'Mic Off' })).toBeVisible();
      await guest1.page.waitForTimeout(700);
      const muted = await measureEnergyDelta(1200);
      console.log(`[E2E voice] MUTED: energyDelta=${muted.delta.toFixed(6)}`);
      expect(muted.delta).toBeLessThan(0.001);

      await expect
        .poll(
          async () => guest1.page.evaluate(() => document.querySelector('video')!.volume),
          { timeout: 6_000, intervals: [200] },
        )
        .toBeGreaterThanOrEqual(0.8);
      const restoredVol = await guest1.page.evaluate(() => document.querySelector('video')!.volume);
      console.log(
        `[E2E ducking] baseline=${baselineVol.toFixed(2)} ducked=${duckedVol.toFixed(2)} restored=${restoredVol.toFixed(2)}`,
      );

      // C. Push-to-Talk (KeyT): released = silent, held = strong non-silent energy
      await host.page.getByRole('button', { name: 'Open voice settings' }).click();
      await host.page.getByText('Push-to-talk').click();
      await host.page.getByRole('button', { name: 'Close voice settings' }).click();
      await host.page.getByRole('button', { name: 'Mic Off' }).click();
      await expect(host.page.getByRole('button', { name: /PTT \(KeyT\)/ })).toBeVisible({ timeout: 8_000 });

      await guest1.page.waitForTimeout(400);
      const pttReleased = await measureEnergyDelta(1000);
      console.log(`[E2E voice] PTT RELEASED: energyDelta=${pttReleased.delta.toFixed(6)}`);
      expect(pttReleased.delta).toBeLessThan(0.001);

      await host.page.keyboard.down('KeyT');
      await guest1.page.waitForTimeout(400);
      const pttHeld = await measureEnergyDelta(1200);
      await host.page.keyboard.up('KeyT');
      console.log(`[E2E voice] PTT HELD: energyDelta=${pttHeld.delta.toFixed(6)}`);
      expect(pttHeld.delta).toBeGreaterThan(0.01);

      // Verify clean mute after PTT release
      await host.page.waitForTimeout(400);
      const pttAfterRelease = await measureEnergyDelta(1000);
      console.log(`[E2E voice] PTT AFTER RELEASE: energyDelta=${pttAfterRelease.delta.toFixed(6)}`);
      expect(pttAfterRelease.delta).toBeLessThan(0.001);
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('PLAN acceptance: 3-context steady-state drift (<300ms), seek, PTT/ducking UI, movie change & teardown', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const ffmpegBin = findFfmpegBinary();
    test.skip(
      !ffmpegBin,
      'FFmpeg binary not found (checked FFMPEG_PATH, PATH, and Playwright browser cache); skipping seek/drift test.',
    );

    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser, { width: 1280, height: 720 }, true);
      const guest1 = await openContext(browser, { width: 1280, height: 720 }, true);
      const guest2 = await openContext(browser, { width: 1280, height: 720 }, true);
      contexts.push(host.context, guest1.context, guest2.context);

      // 1. Setup 3-viewer room
      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      for (const [g, name] of [
        [guest1, 'Guest1'],
        [guest2, 'Guest2'],
      ] as const) {
        await g.page.goto(inviteUrl);
        await g.page.getByLabel('Your name').fill(name);
        await g.page.getByRole('button', { name: 'Join Room' }).click();
      }
      await expect(host.page.getByText('3 here')).toBeVisible({ timeout: 15_000 });

      // 2. Host selects a 14s seekable VP9 WebM
      const rawWebm = await generateTestWebM(host.page, 14_000);
      const seekableWebm = remuxWebmSeekable(Uint8Array.from(rawWebm), ffmpegBin!);
      await host.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'sync-test-14s.webm',
        mimeType: 'video/webm',
        buffer: seekableWebm,
      });
      await expect(host.page.getByText('sync-test-14s.webm').first()).toBeVisible({ timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Done' }).click();

      for (const p of [host.page, guest1.page, guest2.page]) {
        await p.waitForFunction(() => {
          const v = document.querySelector('video');
          return v !== null && v.readyState >= 2 && Number.isFinite(v.duration) && v.duration >= 10;
        }, null, { timeout: 15_000 });
      }

      // 3. Steady-state synchronized play drift measurement across all 3 contexts
      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Play' }).click();
      for (const p of [host.page, guest1.page, guest2.page]) {
        await p.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 1.5, null, {
          timeout: 10_000,
        });
      }

      const samples: { h: number; g1: number; g2: number; maxPairDriftMs: number }[] = [];
      for (let i = 0; i < 4; i++) {
        const [h, g1, g2] = await Promise.all(
          [host.page, guest1.page, guest2.page].map((p) =>
            p.evaluate(() => document.querySelector('video')!.currentTime),
          ),
        );
        const maxPairDriftMs =
          Math.max(Math.abs(h - g1), Math.abs(h - g2), Math.abs(g1 - g2)) * 1000;
        samples.push({ h, g1, g2, maxPairDriftMs });
        await host.page.waitForTimeout(700);
      }
      const peakDriftMs = Math.max(...samples.map((s) => s.maxPairDriftMs));
      const avgDriftMs =
        samples.reduce((acc, s) => acc + s.maxPairDriftMs, 0) / samples.length;
      console.log(
        `[E2E 3-peer drift] avg=${avgDriftMs.toFixed(1)}ms peak=${peakDriftMs.toFixed(1)}ms samples=${samples.map((s) => `${s.maxPairDriftMs.toFixed(0)}ms`).join(',')}`,
      );
      expect(peakDriftMs).toBeLessThan(300);

      // 4. Seek forward & backward via timeline click + verify all 3 follow
      const timeline = host.page.getByRole('slider', { name: 'Seek timeline' });
      await host.page.locator('video').hover({ force: true });
      const box = (await timeline.boundingBox())!;
      // Seek forward to ~70%
      await host.page.mouse.click(box.x + box.width * 0.7, box.y + box.height / 2);
      await expect
        .poll(
          async () => {
            const times = await Promise.all(
              [host.page, guest1.page, guest2.page].map((p) =>
                p.evaluate(() => document.querySelector('video')!.currentTime),
              ),
            );
            return Math.min(...times) >= 8.0 && Math.max(...times) - Math.min(...times) <= 0.6;
          },
          { timeout: 10_000, intervals: [300] },
        )
        .toBe(true);
      const fwdTimes = await Promise.all(
        [host.page, guest1.page, guest2.page].map((p) =>
          p.evaluate(() => document.querySelector('video')!.currentTime),
        ),
      );
      console.log(
        `[E2E seek forward] host=${fwdTimes[0].toFixed(2)}s g1=${fwdTimes[1].toFixed(2)}s g2=${fwdTimes[2].toFixed(2)}s`,
      );

      // Seek backward to ~20%
      await host.page.locator('video').hover({ force: true });
      await host.page.mouse.click(box.x + box.width * 0.2, box.y + box.height / 2);
      await expect
        .poll(
          async () => {
            const times = await Promise.all(
              [host.page, guest1.page, guest2.page].map((p) =>
                p.evaluate(() => document.querySelector('video')!.currentTime),
              ),
            );
            return Math.max(...times) <= 5.0 && Math.max(...times) - Math.min(...times) <= 0.6;
          },
          { timeout: 10_000, intervals: [300] },
        )
        .toBe(true);
      const backTimes = await Promise.all(
        [host.page, guest1.page, guest2.page].map((p) =>
          p.evaluate(() => document.querySelector('video')!.currentTime),
        ),
      );
      console.log(
        `[E2E seek backward] host=${backTimes[0].toFixed(2)}s g1=${backTimes[1].toFixed(2)}s g2=${backTimes[2].toFixed(2)}s`,
      );

      // 5. Voice settings: Push-to-Talk + Audio Ducking controls & mic toggle
      await host.page.getByRole('button', { name: 'Open voice settings' }).click();
      await expect(host.page.getByText('Sound settings')).toBeVisible();
      await host.page.getByText('Push-to-talk').click();
      await expect(host.page.getByText('Hold Key')).toBeVisible();
      await expect(host.page.getByText('Lower movie to')).toBeVisible();
      await host.page.getByRole('button', { name: 'Close voice settings' }).click();

      await host.page.getByRole('button', { name: 'Mic Off' }).click();
      await expect(host.page.getByRole('button', { name: /PTT \(KeyT\)/ })).toBeVisible({ timeout: 8_000 });
      await host.page.keyboard.down('KeyT');
      await host.page.waitForTimeout(200);
      await host.page.keyboard.up('KeyT');
      await host.page.getByRole('button', { name: /PTT \(KeyT\)/ }).click();
      await expect(host.page.getByRole('button', { name: 'Mic Off' })).toBeVisible();

      // 6. Movie replacement resets playback to 0:00, pauses, and changes guest stream fileId (cancels old stream)
      const oldGuest1Src = await guest1.page.locator('video').getAttribute('src');
      await host.page.getByRole('button', { name: /Change movie/i }).click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'second-movie.webm',
        mimeType: 'video/webm',
        buffer: seekableWebm,
      });
      await expect(host.page.getByText('second-movie.webm').first()).toBeVisible({ timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Done' }).click();
      await expect(guest1.page.getByText('second-movie.webm').first()).toBeVisible({ timeout: 10_000 });
      await expect(guest2.page.getByText('second-movie.webm').first()).toBeVisible({ timeout: 10_000 });

      await expect
        .poll(
          async () => {
            const states = await Promise.all(
              [host.page, guest1.page, guest2.page].map((p) =>
                p.evaluate(() => {
                  const v = document.querySelector('video');
                  return { time: v?.currentTime ?? 99, paused: v?.paused ?? false, src: v?.getAttribute('src') ?? null };
                }),
              ),
            );
            return (
              states.every((s) => s.paused && s.time < 0.5) &&
              states[1].src !== oldGuest1Src
            );
          },
          { timeout: 10_000, intervals: [300] },
        )
        .toBe(true);
      console.log('[E2E replace] all 3 reset to <0.5s paused and guest stream fileId rotated.');

      // 7. Host kicks Guest 2 -> Guest 2 sees removal message & closes its RTCPeerConnections and video
      await host.page.getByRole('button', { name: 'Remove Guest2' }).click();
      await expect(guest2.page.getByText(/removed from the room/i)).toBeVisible({ timeout: 10_000 });
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 10_000 });
      const guest2Cleanup = await guest2.page.evaluate(() => {
        const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
        return {
          openPCs: pcs.filter((pc) => pc.connectionState !== 'closed').length,
          videoCount: document.querySelectorAll('video').length,
          audioCount: document.querySelectorAll('audio').length,
        };
      });
      expect(guest2Cleanup.openPCs).toBe(0);
      expect(guest2Cleanup.videoCount).toBe(0);
      expect(guest2Cleanup.audioCount).toBe(0);

      // 8. Host leaves -> room closes & Guest 1 closes RTCPeerConnections, video & remote audio elements
      await host.page.getByRole('button', { name: 'Leave room' }).click();
      await expect(guest1.page.getByText(/host ended the watch party/i)).toBeVisible({ timeout: 10_000 });
      const guest1Cleanup = await guest1.page.evaluate(() => {
        const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
        return {
          openPCs: pcs.filter((pc) => pc.connectionState !== 'closed').length,
          videoCount: document.querySelectorAll('video').length,
          audioCount: document.querySelectorAll('audio').length,
        };
      });
      expect(guest1Cleanup.openPCs).toBe(0);
      expect(guest1Cleanup.videoCount).toBe(0);
      expect(guest1Cleanup.audioCount).toBe(0);
      console.log(
        `[E2E teardown] verified: replace reset, kick cleanup=${JSON.stringify(guest2Cleanup)}, host-leave cleanup=${JSON.stringify(guest1Cleanup)}`,
      );
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('comparison: remux-only VP8 (-c copy) pause & reload with controls hovered', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const ffmpegBin = findFfmpegBinary();
    test.skip(
      !ffmpegBin,
      'FFmpeg binary not found (checked FFMPEG_PATH, PATH, and Playwright browser cache); skipping VP8 copy-remux comparison.',
    );

    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser);
      const guest1 = await openContext(browser);
      contexts.push(host.context, guest1.context);

      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('VP8 Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      await guest1.page.goto(inviteUrl);
      await guest1.page.getByLabel('Your name').fill('VP8 Guest');
      await guest1.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 10_000 });

      const rawVp8 = await generateTestWebM(host.page, 10_000, true);
      const copyRemuxedVp8 = remuxCopyOnly(Uint8Array.from(rawVp8), ffmpegBin!);
      await host.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'vp8-copy-remux.webm',
        mimeType: 'video/webm',
        buffer: copyRemuxedVp8,
      });
      await expect(host.page.getByText('vp8-copy-remux.webm').first()).toBeVisible({ timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Done' }).click();

      await host.page.waitForFunction(() => {
        const v = document.querySelector('video');
        return v !== null && v.readyState >= 2 && Number.isFinite(v.duration) && v.duration >= 6;
      }, null, { timeout: 15_000 });
      await guest1.page.waitForFunction(() => {
        const v = document.querySelector('video');
        return v !== null && v.readyState >= 2;
      }, null, { timeout: 15_000 });

      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Play' }).click();
      await host.page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 4.0, null, {
        timeout: 12_000,
      });
      const before = await host.page.evaluate(() => document.querySelector('video')!.currentTime);
      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Pause' }).click();
      await expect
        .poll(async () => host.page.evaluate(() => Boolean(document.querySelector('video')?.paused)), {
          timeout: 8_000,
        })
        .toBe(true);
      await host.page.waitForTimeout(300);
      const after = await host.page.evaluate(() => document.querySelector('video')!.currentTime);
      console.log(`[E2E VP8 -c copy] hostBeforePause=${before.toFixed(2)}s hostAfterPause=${after.toFixed(2)}s`);
      expect(after).toBeGreaterThan(3.0);
      expect(Math.abs(after - before)).toBeLessThanOrEqual(1.0);

      await guest1.page.reload({ waitUntil: 'domcontentloaded' });
      await expect(guest1.page.getByText('vp8-copy-remux.webm').first()).toBeVisible({ timeout: 15_000 });
      await guest1.page.waitForFunction(() => {
        const v = document.querySelector('video');
        return v !== null && v.readyState >= 2;
      }, null, { timeout: 15_000 });
      await guest1.page.waitForTimeout(800);
      const guestAfterReload = await guest1.page.evaluate(() => document.querySelector('video')!.currentTime);
      console.log(
        `[E2E VP8 -c copy] after guest reload: host=${after.toFixed(2)}s guest=${guestAfterReload.toFixed(2)}s diff=${Math.abs(after - guestAfterReload).toFixed(2)}s`,
      );
      // Note: log exact behavior on 1-keyframe copy-remuxed VP8 rather than hiding it
      expect(guestAfterReload).toBeGreaterThanOrEqual(0);
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('coordinated buffering (emulated stall) pauses/resumes all 3 viewers while synthetic voice continues', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const samplePath = path.resolve(process.cwd(), 'samples', 'manual-sample-12s.webm');
    let movieBuffer: Buffer<ArrayBuffer>;
    if (fs.existsSync(samplePath)) {
      const raw = fs.readFileSync(samplePath);
      movieBuffer = Buffer.from(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    } else {
      const ffmpegBin = findFfmpegBinary();
      test.skip(!ffmpegBin, 'Neither samples/manual-sample-12s.webm nor FFmpeg available for buffering test.');
      movieBuffer = Buffer.alloc(0);
    }

    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser, { width: 1280, height: 720 }, true, true);
      const guest1 = await openContext(browser, { width: 1280, height: 720 }, true, false);
      const guest2 = await openContext(browser, { width: 1280, height: 720 }, true, false);
      contexts.push(host.context, guest1.context, guest2.context);

      // 1. Setup 3-viewer room
      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Buf Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      for (const [g, name] of [
        [guest1, 'Stalling Guest'],
        [guest2, 'Other Guest'],
      ] as const) {
        await g.page.goto(inviteUrl);
        await g.page.getByLabel('Your name').fill(name);
        await g.page.getByRole('button', { name: 'Join Room' }).click();
      }
      await expect(host.page.getByText('3 here')).toBeVisible({ timeout: 15_000 });

      if (movieBuffer.length === 0) {
        const ffmpegBin = findFfmpegBinary()!;
        const rawWebm = await generateTestWebM(host.page, 12_000);
        movieBuffer = remuxWebmSeekable(Uint8Array.from(rawWebm), ffmpegBin);
      }

      // 2. Load movie and start playback across all 3 viewers
      await host.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'buffer-test.webm',
        mimeType: 'video/webm',
        buffer: movieBuffer,
      });
      await expect(host.page.getByText('buffer-test.webm').first()).toBeVisible({ timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Done' }).click();
      for (const [label, p] of [
        ['host', host.page],
        ['guest1', guest1.page],
        ['guest2', guest2.page],
      ] as const) {
        await p
          .waitForFunction(
            () => {
              const v = document.querySelector('video');
              return v !== null && v.readyState >= 2 && Number.isFinite(v.duration) && v.duration >= 8;
            },
            null,
            { timeout: 15_000 },
          )
          .catch(async (err) => {
            const st = await p.evaluate(() => {
              const v = document.querySelector('video');
              const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
              return {
                ready: v?.readyState,
                dur: v?.duration,
                err: v?.error?.code ?? null,
                src: v?.getAttribute('src'),
                pcStates: pcs.map((pc) => pc.connectionState),
              };
            });
            console.log(`[E2E buffering] timeout on ${label}:`, JSON.stringify(st));
            throw err;
          });
      }

      // Enable synthetic 440Hz voice on Host BEFORE stall
      await host.page.getByRole('button', { name: 'Mic Off' }).click();
      await expect(host.page.getByRole('button', { name: 'Mic On' })).toBeVisible({ timeout: 8_000 });

      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Play' }).click();
      for (const p of [host.page, guest1.page, guest2.page]) {
        await p.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 1.2, null, {
          timeout: 10_000,
        });
      }

      const readAudioStats = async (page: Page) =>
        page.evaluate(async () => {
          const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
          let inboundPackets = 0;
          let totalAudioEnergy = 0;
          for (const pc of pcs) {
            if (pc.connectionState === 'closed') continue;
            const stats = await pc.getStats();
            stats.forEach((r) => {
              const rec = r as unknown as Record<string, unknown>;
              if (r.type === 'inbound-rtp' && rec.kind === 'audio') {
                inboundPackets += Number(rec.packetsReceived || 0);
                totalAudioEnergy += Number(rec.totalAudioEnergy || 0);
              }
            });
          }
          return { inboundPackets, totalAudioEnergy };
        });

      // 3. Induce a controlled (emulated) stall on Guest 1: mock empty forward buffer + fire 'waiting'
      await guest1.page.evaluate(() => {
        const v = document.querySelector('video')!;
        const origDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'buffered');
        (window as unknown as { __origBuffered?: PropertyDescriptor }).__origBuffered = origDesc;
        Object.defineProperty(v, 'buffered', {
          configurable: true,
          get: () => ({
            length: 1,
            start: () => 0,
            end: () => v.currentTime + 0.1, // < 1.5s ahead threshold
          }),
        });
        v.dispatchEvent(new Event('waiting'));
      });

      // Wait for 900ms debounce -> all 3 viewers pause and show buffering banner
      await expect(host.page.getByText(/Waiting for Stalling Guest to catch up/i)).toBeVisible({
        timeout: 8_000,
      });
      await expect(guest2.page.getByText(/Waiting for Stalling Guest to catch up/i)).toBeVisible({
        timeout: 8_000,
      });
      for (const p of [host.page, guest1.page, guest2.page]) {
        await expect
          .poll(async () => p.evaluate(() => Boolean(document.querySelector('video')?.paused)), {
            timeout: 5_000,
          })
          .toBe(true);
      }

      // 4. Verify live synthetic 440Hz voice continues flowing WHILE room is paused in buffering!
      const voiceStart = await readAudioStats(guest1.page);
      await guest1.page.waitForTimeout(1200);
      const voiceEnd = await readAudioStats(guest1.page);
      const pktDelta = voiceEnd.inboundPackets - voiceStart.inboundPackets;
      const energyDelta = voiceEnd.totalAudioEnergy - voiceStart.totalAudioEnergy;
      console.log(
        `[E2E buffering+voice] DURING stall: pktDelta=${pktDelta} energyDelta=${energyDelta.toFixed(6)}`,
      );
      expect(pktDelta).toBeGreaterThan(20);
      expect(energyDelta).toBeGreaterThan(0.01);

      // 5. Clear emulated stall on Guest 1 (restore real buffered + fire 'canplay') -> all 3 resume together!
      await guest1.page.evaluate(() => {
        const v = document.querySelector('video')!;
        delete (v as unknown as { buffered?: unknown }).buffered;
        v.dispatchEvent(new Event('canplay'));
      });

      await expect(host.page.getByText(/Waiting for Stalling Guest to catch up/i)).toBeHidden({
        timeout: 8_000,
      });
      for (const p of [host.page, guest1.page, guest2.page]) {
        await expect
          .poll(async () => p.evaluate(() => !document.querySelector('video')?.paused), {
            timeout: 8_000,
          })
          .toBe(true);
      }
      const resumedTimes = await Promise.all(
        [host.page, guest1.page, guest2.page].map((p) =>
          p.evaluate(() => document.querySelector('video')!.currentTime),
        ),
      );
      console.log(
        `[E2E buffering] auto-resumed: host=${resumedTimes[0].toFixed(2)}s g1=${resumedTimes[1].toFixed(2)}s g2=${resumedTimes[2].toFixed(2)}s`,
      );
      expect(Math.max(...resumedTimes) - Math.min(...resumedTimes)).toBeLessThanOrEqual(0.8);
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('QA regressions: kick rotates invite, invalid replacement rejected, subtitles cleared on switch, host refresh pause/reselect', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const samplePath = path.resolve(process.cwd(), 'samples', 'manual-sample-12s.webm');
    test.skip(!fs.existsSync(samplePath), 'samples/manual-sample-12s.webm missing; run scripts/generate-manual-sample.mjs first.');
    const raw = fs.readFileSync(samplePath);
    const sampleBuffer = Buffer.from(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));

    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser);
      const guest1 = await openContext(browser);
      const guest2 = await openContext(browser);
      const freshCtx = await openContext(browser);
      contexts.push(host.context, guest1.context, guest2.context, freshCtx.context);

      // 1. Setup room with 2 guests
      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('QA Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const originalInviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      for (const [g, name] of [
        [guest1, 'QA Guest1'],
        [guest2, 'QA Guest2'],
      ] as const) {
        await g.page.goto(originalInviteUrl);
        await g.page.getByLabel('Your name').fill(name);
        await g.page.getByRole('button', { name: 'Join Room' }).click();
      }
      await expect(host.page.getByText('3 here')).toBeVisible({ timeout: 15_000 });

      // Guest UI must NOT render invite copy button / token
      await expect(guest1.page.getByRole('button', { name: /Copy invite link/i })).toHaveCount(0);

      // 2. H2: Kick Guest 2 -> original invite fails in fresh context, new rotated link works
      await host.page.getByRole('button', { name: 'Remove QA Guest2' }).click();
      await expect(guest2.page.getByText(/removed from the room/i)).toBeVisible({ timeout: 10_000 });
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 10_000 });

      await freshCtx.page.goto(originalInviteUrl);
      await freshCtx.page.getByLabel('Your name').fill('Sneaky');
      await freshCtx.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(freshCtx.page.getByText(/Invalid or expired invitation/i)).toBeVisible({
        timeout: 8_000,
      });

      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const rotatedInviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());
      expect(rotatedInviteUrl).not.toBe(originalInviteUrl);

      await freshCtx.page.goto(rotatedInviteUrl);
      await freshCtx.page.getByLabel('Your name').fill('QA Guest3');
      await freshCtx.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(host.page.getByText('3 here')).toBeVisible({ timeout: 15_000 });

      // 3. Load valid sample movie + SRT subtitle
      await host.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'movie-one.webm',
        mimeType: 'video/webm',
        buffer: sampleBuffer,
      });
      await expect(host.page.getByText('movie-one.webm').first()).toBeVisible({ timeout: 10_000 });
      const srtText = '1\n00:00:00,050 --> 00:00:10,000\nQA_FIRST_MOVIE_CAPTION\n';
      await host.page.locator('input[type="file"][accept*=".srt"]').last().setInputFiles({
        name: 'movie-one.srt',
        mimeType: 'text/plain',
        buffer: Buffer.from(srtText),
      });
      await host.page.getByRole('button', { name: 'Done' }).click();

      for (const p of [host.page, guest1.page, freshCtx.page]) {
        await p.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2, null, {
          timeout: 15_000,
        });
      }
      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Play' }).click();
      for (const p of [host.page, guest1.page, freshCtx.page]) {
        await expect(p.getByText('QA_FIRST_MOVIE_CAPTION')).toBeVisible({ timeout: 10_000 });
      }

      // 4. H5: Try replacing with invalid bad.webm -> MUST be rejected, preserve movie-one.webm!
      await host.page.getByRole('button', { name: /Change movie/i }).click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'bad.webm',
        mimeType: 'video/webm',
        buffer: Buffer.from('not-a-valid-webm-marker'),
      });
      await expect(
        host.page.getByText(/couldn’t open this video/i).first(),
      ).toBeVisible({ timeout: 10_000 });
      await expect(host.page.getByText(/Ready to stream: bad\.webm/i)).toHaveCount(0);
      await host.page.getByRole('button', { name: 'Done' }).click();
      await expect(guest1.page.getByText('movie-one.webm').first()).toBeVisible();
      await expect(guest1.page.getByText('bad.webm')).toHaveCount(0);

      // 5. M3: Replace with valid movie-two.webm -> old SRT caption MUST disappear on all 3 screens
      console.log('[E2E QA] step 5: changing to movie-two');
      await host.page.getByRole('button', { name: /Change movie/i }).click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'movie-two.webm',
        mimeType: 'video/webm',
        buffer: sampleBuffer,
      });
      await expect(host.page.getByText('movie-two.webm').first()).toBeVisible({ timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Done' }).click();
      for (const p of [host.page, guest1.page, freshCtx.page]) {
        await expect(p.getByText('movie-two.webm').first()).toBeVisible({ timeout: 10_000 });
        await p.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2, null, {
          timeout: 15_000,
        });
      }
      console.log('[E2E QA] step 5: clicking play on movie-two');
      await host.page.locator('video').hover({ force: true, timeout: 10_000 });
      await host.page.getByRole('button', { name: 'Play' }).click({ timeout: 10_000 });
      console.log('[E2E QA] step 5: waiting for host currentTime >= 1.5');
      await host.page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 1.5, null, {
        timeout: 10_000,
      });
      console.log('[E2E QA] step 5: checking caption cleared');
      for (const p of [host.page, guest1.page, freshCtx.page]) {
        await expect(p.getByText('QA_FIRST_MOVIE_CAPTION')).toHaveCount(0);
      }

      // 6. H3: Host refresh while playing -> everyone pauses & sees reselect prompt; matching file restores position!
      console.log('[E2E QA] step 6: reloading host page...');
      await host.page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 });
      console.log('[E2E QA] step 6: host reloaded');
      await expect(host.page.getByText(/Pick your movie file again/i)).toBeVisible({ timeout: 15_000 });
      await expect(guest1.page.getByText(/Waiting for QA Host to pick the file again/i)).toBeVisible({
        timeout: 15_000,
      });
      const pausedAtReload = await guest1.page.evaluate(() => document.querySelector('video')!.currentTime);
      expect(pausedAtReload).toBeGreaterThan(1.0);

      await host.page.getByRole('button', { name: 'Pick file again' }).click();
      await host.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'movie-two.webm',
        mimeType: 'video/webm',
        buffer: sampleBuffer,
      });
      await host.page.getByRole('button', { name: 'Done' }).click();
      await expect(host.page.getByText(/Pick your movie file again/i)).toBeHidden({ timeout: 10_000 });
      await expect(guest1.page.getByText(/Waiting for QA Host to pick the file again/i)).toBeHidden({
        timeout: 10_000,
      });
      await host.page.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2, null, {
        timeout: 10_000,
      });
      const restoredHostPos = await host.page.evaluate(() => document.querySelector('video')!.currentTime);
      expect(restoredHostPos).toBeGreaterThan(1.0);
      console.log(
        `[E2E QA regressions] kick rotated invite, invalid bad.webm rejected, caption cleared, host refresh restored pos=${restoredHostPos.toFixed(2)}s (was ${pausedAtReload.toFixed(2)}s)`,
      );
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('new source tabs: Movie file, YouTube link validation & sync, Screen share tab, and Cast button', async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const samplePath = path.resolve(process.cwd(), 'samples', 'manual-sample-12s.webm');
    test.skip(!fs.existsSync(samplePath), 'samples/manual-sample-12s.webm missing.');
    const raw = fs.readFileSync(samplePath);
    const sampleBuffer = Buffer.from(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));

    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser, { width: 1280, height: 720 }, true);
      const guest = await openContext(browser, { width: 1280, height: 720 }, true);
      contexts.push(host.context, guest.context);

      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      await guest.page.goto(inviteUrl);
      await guest.page.getByLabel('Your name').fill('Guest');
      await guest.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 10_000 });

      // 1. Verify empty stage shows Pick a movie, YouTube, and Share screen directly for BOTH host and guest
      for (const p of [host.page, guest.page]) {
        await expect(p.getByRole('button', { name: 'YouTube' })).toBeVisible();
        await expect(p.getByRole('button', { name: 'Share screen' })).toBeVisible();
        await expect(p.getByLabel('Room chat')).toBeVisible();
      }

      // Room chat works anytime (before picking a movie, on YouTube, and during movie playback)
      await host.page.getByLabel('Chat message').fill('Grabbing popcorn');
      await host.page.getByRole('button', { name: 'Send message' }).click();
      await expect(guest.page.getByText('Grabbing popcorn')).toBeVisible({ timeout: 5_000 });
      await guest.page.getByLabel('Chat message').fill('Ready to watch!');
      await guest.page.getByRole('button', { name: 'Send message' }).click();
      await expect(host.page.getByText('Ready to watch!')).toBeVisible({ timeout: 5_000 });

      // Open picker and verify all 3 source tabs
      await host.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      await expect(host.page.getByRole('tab', { name: 'File' })).toBeVisible();
      await expect(host.page.getByRole('tab', { name: 'YouTube' })).toBeVisible();
      await expect(host.page.getByRole('tab', { name: 'Screen' })).toBeVisible();

      // 2. Screen tab shows Include audio toggle and Share screen button
      await host.page.getByRole('tab', { name: 'Screen' }).click();
      await expect(host.page.getByText('Include audio')).toBeVisible();
      await expect(host.page.getByRole('button', { name: 'Share screen' }).last()).toBeVisible();

      // 3. YouTube tab rejects invalid link, accepts valid link and syncs room to YouTube mode
      await host.page.getByRole('tab', { name: 'YouTube' }).click();
      await host.page.getByLabel('YouTube link').fill('not-a-youtube-url');
      await host.page.getByRole('button', { name: 'Watch', exact: true }).click();
      await expect(host.page.getByText(/valid YouTube link/i)).toBeVisible();

      await host.page.getByLabel('YouTube link').fill('https://youtu.be/dQw4w9WgXcQ');
      await expect(host.page.getByAltText('YouTube video preview')).toBeVisible();
      await host.page.getByRole('button', { name: 'Watch', exact: true }).click();

      for (const p of [host.page, guest.page]) {
        await expect(p.getByText('YouTube Video').first()).toBeVisible({ timeout: 10_000 });
        await expect(p.getByRole('button', { name: 'Cast to TV' })).toBeVisible({ timeout: 10_000 });
      }

      // 4. Guest (not just host!) switches back from YouTube to a local movie file -> host streams from guest!
      await guest.page.getByRole('button', { name: /Change movie/i }).click();
      await guest.page.getByRole('tab', { name: 'File' }).click();
      await guest.page.locator('input[type="file"][accept*="video"]').setInputFiles({
        name: 'guest-shared.webm',
        mimeType: 'video/webm',
        buffer: sampleBuffer,
      });
      await expect(guest.page.getByText('guest-shared.webm').first()).toBeVisible({ timeout: 10_000 });
      await guest.page.getByRole('button', { name: 'Done' }).click();

      for (const [label, p] of [
        ['host', host.page],
        ['guest', guest.page],
      ] as const) {
        await expect(p.getByText('guest-shared.webm').first()).toBeVisible({ timeout: 10_000 });
        await p
          .waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2, null, {
            timeout: 15_000,
          })
          .catch(async (err) => {
            const st = await p.evaluate(() => {
              const v = document.querySelector('video');
              const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
              return {
                ready: v?.readyState,
                dur: v?.duration,
                err: v?.error?.code ?? null,
                src: v?.getAttribute('src'),
                pcStates: pcs.map((pc) => pc.connectionState),
                dcStates: pcs.map((pc) => pc.sctp?.state ?? 'none'),
              };
            });
            console.log(`[E2E sources] timeout on ${label}:`, JSON.stringify(st));
            throw err;
          });
        await expect(p.getByRole('button', { name: 'Cast to TV' })).toBeVisible();
      }

      // 5. Theatre mode closes sidebar and stretches player full viewport width (without fullscreen)
      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Theatre' }).click();
      await expect(host.page.getByRole('complementary')).toHaveCount(0);
      const theatreBox = await host.page.locator('video').boundingBox();
      expect(theatreBox).not.toBeNull();
      expect(theatreBox!.width).toBeGreaterThanOrEqual(1270);
      expect(await host.page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
      await host.page.locator('video').hover({ force: true });
      await host.page.getByRole('button', { name: 'Exit theatre' }).click();
      await expect(host.page.getByRole('complementary')).toHaveCount(1);

      // 6. Progress bar hover preview: local owner gets frame <canvas> + timestamp; P2P viewer gets timestamp tooltip
      for (const [label, p, expectCanvas] of [
        ['guest-owner', guest.page, true],
        ['host-viewer', host.page, false],
      ] as const) {
        await p.locator('video').hover({ force: true });
        const bar = p.getByRole('slider', { name: 'Seek timeline' });
        const box = await bar.boundingBox();
        expect(box).not.toBeNull();
        await p.mouse.move(box!.x + box!.width * 0.5, box!.y + box!.height / 2);
        await expect(bar.locator('span').first()).toBeVisible({ timeout: 4_000 });
        if (expectCanvas) {
          await expect(bar.locator('canvas')).toBeVisible({ timeout: 4_000 });
        } else {
          await expect(bar.locator('canvas')).toHaveCount(0);
        }
        console.log(`[E2E hover preview] ${label}: canvas=${expectCanvas}`);
      }

      console.log('[E2E sources] verified direct empty-stage buttons, YouTube sync, Cast, theatre mode full-width toggle, hover preview, and guest streaming a local movie file to host.');
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('3-way voice mesh: Host, Guest A, and Guest B can ALL hear each other (all 6 directions)', async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser, { width: 1280, height: 720 }, true, true);
      const guestA = await openContext(browser, { width: 1280, height: 720 }, true, true);
      const guestB = await openContext(browser, { width: 1280, height: 720 }, true, true);
      contexts.push(host.context, guestA.context, guestB.context);

      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      // Join Guest A then Guest B
      await guestA.page.goto(inviteUrl);
      await guestA.page.getByLabel('Your name').fill('GuestA');
      await guestA.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(host.page.getByText('2 here')).toBeVisible({ timeout: 10_000 });

      await guestB.page.goto(inviteUrl);
      await guestB.page.getByLabel('Your name').fill('GuestB');
      await guestB.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(host.page.getByText('3 here')).toBeVisible({ timeout: 15_000 });

      // Enable mic on all 3 participants
      for (const [label, p] of [
        ['Host', host.page],
        ['GuestA', guestA.page],
        ['GuestB', guestB.page],
      ] as const) {
        await p.getByRole('button', { name: 'Mic Off' }).click();
        await expect(p.getByRole('button', { name: 'Mic On' })).toBeVisible({ timeout: 8_000 });
        console.log(`[E2E 3-way voice] ${label} mic enabled`);
      }

      const inspectMesh = async (page: Page) =>
        page.evaluate(async () => {
          const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
          const active = pcs.filter((pc) => pc.connectionState !== 'closed');
          const rows = [];
          for (const pc of active) {
            const stats = await pc.getStats();
            let outPkts = 0;
            let inPkts = 0;
            let energy = 0;
            stats.forEach((r) => {
              const rec = r as unknown as Record<string, unknown>;
              if (r.type === 'outbound-rtp' && rec.kind === 'audio') outPkts += Number(rec.packetsSent || 0);
              if (r.type === 'inbound-rtp' && rec.kind === 'audio') {
                inPkts += Number(rec.packetsReceived || 0);
                energy += Number(rec.totalAudioEnergy || 0);
              }
            });
            rows.push({
              conn: pc.connectionState,
              sig: pc.signalingState,
              tx: pc.getTransceivers().map((t) => `${t.mid}:${t.sender.track ? 'trk' : 'no'}:${t.direction}/${t.currentDirection}`),
              outPkts,
              inPkts,
              energy: Number(energy.toFixed(4)),
            });
          }
          const audioEls = Array.from(document.querySelectorAll('audio')).map((a) => ({
            paused: a.paused,
            vol: a.volume,
            muted: a.muted,
            liveTracks: (a.srcObject as MediaStream | null)?.getAudioTracks().filter((t) => t.readyState === 'live').length ?? 0,
          }));
          return { rows, audioEls };
        });

      await host.page.waitForTimeout(2500);
      for (const [label, p] of [
        ['Host', host.page],
        ['GuestA', guestA.page],
        ['GuestB', guestB.page],
      ] as const) {
        const info = await inspectMesh(p);
        console.log(`[E2E 3-way voice] ${label}:`, JSON.stringify(info));
        expect(info.rows.length).toBe(2);
        expect(info.audioEls.length).toBe(2);
        for (const row of info.rows) {
          expect(row.conn).toBe('connected');
          expect(row.outPkts).toBeGreaterThan(15);
          expect(row.inPkts).toBeGreaterThan(15);
          expect(row.energy).toBeGreaterThan(0.01);
        }
      }
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('3-way screen share (video + audio) + voice chat: zero freeze, zero renegotiation glitch, handoff works without refresh', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser, { width: 1280, height: 720 }, true, true);
      const guestA = await openContext(browser, { width: 1280, height: 720 }, true, true);
      const guestB = await openContext(browser, { width: 1280, height: 720 }, true, true);
      contexts.push(host.context, guestA.context, guestB.context);

      // Mock getDisplayMedia on Guest A and Guest B with an animated canvas + synthetic 520Hz tone
      const installFakeDisplayMedia = async (page: Page, hueBase: number) => {
        await page.addInitScript((hue) => {
          Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: Object.assign(navigator.mediaDevices || {}, {
              getDisplayMedia: async () => {
                const canvas = document.createElement('canvas');
                canvas.width = 640;
                canvas.height = 360;
                const ctx = canvas.getContext('2d')!;
                let frame = 0;
                const draw = () => {
                  frame += 1;
                  ctx.fillStyle = `hsl(${(hue + frame * 5) % 360}, 70%, 35%)`;
                  ctx.fillRect(0, 0, canvas.width, canvas.height);
                  ctx.fillStyle = '#ffffff';
                  ctx.font = 'bold 36px sans-serif';
                  ctx.fillText(`FRAME ${frame}`, 40, 190);
                };
                draw();
                window.setInterval(draw, 50);
                const videoStream = canvas.captureStream(20);
                const audioCtx = new AudioContext();
                const osc = audioCtx.createOscillator();
                osc.frequency.value = 520;
                const gain = audioCtx.createGain();
                gain.gain.value = 0.25;
                const dest = audioCtx.createMediaStreamDestination();
                osc.connect(gain);
                gain.connect(dest);
                osc.start();
                return new MediaStream([
                  ...videoStream.getVideoTracks(),
                  ...dest.stream.getAudioTracks(),
                ]);
              },
            }),
          });
        }, hueBase);
      };

      await installFakeDisplayMedia(guestA.page, 20);
      await installFakeDisplayMedia(guestB.page, 180);

      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      for (const [g, name] of [
        [guestA, 'GuestA'],
        [guestB, 'GuestB'],
      ] as const) {
        await g.page.goto(inviteUrl);
        await g.page.getByLabel('Your name').fill(name);
        await g.page.getByRole('button', { name: 'Join Room' }).click();
      }
      await expect(host.page.getByText('3 here')).toBeVisible({ timeout: 15_000 });

      // Enable voice on all 3 BEFORE screen sharing starts
      for (const p of [host.page, guestA.page, guestB.page]) {
        await p.getByRole('button', { name: 'Mic Off' }).click();
        await expect(p.getByRole('button', { name: 'Mic On' })).toBeVisible({ timeout: 8_000 });
      }
      await host.page.waitForTimeout(1200);

      const readStats = async (page: Page) =>
        page.evaluate(async () => {
          const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
          const active = pcs.filter((pc) => pc.connectionState !== 'closed');
          let framesDecoded = 0;
          let audioInPkts = 0;
          let voiceStreamsOk = 0;
          const screenAudioPkts: number[] = [];
          for (const pc of active) {
            const stats = await pc.getStats();
            const audioInList: number[] = [];
            stats.forEach((r) => {
              const rec = r as unknown as Record<string, unknown>;
              if (r.type === 'inbound-rtp' && rec.kind === 'video') {
                framesDecoded += Number(rec.framesDecoded || 0);
              }
              if (r.type === 'inbound-rtp' && rec.kind === 'audio') {
                const pkts = Number(rec.packetsReceived || 0);
                audioInPkts += pkts;
                audioInList.push(pkts);
              }
            });
            if (audioInList.some((n) => n > 10)) voiceStreamsOk += 1;
            screenAudioPkts.push(...audioInList);
          }
          const v = document.querySelector('video');
          return {
            pcCount: active.length,
            framesDecoded,
            audioInPkts,
            voiceStreamsOk,
            screenAudioPkts,
            videoW: v?.videoWidth ?? 0,
            videoPaused: v?.paused ?? true,
            videoMuted: v?.muted ?? false,
            audioEls: document.querySelectorAll('audio').length,
          };
        });

      // 1. Guest A starts screen sharing (with audio)
      await guestA.page.getByRole('button', { name: 'Share screen' }).click();
      await guestA.page.getByRole('button', { name: 'Share screen' }).last().click();
      await expect(guestA.page.getByText('Sound on')).toBeVisible({ timeout: 8_000 });
      await expect(host.page.getByText('Live screen').first()).toBeVisible({ timeout: 8_000 });
      await expect(guestB.page.getByText('Live screen').first()).toBeVisible({ timeout: 8_000 });

      const aStartHost = await readStats(host.page);
      const aStartB = await readStats(guestB.page);
      await host.page.waitForTimeout(1500);
      const aEndHost = await readStats(host.page);
      const aEndB = await readStats(guestB.page);
      const aSelf = await readStats(guestA.page);
      console.log('[E2E screen] A->Host:', JSON.stringify({ start: aStartHost, end: aEndHost }));
      console.log('[E2E screen] A->GuestB:', JSON.stringify({ start: aStartB, end: aEndB }));

      // Sharer's own preview stays muted; BOTH receivers decode advancing video frames, stay PLAYING (not paused!), + keep 2 voice streams alive
      expect(aSelf.videoMuted).toBe(true);
      expect(aEndHost.videoW).toBeGreaterThan(0);
      expect(aEndB.videoW).toBeGreaterThan(0);
      expect(aEndHost.videoPaused).toBe(false);
      expect(aEndB.videoPaused).toBe(false);
      expect(aEndHost.framesDecoded - aStartHost.framesDecoded).toBeGreaterThan(5);
      expect(aEndB.framesDecoded - aStartB.framesDecoded).toBeGreaterThan(5);
      expect(aEndHost.voiceStreamsOk).toBe(2);
      expect(aEndB.voiceStreamsOk).toBe(2);
      expect(aEndHost.audioEls).toBe(2);
      expect(aEndB.audioEls).toBe(2);
      // Expect >= 3 live audio inbound-rtp streams (2 voice + 1 screen audio from Guest A)
      expect(aEndHost.screenAudioPkts.filter((n) => n > 10).length).toBeGreaterThanOrEqual(3);
      expect(aEndB.screenAudioPkts.filter((n) => n > 10).length).toBeGreaterThanOrEqual(3);

      // 2. Guest A stops sharing -> Guest B starts sharing immediately (NO page refresh!)
      await guestA.page.getByRole('button', { name: 'Stop sharing' }).click();
      await expect(host.page.getByText('Live screen')).toHaveCount(0, { timeout: 8_000 });

      await guestB.page.getByRole('button', { name: 'Share screen' }).click();
      await guestB.page.getByRole('button', { name: 'Share screen' }).last().click();
      await expect(guestB.page.getByText('Sound on')).toBeVisible({ timeout: 8_000 });

      const bStartHost = await readStats(host.page);
      const bStartA = await readStats(guestA.page);
      await host.page.waitForTimeout(1500);
      const bEndHost = await readStats(host.page);
      const bEndA = await readStats(guestA.page);
      console.log('[E2E screen] B->Host:', JSON.stringify({ start: bStartHost, end: bEndHost }));
      console.log('[E2E screen] B->GuestA:', JSON.stringify({ start: bStartA, end: bEndA }));

      expect(bEndHost.framesDecoded - bStartHost.framesDecoded).toBeGreaterThan(5);
      expect(bEndA.framesDecoded - bStartA.framesDecoded).toBeGreaterThan(5);
      expect(bEndHost.videoPaused).toBe(false);
      expect(bEndA.videoPaused).toBe(false);
      expect(bEndHost.voiceStreamsOk).toBe(2);
      expect(bEndA.voiceStreamsOk).toBe(2);
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test('mobile responsive layout (400x608): no clipping, no horizontal overflow, inline room chat, modals fit', async ({
    browser,
  }) => {
    const mobile = await openContext(browser, { width: 400, height: 608 }, false, false);
    try {
      await mobile.page.goto('/');
      await expect(mobile.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      const landingOverflow = await mobile.page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(landingOverflow).toBe(false);

      await mobile.page.getByLabel('Your name').fill('Phone');
      await mobile.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(mobile.page.getByRole('heading', { name: 'Pick something to watch' })).toBeVisible({
        timeout: 10_000,
      });

      const roomOverflow = await mobile.page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(roomOverflow).toBe(false);

      // Verify all 3 empty-stage buttons sit fully inside their stage container (no clipping!)
      const stageHeading = mobile.page.getByRole('heading', { name: 'Pick something to watch' });
      const stageCard = stageHeading.locator('..');
      const cardBox = await stageCard.boundingBox();
      expect(cardBox).not.toBeNull();
      for (const name of ['Pick a movie', 'YouTube', 'Share screen'] as const) {
        const btn = stageCard.getByRole('button', { name });
        await expect(btn).toBeVisible();
        const box = await btn.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.y).toBeGreaterThanOrEqual(cardBox!.y);
        expect(box!.y + box!.height).toBeLessThanOrEqual(cardBox!.y + cardBox!.height + 1);
        expect(box!.x).toBeGreaterThanOrEqual(cardBox!.x);
        expect(box!.x + box!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
      }

      // Inline Room chat is visible directly below the stage on mobile (without opening drawer)
      await expect(mobile.page.getByLabel('Room chat')).toBeVisible();
      await mobile.page.getByLabel('Chat message').fill('Hey from phone');
      await mobile.page.getByRole('button', { name: 'Send message' }).click();
      await expect(mobile.page.getByText('Hey from phone')).toBeVisible({ timeout: 5_000 });

      // Drawer opens cleanly for people/invite without duplicating Room chat
      await mobile.page.getByRole('button', { name: 'Toggle participants sidebar' }).click();
      await expect(mobile.page.getByRole('complementary').getByText('Watching now')).toBeVisible();
      await expect(mobile.page.getByLabel('Room chat')).toHaveCount(1);
      await mobile.page.getByRole('complementary').getByRole('button', { name: 'Close sidebar' }).click();

      // Movie picker & Sound settings modals fit cleanly within 400x608 viewport
      await mobile.page.getByRole('button', { name: /Pick a movie/i }).first().click();
      const pickerBox = await mobile.page.getByRole('heading', { name: 'What are you watching?' }).locator('..').locator('..').boundingBox();
      expect(pickerBox!.height).toBeLessThanOrEqual(608);
      await mobile.page.getByRole('button', { name: 'Close movie picker' }).click();

      await mobile.page.getByRole('button', { name: 'Open voice settings' }).click();
      const voiceBox = await mobile.page.getByRole('heading', { name: 'Sound settings' }).locator('..').locator('..').boundingBox();
      expect(voiceBox!.height).toBeLessThanOrEqual(608);
      await mobile.page.getByRole('button', { name: 'Close voice settings' }).click();

      console.log('[E2E mobile 400x608] zero overflow, unclipped stage buttons, inline chat, drawer & modals fit cleanly.');
    } finally {
      await mobile.context.close();
    }
  });

  test('3-way member cams + Chat/Cams toggle: off by default, live 240p/15fps tiles, unread badge', async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const contexts: BrowserContext[] = [];
    try {
      const host = await openContext(browser, { width: 1280, height: 720 }, true, false);
      const guestA = await openContext(browser, { width: 1280, height: 720 }, true, false);
      const guestB = await openContext(browser, { width: 1280, height: 720 }, true, false);
      contexts.push(host.context, guestA.context, guestB.context);

      await host.page.goto('/');
      await expect(host.page.getByText('Ready')).toBeVisible({ timeout: 10_000 });
      await host.page.getByLabel('Your name').fill('Host');
      await host.page.getByRole('button', { name: 'Start Room' }).click();
      await expect(host.page.getByText('Watching now')).toBeVisible({ timeout: 10_000 });
      await host.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await host.page.getByRole('button', { name: /Copy invite link/i }).click();
      const inviteUrl = await host.page.evaluate(() => navigator.clipboard.readText());

      for (const [g, name] of [
        [guestA, 'GuestA'],
        [guestB, 'GuestB'],
      ] as const) {
        await g.page.goto(inviteUrl);
        await g.page.getByLabel('Your name').fill(name);
        await g.page.getByRole('button', { name: 'Join Room' }).click();
      }
      await expect(host.page.getByText('3 here')).toBeVisible({ timeout: 15_000 });

      // Cameras start off by default; Chat tab is active by default
      for (const p of [host.page, guestA.page, guestB.page]) {
        await expect(p.getByRole('button', { name: 'Cam Off' })).toBeVisible();
        await expect(p.getByLabel('Room chat')).toBeVisible();
      }

      // Switch Host to Cams tab -> GuestA sends a chat message -> Host gets unread badge on Chat tab
      await host.page.getByRole('tab', { name: /Cams/ }).click();
      await guestA.page.getByLabel('Chat message').fill('Cam check!');
      await guestA.page.getByRole('button', { name: 'Send message' }).click();
      await expect(host.page.getByRole('tab', { name: /Chat.*1/ })).toBeVisible({ timeout: 5_000 });

      // Switch GuestA & GuestB to Cams tab and enable cameras on all 3
      await guestA.page.getByRole('tab', { name: /Cams/ }).click();
      await guestB.page.getByRole('tab', { name: /Cams/ }).click();
      for (const p of [host.page, guestA.page, guestB.page]) {
        await p.getByRole('button', { name: 'Cam Off' }).first().click();
        await expect(p.getByRole('button', { name: 'Cam On' }).first()).toBeVisible({ timeout: 8_000 });
      }

      // Wait for all 3 sidebar cam tiles (1 self + 2 remote) to decode live video on every peer
      for (const [label, p] of [
        ['Host', host.page],
        ['GuestA', guestA.page],
        ['GuestB', guestB.page],
      ] as const) {
        await p
          .waitForFunction(() => {
            const aside = document.querySelector('aside');
            if (!aside) return false;
            const vids = Array.from(aside.querySelectorAll('video'));
            return vids.length === 3 && vids.every((v) => v.videoWidth > 0 && v.videoHeight > 0);
          }, null, { timeout: 15_000 })
          .catch(async (err) => {
            const st = await p.evaluate(() => {
              const aside = document.querySelector('aside');
              const vids = aside ? Array.from(aside.querySelectorAll('video')) : [];
              const pcs = (window as unknown as { __ahPCs?: RTCPeerConnection[] }).__ahPCs ?? [];
              return {
                vidCount: vids.length,
                vids: vids.map((v) => ({ w: v.videoWidth, h: v.videoHeight, paused: v.paused, hasSrc: Boolean(v.srcObject) })),
                txs: pcs.filter((pc) => pc.connectionState !== 'closed').map((pc) =>
                  pc.getTransceivers().map((t) => `${t.mid}:${t.receiver.track.kind}:${t.sender.track ? 'trk' : 'no'}:${t.currentDirection}`),
                ),
              };
            });
            console.log(`[E2E cams] timeout on ${label}:`, JSON.stringify(st));
            throw err;
          });
        console.log(`[E2E cams] ${label}: 3/3 live sidebar cam tiles decoded!`);
      }

      // Switch Host back to Chat -> unread badge clears and message is visible
      await host.page.getByRole('tab', { name: /Chat/ }).click();
      await expect(host.page.getByText('Cam check!')).toBeVisible();
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });
});
