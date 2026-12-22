import type { MessageDeliveryState } from './ws-types';

/**
 * 跨端消息状态词汇（Desktop 与 Web 共用，只做显示映射，不改变协议/outbox 状态机）。
 *
 * Web outbox 实际可得：queued（本地待发）/ accepted（Relay 已保存）/
 * delivered（对端已收）/ read（对端已读）/ failed。
 * Desktop `messages:send` 是同步式 IPC，只返回本次调用是否成功，没有
 * accepted/delivered/read 回执：发送中 → 已提交（仅交给 Relay，未确认对端收到）
 * 或 发送失败（草稿保留）。不得在 Desktop 显示 Web 专有的更强投递语义。
 */
export type MessageStatusState = MessageDeliveryState | 'sending' | 'submitted';

export const MESSAGE_STATUS_LABELS = {
  queued: '待发送',
  sending: '发送中',
  submitted: '已提交',
  accepted: '已保存',
  delivered: '已送达',
  read: '已读',
  failed: '发送失败',
} satisfies Record<MessageStatusState, string>;

export const MESSAGE_STATUS_HINTS = {
  queued: '尚未确认服务端已保存，重连后会自动重发',
  sending: '正在发送到 Relay，尚未确认已保存',
  submitted: '已交给 Relay，尚未确认对端收到',
  accepted: '服务端已保存，对端上线后可拉取',
  delivered: '对端已收到并保存在本地',
  read: '对端已读',
  failed: '多次重发失败，请检查连接后重试',
} satisfies Record<MessageStatusState, string>;
