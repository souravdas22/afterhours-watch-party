import dotenv from 'dotenv';
import type { IceServerConfig } from '../../shared/protocol.js';

dotenv.config();

export interface ServerConfig {
  host: string;
  port: number;
  publicUrl: string | null;
  maxParticipants: number;
  roomTtlMs: number;
  hostReconnectGraceMs: number;
  allowedOrigins: string[];
  iceServers: IceServerConfig[];
  isProduction: boolean;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function loadConfig(): ServerConfig {
  const port = Math.min(65535, Math.max(1, Number(process.env.PORT) || 3000));
  const host = (process.env.HOST || '127.0.0.1').trim();
  const rawMax = Number(process.env.MAX_PARTICIPANTS);
  // 0 (the default) means no participant limit; positive values >= 2 enforce an explicit cap.
  const maxParticipants =
    Number.isFinite(rawMax) && rawMax >= 2 ? Math.floor(rawMax) : 0;
  const roomTtlMinutes = Math.max(10, Number(process.env.ROOM_TTL_MINUTES) || 360);
  const hostGraceSeconds = Math.max(15, Number(process.env.HOST_RECONNECT_GRACE_SECONDS) || 120);

  const stunUrls = parseList(
    process.env.STUN_URLS ?? 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302',
  );
  const iceServers: IceServerConfig[] = [];
  if (stunUrls.length > 0) {
    iceServers.push({ urls: stunUrls });
  }

  const turnUrls = parseList(process.env.TURN_URLS);
  const turnUsername = process.env.TURN_USERNAME?.trim();
  const turnCredential = process.env.TURN_CREDENTIAL?.trim();
  if (turnUrls.length > 0 && turnUsername && turnCredential) {
    iceServers.push({
      urls: turnUrls,
      username: turnUsername,
      credential: turnCredential,
    });
  }

  return {
    host,
    port,
    publicUrl: normalizeUrl(process.env.PUBLIC_URL),
    maxParticipants,
    roomTtlMs: roomTtlMinutes * 60 * 1000,
    hostReconnectGraceMs: hostGraceSeconds * 1000,
    allowedOrigins: parseList(process.env.ALLOWED_ORIGINS),
    iceServers,
    isProduction: process.env.NODE_ENV === 'production',
  };
}
