import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import dotenv from 'dotenv';

dotenv.config();

const rootDir = process.cwd();
const host = (process.env.HOST || '127.0.0.1').trim();
const portNum = Math.min(65535, Math.max(1, Number(process.env.PORT) || 3000));

function checkPortAvailable(checkHost, checkPort) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.unref();
    tester.once('error', (err) => {
      resolve({ ok: false, code: err.code || 'ERROR', message: err.message });
    });
    tester.listen({ port: checkPort, host: checkHost, exclusive: true }, () => {
      tester.close(() => resolve({ ok: true }));
    });
  });
}

console.log('\n  [Afterhours] Checking prerequisites...');

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 20) {
  console.error(`  [Error] Node.js 20+ required (found v${process.versions.node}).`);
  process.exit(1);
}
console.log(`  [OK] Node.js v${process.versions.node}`);

const clientIndex = path.join(rootDir, 'client', 'dist', 'index.html');
const serverEntry = path.join(rootDir, 'dist-server', 'server', 'src', 'index.js');

if (!fs.existsSync(clientIndex) || !fs.existsSync(serverEntry)) {
  console.log('  [Build] Production build missing — running build...');
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const build = spawnSync(npmBin, ['run', 'build'], { stdio: 'inherit', shell: process.platform === 'win32' });
  if (build.status !== 0) {
    console.error('  [Error] Build failed.');
    process.exit(build.status ?? 1);
  }
}

const portCheck = await checkPortAvailable(host, portNum);
if (!portCheck.ok) {
  const suggested = portNum === 3000 ? 3001 : portNum + 1;
  console.error('');
  if (portCheck.code === 'EADDRINUSE') {
    console.error(`  [Error] Port ${portNum} on ${host} is already in use by another process.`);
    console.error('  Afterhours did not stop or modify that service.');
    console.error('');
    console.error('  Start Afterhours on a free port instead (PowerShell):');
    console.error(`    $env:PORT=${suggested}; npm.cmd run watch-party`);
    console.error(`  Or set PORT=${suggested} in your .env file.`);
  } else {
    console.error(`  [Error] Cannot bind to ${host}:${portNum} (${portCheck.code}: ${portCheck.message}).`);
  }
  console.error('');
  process.exit(1);
}

console.log(`  [OK] Port ${portNum} on ${host} is available — starting server...`);

const child = spawn(process.execPath, [serverEntry], {
  stdio: 'inherit',
  env: { ...process.env, HOST: host, PORT: String(portNum) },
});

const shutdown = (signal) => {
  if (!child.killed) child.kill(signal);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
child.on('exit', (code) => process.exit(code ?? 0));
