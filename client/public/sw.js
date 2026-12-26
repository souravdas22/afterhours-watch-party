/* Afterhours Service Worker — Virtual HTTP Range Streaming over WebRTC DataChannel */
const STREAM_PREFIX = '/afterhours-stream/';
const MAX_RANGE_WINDOW = 2 * 1024 * 1024; // 2 MB bounded window per HTTP 206 response

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function parseRangeHeader(header, totalSize) {
  if (!header || !header.startsWith('bytes=')) return null;
  const spec = header.slice(6).split(',')[0].trim();
  const [startStr, endStr] = spec.split('-');
  if (startStr === '' && endStr !== '') {
    const suffixLen = Number(endStr);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }
  const start = Number(startStr);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) return null;
  let end = endStr !== '' ? Number(endStr) : totalSize - 1;
  if (!Number.isFinite(end) || end < start) return null;
  end = Math.min(end, totalSize - 1);
  return { start, end };
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(STREAM_PREFIX)) return;

  event.respondWith(handleStreamRequest(event));
});

async function handleStreamRequest(event) {
  const url = new URL(event.request.url);
  const segments = url.pathname.slice(STREAM_PREFIX.length).split('/').filter(Boolean);
  const fileId = segments[0];
  if (!fileId) {
    return new Response('Missing file ID', { status: 400 });
  }

  let client = event.clientId ? await self.clients.get(event.clientId) : null;
  if (!client) {
    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    client = allClients[0] || null;
  }
  if (!client) {
    return new Response('Watch party tab not found', { status: 503 });
  }

  const rangeHeader = event.request.headers.get('range');
  const fileSizeParam = Number(url.searchParams.get('size') || '0');
  const mimeParam = url.searchParams.get('mime') || 'video/mp4';

  let start = 0;
  let end = fileSizeParam > 0 ? Math.min(fileSizeParam - 1, MAX_RANGE_WINDOW - 1) : MAX_RANGE_WINDOW - 1;
  let isRange = false;

  if (rangeHeader && fileSizeParam > 0) {
    const parsed = parseRangeHeader(rangeHeader, fileSizeParam);
    if (!parsed) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${fileSizeParam}` },
      });
    }
    start = parsed.start;
    end = Math.min(parsed.end, start + MAX_RANGE_WINDOW - 1);
    isRange = true;
  }

  if (event.request.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: {
        'Content-Type': mimeParam,
        'Accept-Ranges': 'bytes',
        ...(fileSizeParam > 0 ? { 'Content-Length': String(fileSizeParam) } : {}),
      },
    });
  }

  const channel = new MessageChannel();
  const reqId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  const metaPromise = new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Stream start timed out'));
      }
    }, 20000);

    let streamController = null;
    let closed = false;

    const cleanup = () => {
      closed = true;
      clearTimeout(timeout);
      channel.port1.onmessage = null;
      try {
        channel.port1.close();
      } catch {
        // ignore
      }
    };

    channel.port1.onmessage = (msgEvent) => {
      const msg = msgEvent.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'start') {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          const stream = new ReadableStream({
            start(controller) {
              streamController = controller;
            },
            cancel() {
              if (!closed) {
                try {
                  client.postMessage({ type: 'stream_cancel', reqId, fileId });
                } catch {
                  // ignore
                }
                cleanup();
              }
            },
          });
          resolve({
            stream,
            start: msg.start,
            end: msg.end,
            totalSize: msg.totalSize,
            mimeType: msg.mimeType || mimeParam,
          });
        }
      } else if (msg.type === 'chunk') {
        if (closed || !streamController) return;
        try {
          const data = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
          streamController.enqueue(data);
        } catch {
          cleanup();
        }
      } else if (msg.type === 'end') {
        if (!closed && streamController) {
          try {
            streamController.close();
          } catch {
            // ignore
          }
        }
        cleanup();
      } else if (msg.type === 'error') {
        const err = new Error(msg.error || 'Stream error');
        if (!settled) {
          settled = true;
          reject(err);
        } else if (!closed && streamController) {
          try {
            streamController.error(err);
          } catch {
            // ignore
          }
        }
        cleanup();
      }
    };

    if (event.request.signal) {
      event.request.signal.addEventListener('abort', () => {
        if (!closed) {
          try {
            client.postMessage({ type: 'stream_cancel', reqId, fileId });
          } catch {
            // ignore
          }
          cleanup();
        }
      });
    }

    client.postMessage(
      {
        type: 'stream_request',
        reqId,
        fileId,
        start,
        end,
        isRange,
      },
      [channel.port2],
    );
  });

  try {
    const info = await metaPromise;
    const contentLength = Math.max(0, info.end - info.start + 1);
    const headers = {
      'Content-Type': info.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Length': String(contentLength),
    };
    if (isRange || info.start > 0 || info.end < info.totalSize - 1) {
      headers['Content-Range'] = `bytes ${info.start}-${info.end}/${info.totalSize}`;
      return new Response(info.stream, { status: 206, headers });
    }
    return new Response(info.stream, { status: 200, headers });
  } catch (err) {
    const isTransport = /not connected|timed out|cancelled|channel/i.test(String(err?.message || ''));
    return new Response(String(err?.message || 'Unable to stream media range'), {
      status: isTransport ? 503 : 502,
      headers: {
        'Content-Type': 'text/plain',
        'X-Afterhours-Error': isTransport ? 'transport' : 'stream',
      },
    });
  }
}
