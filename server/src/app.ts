import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { Server } from 'socket.io';
import type { ServerConfig } from './config.js';
import { RoomStore } from './roomStore.js';
import { attachSocketHandlers } from './socketHandlers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createAfterhoursServer(config: ServerConfig) {
  const app = express();
  const httpServer = http.createServer(app);

  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", 'https://www.youtube.com', 'https://s.ytimg.com'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https://i.ytimg.com', 'https://*.ytimg.com'],
          mediaSrc: ["'self'", 'blob:', 'data:'],
          frameSrc: ["'self'", 'https://www.youtube.com', 'https://www.youtube-nocookie.com'],
          connectSrc: ["'self'", 'ws:', 'wss:', 'http:', 'https:'],
          workerSrc: ["'self'", 'blob:'],
        },
      },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );

  app.use(express.json({ limit: '64kb' }));

  const store = new RoomStore({
    maxParticipants: config.maxParticipants,
    roomTtlMs: config.roomTtlMs,
    hostReconnectGraceMs: config.hostReconnectGraceMs,
    publicUrl: config.publicUrl,
    iceServers: config.iceServers,
  });

  // Safe health & public config endpoint (never exposes TURN credentials over unauthenticated GET)
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      app: 'Afterhours',
      rooms: store.getRoomCount(),
      publicUrl: config.publicUrl,
      turnConfigured: config.iceServers.some((s) => Boolean(s.username && s.credential)),
      serverTime: Date.now(),
    });
  });

  const clientDistDir = path.resolve(__dirname, '../../../client/dist');
  const altClientDistDir = path.resolve(process.cwd(), 'client/dist');
  const staticDir = fs.existsSync(clientDistDir) ? clientDistDir : altClientDistDir;

  if (fs.existsSync(staticDir)) {
    app.use(
      express.static(staticDir, {
        index: false,
        setHeaders(res, filePath) {
          if (filePath.endsWith('sw.js')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Service-Worker-Allowed', '/');
          }
        },
      }),
    );

    // Express 5 catch-all SPA fallback
    app.get(/^(?!\/api\/|\/socket\.io\/|\/afterhours-stream\/).*/, (_req, res) => {
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.status(200).send('Afterhours server is running. Build client with `npm run build` or run `npm run dev`.');
    });
  }

  const io = new Server(httpServer, {
    maxHttpBufferSize: 128 * 1024, // 128 KB max signaling payload
    pingInterval: 10_000,
    pingTimeout: 20_000,
    cors: config.allowedOrigins.length
      ? { origin: config.allowedOrigins, methods: ['GET', 'POST'] }
      : undefined,
  });

  const disposeHandlers = attachSocketHandlers(io, store);

  return {
    app,
    httpServer,
    io,
    store,
    close: () =>
      new Promise<void>((resolve) => {
        disposeHandlers();
        io.close(() => {
          httpServer.closeAllConnections?.();
          httpServer.close(() => resolve());
        });
      }),
  };
}
