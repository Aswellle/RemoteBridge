/**
 * 01a-M5 消息类型契约防漂移测试
 *
 * shared `MESSAGE_TYPES`（api-types.ts）是三端（Relay messages 表 / 桌面端
 * local_messages 表 / Web AppState['messages']）的唯一运行时来源。这里做两层锁定：
 *
 * 1. 编译期（仅 IDE/本地 tsc 生效，CI 的 tsconfig include 不含 test/）：
 *    本文件内的互相赋值断言把 Drizzle schema 的 type 枚举与 shared 联合锁在一起；
 * 2. 运行时（vitest 强制）：直接读取 Drizzle 列元数据的 enumValues 与 shared
 *    常量逐项对比 —— 这是 CI 实际执行的防线，白名单不再从路由模块导入
 *    （避免把 db/client.ts 的原生 sqlite 句柄拖进 vitest 进程）。
 */

import { describe, it, expect } from 'vitest';
import { MESSAGE_TYPES } from '@remotebridge/shared';
import type { Message } from '@remotebridge/shared';
import { messages } from '../src/db/schema';
import { getTableColumns } from 'drizzle-orm';

// ===== 编译期防漂移（IDE/本地 tsc 生效） =====

// Drizzle $inferSelect 推导出的行类型
type MessageRow = typeof messages.$inferSelect;

// 把 shared 联合与 schema 联合互相赋值：任何一端加/删取值都会编译失败
type SchemaTypeMatchesShared = MessageRow['type'] extends Message['type']
  ? Message['type'] extends MessageRow['type']
    ? true
    : false
  : false;

const _schemaMatchesShared: SchemaTypeMatchesShared = true;
void _schemaMatchesShared;

// ===== 运行时防漂移（CI/vitest 生效） =====

describe('消息 type 枚举三端对齐 (01a-M5)', () => {
  it('Drizzle 列元数据的枚举与 shared MESSAGE_TYPES 完全一致', () => {
    // 直接从 Drizzle 列定义读取 enum，绕开路由模块（不拖入 db/client.ts 原生句柄）
    const columns = getTableColumns(messages);
    const enumValues = columns.type.enumValues as readonly string[];

    expect(enumValues).toBeDefined();
    expect([...enumValues].sort()).toEqual([...MESSAGE_TYPES].sort());
  });

  it('shared 常量恰好 4 项（text/system/notification/file）', () => {
    expect([...MESSAGE_TYPES].sort()).toEqual(['file', 'notification', 'system', 'text']);
    expect(MESSAGE_TYPES).toHaveLength(4);
  });
});
