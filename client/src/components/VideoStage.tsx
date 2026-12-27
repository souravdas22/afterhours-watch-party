import {
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type MouseEvent,
} from 'react';
import {
  Cast,
  Film,
  Loader2,
  Maximize,
  Minimize,
  MonitorUp,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  Subtitles,
  Volume2,
  VolumeX,
  Upload,
  Youtube,
} from 'lucide-react';
import { findActiveCue } from '../lib/subtitles';
import { formatTime } from '../lib/formatters';
import type { AdaptiveQualityTier, MovieMetadata, PlaybackState, SubtitleTrackMeta } from '../types';

interface Props {
  videoRef: MutableRefObject<HTMLVideoElement | null>;
  isHost: boolean;
  isSourceOwner?: boolean;
  sourceOwnerName?: string;
  movie: MovieMetadata | null;
  playback: PlaybackState;
  bufferingNames: string[];
  currentTime: number;
  duration: number;
  bufferedEnd: number;
  isPlayingLocal: boolean;
  movieVolume: number;
  movieMuted: boolean;
  ducked: boolean;
  subtitleTrack: SubtitleTrackMeta | null;
  subtitlesEnabled: boolean;
  subtitleDelaySec: number;
  mediaError: string | null;
  mediaErrorKind?: 'transport' | 'decode' | null;
  hostSourceAvailable: boolean;
  onPlayPause: (intent?: 'play' | 'pause') => void;
  onSeek: (targetSec: number) => void;
  onVolumeChange: (v: number) => void;
  onToggleMute: () => void;
  onOpenMoviePicker: () => void;
  onOpenYouTubePicker?: () => void;
  onStartScreenShare?: () => void;
  onStopScreenShare?: () => void;
  screenShareHasAudio?: boolean;
  adaptiveQuality?: AdaptiveQualityTier | null;
  adaptiveLiveMode?: boolean;
  onCast?: () => void;
  onToggleSubtitles: () => void;
  onSubtitleDelayChange: (delta: number) => void;
  onLoadSubtitleFile: (file: File) => void;
  onForceResume: () => void;
  theatreMode: boolean;
  onToggleTheatre: () => void;
  onUserInteraction: () => void;
}

