import * as MP4Box from 'mp4box';
import type { MovieMetadata } from '../types';

const PROBE_BYTES = 2 * 1024 * 1024; // Only read up to 2 MB head + 2 MB tail

export function detectExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

export function guessMimeType(file: File): string {
  if (file.type) return file.type;
  const ext = detectExtension(file.name);
  switch (ext) {
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'mkv':
      return 'video/x-matroska';
    case 'mov':
      return 'video/quicktime';
    case 'avi':
      return 'video/x-msvideo';
    default:
      return 'video/mp4';
  }
}

export function evaluateCodecCompatibility(params: {
  ext: string;
  mimeType: string;
  videoCodec?: string;
  audioCodec?: string;
}): { status: 'compatible' | 'warning' | 'unsupported'; note?: string } {
  const ext = params.ext.toLowerCase();
  const vc = (params.videoCodec || '').toLowerCase();
  const ac = (params.audioCodec || '').toLowerCase();

  if (ext === 'mkv') {
    return {
      status: 'warning',
      note: 'MKV files often won’t play sound in browsers. MP4 or WebM works best.',
    };
  }
  if (ext === 'avi') {
    return {
      status: 'unsupported',
      note: 'AVI files don’t play in Chrome or Edge. Try an MP4 or WebM copy.',
    };
  }
  if (vc.startsWith('hev1') || vc.startsWith('hvc1') || vc.includes('hevc') || vc.includes('h265')) {
    return {
      status: 'warning',
      note: 'This video format may show a black screen on some laptops. A standard MP4 works everywhere.',
    };
  }
  if (ac.includes('ac-3') || ac.includes('ec-3') || ac.includes('dts') || ac.includes('truehd') || ac.includes('flac')) {
    return {
      status: 'warning',
      note: 'This audio track might be silent in some browsers. Standard stereo MP4 or WebM works best.',
    };
  }
  if (ext === 'mp4' || ext === 'm4v' || params.mimeType === 'video/mp4') {
    return {
      status: 'compatible',
      note: 'Looks good — ready to play.',
    };
  }
  if (ext === 'webm' || params.mimeType === 'video/webm') {
    return {
      status: 'compatible',
      note: 'Looks good — ready to play.',
    };
  }
  return {
    status: 'warning',
    note: `This file type (.${ext || 'unknown'}) might not play cleanly for everyone. MP4 or WebM works best.`,
  };
}

interface MP4ProbeResult {
  duration?: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
  isFastStart?: boolean;
}

function probeMp4Box(file: File): Promise<MP4ProbeResult> {
  return new Promise(async (resolve) => {
    try {
      const mp4 = MP4Box.createFile();
      let resolved = false;
      const finish = (res: MP4ProbeResult) => {
        if (!resolved) {
          resolved = true;
          resolve(res);
        }
      };

      const timeout = setTimeout(() => finish({}), 3500);

      mp4.onError = () => {
        clearTimeout(timeout);
        finish({});
      };

      mp4.onReady = (info: MP4Box.MP4Info) => {
        clearTimeout(timeout);
        const videoTrack = info.videoTracks?.[0];
        const audioTrack = info.audioTracks?.[0];
        const duration = info.timescale > 0 ? info.duration / info.timescale : 0;
        finish({
          duration: duration > 0 ? duration : undefined,
          width: videoTrack?.track_width || videoTrack?.video?.width,
          height: videoTrack?.track_height || videoTrack?.video?.height,
          videoCodec: videoTrack?.codec,
          audioCodec: audioTrack?.codec,
          isFastStart: info.isFragmented ? true : undefined,
        });
      };

      // Feed head chunk
      const headLen = Math.min(file.size, PROBE_BYTES);
      const headBuf = (await file.slice(0, headLen).arrayBuffer()) as MP4Box.MP4ArrayBuffer;
      headBuf.fileStart = 0;

      // Scan top-level atom types quickly to detect faststart (moov before mdat)
      const view = new DataView(headBuf);
      let offset = 0;
      let moovSeen = false;
      let mdatSeen = false;
      let isFastStart: boolean | undefined;
      while (offset + 8 <= view.byteLength) {
        let size = view.getUint32(offset, false);
        const type = String.fromCharCode(
          view.getUint8(offset + 4),
          view.getUint8(offset + 5),
          view.getUint8(offset + 6),
          view.getUint8(offset + 7),
        );
        if (type === 'moov') {
          moovSeen = true;
          if (!mdatSeen) isFastStart = true;
        }
        if (type === 'mdat') {
          mdatSeen = true;
          if (!moovSeen) isFastStart = false;
        }
        if (size === 1 && offset + 16 <= view.byteLength) {
          const big = view.getBigUint64(offset + 8, false);
          size = Number(big);
        }
        if (!size || size < 8) break;
        offset += size;
      }

      mp4.appendBuffer(headBuf);
      mp4.flush();

      // If moov wasn't at the front and file is larger than head probe, also feed tail
      if (!resolved && file.size > PROBE_BYTES) {
        const tailStart = Math.max(headLen, file.size - PROBE_BYTES);
        const tailBuf = (await file.slice(tailStart, file.size).arrayBuffer()) as MP4Box.MP4ArrayBuffer;
        tailBuf.fileStart = tailStart;
        mp4.appendBuffer(tailBuf);
        mp4.flush();
      }

      // Attach faststart finding even if onReady fired synchronously
      setTimeout(() => {
        if (!resolved) finish({ isFastStart });
      }, 150);
    } catch {
      resolve({});
    }
  });
}

