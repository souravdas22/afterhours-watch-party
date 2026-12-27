import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronUp, MessageSquare, Send } from 'lucide-react';
import { MAX_CHAT_MESSAGE_LENGTH, type ChatMessage } from '../types';

interface Props {
  messages: ChatMessage[];
  selfId: string;
  disabled?: boolean;
  variant?: 'below' | 'sidebar';
  hideHeader?: boolean;
  onSend: (text: string) => Promise<{ ok: boolean; error?: string }>;
}

function formatChatTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function RoomChat({
  messages,
  selfId,
  disabled = false,
  variant = 'sidebar',
  hideHeader = false,
  onSend,
}: Props) {
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const prevCountRef = useRef(messages.length);
  const stickToBottomRef = useRef(true);
  const isSidebar = variant === 'sidebar';

  useEffect(() => {
    const added = messages.length - prevCountRef.current;
    prevCountRef.current = messages.length;
    if (added <= 0) return;

    if (!open) {
      setUnreadCount((c) => c + added);
      return;
    }

    if (stickToBottomRef.current && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages.length, open]);

  useEffect(() => {
    if (open) {
      setUnreadCount(0);
      if (listRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
    }
  }, [open]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 48;
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || sending || disabled) return;
    setSending(true);
    try {
      const res = await onSend(text);
      if (res.ok) {
        setDraft('');
        stickToBottomRef.current = true;
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <section
      aria-label="Room chat"
      className={
        isSidebar
          ? 'flex-1 min-h-0 flex flex-col bg-[#0b0b10]/60'
          : hideHeader
            ? 'flex flex-col shrink-0'
            : 'glass-panel rounded-2xl overflow-hidden flex flex-col shrink-0'
      }
    >
      {!hideHeader && (
        <button
          type="button"
          onClick={() => {
            if (!isSidebar) setOpen((v) => !v);
          }}
          className={`w-full px-3.5 py-2 flex items-center justify-between gap-2 text-left shrink-0 ${
            isSidebar ? 'cursor-default border-b border-white/6' : 'hover:bg-white/[0.03] transition'
          }`}
        >
          <div className="flex items-center gap-2">
            <MessageSquare className="w-3.5 h-3.5 text-orange-400" />
            <span className="text-xs font-semibold text-white">Room chat</span>
            {messages.length > 0 && (
              <span className="text-[11px] font-mono-num text-zinc-500">{messages.length}</span>
            )}
            {!open && unreadCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-orange-500 text-zinc-950 text-[10px] font-semibold">
                {unreadCount} new
              </span>
            )}
          </div>
          {!isSidebar &&
            (open ? (
              <ChevronDown className="w-4 h-4 text-zinc-400" />
            ) : (
              <ChevronUp className="w-4 h-4 text-zinc-400" />
            ))}
        </button>
      )}

      {(isSidebar || open) && (
        <div className={`flex flex-col ${isSidebar ? 'flex-1 min-h-0' : 'border-t border-white/8'}`}>
          <div
            ref={listRef}
            onScroll={handleScroll}
            className={
              isSidebar
                ? 'flex-1 min-h-0 overflow-y-auto px-3.5 py-2.5 space-y-2'
                : 'h-44 sm:h-48 overflow-y-auto px-3.5 sm:px-5 py-3 space-y-2.5'
            }
          >
            {messages.length === 0 ? (
              <div className="h-full min-h-[80px] flex items-center justify-center text-xs text-zinc-500">
                Say hi to start the chat.
              </div>
            ) : (
              messages.map((msg) => {
                const isSelf = msg.senderId === selfId;
                return (
                  <div key={msg.id} className="flex items-start gap-2 text-xs">
                    <div
                      className="w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold text-white shrink-0 mt-0.5"
                      style={{ backgroundColor: msg.avatarColor || '#f97316' }}
                      aria-hidden="true"
                    >
                      {msg.senderName.slice(0, 1).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-1.5">
                        <span
                          className={`font-semibold truncate ${
                            isSelf ? 'text-orange-300' : 'text-zinc-200'
                          }`}
                        >
                          {isSelf ? `${msg.senderName} (You)` : msg.senderName}
                        </span>
                        <span className="text-[10px] font-mono-num text-zinc-500 shrink-0">
                          {formatChatTime(msg.sentAt)}
                        </span>
                      </div>
                      <p className="text-zinc-300 whitespace-pre-wrap break-words leading-snug mt-0.5">
                        {msg.text}
                      </p>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <form
            onSubmit={(e) => void handleSubmit(e)}
            className="border-t border-white/8 px-3 py-2 flex items-center gap-2 bg-black/25 shrink-0"
          >
            <input
              type="text"
              value={draft}
              maxLength={MAX_CHAT_MESSAGE_LENGTH}
              disabled={disabled}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={disabled ? 'Reconnecting to chat…' : 'Write a message…'}
              aria-label="Chat message"
              className="flex-1 min-w-0 rounded-xl bg-black/50 border border-white/10 px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-orange-500/60 disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={disabled || sending || !draft.trim()}
              aria-label="Send message"
              className="inline-flex items-center justify-center rounded-xl bg-orange-500 hover:bg-orange-400 disabled:opacity-40 disabled:hover:bg-orange-500 text-zinc-950 font-semibold p-2 transition shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
          </form>
        </div>
      )}
    </section>
  );
}
