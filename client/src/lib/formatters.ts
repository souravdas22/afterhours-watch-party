export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 10 || idx === 0 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`;
}

export function formatMbps(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0.0 Mbps';
  return `${(bps / 1_000_000).toFixed(1)} Mbps`;
}

export function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function buildInviteUrl(params: {
  roomId: string;
  inviteToken: string;
  publicUrl?: string | null;
}): string {
  const base = params.publicUrl || window.location.origin;
  const url = new URL(base);
  url.pathname = '/';
  url.searchParams.set('room', params.roomId);
  url.searchParams.set('invite', params.inviteToken);
  return url.toString();
}

export function estimateRequiredUploadMbps(
  fileSizeBytes: number,
  durationSeconds: number,
  guestCount = 2,
): { avgMbps: number; recommendedMbps: number; perGuestMbps: number } {
  if (!fileSizeBytes || !durationSeconds || durationSeconds <= 0) {
    return { avgMbps: 0, recommendedMbps: 0, perGuestMbps: 0 };
  }
  const perGuestMbps = (fileSizeBytes * 8) / durationSeconds / 1_000_000;
  const avgMbps = perGuestMbps * guestCount;
  // Recommend ~1.65x headroom for peaks, retransmits, and voice chat
  const recommendedMbps = avgMbps * 1.65;
  return { avgMbps, recommendedMbps, perGuestMbps };
}
