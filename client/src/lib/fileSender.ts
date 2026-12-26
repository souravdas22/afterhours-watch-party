import {
  STREAM_BINARY_HEADER_BYTES,
  STREAM_CHUNK_SIZE,
  hashRequestId,
  type MediaControlMessage,
} from '../types';

const HIGH_WATER_MARK = 2 * 1024 * 1024; // Pause sending when bufferedAmount > 2 MB
const LOW_WATER_MARK = 512 * 1024; // Resume at 512 KB

interface ActiveTransfer {
  reqId: string;
  reqHash: number;
  fileId: string;
  start: number;
  end: number; // inclusive
  cursor: number;
  priority: 'high' | 'normal';
  cancelled: boolean;
  started: boolean;
}

interface PeerQueueState {
  peerId: string;
  channel: RTCDataChannel;
  queue: ActiveTransfer[];
  pumping: boolean;
  bytesSent: number;
  disposed: boolean;
}

const MAGIC = new Uint8Array([0x41, 0x48, 0x43, 0x31]); // 'AHC1'

export function encodeChunkFrame(reqHash: number, offset: number, payload: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(STREAM_BINARY_HEADER_BYTES + payload.byteLength);
  const out = new Uint8Array(buf);
  const view = new DataView(buf);
  out.set(MAGIC, 0);
  view.setUint32(4, reqHash >>> 0, false);
  view.setBigUint64(8, BigInt(offset), false);
  out.set(payload, STREAM_BINARY_HEADER_BYTES);
  return buf;
}

function waitForBufferDrain(channel: RTCDataChannel, isCancelled: () => boolean): Promise<void> {
  if (channel.readyState !== 'open' || channel.bufferedAmount <= HIGH_WATER_MARK) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', finish);
      clearInterval(poll);
      resolve();
    };
    const onLow = () => {
      if (channel.bufferedAmount <= LOW_WATER_MARK) finish();
    };
    const poll = setInterval(() => {
      if (isCancelled() || channel.readyState !== 'open' || channel.bufferedAmount <= LOW_WATER_MARK) {
        finish();
      }
    }, 50);
    channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', finish);
  });
}

/**
 * Host-side bounded chunk file sender.
 * Reads only 64 KB slices directly from the File object — never loads the full movie into RAM.
 */
export class HostFileSender {
  private file: File | null = null;
  private fileId: string | null = null;
  private mimeType = 'video/mp4';
  private peers = new Map<string, PeerQueueState>();

  setFile(file: File | null, fileId: string | null, mimeType = 'video/mp4'): void {
    // Cancel all in-flight transfers for old movie
    for (const state of this.peers.values()) {
      for (const t of state.queue) t.cancelled = true;
      state.queue = [];
    }
    this.file = file;
    this.fileId = fileId;
    this.mimeType = mimeType;
  }

  getActiveTransferCount(): number {
    let count = 0;
    for (const p of this.peers.values()) count += p.queue.length;
    return count;
  }

  attachPeer(peerId: string, channel: RTCDataChannel): void {
    this.detachPeer(peerId);
    const state: PeerQueueState = {
      peerId,
      channel,
      queue: [],
      pumping: false,
      bytesSent: 0,
      disposed: false,
    };
    this.peers.set(peerId, state);
  }

  detachPeer(peerId: string): void {
    const existing = this.peers.get(peerId);
    if (!existing) return;
    existing.disposed = true;
    for (const t of existing.queue) t.cancelled = true;
    existing.queue = [];
    this.peers.delete(peerId);
  }

  handleControlMessage(peerId: string, msg: MediaControlMessage): void {
    const state = this.peers.get(peerId);
    if (!state || state.disposed) return;

    if (msg.type === 'range_cancel') {
      for (const t of state.queue) {
        if (t.reqId === msg.reqId) t.cancelled = true;
      }
      state.queue = state.queue.filter((t) => !t.cancelled);
      return;
    }

    if (msg.type === 'range_cancel_all') {
      for (const t of state.queue) {
        if (!msg.fileId || t.fileId === msg.fileId) t.cancelled = true;
      }
      state.queue = state.queue.filter((t) => !t.cancelled);
      return;
    }

    if (msg.type !== 'range_request') return;

    // Validate request strictly against the currently selected movie
    if (!this.file || !this.fileId || msg.fileId !== this.fileId) {
      this.sendJson(state.channel, {
        type: 'range_error',
        reqId: msg.reqId,
        fileId: msg.fileId,
        error: 'Requested movie is no longer active on the host.',
      });
      return;
    }

    const totalSize = this.file.size;
    const start = Math.floor(msg.start);
    const end = Math.min(totalSize - 1, Math.floor(msg.end));
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      this.sendJson(state.channel, {
        type: 'range_error',
        reqId: msg.reqId,
        fileId: msg.fileId,
        error: 'Requested byte range is out of bounds.',
      });
      return;
    }

