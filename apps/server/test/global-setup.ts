// vitest globalSetup (P1-15)：自动拉起 relay（指向临时 RB_DATA_DIR），
// 使 `pnpm test` 在干净的 checkout 中也能直接运行，不再要求先手动启动 :3099 实例。
// 如果检测到 :3099 已有健康的 relay 在跑（例如按 CLAUDE.md 手动起的开发实例），
// 则复用它，不再额外拉起一份，避免端口冲突。
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.RELAY_PORT || '3099';
const STARTUP_TIMEOUT_MS = 30000;

let serverProcess: ChildProcess | null = null;
let tempDataDir: string | null = null;

interface RelayHealth {
  ok: boolean;
  uptime?: number;
}

function fetchHealth(): Promise<RelayHealth | null> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: PORT, path: '/health', timeout: 1000 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(body) as { uptime?: number };
            resolve({ ok: true, uptime: typeof parsed.uptime === 'number' ? parsed.uptime : undefined });
          } catch {
            resolve({ ok: true });
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

function latestSourceMtimeMs(): number {
  const serverRoot = path.resolve(__dirname, '..');
  let latest = 0;
  const walk = (target: string): void => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target)) {
        walk(path.join(target, entry));
      }
      return;
    }
    if (stat.mtimeMs > latest) latest = stat.mtimeMs;
  };
  walk(path.join(serverRoot, 'src'));
  walk(path.join(serverRoot, 'package.json'));
  return latest;
}

async function waitForHealth(logs: string[]): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < STARTUP_TIMEOUT_MS) {
    if (await fetchHealth()) return;
    if (serverProcess && serverProcess.exitCode !== null) {
      throw new Error(`relay 进程提前退出（code ${serverProcess.exitCode}）:\n${logs.join('')}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`等待 relay :${PORT}/health 超时:\n${logs.join('')}`);
}

export async function setup(): Promise<void> {
  const existing = await fetchHealth();
  if (existing) {
    // 复用已有 relay 前确认它不是改动源码之前启动的陈旧进程，否则测试会
    // 悄悄跑在旧代码上（例如仍带有已修复的缺陷）。无法获取 uptime 时按可复用处理。
    if (existing.uptime !== undefined) {
      const startedAt = Date.now() - existing.uptime * 1000;
      const latestMtime = latestSourceMtimeMs();
      if (latestMtime > 0 && startedAt < latestMtime - 1000) {
        throw new Error(
          `检测到 :${PORT} 上已有运行中的 relay，但它启动于源码最后一次修改之前（可能运行的是旧代码）。` +
          '请停止该进程后重新运行测试，或先重启开发用 relay。',
        );
      }
    }
    return;
  }

  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remotebridge-test-'));
  const serverRoot = path.resolve(__dirname, '..');
  const tsxCli = path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  const logs: string[] = [];
  serverProcess = spawn(process.execPath, [tsxCli, 'src/index.ts'], {
    cwd: serverRoot,
    env: {
      ...process.env,
      RELAY_PORT: PORT,
      RB_DATA_DIR: tempDataDir,
      // 测试环境提高注册/认证速率上限，避免并发测试文件集体超过 REGISTER_HOST_MAX=5 触发 429。
      // rate-limit.test.ts 使用独立 relay（不传这些变量），仍以真实默认值测试限流行为。
      RL_REGISTER_MAX: '100',
      RL_AUTH_MAX: '100',
      // 测试会为同一 Host 创建多个会话，放宽 Connect 会话上限
      CONNECT_MAX_ACTIVE_SESSIONS_PER_HOST: '200',
      CONNECT_MAX_ACTIVE_SESSIONS_PER_CLIENT: '200',
      // 文件隧道/代理相关测试共用 :3099，放宽代理路由限流避免并发文件互相 429；
      // proxy-ratelimit.test.ts 使用独立 relay（不设置该变量）验证真实默认值。
      RL_PROXY_MAX: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess.stdout?.on('data', (chunk) => logs.push(chunk.toString()));
  serverProcess.stderr?.on('data', (chunk) => logs.push(chunk.toString()));

  await waitForHealth(logs);
}

export async function teardown(): Promise<void> {
  if (serverProcess) {
    const proc = serverProcess;
    await new Promise<void>((resolve) => {
      proc.once('exit', () => resolve());
      proc.kill();
    });
    serverProcess = null;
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
    tempDataDir = null;
  }
}
