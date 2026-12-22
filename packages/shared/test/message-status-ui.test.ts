import { describe, expect, it } from 'vitest';
import {
  MESSAGE_STATUS_HINTS,
  MESSAGE_STATUS_LABELS,
  type MessageStatusState,
} from '../src/message-status-ui';

const ALL_STATES: MessageStatusState[] = [
  'queued',
  'sending',
  'submitted',
  'accepted',
  'delivered',
  'read',
  'failed',
];

describe('message status vocabulary', () => {
  it('covers every state with a non-empty label and hint', () => {
    expect(Object.keys(MESSAGE_STATUS_LABELS).sort()).toEqual([...ALL_STATES].sort());
    expect(Object.keys(MESSAGE_STATUS_HINTS).sort()).toEqual([...ALL_STATES].sort());
    for (const state of ALL_STATES) {
      expect(MESSAGE_STATUS_LABELS[state].trim().length).toBeGreaterThan(0);
      expect(MESSAGE_STATUS_HINTS[state].trim().length).toBeGreaterThan(0);
    }
  });

  it('keeps the web delivery receipt labels stable', () => {
    expect(MESSAGE_STATUS_LABELS.queued).toBe('待发送');
    expect(MESSAGE_STATUS_LABELS.accepted).toBe('已保存');
    expect(MESSAGE_STATUS_LABELS.delivered).toBe('已送达');
    expect(MESSAGE_STATUS_LABELS.read).toBe('已读');
    expect(MESSAGE_STATUS_LABELS.failed).toBe('发送失败');
  });

  it('only claims submission for the desktop minimum states', () => {
    expect(MESSAGE_STATUS_LABELS.sending).toBe('发送中');
    expect(MESSAGE_STATUS_LABELS.submitted).toBe('已提交');
    // Desktop 没有送达回执：已提交只能说明交给 Relay，措辞不能暗示对端已收到
    expect(MESSAGE_STATUS_HINTS.submitted).toContain('尚未确认对端收到');
    expect(MESSAGE_STATUS_HINTS.submitted).not.toContain('已送达');
    expect(MESSAGE_STATUS_HINTS.sending).toContain('尚未确认已保存');
  });
});