    // Deduplicate identical active request ID
    if (state.queue.some((t) => t.reqId === msg.reqId && !t.cancelled)) {
      return;
    }

    // Prevent runaway queue growth
    if (state.queue.length >= 16) {
      const oldest = state.queue.pop();
      if (oldest) {
        oldest.cancelled = true;
        this.sendJson(state.channel, {
          type: 'range_error',
          reqId: oldest.reqId,
          fileId: oldest.fileId,
          error: 'Superseded by newer range request.',
        });
      }
    }

    const transfer: ActiveTransfer = {
      reqId: msg.reqId,
      reqHash: hashRequestId(msg.reqId),
      fileId: msg.fileId,
      start,
      end,
      cursor: start,
      priority: msg.priority,
      cancelled: false,
      started: false,
    };

    if (msg.priority === 'high') {
      state.queue.unshift(transfer);
    } else {
      state.queue.push(transfer);
    }

    void this.pump(state);
  }

  private sendJson(channel: RTCDataChannel, msg: MediaControlMessage): void {
    if (channel.readyState === 'open') {
      try {
        channel.send(JSON.stringify(msg));
      } catch {
        // ignore transient send error
      }
    }
  }

  private async pump(state: PeerQueueState): Promise<void> {
    if (state.pumping) return;
    state.pumping = true;

    try {
      while (!state.disposed && state.queue.length > 0 && state.channel.readyState === 'open') {
        // Always pick the first active transfer (high-priority requests go to index 0)
        const active = state.queue[0];
        if (!active || active.cancelled) {
          state.queue.shift();
          continue;
        }

        if (!this.file || active.fileId !== this.fileId) {
          this.sendJson(state.channel, {
            type: 'range_error',
            reqId: active.reqId,
            fileId: active.fileId,
            error: 'Movie changed during transfer.',
          });
          state.queue.shift();
          continue;
        }

        if (!active.started) {
          active.started = true;
          this.sendJson(state.channel, {
            type: 'range_start',
            reqId: active.reqId,
            fileId: active.fileId,
            start: active.start,
            end: active.end,
            totalSize: this.file.size,
            mimeType: this.mimeType,
          });
        }

        if (active.cursor > active.end) {
          this.sendJson(state.channel, {
            type: 'range_end',
            reqId: active.reqId,
            fileId: active.fileId,
          });
          state.queue.shift();
          continue;
        }

        await waitForBufferDrain(state.channel, () => state.disposed || active.cancelled);
        if (state.disposed || active.cancelled || state.channel.readyState !== 'open') {
          if (active.cancelled) state.queue.shift();
          continue;
        }

        const chunkEnd = Math.min(active.end + 1, active.cursor + STREAM_CHUNK_SIZE);
        const offset = active.cursor;
        const blob = this.file.slice(offset, chunkEnd);
        const arrayBuf = await blob.arrayBuffer();

        if (state.disposed || active.cancelled || state.channel.readyState !== 'open') {
          if (active.cancelled) state.queue.shift();
          continue;
        }

        const frame = encodeChunkFrame(active.reqHash, offset, new Uint8Array(arrayBuf));
        state.channel.send(frame);
        state.bytesSent += arrayBuf.byteLength;
        active.cursor = chunkEnd;

        if (active.cursor > active.end) {
          this.sendJson(state.channel, {
            type: 'range_end',
            reqId: active.reqId,
            fileId: active.fileId,
          });
          state.queue.shift();
        }
      }
    } catch {
      // swallow cleanly on disconnect/close
    } finally {
      state.pumping = false;
    }
  }

  dispose(): void {
    for (const id of Array.from(this.peers.keys())) {
      this.detachPeer(id);
    }
    this.file = null;
    this.fileId = null;
  }
}
