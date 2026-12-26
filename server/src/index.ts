import { loadConfig } from './config.js';
import { createAfterhoursServer } from './app.js';

const config = loadConfig();
const { httpServer, close } = createAfterhoursServer(config);

httpServer.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error('');
    console.error(`  [Error] Port ${config.port} on ${config.host} is already in use by another process.`);
    console.error('  Afterhours did not stop or modify that service.');
    console.error('');
    console.error('  To run Afterhours on a free port instead (PowerShell):');
    console.error(`    $env:PORT=${config.port === 3000 ? 3001 : config.port + 1}; npm.cmd run watch-party`);
    console.error('  Or set PORT=3001 in your .env file.');
    console.error('');
    process.exit(1);
  }
  if (err.code === 'EACCES') {
    console.error(`  [Error] Permission denied while binding to ${config.host}:${config.port}.`);
    process.exit(1);
  }
  console.error('  [Error] Server failed to start:', err.message);
  process.exit(1);
});

httpServer.listen(config.port, config.host, () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════════════╗');
  console.log('  ║                 A F T E R H O U R S                  ║');
  console.log('  ║         Private Peer-to-Peer Watch Party             ║');
  console.log('  ╚══════════════════════════════════════════════════════╝');
  console.log('');
  console.log(`  Local Host URL : http://${config.host}:${config.port}`);
  if (config.publicUrl) {
    console.log(`  Public URL     : ${config.publicUrl}`);
  } else {
    console.log('  Public Tunnel  : Not configured (local-only mode)');
  }
  console.log(
    `  TURN Fallback  : ${config.iceServers.some((s) => s.username) ? 'Configured' : 'STUN only (configure TURN_* in .env if needed)'}`,
  );
  console.log('  Stop Server    : Press Ctrl+C');
  console.log('');
  if (!config.publicUrl) {
    console.log('  To invite remote friends later (after installing cloudflared):');
    console.log(`    cloudflared tunnel --url http://127.0.0.1:${config.port}`);
    console.log('  Then set PUBLIC_URL in .env to the temporary https://*.trycloudflare.com URL.');
    console.log('');
  }
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  Received ${signal}, shutting down Afterhours gracefully...`);
  await close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
