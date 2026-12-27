import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Film,
  Loader2,
  MonitorUp,
  Play,
  Subtitles,
  Upload,
  X,
  XCircle,
  Youtube,
} from 'lucide-react';
import { estimateRequiredUploadMbps, formatBytes, formatTime } from '../lib/formatters';
import { extractYouTubeId, getYouTubeThumbnailUrl } from '../lib/youtube';
import type { MovieMetadata } from '../types';

type PickerTab = 'file' | 'youtube' | 'screen';

interface Props {
  open: boolean;
  inspecting: boolean;
  selectedMovie: MovieMetadata | null;
  needsReselect?: boolean;
  selectionError?: string | null;
  guestCount: number;
  screenSharingActive?: boolean;
  initialTab?: PickerTab;
  onSelectFile: (file: File) => void;
  onSelectYouTube: (videoId: string, title?: string) => void;
  onStartScreenShare: (includeAudio?: boolean) => void;
  onStopScreenShare: () => void;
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
  screenSharingActive = false,
  initialTab = 'file',
  onSelectFile,
  onSelectYouTube,
  onStartScreenShare,
  onStopScreenShare,
  onSelectSubtitle,
  onClose,
}: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const subRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<PickerTab>(initialTab);
  const [dragging, setDragging] = useState(false);
  const [ytInput, setYtInput] = useState('');
  const [ytError, setYtError] = useState<string | null>(null);
  const [includeScreenAudio, setIncludeScreenAudio] = useState(true);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setYtError(null);
    }
  }, [open, initialTab]);

  if (!open) return null;

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) onSelectFile(file);
  };

  const ytPreviewId = extractYouTubeId(ytInput);

  const handleYouTubeSubmit = (e: FormEvent) => {
    e.preventDefault();
    setYtError(null);
    const id = extractYouTubeId(ytInput);
    if (!id) {
      setYtError('Paste a valid YouTube link (for example youtube.com/watch?v=... or youtu.be/...).');
      return;
    }
    onSelectYouTube(id);
    setYtInput('');
    onClose();
  };

  const est =
    selectedMovie && (!selectedMovie.sourceType || selectedMovie.sourceType === 'file')
      ? estimateRequiredUploadMbps(selectedMovie.size, selectedMovie.duration, Math.max(1, guestCount || 2))
      : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="glass-panel rounded-2xl w-full max-w-lg max-h-[90dvh] overflow-y-auto p-4 sm:p-6 shadow-2xl animate-fade-in-up"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2.5">
            <Film className="w-5 h-5 text-orange-400" />
            <h2 className="text-base font-semibold text-white">What are you watching?</h2>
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

        {/* Source tabs */}
        <div className="flex rounded-xl bg-white/5 p-1 mb-4 gap-1" role="tablist">
          {(
            [
              ['file', 'Movie file', Film],
              ['youtube', 'YouTube', Youtube],
              ['screen', 'Screen share', MonitorUp],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => {
                setTab(id);
                setYtError(null);
              }}
              className={`flex-1 py-2 px-2 text-xs font-medium rounded-lg flex items-center justify-center gap-1.5 transition ${
                tab === id
                  ? 'bg-orange-500 text-zinc-950 shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-100'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {tab === 'file' && (
          <>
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
                  <div className="text-xs text-zinc-500">Works with full-length movies</div>
                </div>
              )}
            </div>

            {/* Selected movie summary */}
            {selectedMovie &&
              (!selectedMovie.sourceType || selectedMovie.sourceType === 'file') &&
              !inspecting && (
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

                  {selectedMovie.isFastStart === false && (
                    <div className="text-[11px] text-amber-300">May take a moment to start</div>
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
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2.5">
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
          </>
        )}

        {tab === 'youtube' && (
          <form onSubmit={handleYouTubeSubmit} className="space-y-4">
            <p className="text-xs text-zinc-400 leading-relaxed">
              Paste a YouTube link to watch it together in sync. Note: some YouTube videos don’t
              allow playing inside other sites.
            </p>

            <div>
              <label htmlFor="yt-link-input" className="block text-xs font-medium text-zinc-400 mb-1.5">
                YouTube link
              </label>
              <input
                id="yt-link-input"
                type="text"
                autoFocus
                placeholder="https://www.youtube.com/watch?v=…"
                value={ytInput}
                onChange={(e) => {
                  setYtInput(e.target.value);
                  setYtError(null);
                }}
                className="w-full rounded-xl bg-black/50 border border-white/10 px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-orange-500/60"
              />
            </div>

            {ytPreviewId && (
              <div className="rounded-xl overflow-hidden border border-white/10 bg-black/50">
                <img
                  src={getYouTubeThumbnailUrl(ytPreviewId)}
                  alt="YouTube video preview"
                  className="w-full aspect-video object-cover"
                />
              </div>
            )}

            {ytError && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {ytError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="text-xs text-zinc-400 hover:text-white px-3 py-2 rounded-xl hover:bg-white/10 transition"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 text-xs font-semibold bg-orange-500 hover:bg-orange-400 text-zinc-950 rounded-xl px-4 py-2 transition"
              >
                <Play className="w-3.5 h-3.5 fill-zinc-950" />
                <span>Watch together</span>
              </button>
            </div>
          </form>
        )}

        {tab === 'screen' && (
          <div className="space-y-4">
            <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-5 text-center space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-purple-500/15 text-purple-300 flex items-center justify-center mx-auto">
                <MonitorUp className="w-6 h-6" />
              </div>
              <div className="text-sm font-medium text-white">
                {screenSharingActive ? 'You’re sharing your screen right now' : 'Share a tab, window, or screen'}
              </div>
              <p className="text-xs text-zinc-400 leading-relaxed max-w-sm mx-auto">
                Great for watching a browser tab or showing something live. For movie files, the{' '}
                <strong className="text-zinc-200">Movie file</strong> tab gives sharper quality.
              </p>

              <label className="inline-flex items-center justify-center gap-2.5 rounded-xl bg-white/[0.04] border border-white/10 px-3.5 py-2 text-xs text-zinc-200 cursor-pointer select-none mx-auto">
                <input
                  type="checkbox"
                  checked={includeScreenAudio}
                  onChange={(e) => setIncludeScreenAudio(e.target.checked)}
                  className="accent-orange-500 w-3.5 h-3.5"
                />
                <span>Share device / tab audio</span>
              </label>

              {includeScreenAudio && (
                <p className="text-[11px] text-zinc-500 leading-relaxed max-w-sm mx-auto">
                  In Chrome or Edge, check <strong className="text-zinc-300">Also share system audio</strong>{' '}
                  for your whole screen or <strong className="text-zinc-300">Also share tab audio</strong>{' '}
                  for a single tab. (Window sharing doesn’t carry sound.)
                </p>
              )}

              <div className="pt-1 flex items-center justify-center gap-2">
                {screenSharingActive ? (
                  <button
                    type="button"
                    onClick={() => {
                      onStopScreenShare();
                      onClose();
                    }}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold bg-rose-500 hover:bg-rose-400 text-white rounded-xl px-4 py-2.5 transition"
                  >
                    Stop sharing
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      onStartScreenShare(includeScreenAudio);
                      onClose();
                    }}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold bg-gradient-to-r from-purple-500 to-orange-500 hover:from-purple-400 hover:to-orange-400 text-white rounded-xl px-5 py-2.5 transition"
                  >
                    <MonitorUp className="w-4 h-4" />
                    <span>Share screen</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
