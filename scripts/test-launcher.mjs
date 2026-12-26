import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';

const HOST = '127.0.0.1';
const COLLISION_PORT = 3199;
const NORMAL_PORT = 3198;
const TIMEOUT_MS = 10_000;
const LAUNCHER = path.resolve(process.cwd(), 'scripts', 'watch-party.mjs');

function stopSpawnedTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    // Terminate ONLY this test's own spawned process tree (launcher + its child server)
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5_000,
    });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore if already exited
    }
  }
}

function assertPortClosed(port) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const attempt = () => {
      const probe = net.createServer();
      probe.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && Date.now() - start < 3_000) {
          setTimeout(attempt, 100);
          return;
        }
        reject(new Error(`Port ${HOST}:${port} remained bound after terminating spawned tree (${err.code})`));
      });
      probe.listen({ port, host: HOST, exclusive: true }, () => {
        probe.close(() => resolve());
      });
    };
    attempt();
  });
}

function testPortCollision() {
  return new Promise((resolve, reject) => {
    const blocker = net.createServer();
    blocker.once('error', reject);
    blocker.listen({ port: COLLISION_PORT, host: HOST, exclusive: true }, () => {
      try {
        const res = spawnSync(process.execPath, [LAUNCHER], {
          env: { ...process.env, HOST, PORT: String(COLLISION_PORT) },
          encoding: 'utf8',
          timeout: TIMEOUT_MS,
        });
        console.log('--- LAUNCHER TEST 1: COLLISION ON', COLLISION_PORT, '---');
        console.log('exit=', res.status);
        console.log('STDOUT:', res.stdout.trim());
        console.log('STDERR:', res.stderr.trim());
        assert.equal(res.status, 1, 'Expected launcher to exit with code 1 on occupied port');
        assert.ok(
          !res.stdout.includes('Local Host URL'),
          'Launcher must NOT print a ready URL when port is occupied',
        );
        assert.ok(
          res.stderr.includes('already in use'),
          'Launcher stderr must clearly explain port is already in use',
        );
        assert.equal(blocker.listening, true, 'Unrelated blocker service must remain running');
        resolve();
      } catch (err) {
        reject(err);
      } finally {
        blocker.close();
      }
    });
  });
}

function testNormalLaunch() {
  return new Promise((resolve, reject) => {
    console.log('--- LAUNCHER TEST 2: NORMAL LAUNCH ON', NORMAL_PORT, '---');
    const child = spawn(process.execPath, [LAUNCHER], {
      env: { ...process.env, HOST, PORT: String(NORMAL_PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let healthStarted = false;
    let healthError = null;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      healthError = new Error(
        `Timed out after ${TIMEOUT_MS}ms waiting for launcher on ${HOST}:${NORMAL_PORT}`,
      );
      stopSpawnedTree(child);
    }, TIMEOUT_MS);

    child.stdout.on('data', async (chunk) => {
      stdout += chunk.toString();
      if (!settled && !healthStarted && stdout.includes(`Local Host URL : http://${HOST}:${NORMAL_PORT}`)) {
        healthStarted = true;
        try {
          const resp = await fetch(`http://${HOST}:${NORMAL_PORT}/api/health`, {
            headers: { Connection: 'close' },
          });
          const health = await resp.json();
          console.log('health=', JSON.stringify(health));
          console.log('STDOUT:\n' + stdout.trim());
          assert.equal(resp.status, 200);
          assert.equal(health.ok, true);
          assert.equal(health.app, 'Afterhours');
          settled = true;
        } catch (err) {
          settled = true;
          healthError = err;
        } finally {
          clearTimeout(timer);
          stopSpawnedTree(child);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        healthError = err;
        stopSpawnedTree(child);
      }
    });

    child.once('exit', async (code, signal) => {
      clearTimeout(timer);
      console.log('normal launch exited:', { code, signal });
      try {
        await assertPortClosed(NORMAL_PORT);
        console.log(`port ${HOST}:${NORMAL_PORT} confirmed CLOSED after cleanup.`);
        if (healthError) {
          reject(healthError);
        } else if (!settled) {
          reject(new Error(`Launcher exited early (code=${code}, signal=${signal}): ${stderr}`));
        } else {
          resolve();
        }
      } catch (err) {
        reject(err);
      }
    });
  });
}

await testPortCollision();
await testNormalLaunch();
console.log('Launcher checks PASSED.');
process.exit(0);
