import {
  STREAM_BINARY_HEADER_BYTES,
  STREAM_MAX_HTTP_RANGE_BYTES,
  hashRequestId,
  type MediaControlMessage,
  type MovieMetadata,
} from '../types';

const MAX_CACHE_BYTES = 48 * 1024 * 1024; // 48 MB bounded LRU cache for overlapping header/seek reads

interface PendingRequest {
  reqId: string;
  reqHash: number;
  fileId: string;
  start: number;
  end: number;
  port: MessagePort;
  chunks: Uint8Array[];
  receivedBytes: number;
  expectedBytes: number;
  done: boolean;
  generation: number;
  sent: boolean;
  createdAt: number;
  retryTimer: number | null;
}

interface CachedRange {
  key: string;
  fileId: string;
  start: number;
  end: number;
  mimeType: string;
  totalSize: number;
  data: Uint8Array;
  lastUsedAt: number;
}

export function decodeChunkFrame(buf: ArrayBuffer): {
  reqHash: number;
  offset: number;
  payload: Uint8Array;
} | null {
  if (buf.byteLength < STREAM_BINARY_HEADER_BYTES) return null;
  const view = new DataView(buf);
  if (
    view.getUint8(0) !== 0x41 ||
    view.getUint8(1) !== 0x48 ||
    view.getUint8(2) !== 0x43 ||
    view.getUint8(3) !== 0x31
  ) {
    return null;
  }
  const reqHash = view.getUint32(4, false);
  const offset = Number(view.getBigUint64(8, false));
  const payload = new Uint8Array(buf, STREAM_BINARY_HEADER_BYTES);
  return { reqHash, offset, payload };
}

/**
 * Guest-side bridge between the Service Worker virtual HTTP Range server
 * and the host's WebRTC DataChannel.
 */
export class GuestStreamBridge {
  private pendingById = new Map<string, PendingRequest>();
  private pendingByHash = new Map<number, PendingRequest>();
  private cache = new Map<string, CachedRange>();
  private cacheBytes = 0;
  private activeMovie: MovieMetadata | null = null;
  private sendToHost: ((msg: MediaControlMessage) => boolean) | null = null;
  private hostChannelGeneration = 0;
  private lastTransportErrorAt = 0;
  private swListener: ((ev: MessageEvent) => void) | null = null;
  private initPromise: Promise<boolean> | null = null;
  private swReady = false;
  onTransportError?: (message: string) => void;

