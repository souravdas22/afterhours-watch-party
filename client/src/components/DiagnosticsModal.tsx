import { Activity, Globe, HardDrive, Network, X } from 'lucide-react';
import { estimateRequiredUploadMbps, formatBytes, formatMbps } from '../lib/formatters';
import type { MovieMetadata, RoomDiagnostics } from '../types';

interface Props {
  open: boolean;
  diagnostics: RoomDiagnostics;
  movie: MovieMetadata | null;
  guestCount: number;
  onClose: () => void;
}

export function DiagnosticsModal({ open, diagnostics, movie, guestCount, onClose }: Props) {
  if (!open) return null;

  const est =
    movie && (!movie.sourceType || movie.sourceType === 'file')
      ? estimateRequiredUploadMbps(movie.size, movie.duration, Math.max(1, guestCount || 2))
      : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="glass-panel rounded-2xl w-full max-w-2xl p-4 sm:p-6 shadow-2xl max-h-[90dvh] overflow-y-auto animate-fade-in-up"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2.5">
            <Activity className="w-5 h-5 text-orange-400" />
            <h2 className="text-base font-semibold text-white">Connection details</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-400 hover:text-white p-1 rounded-lg hover:bg-white/10 transition"
            aria-label="Close diagnostics"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Summary cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
          <div className="rounded-xl bg-white/[0.03] border border-white/5 p-3">
            <div className="text-[11px] text-zinc-500 uppercase tracking-wider">In sync by</div>
            <div
              className={`mt-1 text-lg font-mono-num font-semibold ${
                Math.abs(diagnostics.driftMs) < 150
                  ? 'text-emerald-400'
                  : Math.abs(diagnostics.driftMs) < 400
                    ? 'text-amber-400'
                    : 'text-rose-400'
              }`}
            >
              {diagnostics.driftMs >= 0 ? '+' : ''}
              {Math.round(diagnostics.driftMs)} ms
            </div>
            <div className="text-[11px] text-zinc-500 mt-0.5">
              Speed {diagnostics.playbackRate.toFixed(2)}×
            </div>
          </div>

          <div className="rounded-xl bg-white/[0.03] border border-white/5 p-3">
            <div className="text-[11px] text-zinc-500 uppercase tracking-wider">Ping</div>
            <div className="mt-1 text-lg font-mono-num font-semibold text-white">
              {Math.round(diagnostics.clockRttMs)} ms
            </div>
            <div className="text-[11px] text-zinc-500 mt-0.5">
              Difference {Math.round(diagnostics.clockOffsetMs)} ms
            </div>
          </div>

          <div className="rounded-xl bg-white/[0.03] border border-white/5 p-3">
            <div className="text-[11px] text-zinc-500 uppercase tracking-wider">Loaded ahead</div>
            <div className="mt-1 text-lg font-mono-num font-semibold text-white">
              {diagnostics.bufferSeconds.toFixed(1)} s
            </div>
            <div className="text-[11px] text-zinc-500 mt-0.5">
              {diagnostics.streamMode === 'host-local'
                ? 'Your file'
                : diagnostics.streamMode === 'p2p-sw'
                  ? 'From host'
                  : 'Waiting'}
            </div>
          </div>

          <div className="rounded-xl bg-white/[0.03] border border-white/5 p-3">
            <div className="text-[11px] text-zinc-500 uppercase tracking-wider">Memory used</div>
            <div className="mt-1 text-lg font-mono-num font-semibold text-white">
              {formatBytes(diagnostics.cacheBytes)}
            </div>
            <div className="text-[11px] text-zinc-500 mt-0.5">
              {diagnostics.activeTransfers} loading now
            </div>
          </div>
        </div>

        {/* Bandwidth estimate */}
        {movie && est && est.avgMbps > 0 && (
          <div className="rounded-xl bg-orange-500/[0.06] border border-orange-500/20 p-3.5 mb-5 flex items-start gap-3">
            <HardDrive className="w-4 h-4 text-orange-400 shrink-0 mt-0.5" />
            <div className="text-xs text-zinc-300 space-y-1">
              <div className="font-medium text-orange-200">
                Upload speed needed ({Math.max(1, guestCount || 2)} friends)
              </div>
              <div>
                File size: <span className="text-white">{formatBytes(movie.size)}</span> · About{' '}
                <span className="font-mono-num text-white">{est.perGuestMbps.toFixed(1)} Mbps</span> each ·
                Roughly{' '}
                <span className="font-mono-num text-orange-300">{est.recommendedMbps.toFixed(0)} Mbps</span> recommended
              </div>
              {est.recommendedMbps > 35 && (
                <div className="text-amber-300">
                  That’s a pretty big file. If your friends pause to wait, try a smaller copy.
                </div>
              )}
            </div>
          </div>
        )}

        {/* Peer table */}
        <div className="space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-medium text-zinc-400 uppercase tracking-wider">
            <Network className="w-3.5 h-3.5" /> Friends ({diagnostics.peers.length})
          </div>

          {diagnostics.peers.length === 0 ? (
            <div className="rounded-xl bg-white/[0.02] border border-white/5 p-5 text-center text-sm text-zinc-500">
              Nobody else is connected yet.
            </div>
          ) : (
            <div className="space-y-2">
              {diagnostics.peers.map((peer) => (
                <div
                  key={peer.peerId}
                  className="rounded-xl bg-white/[0.03] border border-white/5 p-3.5 space-y-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-white text-sm">{peer.peerName}</span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-medium uppercase ${
                          peer.connectionState === 'connected'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-amber-500/15 text-amber-300'
                        }`}
                      >
                        {peer.connectionState}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-medium flex items-center gap-1 ${
                          peer.candidateType === 'relay'
                            ? 'bg-purple-500/15 text-purple-300'
                            : peer.candidateType === 'direct'
                              ? 'bg-sky-500/15 text-sky-300'
                              : 'bg-zinc-500/15 text-zinc-400'
                        }`}
                      >
                        <Globe className="w-3 h-3" />
                        {peer.candidateType === 'relay'
                          ? 'Via relay'
                          : peer.candidateType === 'direct'
                            ? 'Direct'
                            : 'Connecting'}
                      </span>
                    </div>
                    <span className="text-zinc-500 font-mono-num">
                      {peer.dataChannelState === 'open' ? 'Video ready' : 'Waiting'}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-zinc-400 font-mono-num">
                    <div>
                      <span className="text-zinc-600 block font-sans">Ping</span>
                      {peer.rttMs !== null ? `${peer.rttMs} ms` : '—'}
                    </div>
                    <div>
                      <span className="text-zinc-600 block font-sans">Sending</span>
                      {formatMbps(peer.uploadBps)}
                    </div>
                    <div>
                      <span className="text-zinc-600 block font-sans">Receiving</span>
                      {formatMbps(peer.downloadBps)}
                    </div>
                    <div>
                      <span className="text-zinc-600 block font-sans">Dropped sound</span>
                      {peer.packetLossPct !== null ? `${peer.packetLossPct}%` : '—'}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
