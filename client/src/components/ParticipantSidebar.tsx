import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Crown,
  Loader2,
  MessageSquare,
  Mic,
  MicOff,
  RefreshCw,
  UserMinus,
  Video,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { getInitials } from '../lib/formatters';
import type { ChatMessage, ParticipantPublic } from '../types';
import { MemberCams } from './MemberCams';
import { RoomChat } from './RoomChat';

interface Props {
  open: boolean;
  isMobileDrawer?: boolean;
  selfId: string;
  isHost: boolean;
  participants: ParticipantPublic[];
  maxParticipants: number;
  hasInviteToken: boolean;
  inviteCopied: boolean;
  peerVolumes: Record<string, number>;
  localSpeaking: boolean;
  chatMessages: ChatMessage[];
  chatDisabled?: boolean;
  showChat?: boolean;
  localCamStream: MediaStream | null;
  remoteCamStreams: Record<string, MediaStream | null>;
  localCamEnabled: boolean;
  onSendChat: (text: string) => Promise<{ ok: boolean; error?: string }>;
  onCopyInvite: () => void;
  onRegenerateInvite: () => void;
  onKickParticipant: (id: string) => void;
  onPeerVolumeChange: (peerId: string, volume: number) => void;
  onClose: () => void;
}

export function ParticipantSidebar({
  open,
  isMobileDrawer = false,
  selfId,
  isHost,
  participants,
  maxParticipants,
  hasInviteToken,
  inviteCopied,
  peerVolumes,
  localSpeaking,
  chatMessages,
  chatDisabled = false,
  showChat = true,
  localCamStream,
  remoteCamStreams,
  localCamEnabled,
  onSendChat,
  onCopyInvite,
  onRegenerateInvite,
  onKickParticipant,
  onPeerVolumeChange,
  onClose,
}: Props) {
  const [peopleOpen, setPeopleOpen] = useState(true);
  const [panelTab, setPanelTab] = useState<'chat' | 'cams'>('chat');
  const [unreadChat, setUnreadChat] = useState(0);
  const prevMsgCountRef = useRef(chatMessages.length);

  useEffect(() => {
    const added = chatMessages.length - prevMsgCountRef.current;
    prevMsgCountRef.current = chatMessages.length;
    if (added > 0 && panelTab === 'cams') {
      setUnreadChat((n) => n + added);
    }
  }, [chatMessages.length, panelTab]);

  useEffect(() => {
    if (panelTab === 'chat') setUnreadChat(0);
  }, [panelTab]);

  if (!open) return null;

  const activeCamsCount = participants.filter((p) => p.connected && p.camEnabled).length;

  const connectedCount = participants.filter((p) => p.connected).length;
  const hasLimit = maxParticipants > 0;
  const openSlots = hasLimit ? Math.max(0, maxParticipants - connectedCount) : 0;

  const content = (
    <aside className="flex flex-col h-full bg-[#0d0d12]/95 border-l border-white/8 w-full sm:w-80 shrink-0 select-none overflow-hidden">
      {/* Header */}
      <div className="px-3.5 py-2.5 border-b border-white/8 flex items-center justify-between shrink-0">
        <button
          type="button"
          onClick={() => setPeopleOpen((v) => !v)}
          className="flex items-center gap-2 text-left hover:opacity-90 transition"
        >
          <div>
            <h2 className="text-sm font-semibold text-white">Watching now</h2>
            <p className="text-[11px] text-zinc-500">
              {hasLimit ? `${connectedCount} / ${maxParticipants} here` : `${connectedCount} here`}
            </p>
          </div>
          {peopleOpen ? (
            <ChevronUp className="w-3.5 h-3.5 text-zinc-500" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
          )}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="text-zinc-400 hover:text-white p-1.5 rounded-lg hover:bg-white/10 transition"
          aria-label="Close sidebar"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Collapsible people & invite section */}
      {(peopleOpen || !showChat) && (
        <div
          className={
            showChat
              ? 'shrink-0 max-h-[46%] flex flex-col overflow-hidden'
              : 'flex-1 min-h-0 flex flex-col overflow-hidden'
          }
        >
          {/* Invite section (host only — invite tokens are never exposed to guests) */}
          {isHost && hasInviteToken && (
            <div className="px-3 py-2 border-b border-white/6 flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={onCopyInvite}
                className={`flex-1 rounded-xl px-2.5 py-2 text-xs font-medium flex items-center justify-center gap-1.5 transition ${
                  inviteCopied
                    ? 'bg-emerald-500/20 border border-emerald-500/40 text-emerald-200'
                    : 'bg-gradient-to-r from-orange-500/20 to-purple-500/20 border border-orange-500/30 text-orange-100 hover:from-orange-500/30 hover:to-purple-500/30'
                }`}
              >
                {inviteCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{inviteCopied ? 'Link copied' : 'Copy invite link'}</span>
              </button>
              <button
                type="button"
                onClick={onRegenerateInvite}
                title="Make a new link"
                aria-label="Make a new link"
                className="rounded-xl p-2 text-zinc-400 hover:text-zinc-200 bg-white/5 hover:bg-white/10 border border-white/8 transition"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Participant list */}
          <div className="flex-1 min-h-0 overflow-y-auto p-2.5 space-y-1.5">
            {participants.map((p) => {
              const isSelf = p.id === selfId;
              const isSpeaking = isSelf ? localSpeaking : p.speaking;
              const vol = peerVolumes[p.id] ?? 1;

              return (
                <div
                  key={p.id}
                  className="rounded-xl bg-white/[0.03] border border-white/[0.06] px-2.5 py-2 space-y-1.5 transition"
                >
                  <div className="flex items-center gap-2.5">
                    {/* Avatar */}
                    <div className="relative shrink-0">
                      <div
                        className={`w-8 h-8 rounded-full flex items-center justify-center text-[11px] font-bold text-white border-2 transition ${
                          isSpeaking ? 'speaking-ring' : 'border-white/10'
                        }`}
                        style={{ backgroundColor: p.avatarColor }}
                      >
                        {getInitials(p.name)}
                      </div>
                      <span
                        className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-[#0d0d12] ${
                          !p.connected
                            ? 'bg-rose-500'
                            : p.buffering
                              ? 'bg-amber-400'
                              : 'bg-emerald-400'
                        }`}
                      />
                    </div>

                    {/* Info */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span className="text-xs font-medium text-white truncate">{p.name}</span>
                        {isSelf && (
                          <span className="text-[9px] px-1 py-0.5 rounded bg-white/10 text-zinc-300">
                            You
                          </span>
                        )}
                        {p.role === 'host' && (
                          <span className="inline-flex items-center gap-0.5 text-[9px] px-1 py-0.5 rounded bg-orange-500/20 text-orange-300 font-medium">
                            <Crown className="w-2.5 h-2.5" /> Host
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-1.5 text-[10px] text-zinc-400">
                        {!p.connected ? (
                          <span className="text-rose-400 flex items-center gap-1">
                            <WifiOff className="w-2.5 h-2.5" /> Reconnecting…
                          </span>
                        ) : p.buffering ? (
                          <span className="text-amber-300 flex items-center gap-1">
                            <Loader2 className="w-2.5 h-2.5 animate-spin" /> Buffering
                          </span>
                        ) : p.ready ? (
                          <span className="text-emerald-400 flex items-center gap-1">
                            <Wifi className="w-2.5 h-2.5" /> Ready
                          </span>
                        ) : (
                          <span className="text-zinc-500 flex items-center gap-1">
                            <Wifi className="w-2.5 h-2.5" /> {p.connectionQuality === 'connecting' ? 'Connecting' : 'Standby'}
                          </span>
                        )}

                        {p.bufferSeconds > 0 && p.connected && (
                          <span className="font-mono-num text-zinc-500">
                            {p.bufferSeconds.toFixed(0)}s buf
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Mic indicator */}
                    <div className="flex items-center gap-0.5 shrink-0">
                      <span
                        className={`p-1 rounded-lg ${
                          p.micEnabled
                            ? isSpeaking
                              ? 'bg-orange-500/25 text-orange-300'
                              : 'bg-white/8 text-zinc-200'
                            : 'text-zinc-600'
                        }`}
                        title={p.micEnabled ? 'Microphone active' : 'Microphone muted'}
                      >
                        {p.micEnabled ? <Mic className="w-3 h-3" /> : <MicOff className="w-3 h-3" />}
                      </span>

                      {isHost && p.role === 'guest' && (
                        <button
                          type="button"
                          onClick={() => onKickParticipant(p.id)}
                          className="p-1 rounded-lg text-zinc-500 hover:text-rose-400 hover:bg-rose-500/10 transition"
                          title={`Remove ${p.name}`}
                          aria-label={`Remove ${p.name}`}
                        >
                          <UserMinus className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Per-participant voice volume (personal only) */}
                  {!isSelf && (
                    <div className="flex items-center gap-2 pt-1 border-t border-white/5">
                      <button
                        type="button"
                        onClick={() => onPeerVolumeChange(p.id, vol > 0 ? 0 : 1)}
                        className="text-zinc-400 hover:text-white transition"
                        aria-label={vol > 0 ? `Mute ${p.name}` : `Unmute ${p.name}`}
                      >
                        {vol > 0 ? <Volume2 className="w-3 h-3" /> : <VolumeX className="w-3 h-3 text-rose-400" />}
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={vol}
                        onChange={(e) => onPeerVolumeChange(p.id, Number(e.target.value))}
                        className="cinema-slider flex-1"
                        aria-label={`${p.name} voice volume`}
                      />
                      <span className="text-[10px] font-mono-num text-zinc-500 w-7 text-right">
                        {Math.round(vol * 100)}%
                      </span>
                    </div>
                  )}
                </div>
              );
            })}

            {/* Empty seats (only when room cap is configured) */}
            {Array.from({ length: openSlots }).map((_, i) => (
              <div
                key={`empty-${i}`}
                className="rounded-xl border border-dashed border-white/10 p-2.5 flex items-center gap-2.5 text-zinc-600"
              >
                <div className="w-7 h-7 rounded-full border border-dashed border-white/15 flex items-center justify-center text-xs">
                  +
                </div>
                <div className="text-[11px] text-zinc-500">Empty seat</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Chat | Cams toggle pinned beside the movie (desktop) */}
      {showChat && (
        <div className="flex-1 min-h-0 flex flex-col border-t border-white/8">
          <div className="flex p-1.5 gap-1 border-b border-white/6 bg-[#0b0b10]/80 shrink-0" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={panelTab === 'chat'}
              onClick={() => setPanelTab('chat')}
              className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition ${
                panelTab === 'chat'
                  ? 'bg-white/12 text-white'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-white/5'
              }`}
            >
              <MessageSquare className="w-3.5 h-3.5 text-orange-400" />
              <span>Chat</span>
              {unreadChat > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-orange-500 text-zinc-950 text-[10px] font-semibold leading-none">
                  {unreadChat}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={panelTab === 'cams'}
              onClick={() => setPanelTab('cams')}
              className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition ${
                panelTab === 'cams'
                  ? 'bg-white/12 text-white'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-white/5'
              }`}
            >
              <Video className="w-3.5 h-3.5 text-purple-400" />
              <span>Cams</span>
              {activeCamsCount > 0 && (
                <span className="text-[10px] font-mono-num text-emerald-300">
                  {activeCamsCount}
                </span>
              )}
            </button>
          </div>

          {panelTab === 'chat' ? (
            <RoomChat
              messages={chatMessages}
              selfId={selfId}
              disabled={chatDisabled}
              variant="sidebar"
              hideHeader
              onSend={onSendChat}
            />
          ) : (
            <MemberCams
              participants={participants}
              selfId={selfId}
              localCamStream={localCamStream}
              remoteCamStreams={remoteCamStreams}
              localSpeaking={localSpeaking}
              localCamEnabled={localCamEnabled}
            />
          )}
        </div>
      )}
    </aside>
  );

  if (isMobileDrawer) {
    return (
      <div className="fixed inset-0 z-40 flex justify-end lg:hidden">
        <div className="flex-1 bg-black/60 backdrop-blur-xs" onClick={onClose} />
        <div className="w-[min(90vw,320px)] h-full">{content}</div>
      </div>
    );
  }

  return <div className="hidden lg:flex h-full">{content}</div>;
}
