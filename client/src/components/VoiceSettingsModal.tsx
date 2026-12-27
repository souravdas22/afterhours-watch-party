import { useEffect, useState } from 'react';
import { Mic, Sliders, Volume2, X } from 'lucide-react';
import type { VoiceSettings } from '../types';

interface Props {
  open: boolean;
  settings: VoiceSettings;
  microphones: MediaDeviceInfo[];
  onChange: (next: Partial<VoiceSettings>) => void;
  onRefreshDevices: () => void;
  onClose: () => void;
}

export function VoiceSettingsModal({
  open,
  settings,
  microphones,
  onChange,
  onRefreshDevices,
  onClose,
}: Props) {
  const [capturingKey, setCapturingKey] = useState(false);

  useEffect(() => {
    if (!open) {
      setCapturingKey(false);
      return;
    }
    onRefreshDevices();
  }, [open, onRefreshDevices]);

  useEffect(() => {
    if (!capturingKey) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') {
        setCapturingKey(false);
        return;
      }
      onChange({ pushToTalkKey: e.code });
      setCapturingKey(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [capturingKey, onChange]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="glass-panel rounded-2xl w-full max-w-md max-h-[90dvh] overflow-y-auto p-4 sm:p-6 shadow-2xl animate-fade-in-up"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2.5">
            <Sliders className="w-5 h-5 text-orange-400" />
            <h2 className="text-base font-semibold text-white">Sound settings</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-400 hover:text-white p-1 rounded-lg hover:bg-white/10 transition"
            aria-label="Close voice settings"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-5 text-sm">
          {/* Mic selector */}
          <div>
            <label className="flex items-center gap-1.5 text-xs font-medium text-zinc-400 mb-1.5">
              <Mic className="w-3.5 h-3.5" /> Microphone
            </label>
            <select
              value={settings.micDeviceId}
              onChange={(e) => onChange({ micDeviceId: e.target.value })}
              className="w-full rounded-xl bg-black/60 border border-white/10 px-3 py-2 text-sm text-zinc-100 focus:outline-none focus:ring-2 focus:ring-orange-500/50"
            >
              <option value="default">Default microphone</option>
              {microphones.map((mic, i) => (
                <option key={mic.deviceId || i} value={mic.deviceId}>
                  {mic.label || `Microphone ${i + 1}`}
                </option>
              ))}
            </select>
          </div>

          {/* Processing toggles */}
          <div className="space-y-2.5">
            {(
              [
                ['echoCancellation', 'Reduce echo', 'Stops movie sound from looping back'],
                ['noiseSuppression', 'Reduce background noise', 'Cuts down fan and keyboard sounds'],
                ['autoGainControl', 'Even out voice volume', 'Keeps quiet and loud mics balanced'],
              ] as const
            ).map(([key, title, desc]) => (
              <label
                key={key}
                className="flex items-center justify-between gap-3 rounded-xl bg-white/[0.03] border border-white/5 px-3.5 py-2.5 cursor-pointer hover:bg-white/[0.06] transition"
              >
                <div>
                  <div className="text-zinc-100 font-medium text-xs">{title}</div>
                  <div className="text-zinc-500 text-xs">{desc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={settings[key]}
                  onChange={(e) => onChange({ [key]: e.target.checked })}
                  className="accent-orange-500 w-4 h-4 rounded"
                />
              </label>
            ))}
          </div>

          {/* Push to talk */}
          <div className="rounded-xl bg-white/[0.03] border border-white/5 p-3.5 space-y-2.5">
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <div>
                <div className="text-zinc-100 font-medium text-xs">Push-to-talk</div>
                <div className="text-zinc-500 text-xs">Only unmutes while you hold a key</div>
              </div>
              <input
                type="checkbox"
                checked={settings.pushToTalk}
                onChange={(e) => onChange({ pushToTalk: e.target.checked })}
                className="accent-orange-500 w-4 h-4"
              />
            </label>
            {settings.pushToTalk && (
              <div className="flex items-center justify-between pt-1">
                <span className="text-xs text-zinc-400">Hold Key</span>
                <button
                  type="button"
                  onClick={() => setCapturingKey(true)}
                  className="px-3 py-1 rounded-lg border border-orange-500/40 bg-orange-500/10 text-xs font-mono-num text-orange-200 hover:bg-orange-500/20 transition"
                >
                  {capturingKey ? 'Press any key…' : settings.pushToTalkKey}
                </button>
              </div>
            )}
          </div>

          {/* Audio ducking */}
          <div className="rounded-xl bg-white/[0.03] border border-white/5 p-3.5 space-y-3">
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <div className="flex items-center gap-2">
                <Volume2 className="w-4 h-4 text-purple-400" />
                <div>
                  <div className="text-zinc-100 font-medium text-xs">Lower movie when talking</div>
                  <div className="text-zinc-500 text-xs">
                    Gently turns the movie down just for you when someone speaks
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.duckingEnabled}
                onChange={(e) => onChange({ duckingEnabled: e.target.checked })}
                className="accent-purple-500 w-4 h-4"
              />
            </label>

            {settings.duckingEnabled && (
              <div className="space-y-1.5">
                <div className="flex justify-between text-xs text-zinc-400">
                  <span>Lower movie to</span>
                  <span className="font-mono-num text-orange-300">
                    {Math.round(settings.duckingLevel * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0.1}
                  max={0.8}
                  step={0.05}
                  value={settings.duckingLevel}
                  onChange={(e) => onChange({ duckingLevel: Number(e.target.value) })}
                  className="cinema-slider w-full"
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
