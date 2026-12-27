import { useEffect, useRef, useState } from 'react';
import { Loader2, Play, Pause, Volume2, VolumeX, Cast } from 'lucide-react';
import { loadYouTubeIframeApi, type YTPlayerInstance } from '../lib/youtube';
import { formatTime } from '../lib/formatters';
import { getEffectivePosition, type PlaybackState } from '../types';

interface Props {
  videoId: string;
  playback: PlaybackState;
  getServerNow: () => number;
  volume: number;
  muted: boolean;
  ducked: boolean;
  onUserPlay: (position: number) => void;
  onUserPause: (position: number) => void;
  onUserSeek: (position: number) => void;
  onVolumeChange: (v: number) => void;
  onToggleMute: () => void;
  onEnded: () => void;
  isHost: boolean;
  onDurationChange: (dur: number) => void;
  onCastHint: () => void;
}

export function YouTubeStage({
  videoId,
  playback,
  getServerNow,
  volume,
  muted,
  ducked,
  onUserPlay,
  onUserPause,
  onUserSeek,
  onVolumeChange,
  onToggleMute,
  onEnded,
  isHost,
  onDurationChange,
  onCastHint,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YTPlayerInstance | null>(null);
  const applyingRemoteRef = useRef(false);
  const playbackRef = useRef(playback);
  playbackRef.current = playback;

  const [ready, setReady] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [localTime, setLocalTime] = useState(0);
  const [localDuration, setLocalDuration] = useState(0);
  const [hoverPct, setHoverPct] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setErrorMsg(null);
    setLocalTime(0);

    const mount = async () => {
      try {
        const YT = await loadYouTubeIframeApi();
        if (cancelled || !containerRef.current) return;

        // Destroy any previous player instance
        playerRef.current?.destroy();
        containerRef.current.innerHTML = '';
        const targetEl = document.createElement('div');
        targetEl.className = 'w-full h-full';
        containerRef.current.appendChild(targetEl);

        const startPos = Math.max(0, Math.floor(getEffectivePosition(playbackRef.current, getServerNow())));

        const player = new YT.Player(targetEl, {
          videoId,
          width: '100%',
          height: '100%',
          playerVars: {
            autoplay: 0,
            controls: 1,
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
            start: startPos,
            origin: window.location.origin,
          },
          events: {
            onReady: (ev) => {
              if (cancelled) return;
              playerRef.current = ev.target;
              setReady(true);
              const dur = ev.target.getDuration?.() ?? 0;
              if (dur > 0) {
                setLocalDuration(dur);
                onDurationChange(dur);
              }
              ev.target.setVolume(Math.round(volume * 100));
              if (muted) ev.target.mute();
              else ev.target.unMute();

              if (playbackRef.current.status === 'playing') {
                applyingRemoteRef.current = true;
                ev.target.seekTo(getEffectivePosition(playbackRef.current, getServerNow()), true);
                ev.target.playVideo();
                window.setTimeout(() => {
                  applyingRemoteRef.current = false;
                }, 400);
              }
            },
            onStateChange: (ev) => {
              if (cancelled || applyingRemoteRef.current) return;
              const st = ev.data;
              const cur = ev.target.getCurrentTime?.() ?? 0;
              // YouTube states: 0=ended, 1=playing, 2=paused
              if (st === 1 && playbackRef.current.status !== 'playing') {
                onUserPlay(cur);
              } else if (st === 2 && playbackRef.current.status === 'playing') {
                onUserPause(cur);
              } else if (st === 0 && isHost) {
                onEnded();
              }
            },
            onError: (ev) => {
              if (cancelled) return;
              if (ev.data === 101 || ev.data === 150) {
                setErrorMsg('The owner of this YouTube video doesn’t allow playing it inside other sites. Try a different link or screen share it.');
              } else if (ev.data === 100) {
                setErrorMsg('This YouTube video wasn’t found or is private.');
              } else {
                setErrorMsg('Couldn’t load this YouTube video. Check the link and try again.');
              }
            },
          },
        });
        playerRef.current = player;
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : 'Couldn’t load YouTube right now.');
        }
      }
    };

    void mount();

    return () => {
      cancelled = true;
      try {
        playerRef.current?.destroy();
      } catch {
        // ignore
      }
      playerRef.current = null;
    };
  }, [videoId]);

  // Apply authoritative playback state changes from room
  useEffect(() => {
    const player = playerRef.current;
    if (!ready || !player) return;

    const targetPos = getEffectivePosition(playback, getServerNow());
    const curPos = player.getCurrentTime?.() ?? 0;
    const ytState = player.getPlayerState?.() ?? -1;

    applyingRemoteRef.current = true;
    if (playback.status === 'playing') {
      if (Math.abs(curPos - targetPos) > 1.5) {
        player.seekTo(targetPos, true);
      }
      if (ytState !== 1) {
        player.playVideo();
      }
    } else {
      if (ytState === 1) {
        player.pauseVideo();
      }
      if (Math.abs(curPos - targetPos) > 1.5 && playback.status !== 'buffering') {
        player.seekTo(targetPos, true);
      }
    }

    const timer = window.setTimeout(() => {
      applyingRemoteRef.current = false;
    }, 450);
    return () => clearTimeout(timer);
  }, [ready, playback.revision, playback.status, playback.position, getServerNow]);

  // Personal volume / ducking
  useEffect(() => {
    const player = playerRef.current;
    if (!ready || !player) return;
    if (muted) {
      player.mute();
    } else {
      player.unMute();
      player.setVolume(Math.round(Math.max(0, Math.min(1, volume)) * 100));
    }
  }, [ready, volume, muted]);

  // Poll YouTube player clock for progress bar + gentle drift check
  useEffect(() => {
    if (!ready) return;
    const timer = window.setInterval(() => {
      const player = playerRef.current;
      if (!player) return;
      const cur = player.getCurrentTime?.() ?? 0;
      const dur = player.getDuration?.() ?? 0;
      setLocalTime(cur);
      if (dur > 0) {
        setLocalDuration(dur);
        onDurationChange(dur);
      }

      const pb = playbackRef.current;
      if (pb.status === 'playing' && !applyingRemoteRef.current) {
        const expected = getEffectivePosition(pb, getServerNow());
        if (Math.abs(cur - expected) > 2.0) {
          applyingRemoteRef.current = true;
          player.seekTo(expected, true);
          window.setTimeout(() => {
            applyingRemoteRef.current = false;
          }, 400);
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [ready, getServerNow, onDurationChange]);

  const progressPct = localDuration > 0 ? Math.min(100, (localTime / localDuration) * 100) : 0;

  return (
    <div className="relative w-full aspect-video max-h-[75dvh] bg-black rounded-2xl overflow-hidden shadow-[0_24px_80px_rgba(0,0,0,0.65)] ring-1 ring-white/10 flex flex-col">
      <div className="relative flex-1 min-h-0">
        <div ref={containerRef} className="w-full h-full" />

        {!ready && !errorMsg && (
          <div className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center gap-2 text-zinc-300">
            <Loader2 className="w-6 h-6 animate-spin text-orange-400" />
            <span className="text-xs">Loading YouTube video…</span>
          </div>
        )}

        {errorMsg && (
          <div className="absolute inset-0 bg-black/90 flex items-center justify-center p-6 text-center">
            <div className="glass-panel rounded-2xl p-5 max-w-md space-y-2 border-rose-500/30">
              <div className="text-sm font-semibold text-rose-300">Couldn’t play this YouTube video</div>
              <p className="text-xs text-zinc-300 leading-relaxed">{errorMsg}</p>
            </div>
          </div>
        )}
      </div>

      {/* Sync bar under YouTube embed */}
      <div className="shrink-0 bg-[#0b0b10] border-t border-white/8 px-2.5 sm:px-4 py-2 flex items-center gap-1.5 sm:gap-3">
        <button
          type="button"
          onClick={() => {
            if (playback.status === 'playing') {
              onUserPause(localTime);
            } else {
              onUserPlay(playback.status === 'ended' ? 0 : localTime);
            }
          }}
          className="p-1.5 rounded-lg text-white hover:bg-white/10 transition"
          aria-label={playback.status === 'playing' ? 'Pause' : 'Play'}
        >
          {playback.status === 'playing' ? (
            <Pause className="w-4 h-4 fill-white" />
          ) : (
            <Play className="w-4 h-4 fill-white" />
          )}
        </button>

        <div
          role="slider"
          aria-label="Seek timeline"
          aria-valuemin={0}
          aria-valuemax={Math.floor(localDuration)}
          aria-valuenow={Math.floor(localTime)}
          tabIndex={0}
          onClick={(e) => {
            if (localDuration <= 0) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            onUserSeek(pct * localDuration);
          }}
          onMouseMove={(e) => {
            if (localDuration <= 0) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            setHoverPct(pct * 100);
            setHoverTime(pct * localDuration);
          }}
          onMouseLeave={() => setHoverPct(null)}
          className="relative flex-1 h-4 flex items-center cursor-pointer"
        >
          {hoverPct !== null && localDuration > 0 && (
            <span
              className="pointer-events-none absolute bottom-6 -translate-x-1/2 rounded-md bg-black/90 border border-white/15 px-2 py-0.5 text-[10px] font-mono-num text-white shadow-lg z-20"
              style={{ left: `clamp(26px, ${hoverPct}%, calc(100% - 26px))` }}
            >
              {formatTime(hoverTime)}
            </span>
          )}
          <div className="w-full h-1 bg-white/15 rounded-full overflow-hidden relative">
            {hoverPct !== null && (
              <div
                className="absolute inset-y-0 left-0 bg-white/25 pointer-events-none"
                style={{ width: `${hoverPct}%` }}
              />
            )}
            <div
              className="h-full bg-gradient-to-r from-orange-500 to-amber-400"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>

        <span className="text-[10px] sm:text-[11px] font-mono-num text-zinc-400 whitespace-nowrap">
          {formatTime(localTime)} / {formatTime(localDuration)}
        </span>

        <div className="hidden sm:flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleMute}
            className="p-1.5 rounded-lg text-zinc-300 hover:text-white hover:bg-white/10 transition"
            title={ducked && !muted ? 'Lowered while someone speaks' : muted ? 'Unmute video' : 'Mute video'}
            aria-label={muted ? 'Unmute video' : 'Mute video'}
          >
            {muted || volume === 0 ? (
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
            value={muted ? 0 : volume}
            onChange={(e) => onVolumeChange(Number(e.target.value))}
            className="cinema-slider w-16"
            aria-label="Video volume"
          />
        </div>

        <button
          type="button"
          onClick={onCastHint}
          className="p-1.5 rounded-lg text-zinc-300 hover:text-white hover:bg-white/10 transition"
          title="Cast to TV"
          aria-label="Cast to TV"
        >
          <Cast className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
