import { useState, type FormEvent } from 'react';
import {
  Film,
  Headphones,
  Lock,
  Play,
  ShieldCheck,
  Users,
  Wifi,
  ArrowRight,
  Loader2,
} from 'lucide-react';

interface Props {
  initialRoomId: string;
  initialInviteToken: string;
  connected: boolean;
  busy: boolean;
  error: string | null;
  onCreateRoom: (name: string) => void;
  onJoinRoom: (roomId: string, inviteToken: string, name: string) => void;
}

export function LandingPage({
  initialRoomId,
  initialInviteToken,
  connected,
  busy,
  error,
  onCreateRoom,
  onJoinRoom,
}: Props) {
  const hasInvite = Boolean(initialRoomId && initialInviteToken);
  const [mode, setMode] = useState<'create' | 'join'>(hasInvite ? 'join' : 'create');
  const [name, setName] = useState(() => {
    try {
      return localStorage.getItem('afterhours:name') || '';
    } catch {
      return '';
    }
  });
  const [inviteInput, setInviteInput] = useState(() =>
    hasInvite
      ? `${window.location.origin}/?room=${initialRoomId}&invite=${initialInviteToken}`
      : '',
  );
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setLocalError('Please enter your display name.');
      return;
    }
    try {
      localStorage.setItem('afterhours:name', trimmedName);
    } catch {
      // ignore storage failure
    }

    if (mode === 'create') {
      onCreateRoom(trimmedName);
      return;
    }

    let roomId = initialRoomId;
    let inviteToken = initialInviteToken;
    const raw = inviteInput.trim();
    if (raw) {
      try {
        const parsed = new URL(raw, window.location.origin);
        roomId = parsed.searchParams.get('room') || roomId;
        inviteToken = parsed.searchParams.get('invite') || inviteToken;
      } catch {
        setLocalError('Please paste a valid Afterhours invitation link.');
        return;
      }
    }
    if (!roomId || !inviteToken) {
      setLocalError('Please paste the full invitation link shared by your host.');
      return;
    }
    onJoinRoom(roomId, inviteToken, trimmedName);
  };

  const shownError = localError || error;

  return (
    <div className="min-h-screen cinema-backdrop flex flex-col">
      {/* Top minimal bar */}
      <header className="w-full max-w-6xl mx-auto px-4 sm:px-6 pt-5 pb-3 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-orange-500 to-purple-600 flex items-center justify-center shadow-lg shadow-orange-500/20">
            <Play className="w-4 h-4 text-white fill-white ml-0.5" />
          </div>
          <span className="font-semibold tracking-tight text-lg text-white">Afterhours</span>
        </div>

        <div className="glass-pill rounded-full px-3 py-1.5 text-xs flex items-center gap-2 text-zinc-300">
          <span
            className={`w-2 h-2 rounded-full ${
              connected ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]' : 'bg-amber-400 animate-pulse'
            }`}
          />
          <span>{connected ? 'Ready' : 'Connecting…'}</span>
        </div>
      </header>

      {/* Main hero */}
      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-4 sm:py-12 grid lg:grid-cols-12 gap-6 lg:gap-12 items-center">
        <section className="lg:col-span-7 space-y-4 sm:space-y-6">
          <div className="inline-flex items-center gap-2 rounded-full border border-orange-500/25 bg-orange-500/10 px-3 py-1 text-xs font-medium text-orange-300">
            <Lock className="w-3.5 h-3.5" />
            <span>Private watch room</span>
          </div>

          <h1 className="font-display text-4xl sm:text-6xl lg:text-7xl leading-[1.04] tracking-tight text-white">
            Watch a movie together,{' '}
            <span className="italic bg-gradient-to-r from-orange-400 via-amber-300 to-purple-400 bg-clip-text text-transparent">
              from your own couch.
            </span>
          </h1>

          <p className="text-sm sm:text-lg text-zinc-400 max-w-xl leading-relaxed">
            Pick a video from your laptop, paste a YouTube link, or share your screen. Watch
            together and chat over voice or text—no uploads, no accounts.
          </p>

          <div className="grid sm:grid-cols-3 gap-3 pt-2 max-w-xl">
            <div className="glass-panel rounded-2xl p-3.5 space-y-1.5">
              <Film className="w-4 h-4 text-orange-400" />
              <div className="text-sm font-medium text-white">Your own file</div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Plays straight from the host’s laptop. Nothing gets uploaded.
              </p>
            </div>
            <div className="glass-panel rounded-2xl p-3.5 space-y-1.5">
              <Headphones className="w-4 h-4 text-purple-400" />
              <div className="text-sm font-medium text-white">Talk while you watch</div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Mics start muted. The movie gets quieter when someone speaks.
              </p>
            </div>
            <div className="glass-panel rounded-2xl p-3.5 space-y-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <div className="text-sm font-medium text-white">Just your group</div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Invite link only. No sign-ups, nothing saved online.
              </p>
            </div>
          </div>
        </section>

        {/* Action card */}
        <section className="lg:col-span-5">
          <div className="glass-panel rounded-3xl p-5 sm:p-7 shadow-[0_24px_80px_rgba(0,0,0,0.55)]">
            <div className="flex rounded-xl bg-white/5 p-1 mb-6" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'create'}
                onClick={() => {
                  setMode('create');
                  setLocalError(null);
                }}
                className={`flex-1 py-2 text-sm font-medium rounded-lg transition ${
                  mode === 'create'
                    ? 'bg-gradient-to-r from-orange-500 to-orange-600 text-white shadow-lg shadow-orange-500/20'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Host a room
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'join'}
                onClick={() => {
                  setMode('join');
                  setLocalError(null);
                }}
                className={`flex-1 py-2 text-sm font-medium rounded-lg transition ${
                  mode === 'join'
                    ? 'bg-gradient-to-r from-purple-500 to-orange-500 text-white shadow-lg shadow-purple-500/20'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Join a room
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="display-name" className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Your name
                </label>
                <input
                  id="display-name"
                  type="text"
                  maxLength={32}
                  autoComplete="nickname"
                  placeholder="e.g. Sam"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full rounded-xl bg-black/50 border border-white/10 px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-orange-500/60 focus:border-orange-500/60 transition"
                />
              </div>

              {mode === 'join' && (
                <div>
                  <label htmlFor="invite-url" className="block text-xs font-medium text-zinc-400 mb-1.5">
                    Invite link
                  </label>
                  <input
                    id="invite-url"
                    type="text"
                    placeholder="https://…/?room=…&invite=…"
                    value={inviteInput}
                    onChange={(e) => setInviteInput(e.target.value)}
                    className="w-full rounded-xl bg-black/50 border border-white/10 px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-purple-500/60 focus:border-purple-500/60 transition font-mono-num text-xs"
                  />
                </div>
              )}

              {shownError && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200 leading-relaxed">
                  {shownError}
                </div>
              )}

              <button
                type="submit"
                disabled={busy || !connected}
                className="w-full rounded-xl bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-400 hover:to-amber-400 disabled:opacity-50 disabled:cursor-not-allowed py-3 px-4 text-sm font-semibold text-zinc-950 flex items-center justify-center gap-2 transition shadow-lg shadow-orange-500/20"
              >
                {busy ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>{mode === 'create' ? 'Creating room…' : 'Joining…'}</span>
                  </>
                ) : (
                  <>
                    <span>{mode === 'create' ? 'Start Room' : 'Join Room'}</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </form>

            <div className="mt-5 pt-4 border-t border-white/5 flex items-center justify-between text-xs text-zinc-500">
              <span className="flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5" /> No room limit
              </span>
              <span className="flex items-center gap-1.5">
                <Wifi className="w-3.5 h-3.5" /> Stays private
              </span>
            </div>
          </div>

          <p className="mt-4 text-center text-xs text-zinc-500 px-2">
            Good to know: bigger files and more viewers need faster upload on the sharer’s Wi-Fi.
          </p>
        </section>
      </main>

      <footer className="w-full max-w-6xl mx-auto px-4 sm:px-6 pb-5 text-xs text-zinc-600 flex flex-wrap items-center justify-between gap-2">
        <span>Afterhours · Made for quiet movie nights</span>
        <span>Only share videos you’re allowed to share.</span>
      </footer>
    </div>
  );
}
