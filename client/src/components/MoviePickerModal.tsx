import { useRef, useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Film,
  Loader2,
  Subtitles,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { estimateRequiredUploadMbps, formatBytes, formatTime } from '../lib/formatters';
import type { MovieMetadata } from '../types';

interface Props {
  open: boolean;
  inspecting: boolean;
  selectedMovie: MovieMetadata | null;
  needsReselect?: boolean;
  selectionError?: string | null;
  guestCount: number;
  onSelectFile: (file: File) => void;
  onSelectSubtitle: (file: File) => void;
  onClose: () => void;
}

export function MoviePickerModal({
  open,
  inspecting,
  selectedMovie,
  needsReselect = false,
  selectionError = null,
  guestCount,
  onSelectFile,
  onSelectSubtitle,
  onClose,
}: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const subRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  if (!open) return null;

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) onSelectFile(file);
  };

  const est = selectedMovie
    ? estimateRequiredUploadMbps(selectedMovie.size, selectedMovie.duration, Math.max(1, guestCount || 2))
    : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="glass-panel rounded-2xl w-full max-w-lg p-5 sm:p-6 shadow-2xl animate-fade-in-up"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2.5">
            <Film className="w-5 h-5 text-orange-400" />
            <h2 className="text-base font-semibold text-white">Pick a movie</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-400 hover:text-white p-1 rounded-lg hover:bg-white/10 transition"
            aria-label="Close movie picker"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-zinc-400 mb-4 leading-relaxed">
          {needsReselect && selectedMovie ? (
            <>
              Pick <strong className="text-orange-200">{selectedMovie.name}</strong> ({formatBytes(selectedMovie.size)}) again to
              carry on where you left off, or choose another video to switch for everyone.
            </>
          ) : (
            <>
              The file stays on your laptop and plays for your friends as they watch.{' '}
              <strong className="text-zinc-200">MP4</strong> and <strong className="text-zinc-200">WebM</strong> files work best.
            </>
          )}
        </p>

        {selectionError && (
          <div className="mb-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200 leading-relaxed flex items-start gap-2">
            <XCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{selectionError}</span>
          </div>
        )}

        {/* Dropzone */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          onClick={() => fileRef.current?.click()}
          className={`rounded-2xl border-2 border-dashed p-7 text-center cursor-pointer transition ${
            dragging
              ? 'border-orange-400 bg-orange-500/10'
              : 'border-white/15 bg-white/[0.02] hover:border-orange-500/50 hover:bg-white/[0.04]'
          }`}
        >
          <input
            ref={fileRef}
            type="file"
            accept="video/*,.mp4,.m4v,.webm,.mkv,.mov"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onSelectFile(file);
              e.target.value = '';
            }}
          />
          {inspecting ? (
            <div className="flex flex-col items-center gap-2 text-orange-300">
              <Loader2 className="w-7 h-7 animate-spin" />
              <span className="text-sm font-medium">Checking your video…</span>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <div className="w-11 h-11 rounded-2xl bg-orange-500/15 flex items-center justify-center text-orange-400">
                <Upload className="w-5 h-5" />
              </div>
              <div className="text-sm font-medium text-white">
                Click to choose a video, or drop it here
              </div>
              <div className="text-xs text-zinc-500">
                Works with full-length movies
              </div>
            </div>
          )}
        </div>

        {/* Selected movie summary */}
        {selectedMovie && !inspecting && (
          <div className="mt-4 rounded-xl bg-white/[0.04] border border-white/10 p-3.5 space-y-2.5 text-xs">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="font-medium text-white truncate">{selectedMovie.name}</div>
                <div className="text-zinc-400 mt-0.5 font-mono-num">
                  {formatBytes(selectedMovie.size)}
                  {selectedMovie.duration > 0 ? ` · ${formatTime(selectedMovie.duration)}` : ''}
                  {selectedMovie.width && selectedMovie.height
                    ? ` · ${selectedMovie.width}×${selectedMovie.height}`
                    : ''}
                </div>
              </div>
              {selectedMovie.compatibilityStatus === 'compatible' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : selectedMovie.compatibilityStatus === 'unsupported' ? (
                <XCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              )}
            </div>

            {selectedMovie.compatibilityNote && (
              <div
                className={`rounded-lg px-2.5 py-2 leading-relaxed ${
                  selectedMovie.compatibilityStatus === 'compatible'
                    ? 'bg-emerald-500/10 text-emerald-200'
                    : selectedMovie.compatibilityStatus === 'unsupported'
                      ? 'bg-rose-500/10 text-rose-200'
                      : 'bg-amber-500/10 text-amber-200'
                }`}
              >
                {selectedMovie.compatibilityNote}
              </div>
            )}

            {(selectedMovie.videoCodec || selectedMovie.audioCodec) && (
              <div className="flex flex-wrap gap-2 text-[11px] font-mono-num text-zinc-400">
                {selectedMovie.videoCodec && (
                  <span className="px-2 py-0.5 rounded bg-white/5">
                    Video: {selectedMovie.videoCodec}
                  </span>
                )}
                {selectedMovie.audioCodec && (
                  <span className="px-2 py-0.5 rounded bg-white/5">
                    Audio: {selectedMovie.audioCodec}
                  </span>
                )}
                {selectedMovie.isFastStart === false && (
                  <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-300">
                    May take a moment to start
                  </span>
                )}
              </div>
            )}

            {est && est.avgMbps > 0 && (
              <div className="text-[11px] text-zinc-400 pt-1 border-t border-white/5">
                Upload speed needed for 2 friends: about{' '}
                <span className="font-mono-num text-orange-300">
                  {est.recommendedMbps.toFixed(0)} Mbps
                </span>
              </div>
            )}
          </div>
        )}

        {/* Subtitle upload */}
        <div className="mt-4 flex items-center justify-between gap-3">
          <input
            ref={subRef}
            type="file"
            accept=".srt,.vtt,text/vtt"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onSelectSubtitle(file);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => subRef.current?.click()}
            className="flex items-center gap-2 text-xs text-zinc-300 hover:text-white bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl px-3.5 py-2 transition"
          >
            <Subtitles className="w-4 h-4 text-purple-400" />
            <span>Add subtitles (.srt / .vtt)</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="text-xs font-medium bg-orange-500 hover:bg-orange-400 text-zinc-950 rounded-xl px-4 py-2 transition"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