export function VideoStage({
  videoRef,
  isHost,
  isSourceOwner,
  sourceOwnerName,
  movie,
  playback,
  bufferingNames,
  currentTime,
  duration,
  bufferedEnd,
  isPlayingLocal,
  movieVolume,
  movieMuted,
  ducked,
  subtitleTrack,
  subtitlesEnabled,
  subtitleDelaySec,
  mediaError,
  mediaErrorKind = null,
  hostSourceAvailable,
  onPlayPause,
  onSeek,
  onVolumeChange,
  onToggleMute,
  onOpenMoviePicker,
  onOpenYouTubePicker,
  onStartScreenShare,
  onStopScreenShare,
  screenShareHasAudio,
  adaptiveQuality = null,
  adaptiveLiveMode = false,
  onCast,
  onToggleSubtitles,
  onSubtitleDelayChange,
  onLoadSubtitleFile,
  onForceResume,
  theatreMode,
  onToggleTheatre,
  onUserInteraction,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const subInputRef = useRef<HTMLInputElement>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewSrcRef = useRef<string | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewLastSecRef = useRef<number>(-10);
  const previewTargetSecRef = useRef<number>(0);
  const [hoverPct, setHoverPct] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState(0);
  const [hasPreviewFrame, setHasPreviewFrame] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showSubMenu, setShowSubMenu] = useState(false);
  const hideTimerRef = useRef<number | null>(null);

  const effectiveDuration = duration || movie?.duration || 0;
  const progressPct = effectiveDuration > 0 ? Math.min(100, (currentTime / effectiveDuration) * 100) : 0;
  const bufferedPct = effectiveDuration > 0 ? Math.min(100, (bufferedEnd / effectiveDuration) * 100) : 0;

  const activeCue =
    subtitlesEnabled && subtitleTrack
      ? findActiveCue(subtitleTrack.cues, currentTime, subtitleDelaySec)
      : null;

  const scheduleHide = () => {
    setControlsVisible(true);
    if (hideTimerRef.current !== null) clearTimeout(hideTimerRef.current);
    if (isPlayingLocal && !showSubMenu) {
      hideTimerRef.current = window.setTimeout(() => setControlsVisible(false), 3200);
    }
  };

  useEffect(() => {
    scheduleHide();
    return () => {
      if (hideTimerRef.current !== null) clearTimeout(hideTimerRef.current);
    };
  }, [isPlayingLocal, showSubMenu]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    const el = containerRef.current;
    if (!el) return;
    if (!document.fullscreenElement) {
      await el.requestFullscreen().catch(() => {});
    } else {
      await document.exitFullscreen().catch(() => {});
    }
  };

  const togglePiP = async () => {
    const v = videoRef.current;
    if (!v || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await v.requestPictureInPicture();
      }
    } catch {
      // ignore PiP denial
    }
  };

  const handleScrub = (e: MouseEvent<HTMLDivElement>) => {
    if (effectiveDuration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    onSeek(pct * effectiveDuration);
  };

  const ownsSource = isSourceOwner ?? isHost;
  const ownerLabel = sourceOwnerName || 'the host';
  const isScreenShare = movie?.sourceType === 'screen';
  const canShowLocalFramePreview =
    ownsSource &&
    !isScreenShare &&
    Boolean(movie && (!movie.sourceType || movie.sourceType === 'file'));

  // Clean up off-screen hover preview video whenever movie changes or unmounts
  useEffect(() => {
    setHoverPct(null);
    setHasPreviewFrame(false);
    previewLastSecRef.current = -10;
    return () => {
      if (previewTimerRef.current !== null) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      if (previewVideoRef.current) {
        previewVideoRef.current.onseeked = null;
        previewVideoRef.current.removeAttribute('src');
        previewVideoRef.current.load();
        previewVideoRef.current = null;
      }
      previewSrcRef.current = null;
    };
  }, [movie?.fileId, ownsSource]);

  const handleBarHover = (e: MouseEvent<HTMLDivElement>) => {
    if (effectiveDuration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetSec = pct * effectiveDuration;
    setHoverPct(pct * 100);
    setHoverTime(targetSec);
    previewTargetSecRef.current = targetSec;

    if (!canShowLocalFramePreview) return;
    const src = videoRef.current?.currentSrc || videoRef.current?.getAttribute('src') || '';
    if (!src.startsWith('blob:')) return;

    // Lazily create a single muted off-screen <video> pointing at the local blob (zero network cost)
    if (!previewVideoRef.current || previewSrcRef.current !== src) {
      if (previewVideoRef.current) {
        previewVideoRef.current.onseeked = null;
        previewVideoRef.current.onloadedmetadata = null;
        previewVideoRef.current.removeAttribute('src');
        previewVideoRef.current.load();
      }
      const pv = document.createElement('video');
      pv.muted = true;
      pv.playsInline = true;
      pv.preload = 'metadata';
      pv.src = src;
      pv.onloadedmetadata = () => {
        const pending = previewTargetSecRef.current;
        previewLastSecRef.current = pending;
        try {
          pv.currentTime = Math.max(0, Math.min(pv.duration || pending, pending));
        } catch {
          // ignore
        }
      };
      pv.onseeked = () => {
        const canvas = previewCanvasRef.current;
        if (!canvas || pv.videoWidth === 0 || pv.videoHeight === 0) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(pv, 0, 0, canvas.width, canvas.height);
        setHasPreviewFrame(true);
      };
      previewVideoRef.current = pv;
      previewSrcRef.current = src;
    }

    if (Math.abs(targetSec - previewLastSecRef.current) < 1.0) return;
    if (previewTimerRef.current !== null) clearTimeout(previewTimerRef.current);
    previewTimerRef.current = window.setTimeout(() => {
      const pv = previewVideoRef.current;
      if (!pv || pv.readyState < 1) return;
      previewLastSecRef.current = targetSec;
      try {
        pv.currentTime = Math.max(0, Math.min(pv.duration || targetSec, targetSec));
      } catch {
        // ignore transient seek rejection
      }
    }, 80);
  };

  const handleBarLeave = () => {
    setHoverPct(null);
    if (previewTimerRef.current !== null) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
  };
  const showSourceLostOverlay = Boolean(movie) && !hostSourceAvailable && !isScreenShare;
  const showBufferingOverlay =
    Boolean(movie) &&
    !isScreenShare &&
    hostSourceAvailable &&
    (playback.status === 'buffering' || bufferingNames.length > 0);

  return (
    <div
      ref={containerRef}
      onMouseMove={scheduleHide}
      onTouchStart={scheduleHide}
      onClick={() => onUserInteraction()}
      className={`relative w-full bg-black overflow-hidden group select-none ${
        isFullscreen
          ? 'h-dvh rounded-none'
          : !movie
            ? 'min-h-[280px] sm:aspect-video sm:min-h-0 sm:max-h-[75vh] rounded-2xl shadow-[0_24px_80px_rgba(0,0,0,0.65)] ring-1 ring-white/10'
            : theatreMode
              ? 'flex-1 min-h-0 w-full max-h-[calc(100dvh-7rem)] rounded-none'
              : 'aspect-video max-h-[75dvh] rounded-2xl shadow-[0_24px_80px_rgba(0,0,0,0.65)] ring-1 ring-white/10'
      }`}
    >
      {/* Underlying HTML5 video */}
      <video
        ref={videoRef}
        playsInline
        preload="auto"
        className={`w-full h-full object-contain bg-black ${
          movie ? 'opacity-100' : 'absolute inset-0 opacity-0 pointer-events-none'
        }`}
        onClick={(e) => {
          e.stopPropagation();
          if (movie) onPlayPause();
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (movie) void toggleFullscreen();
        }}
      />

      {/* Empty state when no movie is selected */}
      {!movie && (
        <div className="relative sm:absolute sm:inset-0 flex flex-col items-center justify-center px-4 py-8 sm:p-6 text-center bg-gradient-to-b from-zinc-950 via-[#0a0a0f] to-black min-h-[280px] sm:min-h-0">
          <div className="w-12 h-12 sm:w-16 sm:h-16 rounded-2xl bg-gradient-to-br from-orange-500/20 to-purple-500/20 border border-white/10 flex items-center justify-center mb-3 sm:mb-4 shrink-0">
            <Film className="w-6 h-6 sm:w-8 sm:h-8 text-orange-400" />
          </div>
          <h3 className="text-base sm:text-xl font-semibold text-white">
            Pick something to watch
          </h3>
          <div className="mt-4 sm:mt-5 flex flex-wrap items-center justify-center gap-2 sm:gap-2.5 w-full max-w-sm sm:max-w-none">
            <button
              type="button"
              onClick={onOpenMoviePicker}
              className="inline-flex items-center justify-center gap-1.5 sm:gap-2 rounded-xl bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-400 hover:to-amber-400 text-zinc-950 font-semibold text-xs sm:text-sm px-4 sm:px-5 py-2.5 transition shadow-lg shadow-orange-500/20"
            >
              <Upload className="w-4 h-4 shrink-0" />
              <span>Pick a movie</span>
            </button>
            {onOpenYouTubePicker && (
              <button
                type="button"
                onClick={onOpenYouTubePicker}
                className="inline-flex items-center justify-center gap-1.5 sm:gap-2 rounded-xl bg-white/8 hover:bg-white/15 border border-white/12 text-white font-medium text-xs sm:text-sm px-3.5 sm:px-4 py-2.5 transition"
              >
                <Youtube className="w-4 h-4 text-rose-400 shrink-0" />
                <span>YouTube</span>
              </button>
            )}
            {onStartScreenShare && (
              <button
                type="button"
                onClick={onStartScreenShare}
                className="inline-flex items-center justify-center gap-1.5 sm:gap-2 rounded-xl bg-white/8 hover:bg-white/15 border border-white/12 text-white font-medium text-xs sm:text-sm px-3.5 sm:px-4 py-2.5 transition"
              >
                <MonitorUp className="w-4 h-4 text-purple-300 shrink-0" />
                <span>Share screen</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Subtitle overlay */}
      {activeCue && (
        <div
          className={`pointer-events-none absolute left-1/2 -translate-x-1/2 px-4 text-center max-w-[88%] transition-all duration-200 ${
            controlsVisible ? 'bottom-20 sm:bottom-24' : 'bottom-6 sm:bottom-10'
          }`}
        >
          <span className="inline-block whitespace-pre-line rounded-lg bg-black/75 px-3.5 py-1.5 text-sm sm:text-lg lg:text-xl font-medium text-white drop-shadow-[0_2px_6px_rgba(0,0,0,0.95)] leading-snug">
            {activeCue.text}
          </span>
        </div>
      )}

      {/* Host movie source missing overlay (e.g., after host page refresh) */}
      {showSourceLostOverlay && (
        <div className="pointer-events-auto absolute inset-0 bg-black/75 backdrop-blur-xs flex flex-col items-center justify-center p-6 text-center z-10">
          <div className="glass-panel rounded-2xl px-6 py-5 max-w-md flex flex-col items-center gap-3 border-amber-500/30 shadow-2xl">
            <Film className="w-7 h-7 text-amber-400" />
            <div className="text-sm font-semibold text-white">
              {ownsSource
                ? 'Pick your movie file again'
                : `Waiting for ${ownerLabel} to pick the file again`}
            </div>
            <p className="text-xs text-zinc-300 leading-relaxed">
              {ownsSource
                ? `Refreshing cleared access to "${movie?.name}". Pick it again to continue at ${formatTime(playback.position)}, or choose a different video.`
                : `Paused at ${formatTime(playback.position)} while ${ownerLabel} picks the movie file again.`}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {ownsSource ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenMoviePicker();
                  }}
                  className="inline-flex items-center gap-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs px-4 py-2 transition"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Pick file again</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenMoviePicker();
                  }}
                  className="inline-flex items-center gap-2 rounded-xl bg-white/10 hover:bg-white/20 text-white font-medium text-xs px-4 py-2 transition"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Pick something else</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Buffering overlay */}
      {showBufferingOverlay && !mediaError && (
        <div className="pointer-events-auto absolute inset-0 bg-black/55 backdrop-blur-[2px] flex flex-col items-center justify-center p-4 text-center">
          <div className="glass-panel rounded-2xl px-6 py-4 flex flex-col items-center gap-2.5 shadow-2xl">
            <Loader2 className="w-7 h-7 text-orange-400 animate-spin" />
            <div className="text-sm font-medium text-white">
              {bufferingNames.length > 0
                ? `Waiting for ${bufferingNames.join(', ')} to catch up…`
                : 'Loading…'}
            </div>
            <div className="text-xs text-zinc-400">
              You can keep talking while everyone catches up.
            </div>
            {isHost ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onForceResume();
                }}
                className="mt-1 text-xs font-medium text-orange-300 hover:text-orange-200 border border-orange-500/30 bg-orange-500/10 hover:bg-orange-500/20 rounded-lg px-3 py-1.5 transition"
              >
                Keep playing anyway
              </button>
            ) : (
              <div className="text-[11px] text-zinc-500">
                The host can keep playing if this gets stuck.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Media error overlay (distinguishes temporary transport recovery vs real decode incompatibility) */}
      {mediaError && movie && !showSourceLostOverlay && (
        <div className="absolute inset-0 bg-black/80 flex items-center justify-center p-6 text-center">
          <div
            className={`glass-panel rounded-2xl p-5 max-w-md space-y-2 ${
              mediaErrorKind === 'transport' ? 'border-amber-500/30' : 'border-rose-500/30'
            }`}
          >
            <div
              className={`text-sm font-semibold flex items-center justify-center gap-2 ${
                mediaErrorKind === 'transport' ? 'text-amber-300' : 'text-rose-300'
              }`}
            >
              {mediaErrorKind === 'transport' && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>
                {mediaErrorKind === 'transport'
                  ? 'Reconnecting video…'
                  : 'Couldn’t play this video'}
              </span>
            </div>
            <p className="text-xs text-zinc-300 leading-relaxed">{mediaError}</p>
          </div>
        </div>
      )}

      {/* Live screen share badge */}
      {isScreenShare && (
        <div className="absolute top-3 left-3 z-20 flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-600/90 px-2.5 py-1 text-[11px] font-semibold text-white shadow-lg">
            <MonitorUp className="w-3 h-3" /> Live screen
          </span>
          {ownsSource && screenShareHasAudio !== undefined && (
            <span
              className={`rounded-full px-2.5 py-1 text-[11px] font-medium border ${
                screenShareHasAudio
                  ? 'bg-emerald-500/20 border-emerald-400/35 text-emerald-200'
                  : 'bg-black/70 border-white/15 text-zinc-300'
              }`}
            >
              {screenShareHasAudio ? 'Sound on' : 'Video only'}
            </span>
          )}
          {!ownsSource && adaptiveQuality && adaptiveQuality !== 'high' && (
            <span className="rounded-full bg-black/75 border border-white/15 px-2.5 py-1 text-[11px] font-medium text-amber-200">
              Auto · {adaptiveQuality === 'low' ? 'Low' : 'SD'}
            </span>
          )}
          {ownsSource && onStopScreenShare && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onStopScreenShare();
              }}
              className="rounded-full bg-black/75 hover:bg-black/90 border border-white/15 px-3 py-1 text-[11px] font-medium text-white transition"
            >
              Stop sharing
            </button>
          )}
        </div>
      )}

      {/* Auto-adaptive live quality badge for slow movie-file viewers */}
      {!isScreenShare && adaptiveLiveMode && (
        <div className="absolute top-3 left-3 z-20">
          <span className="rounded-full bg-black/75 border border-amber-400/30 px-2.5 py-1 text-[11px] font-medium text-amber-200">
            Auto · {adaptiveQuality === 'low' ? 'Low' : 'SD'}
          </span>
        </div>
      )}

      {/* Auto-hiding bottom control bar */}
      {movie && (
        <div
          className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/70 to-transparent pt-10 sm:pt-12 pb-2 sm:pb-3 px-2 sm:px-5 transition-opacity duration-300 ${
            controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Timeline bar (hidden for live screen shares) */}
          {!isScreenShare && (
            <div
              role="slider"
              aria-label="Seek timeline"
              aria-valuemin={0}
              aria-valuemax={Math.floor(effectiveDuration)}
              aria-valuenow={Math.floor(currentTime)}
              tabIndex={0}
              onClick={handleScrub}
              onMouseMove={handleBarHover}
              onMouseLeave={handleBarLeave}
              className="relative h-5 flex items-center cursor-pointer group/bar"
            >
              {/* YouTube-style hover preview card above cursor */}
              {hoverPct !== null && effectiveDuration > 0 && (
                <div
                  className="pointer-events-none absolute bottom-7 -translate-x-1/2 z-30 flex flex-col items-center gap-1"
                  style={{ left: `clamp(${canShowLocalFramePreview ? '84px' : '28px'}, ${hoverPct}%, calc(100% - ${canShowLocalFramePreview ? '84px' : '28px'}))` }}
                >
                  {canShowLocalFramePreview && (
                    <div
                      className={`rounded-lg overflow-hidden border border-white/25 bg-black shadow-[0_8px_28px_rgba(0,0,0,0.85)] ${
                        hasPreviewFrame ? 'opacity-100' : 'opacity-0 h-0 border-0'
                      }`}
                    >
                      <canvas
                        ref={previewCanvasRef}
                        width={160}
                        height={90}
                        className="block w-40 h-[90px] object-cover"
                      />
                    </div>
                  )}
                  <span className="rounded-md bg-black/90 border border-white/15 px-2 py-0.5 text-[11px] font-mono-num text-white shadow-lg">
                    {formatTime(hoverTime)}
                  </span>
                </div>
              )}

              <div className="w-full h-1 group-hover/bar:h-1.5 bg-white/20 rounded-full overflow-hidden transition-all relative">
                {/* Buffered progress */}
                <div
                  className="absolute inset-y-0 left-0 bg-white/35 transition-all duration-300"
                  style={{ width: `${bufferedPct}%` }}
                />
                {/* Hover preview fill */}
                {hoverPct !== null && (
                  <div
                    className="absolute inset-y-0 left-0 bg-white/25 pointer-events-none"
                    style={{ width: `${hoverPct}%` }}
                  />
                )}
                {/* Played progress */}
                <div
                  className="absolute inset-y-0 left-0 bg-gradient-to-r from-orange-500 to-amber-400"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <div
                className="absolute w-3 h-3 rounded-full bg-orange-400 shadow-[0_0_10px_rgba(249,115,22,0.8)] -translate-x-1/2 opacity-0 group-hover/bar:opacity-100 transition-opacity pointer-events-none"
                style={{ left: `${progressPct}%` }}
              />
            </div>
          )}

          {/* Control buttons row */}
          <div className="flex items-center justify-between gap-2 mt-1">
            {/* Left controls */}
            <div className="flex items-center gap-1 sm:gap-2">
              {isScreenShare ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-rose-200">
                  <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
                  Live
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => onPlayPause(isPlayingLocal ? 'pause' : 'play')}
                    className="p-2 rounded-xl text-white hover:bg-white/10 transition"
                    aria-label={isPlayingLocal ? 'Pause' : 'Play'}
                  >
                    {isPlayingLocal ? <Pause className="w-5 h-5 fill-white" /> : <Play className="w-5 h-5 fill-white" />}
                  </button>

                  <button
                    type="button"
                    onClick={() => onSeek(Math.max(0, currentTime - 10))}
                    className="hidden sm:inline-flex p-2 rounded-xl text-zinc-300 hover:text-white hover:bg-white/10 transition"
                    aria-label="Seek back 10 seconds"
                  >
                    <RotateCcw className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    onClick={() => onSeek(Math.min(effectiveDuration || currentTime + 10, currentTime + 10))}
                    className="hidden sm:inline-flex p-2 rounded-xl text-zinc-300 hover:text-white hover:bg-white/10 transition"
                    aria-label="Seek forward 10 seconds"
                  >
                    <RotateCw className="w-4 h-4" />
                  </button>
                </>
              )}

              {/* Volume */}
              <div className="flex items-center gap-1.5 group/vol">
                <button
                  type="button"
                  onClick={onToggleMute}
                  className="p-2 rounded-xl text-zinc-200 hover:text-white hover:bg-white/10 transition"
                  title={ducked && !movieMuted ? 'Lowered while someone speaks' : movieMuted ? 'Unmute movie' : 'Mute movie'}
                  aria-label={movieMuted ? 'Unmute movie' : 'Mute movie'}
                >
                  {movieMuted || movieVolume === 0 ? (
                    <VolumeX className="w-4 h-4 text-rose-400" />
                  ) : (
                    <Volume2 className={`w-4 h-4 transition-colors ${ducked ? 'text-purple-300' : ''}`} />
                  )}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={movieMuted ? 0 : movieVolume}
                  onChange={(e) => onVolumeChange(Number(e.target.value))}
                  className="cinema-slider hidden sm:block w-16 md:w-24"
                  aria-label="Movie volume"
                />
              </div>

              {/* Timestamp */}
              {!isScreenShare && (
                <span className="ml-0.5 sm:ml-1 text-[11px] sm:text-xs font-mono-num text-zinc-300 whitespace-nowrap">
                  {formatTime(currentTime)}{' '}
                  <span className="text-zinc-500">/ {formatTime(effectiveDuration)}</span>
                </span>
              )}
            </div>

            {/* Right controls */}
            <div className="flex items-center gap-1 relative">
              {/* Subtitle menu */}
              <input
                ref={subInputRef}
                type="file"
                accept=".srt,.vtt,text/vtt"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) onLoadSubtitleFile(file);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => setShowSubMenu((s) => !s)}
                className={`p-2 rounded-xl transition ${
                  subtitlesEnabled && subtitleTrack
                    ? 'text-orange-400 bg-orange-500/15'
                    : 'text-zinc-300 hover:text-white hover:bg-white/10'
                }`}
                aria-label="Subtitle settings"
              >
                <Subtitles className="w-4 h-4" />
              </button>

              {showSubMenu && (
                <div className="absolute right-0 bottom-12 w-56 max-w-[calc(100vw-2rem)] glass-panel rounded-xl p-3 space-y-2.5 text-xs shadow-2xl z-30">
                  <div className="font-semibold text-white">Subtitles</div>
                  <button
                    type="button"
                    onClick={() => subInputRef.current?.click()}
                    className="w-full rounded-lg bg-white/8 hover:bg-white/15 px-2.5 py-1.5 text-zinc-200 text-left transition"
                  >
                    + Add .srt / .vtt file
                  </button>
                  {subtitleTrack && (
                    <>
                      <label className="flex items-center justify-between cursor-pointer pt-1">
                        <span className="text-zinc-300 truncate pr-2">{subtitleTrack.label}</span>
                        <input
                          type="checkbox"
                          checked={subtitlesEnabled}
                          onChange={onToggleSubtitles}
                          className="accent-orange-500"
                        />
                      </label>
                      <div className="flex items-center justify-between pt-1 border-t border-white/10">
                        <span className="text-zinc-400">Delay</span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onSubtitleDelayChange(-0.5)}
                            className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20"
                          >
                            -0.5s
                          </button>
                          <span className="font-mono-num text-zinc-200 w-10 text-center">
                            {subtitleDelaySec >= 0 ? '+' : ''}
                            {subtitleDelaySec.toFixed(1)}s
                          </span>
                          <button
                            type="button"
                            onClick={() => onSubtitleDelayChange(0.5)}
                            className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20"
                          >
                            +0.5s
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              {onCast && !isScreenShare && (
                <button
                  type="button"
                  onClick={onCast}
                  className="p-2 rounded-xl text-zinc-300 hover:text-white hover:bg-white/10 transition"
                  title="Cast to TV"
                  aria-label="Cast to TV"
                >
                  <Cast className="w-4 h-4" />
                </button>
              )}

              {document.pictureInPictureEnabled && (
                <button
                  type="button"
                  onClick={() => void togglePiP()}
                  className="hidden sm:inline-flex p-2 rounded-xl text-zinc-300 hover:text-white hover:bg-white/10 transition"
                  aria-label="Picture in picture"
                >
                  <PictureInPicture2 className="w-4 h-4" />
                </button>
              )}

              <button
                type="button"
                onClick={onToggleTheatre}
                className={`hidden lg:inline-flex px-2.5 py-1.5 rounded-lg text-[11px] font-medium transition ${
                  theatreMode
                    ? 'bg-orange-500/20 text-orange-200 ring-1 ring-orange-500/40'
                    : 'text-zinc-400 hover:text-white hover:bg-white/10'
                }`}
                title={theatreMode ? 'Exit theatre mode' : 'Theatre mode'}
              >
                {theatreMode ? 'Exit theatre' : 'Theatre'}
              </button>

              <button
                type="button"
                onClick={() => void toggleFullscreen()}
                className="p-2 rounded-xl text-zinc-200 hover:text-white hover:bg-white/10 transition"
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
              >
                {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
