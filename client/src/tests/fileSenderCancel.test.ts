import { describe, expect, it } from 'vitest';
import { HostFileSender } from '../lib/fileSender';
import { decodeChunkFrame } from '../lib/streamBridge';
import { hashRequestId } from '../../../shared/protocol';

class FakeDataChannel {
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sentJson: Record<string, unknown>[] = [];
  sentFrames: ArrayBuffer[] = [];
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, fn: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }
  drain() {
    this.bufferedAmount = 0;
    for (const fn of this.listeners.get('bufferedamountlow') ?? []) fn();
  }
  send(data: string | ArrayBuffer) {
    if (typeof data === 'string') {
      this.sentJson.push(JSON.parse(data));
    } else {
      this.sentFrames.push(data);
    }
  }
}

describe('HostFileSender cancellation and movie replacement', () => {
  it('immediately cancels an active backpressured transfer when movie is replaced', async () => {
    const sender = new HostFileSender();
    const dc = new FakeDataChannel();
    const oldBytes = new Uint8Array(4 * 1024 * 1024); // 4 MB
    const oldFile = new File([oldBytes], 'movie-1.mp4', { type: 'video/mp4' });
    const newFile = new File([new Uint8Array(1024 * 1024)], 'movie-2.mp4', { type: 'video/mp4' });

    sender.attachPeer('guest-1', dc as unknown as RTCDataChannel);
    sender.setFile(oldFile, 'file-old', 'video/mp4');

    // Force backpressure so the active transfer stays mid-flight
    dc.bufferedAmount = 3 * 1024 * 1024;
    sender.handleControlMessage('guest-1', {
      type: 'range_request',
      reqId: 'req-old-1',
      fileId: 'file-old',
      start: 0,
      end: 2 * 1024 * 1024 - 1,
      priority: 'high',
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(sender.getActiveTransferCount()).toBe(1);
    expect(dc.sentJson.some((m) => m.type === 'range_start' && m.reqId === 'req-old-1')).toBe(true);
    const framesBeforeSwitch = dc.sentFrames.length;

    // Replace movie mid-transfer
    sender.setFile(newFile, 'file-new', 'video/mp4');
    expect(sender.getActiveTransferCount()).toBe(0);

    // Release backpressure — NO stale chunks or range_end for req-old-1 may be sent
    dc.drain();
    await new Promise((r) => setTimeout(r, 80));

    expect(dc.sentFrames.length).toBe(framesBeforeSwitch);
    expect(dc.sentJson.some((m) => m.type === 'range_end' && m.reqId === 'req-old-1')).toBe(false);

    // Requests for the old fileId must now return range_error
    sender.handleControlMessage('guest-1', {
      type: 'range_request',
      reqId: 'req-stale',
      fileId: 'file-old',
      start: 0,
      end: 1023,
      priority: 'high',
    });
    expect(dc.sentJson.some((m) => m.type === 'range_error' && m.reqId === 'req-stale')).toBe(true);

    // Requests for the new fileId stream cleanly
    sender.handleControlMessage('guest-1', {
      type: 'range_request',
      reqId: 'req-new-1',
      fileId: 'file-new',
      start: 0,
      end: 65535,
      priority: 'high',
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(dc.sentJson.some((m) => m.type === 'range_start' && m.reqId === 'req-new-1')).toBe(true);
    expect(dc.sentJson.some((m) => m.type === 'range_end' && m.reqId === 'req-new-1')).toBe(true);
    const newHash = hashRequestId('req-new-1');
    const newFrames = dc.sentFrames.map(decodeChunkFrame).filter((f) => f?.reqHash === newHash);
    expect(newFrames.length).toBe(1);
    expect(newFrames[0]!.payload.byteLength).toBe(65536);

    sender.dispose();
  });

  it('cancels an active transfer on explicit range_cancel', async () => {
    const sender = new HostFileSender();
    const dc = new FakeDataChannel();
    const file = new File([new Uint8Array(2 * 1024 * 1024)], 'film.mp4', { type: 'video/mp4' });

    sender.attachPeer('guest-1', dc as unknown as RTCDataChannel);
    sender.setFile(file, 'film-1', 'video/mp4');

    dc.bufferedAmount = 3 * 1024 * 1024;
    sender.handleControlMessage('guest-1', {
      type: 'range_request',
      reqId: 'req-cancel',
      fileId: 'film-1',
      start: 0,
      end: 1024 * 1024 - 1,
      priority: 'high',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sender.getActiveTransferCount()).toBe(1);

    sender.handleControlMessage('guest-1', { type: 'range_cancel', reqId: 'req-cancel' });
    expect(sender.getActiveTransferCount()).toBe(0);

    dc.drain();
    await new Promise((r) => setTimeout(r, 60));
    expect(dc.sentFrames.length).toBe(0);
    expect(dc.sentJson.some((m) => m.type === 'range_end' && m.reqId === 'req-cancel')).toBe(false);

    sender.dispose();
  });
});