  async init(): Promise<boolean> {
    if (!('serviceWorker' in navigator)) return false;
    // Idempotent: never attach duplicate message listeners to navigator.serviceWorker
    if (this.swListener) return this.swReady;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        await navigator.serviceWorker.ready;

        // Ensure this tab is controlled by the active Service Worker
        if (!navigator.serviceWorker.controller) {
          await new Promise<void>((resolve) => {
            const timeout = setTimeout(resolve, 2500);
            const onChange = () => {
              clearTimeout(timeout);
              navigator.serviceWorker.removeEventListener('controllerchange', onChange);
              resolve();
            };
            navigator.serviceWorker.addEventListener('controllerchange', onChange);
            reg.active?.postMessage({ type: 'claim' });
          });
        }

        if (!this.swListener) {
          this.swListener = (ev: MessageEvent) => this.handleSwMessage(ev);
          navigator.serviceWorker.addEventListener('message', this.swListener);
        }
        this.swReady = Boolean(navigator.serviceWorker.controller || reg.active);
        return this.swReady;
      } catch {
        this.swReady = false;
        return false;
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  isReady(): boolean {
    return this.swReady;
  }

  getCacheBytes(): number {
    return this.cacheBytes;
  }

  getActiveTransferCount(): number {
    return this.pendingById.size;
  }

  hasRecentTransportError(windowMs = 6000): boolean {
    return this.lastTransportErrorAt > 0 && Date.now() - this.lastTransportErrorAt <= windowMs;
  }

  hasHostSender(): boolean {
    return this.sendToHost !== null;
  }

  clearTransportError(): void {
    this.lastTransportErrorAt = 0;
  }

  setHostSender(fn: ((msg: MediaControlMessage) => boolean) | null): void {
    this.sendToHost = fn;
    this.hostChannelGeneration += 1;
    if (!fn) {
      this.lastTransportErrorAt = Date.now();
      return;
    }

    // Retry any queued or orphaned in-flight requests from an earlier channel generation
    const gen = this.hostChannelGeneration;
    for (const pending of Array.from(this.pendingById.values())) {
      if (pending.done || !this.activeMovie || pending.fileId !== this.activeMovie.fileId) continue;
      if (!pending.sent || pending.generation !== gen) {
        if (pending.retryTimer !== null) {
          clearTimeout(pending.retryTimer);
          pending.retryTimer = null;
        }
        pending.chunks = [];
        pending.receivedBytes = 0;
        pending.generation = gen;
        pending.sent = fn({
          type: 'range_request',
          reqId: pending.reqId,
          fileId: pending.fileId,
          start: pending.start,
          end: pending.end,
          priority: 'high',
        });
      }
    }
  }

  setMovie(movie: MovieMetadata | null): void {
    if (this.activeMovie?.fileId !== movie?.fileId) {
      this.cancelAll();
      this.clearCache();
    }
    this.activeMovie = movie;
  }

  buildStreamUrl(movie: MovieMetadata): string {
    const params = new URLSearchParams({
      size: String(movie.size),
      mime: movie.mimeType || 'video/mp4',
    });
    return `/afterhours-stream/${encodeURIComponent(movie.fileId)}?${params.toString()}`;
  }

  handleControlMessage(msg: MediaControlMessage): void {
    if (msg.type === 'range_start') {
      const pending = this.pendingById.get(msg.reqId);
      if (!pending || pending.done || !this.activeMovie) return;
      // Strictly validate response matches active movie & requested byte range
      if (
        msg.fileId !== pending.fileId ||
        msg.fileId !== this.activeMovie.fileId ||
        msg.totalSize !== this.activeMovie.size ||
        msg.start !== pending.start ||
        msg.end !== pending.end
      ) {
        return;
      }
      pending.expectedBytes = msg.end - msg.start + 1;
      try {
        pending.port.postMessage({
          type: 'start',
          start: msg.start,
          end: msg.end,
          totalSize: msg.totalSize,
          mimeType: msg.mimeType,
        });
      } catch {
        this.cleanupPending(pending);
      }
      return;
    }

    if (msg.type === 'range_end') {
      const pending = this.pendingById.get(msg.reqId);
      if (!pending || pending.done) return;
      if (msg.fileId && msg.fileId !== pending.fileId) return;
      pending.done = true;
      try {
        pending.port.postMessage({ type: 'end' });
      } catch {
        // ignore
      }
      // Cache small/moderate completed windows for fast overlapping reads (e.g. moov atom)
      if (
        this.activeMovie &&
        pending.fileId === this.activeMovie.fileId &&
        pending.receivedBytes > 0 &&
        pending.receivedBytes === pending.expectedBytes &&
        pending.receivedBytes <= STREAM_MAX_HTTP_RANGE_BYTES
      ) {
        const merged = new Uint8Array(pending.receivedBytes);
        let pos = 0;
        for (const chunk of pending.chunks) {
          merged.set(chunk, pos);
          pos += chunk.byteLength;
        }
        this.putCache({
          key: `${pending.fileId}:${pending.start}-${pending.end}`,
          fileId: pending.fileId,
          start: pending.start,
          end: pending.end,
          mimeType: this.activeMovie.mimeType,
          totalSize: this.activeMovie.size,
          data: merged,
          lastUsedAt: Date.now(),
        });
      }
      this.cleanupPending(pending);
      return;
    }

    if (msg.type === 'range_error') {
      const pending = this.pendingById.get(msg.reqId);
      if (!pending || pending.done) return;
      if (msg.fileId && msg.fileId !== pending.fileId) return;
      pending.done = true;
      this.lastTransportErrorAt = Date.now();
      this.onTransportError?.(msg.error);
      try {
        pending.port.postMessage({ type: 'error', error: msg.error });
      } catch {
        // ignore
      }
      this.cleanupPending(pending);
    }
  }

  handleBinaryFrame(buf: ArrayBuffer): void {
    const decoded = decodeChunkFrame(buf);
    if (!decoded) return;
    const pending = this.pendingByHash.get(decoded.reqHash);
    if (!pending || pending.done) return;
    if (!this.activeMovie || pending.fileId !== this.activeMovie.fileId) return;
    // Validate frame offset & payload stay strictly inside the requested byte range
    if (
      !Number.isFinite(decoded.offset) ||
      decoded.offset < pending.start ||
      decoded.offset + decoded.payload.byteLength > pending.end + 1
    ) {
      return;
    }

    const transferCopy = new Uint8Array(decoded.payload.byteLength);
    transferCopy.set(decoded.payload);
    pending.receivedBytes += transferCopy.byteLength;

    if (pending.expectedBytes <= STREAM_MAX_HTTP_RANGE_BYTES) {
      pending.chunks.push(transferCopy.slice());
    }

    try {
      pending.port.postMessage({ type: 'chunk', data: transferCopy }, [transferCopy.buffer]);
    } catch {
      this.cleanupPending(pending);
    }
  }

  cancelAll(): void {
    for (const pending of Array.from(this.pendingById.values())) {
      pending.done = true;
      try {
        pending.port.postMessage({ type: 'error', error: 'Cancelled' });
      } catch {
        // ignore
      }
      this.cleanupPending(pending);
    }
    this.sendToHost?.({ type: 'range_cancel_all', fileId: this.activeMovie?.fileId });
  }

  clearCache(): void {
    this.cache.clear();
    this.cacheBytes = 0;
  }

  private findCachedMatch(fileId: string, start: number, end: number): CachedRange | null {
    for (const entry of this.cache.values()) {
      if (entry.fileId === fileId && start >= entry.start && end <= entry.end) {
        entry.lastUsedAt = Date.now();
        return entry;
      }
    }
    return null;
  }

  private putCache(entry: CachedRange): void {
    if (this.cache.has(entry.key)) {
      const old = this.cache.get(entry.key)!;
      this.cacheBytes -= old.data.byteLength;
      this.cache.delete(entry.key);
    }
    while (this.cacheBytes + entry.data.byteLength > MAX_CACHE_BYTES && this.cache.size > 0) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.cache.entries()) {
        if (v.lastUsedAt < oldestTime) {
          oldestTime = v.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const removed = this.cache.get(oldestKey)!;
      this.cacheBytes -= removed.data.byteLength;
      this.cache.delete(oldestKey);
    }
    this.cache.set(entry.key, entry);
    this.cacheBytes += entry.data.byteLength;
  }

  private handleSwMessage(ev: MessageEvent): void {
    const data = ev.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'stream_cancel') {
      const pending = this.pendingById.get(data.reqId);
      if (pending) {
        pending.done = true;
        this.cleanupPending(pending);
        this.sendToHost?.({ type: 'range_cancel', reqId: data.reqId });
      }
      return;
    }

    if (data.type !== 'stream_request') return;
    const port = ev.ports?.[0];
    if (!port) return;

    const { reqId, fileId, start, end } = data as {
      reqId: string;
      fileId: string;
      start: number;
      end: number;
    };

    if (!this.activeMovie || this.activeMovie.fileId !== fileId) {
      port.postMessage({ type: 'error', error: 'Movie not ready or changed.' });
      return;
    }

    // Deduplicate: never overwrite an already-registered pending request ID
    if (this.pendingById.has(reqId)) {
      return;
    }

    const clampedEnd = Math.min(this.activeMovie.size - 1, end);

    // Check local bounded cache first
    const cached = this.findCachedMatch(fileId, start, clampedEnd);
    if (cached) {
      const sliceOffset = start - cached.start;
      const sliceLen = clampedEnd - start + 1;
      const copy = cached.data.slice(sliceOffset, sliceOffset + sliceLen);
      port.postMessage({
        type: 'start',
        start,
        end: clampedEnd,
        totalSize: cached.totalSize,
        mimeType: cached.mimeType,
      });
      port.postMessage({ type: 'chunk', data: copy }, [copy.buffer]);
      port.postMessage({ type: 'end' });
      return;
    }

    const reqHash = hashRequestId(reqId);
    const pending: PendingRequest = {
      reqId,
      reqHash,
      fileId,
      start,
      end: clampedEnd,
      port,
      chunks: [],
      receivedBytes: 0,
      expectedBytes: clampedEnd - start + 1,
      done: false,
      generation: this.hostChannelGeneration,
      sent: false,
      createdAt: Date.now(),
      retryTimer: null,
    };

    this.pendingById.set(reqId, pending);
    this.pendingByHash.set(reqHash, pending);

    const trySend = () => {
      if (pending.done || !this.activeMovie || pending.fileId !== this.activeMovie.fileId) return;
      const sent = this.sendToHost?.({
        type: 'range_request',
        reqId,
        fileId,
        start,
        end: clampedEnd,
        priority: 'high',
      });
      if (sent) {
        pending.sent = true;
        pending.generation = this.hostChannelGeneration;
        return;
      }
      // Wait up to 8 seconds for the host DataChannel to open/recover instead of immediately failing <video>
      if (Date.now() - pending.createdAt < 8_000) {
        pending.retryTimer = window.setTimeout(trySend, 250);
        return;
      }
      pending.done = true;
      this.lastTransportErrorAt = Date.now();
      this.onTransportError?.('Host data channel is not connected yet.');
      try {
        port.postMessage({ type: 'error', error: 'Host data channel is not connected yet.' });
      } catch {
        // ignore
      }
      this.cleanupPending(pending);
    };

    trySend();
  }

  private cleanupPending(pending: PendingRequest): void {
    if (pending.retryTimer !== null) {
      clearTimeout(pending.retryTimer);
      pending.retryTimer = null;
    }
    this.pendingById.delete(pending.reqId);
    if (this.pendingByHash.get(pending.reqHash) === pending) {
      this.pendingByHash.delete(pending.reqHash);
    }
    try {
      pending.port.close();
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.cancelAll();
    this.clearCache();
    if (this.swListener && 'serviceWorker' in navigator) {
      navigator.serviceWorker.removeEventListener('message', this.swListener);
      this.swListener = null;
    }
    this.sendToHost = null;
  }
}
