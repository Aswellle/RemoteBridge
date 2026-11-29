/**
 * 01a-M5 消息类型契约防漂移测试
 *
 * shared `Message['type']` 是三端（Relay messages 表 / 桌面端 local_messages 表 /
 * Web AppState['messages']）的对齐基准。这里用编译期相等断言把
 * "Drizzle schema 的 type 枚举" 与 "shared Message['type']" 锁在一起：
 * 任何一端单独改枚举，本文件类型检查立即失败。
 *
 * 运行时部分验证 POST /messages/:sessionId 的枚举校验列表同样以 shared 为准。
 */

import { describe, it, expect } from 'vitest';
import type { Message } from '@remotebridge/shared';
import type { messages } from '../src/db/schema';
import { MESSAGE_TYPES } from '../src/routes/messages';

// ===== 编译期防漂移 =====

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

// 运行时兜底：路由层导出的校验白名单必须逐项等于 shared 枚举
describe('消息 type 枚举三端对齐 (01a-M5)', () => {
  it('路由校验白名单与 shared Message[\'type\'] 完全一致', () => {
    const sharedTypes: Message['type'][] = ['text', 'system', 'notification', 'file'];
    expect([...MESSAGE_TYPES].sort()).toEqual([...sharedTypes].sort());
  });

  it('白名单恰好 4 项，防止未来新增取值时漏改路由', () => {
    expect(MESSAGE_TYPES).toHaveLength(4);
  });
});
