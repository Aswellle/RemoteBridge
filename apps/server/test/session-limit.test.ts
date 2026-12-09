// Connect session limits: dedicated relay with low caps, isolated from :3099.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getFreePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function checkHealth(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForHealth(port: number, logs: string[], timeoutMs = 20000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await checkHealth(port)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`session-limit relay :${port} 启动超时:\n${logs.join('')}`);
}

let apiBase = '';
let relayProcess: ChildProcess | null = null;
let tempDataDir: string | null = null;
let hostToken = '';

async function postJson(pathname: string, body: unknown, token?: string) {
  const res = await fetch(`${apiBase}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

async function connectWithNewPin(clientId: string) {
  const pin = await postJson('/auth/generate-pin', { expiresIn: 300 }, hostToken);
  return postJson('/auth/connect', {
    pin: pin.body.data.pin,
    clientId,
    clientLabel: clientId,
  });
}

beforeAll(async () => {
  const port = await getFreePort();
  apiBase = `http://127.0.0.1:${port}/api/v1`;
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-session-limit-'));
  const serverRoot = path.resolve(__dirname, '..');
  const tsxCli = path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const logs: string[] = [];

  relayProcess = spawn(process.execPath, [tsxCli, 'src/index.ts'], {
    cwd: serverRoot,
    env: {
      ...process.env,
      RELAY_PORT: String(port),
      RB_DATA_DIR: tempDataDir,
      JWT_SECRET: 'a'.repeat(48),
      JWT_REFRESH_SECRET: 'b'.repeat(48),
      CONNECT_MAX_ACTIVE_SESSIONS_PER_HOST: '2',
      CONNECT_MAX_ACTIVE_SESSIONS_PER_CLIENT: '1',
      RL_AUTH_MAX: '1000',
      RL_REGISTER_MAX: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  relayProcess.stdout?.on('data', (chunk) => logs.push(chunk.toString()));
  relayProcess.stderr?.on('data', (chunk) => logs.push(chunk.toString()));
  await waitForHealth(port, logs);

  const reg = await postJson('/auth/register-host', {
    name: 'session-limit-host',
    os: 'win32',
    version: '1.0.0',
  });
  hostToken = reg.body.data.token;
});

afterAll(async () => {
  if (relayProcess) {
    const proc = relayProcess;
    await new Promise<void>((resolve) => {
      proc.once('exit', () => resolve());
      proc.kill();
    });
    relayProcess = null;
  }
  if (tempDataDir) {
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(tempDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
});

describe('Connect session limits', () => {
  it('enforces per-client and per-host active session caps', async () => {
    expect((await connectWithNewPin('client-1')).status).toBe(200);
    expect((await connectWithNewPin('client-1')).status).toBe(429);
    expect((await connectWithNewPin('client-2')).status).toBe(200);
    const third = await connectWithNewPin('client-3');
    expect(third.status).toBe(429);
    expect(third.body.error?.code).toBe('SESSION_LIMIT_EXCEEDED');
  });
});
