import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { chromium } from '@playwright/test';

/**
 * Generates a small seekable 12-second VP9 WebM test video under samples/
 * for independent manual browser checks of Afterhours.
 *
 * Uses Playwright's already-installed Chromium + FFmpeg (or FFMPEG_PATH / PATH).
 * Makes no network requests and installs nothing.
 */
function findFfmpegBinary() {
  const envPath = process.env.FFMPEG_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const onPath = spawnSync(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg', ['-version'], {
    stdio: 'ignore',
    timeout: 5_000,
  });
  if (onPath.status === 0) return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

  const candidateRoots = new Set();
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    candidateRoots.add(process.env.PLAYWRIGHT_BROWSERS_PATH);
  }
  try {
    const chromeExe = chromium.executablePath();
    candidateRoots.add(path.resolve(path.dirname(chromeExe), '..', '..'));
  } catch {
    // ignore
  }
  if (process.env.LOCALAPPDATA) {
    candidateRoots.add(path.join(process.env.LOCALAPPDATA, 'ms-playwright'));
  }
  candidateRoots.add(path.join(os.homedir(), '.cache', 'ms-playwright'));
  candidateRoots.add(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));

  const exeNames = ['ffmpeg-win64.exe', 'ffmpeg.exe', 'ffmpeg-linux', 'ffmpeg-mac', 'ffmpeg'];
  for (const root of candidateRoots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs.readdirSync(root).filter((n) => n.startsWith('ffmpeg-')).sort().reverse();
    for (const dir of dirs) {
      for (const exe of exeNames) {
        const full = path.join(root, dir, exe);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return null;
}

const ffmpegBin = findFfmpegBinary();
if (!ffmpegBin) {
  console.error('Error: FFmpeg binary not found (checked FFMPEG_PATH, PATH, and Playwright cache).');
  process.exit(1);
}

const outDir = path.resolve(process.cwd(), 'samples');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'manual-sample-12s.webm');
if (fs.existsSync(outFile)) {
  throw new Error(
    `Refusing to overwrite existing file: ${outFile}. Remove or rename it first if you want to regenerate.`,
  );
}
const tmpIn = path.join(os.tmpdir(), `afterhours-manual-${Date.now()}.webm`);
const tmpOut = path.join(os.tmpdir(), `afterhours-manual-out-${Date.now()}.webm`);

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const rawBytes = await page.evaluate(async () => {
    const durationMs = 12_000;
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 270;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(15);

    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : 'video/webm';
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 400_000 });
    const chunks = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunks.push(ev.data);
    };

    const done = new Promise((resolve) => {
      recorder.onstop = async () => {
        const blob = new Blob(chunks, { type: mimeType });
        resolve(Array.from(new Uint8Array(await blob.arrayBuffer())));
      };
    });

    recorder.start(200);
    const start = performance.now();
    const tick = () => {
      const elapsed = performance.now() - start;
      ctx.fillStyle = '#09090b';
      ctx.fillRect(0, 0, 480, 270);
      ctx.fillStyle = '#f97316';
      ctx.fillRect((elapsed / durationMs) * 420, 120, 60, 50);
      ctx.fillStyle = '#a855f7';
      ctx.fillRect(24, 195, (elapsed / durationMs) * 432, 12);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 28px sans-serif';
      ctx.fillText(`Afterhours  ${(elapsed / 1000).toFixed(1)}s / 12.0s`, 24, 72);
      if (elapsed < durationMs) {
        requestAnimationFrame(tick);
      } else {
        recorder.stop();
        stream.getTracks().forEach((t) => t.stop());
      }
    };
    tick();
    return done;
  });

  fs.writeFileSync(tmpIn, Buffer.from(rawBytes));
  const res = spawnSync(
    ffmpegBin,
    [
      '-y',
      '-i',
      tmpIn,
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
      '300k',
      '-an',
      tmpOut,
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  if (res.status !== 0) {
    throw new Error(`FFmpeg failed (exit ${res.status}):\n${res.stderr || res.stdout || ''}`);
  }
  if (!fs.existsSync(tmpOut)) {
    throw new Error('FFmpeg exited 0 but did not produce an output file.');
  }
  // Copy with COPYFILE_EXCL so an existing file is never overwritten atomically
  fs.copyFileSync(tmpOut, outFile, fs.constants.COPYFILE_EXCL);
  const size = fs.statSync(outFile).size;
  console.log(`Saved seekable 12s sample video: ${outFile} (${size} bytes)`);
} finally {
  await browser.close();
  fs.rmSync(tmpIn, { force: true });
  fs.rmSync(tmpOut, { force: true });
}