const ALLOWED_VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mkv', 'mov', 'ogv', 'avi']);

export function isLikelyVideoFile(file: File): boolean {
  if (!file || file.size <= 0) return false;
  const ext = detectExtension(file.name);
  if (file.type && file.type.startsWith('video/')) return true;
  if (ALLOWED_VIDEO_EXTENSIONS.has(ext)) return true;
  return false;
}

interface VideoElementProbeResult {
  ok: boolean;
  duration: number;
  width: number;
  height: number;
  errorCode?: number;
  errorMessage?: string;
}

function probeVideoElementMetadata(file: File): Promise<VideoElementProbeResult> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    const url = URL.createObjectURL(file);

    const cleanup = () => {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    };

    const timer = setTimeout(() => {
      cleanup();
      resolve({
        ok: false,
        duration: 0,
        width: 0,
        height: 0,
        errorMessage: 'Timed out reading video metadata. The file may be corrupted or unsupported.',
      });
    }, 5000);

    video.onloadedmetadata = () => {
      clearTimeout(timer);
      const result: VideoElementProbeResult = {
        ok: true,
        duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
      };
      cleanup();
      resolve(result);
    };

    video.onerror = () => {
      clearTimeout(timer);
      const code = video.error?.code;
      cleanup();
      resolve({
        ok: false,
        duration: 0,
        width: 0,
        height: 0,
        errorCode: code,
        errorMessage:
          'Your browser couldn’t open this video. Try a playable MP4 or WebM file.',
      });
    };

    video.src = url;
  });
}

export async function inspectMovieFile(file: File): Promise<MovieMetadata> {
  if (!isLikelyVideoFile(file)) {
    throw new Error(
      `"${file.name}" does not appear to be a valid video file. Drop or select a playable MP4 or WebM movie.`,
    );
  }

  const ext = detectExtension(file.name);
  const mimeType = guessMimeType(file);
  const fileId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  const [mp4Info, elInfo] = await Promise.all([
    ext === 'mp4' || ext === 'm4v' || ext === 'mov' || mimeType === 'video/mp4'
      ? probeMp4Box(file)
      : Promise.resolve<MP4ProbeResult>({}),
    probeVideoElementMetadata(file),
  ]);

  const compat = evaluateCodecCompatibility({
    ext,
    mimeType,
    videoCodec: mp4Info.videoCodec,
    audioCodec: mp4Info.audioCodec,
  });

  if (compat.status === 'unsupported') {
    throw new Error(compat.note || 'This movie format is not supported in the browser.');
  }

  // Reject files that fail browser metadata decoding (e.g., corrupted or renamed non-video files).
  // Legitimate media with initially unknown duration (duration === 0 / Infinity) still succeeds because elInfo.ok === true.
  if (!elInfo.ok) {
    throw new Error(
      elInfo.errorMessage ||
        compat.note ||
        `"${file.name}" could not be decoded as a valid movie.`,
    );
  }

  const duration = elInfo.duration || mp4Info.duration || 0;
  const width = elInfo.width || mp4Info.width;
  const height = elInfo.height || mp4Info.height;
  const estimatedBitrateBps = duration > 0 ? (file.size * 8) / duration : 0;

  return {
    fileId,
    name: file.name,
    size: file.size,
    mimeType,
    duration,
    width: width || undefined,
    height: height || undefined,
    videoCodec: mp4Info.videoCodec,
    audioCodec: mp4Info.audioCodec,
    isFastStart: mp4Info.isFastStart,
    compatibilityStatus: compat.status,
    compatibilityNote: compat.note,
    estimatedBitrateBps,
    selectedAt: Date.now(),
  };
}
