import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 构建期环境变量的接线回归。
 *
 * `NEXT_PUBLIC_*` 由 Next.js 在构建时内联进客户端包，Docker 构建里必须先在
 * Dockerfile 声明 `ARG` 并导出为 `ENV`，否则 `docker build` 无论传什么都不会
 * 进入产物——文档里写的开关看起来生效了，实际一直取默认值。
 *
 * 这条用例把「源码里读到的变量」与「Dockerfile 声明的变量」对齐，
 * 新增一个 `process.env.NEXT_PUBLIC_*` 却忘了声明 ARG 时会失败。
 */

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = path.join(webRoot, 'src');

/** 由 next.config.mjs 从 package.json 注入，不需要构建参数 */
const INJECTED_BY_BUILD_CONFIG = new Set(['NEXT_PUBLIC_APP_VERSION']);

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, acc);
      continue;
    }
    if (/\.(ts|tsx)$/.test(name)) acc.push(full);
  }
  return acc;
}

function publicEnvVarsUsedInSource(): Set<string> {
  const used = new Set<string>();
  for (const file of collectSourceFiles(srcRoot)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/process\.env\.(NEXT_PUBLIC_[A-Z0-9_]+)/g)) {
      used.add(match[1]);
    }
  }
  return used;
}

function dockerfileBuildArgs(): Set<string> {
  const dockerfile = readFileSync(path.join(webRoot, 'Dockerfile'), 'utf8');
  const declared = new Set<string>();
  for (const match of dockerfile.matchAll(/^ARG (NEXT_PUBLIC_[A-Z0-9_]+)$/gm)) {
    declared.add(match[1]);
  }
  return declared;
}

function dockerfileEnvExports(): Set<string> {
  const dockerfile = readFileSync(path.join(webRoot, 'Dockerfile'), 'utf8');
  const exported = new Set<string>();
  for (const match of dockerfile.matchAll(/^ENV (NEXT_PUBLIC_[A-Z0-9_]+)=/gm)) {
    exported.add(match[1]);
  }
  return exported;
}

describe('web Docker build env wiring', () => {
  it('declares every NEXT_PUBLIC_* read by the app as a Dockerfile build arg', () => {
    const used = publicEnvVarsUsedInSource();
    const declared = dockerfileBuildArgs();
    const missing = [...used]
      .filter((name) => !INJECTED_BY_BUILD_CONFIG.has(name))
      .filter((name) => !declared.has(name))
      .sort();

    expect(missing, '这些变量在源码中被读取，但 Dockerfile 没有声明 ARG，构建时传值不会生效').toEqual([]);
  });

  it('exports every declared build arg as ENV so Next can inline it', () => {
    // 只声明 ARG 不导出 ENV 时，ARG 的作用域止于 Dockerfile 自身，
    // `next build` 子进程读不到，同样不会进入产物。
    const declared = dockerfileBuildArgs();
    const exported = dockerfileEnvExports();
    const missing = [...declared].filter((name) => !exported.has(name)).sort();

    expect(missing, '这些 ARG 没有导出为 ENV，next build 读不到').toEqual([]);
  });
});
