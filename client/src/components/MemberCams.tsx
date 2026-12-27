import { useEffect, useRef } from 'react';
import { VideoOff } from 'lucide-react';
import { getInitials } from '../lib/formatters';
import type { ParticipantPublic } from '../types';

interface CamTileProps {
  participant: ParticipantPublic;
  stream: MediaStream | null;
  isSelf: boolean;
  speaking: boolean;
  camOn: boolean;
}

function CamTile({ participant, stream, isSelf, speaking, camOn }: CamTileProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const showVideo = Boolean(camOn && stream && stream.getVideoTracks().length > 0);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (showVideo && stream) {
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      void el.play().catch(() => {});
    } else if (el.srcObject) {
      el.srcObject = null;
    }
  }, [showVideo, stream]);

  return (
    <div
      className={`relative aspect-video rounded-xl overflow-hidden bg-white/[0.04] border transition ${
        speaking ? 'border-orange-500 ring-2 ring-orange-500/40' : 'border-white/8'
      }`}
    >
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        className={`w-full h-full object-cover ${isSelf ? 'scale-x-[-1]' : ''} ${
          showVideo ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      />

      {!showVideo && (
        <div className="absolute inset-0 flex items-center justify-center">
          <div
            className={`w-10 h-10 rounded-full flex items-center justify-center text-xs font-bold text-white border-2 ${
              speaking ? 'speaking-ring' : 'border-white/10'
            }`}
            style={{ backgroundColor: participant.avatarColor }}
          >
            {getInitials(participant.name)}
          </div>
        </div>
      )}

      <div className="absolute inset-x-1.5 bottom-1.5 flex items-center justify-between gap-1 pointer-events-none">
        <span className="max-w-[82%] truncate rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
          {isSelf ? `${participant.name} (You)` : participant.name}
        </span>
        {!camOn && (
          <span className="rounded-md bg-black/70 p-0.5 text-zinc-400">
            <VideoOff className="w-2.5 h-2.5" />
          </span>
        )}
      </div>
    </div>
  );
}

interface Props {
  participants: ParticipantPublic[];
  selfId: string;
  localCamStream: MediaStream | null;
  remoteCamStreams: Record<string, MediaStream | null>;
  localSpeaking: boolean;
  localCamEnabled: boolean;
}

export function MemberCams({
  participants,
  selfId,
  localCamStream,
  remoteCamStreams,
  localSpeaking,
  localCamEnabled,
}: Props) {
  const connected = participants.filter((p) => p.connected);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-2.5 bg-[#0b0b10]/60">
      <div
        className={`grid gap-2 ${
          connected.length <= 2 ? 'grid-cols-1' : 'grid-cols-2'
        }`}
      >
        {connected.map((p) => {
          const isSelf = p.id === selfId;
          return (
            <CamTile
              key={p.id}
              participant={p}
              stream={isSelf ? localCamStream : remoteCamStreams[p.id] ?? null}
              isSelf={isSelf}
              speaking={isSelf ? localSpeaking : p.speaking}
              camOn={isSelf ? localCamEnabled : Boolean(p.camEnabled)}
            />
          );
        })}
      </div>
    </div>
  );
}
