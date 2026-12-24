import { describe, it, expect } from 'vitest';
import { buildTransferRows, isActiveTransfer, isTerminalTransfer } from '../src/lib/transfer-view';

function download(overrides: Record<string, unknown> = {}) {
  return {
    id: 'd1',
    fileName: 'a.bin',
    filePath: '/docs/a.bin',
    fileSize: 100,
    progress: 40,
    status: 'downloading',
    startedAt: 100,
    ...overrides,
  } as never;
}

function fileMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    content: 'a.txt',
    direction: 'client_to_host',
    type: 'file',
    timestamp: 200,
    uploadId: 'u1',
    fileName: 'a.txt',
    fileSize: 200,
    uploadStatus: 'uploading',
    uploadProgress: 50,
    ...overrides,
  } as never;
}

describe('buildTransferRows — downloads', () => {
  it('maps runtime download status to the transfer-center vocabulary', () => {
    const rows = buildTransferRows([
      download({ id: 'd-pending', status: 'pending', progress: 0 }),
      download({ id: 'd-active', status: 'downloading', progress: 25 }),
      download({ id: 'd-done', status: 'completed', progress: 100 }),
      download({ id: 'd-error', status: 'error', progress: 10, error: 'HTTP 500' }),
      download({ id: 'd-cancelled', status: 'error', progress: 10, error: '下载已取消' }),
    ], []);

    expect(rows.map((r) => [r.id, r.status])).toEqual([
      ['d-pending', 'pending'],
      ['d-active', 'streaming'],
      ['d-done', 'completed'],
      ['d-error', 'error'],
      ['d-cancelled', 'cancelled'],
    ]);
  });

  it('converts progress percentages back to transferred bytes', () => {
    const [row] = buildTransferRows([
      download({ fileSize: 10 * 1024 * 1024, progress: 37 }),
    ], []);
    expect(row.transferredBytes).toBe(Math.round(0.37 * 10 * 1024 * 1024));
    expect(row.speed).toBe(0);
  });

  it('marks completed downloads as 100 percent even if progress lagged', () => {
    const [row] = buildTransferRows([
      download({ status: 'completed', progress: 99, fileSize: 100 }),
    ], []);
    expect(row.progress).toBe(100);
    expect(row.transferredBytes).toBe(100);
  });
});

describe('buildTransferRows — resumed downloads', () => {
  it('marks downloads restored after a refresh', () => {
    const rows = buildTransferRows([download({ id: 'd-resumed', resumed: true })], []);
    expect(rows[0].resumed).toBe(true);
  });

  it('leaves freshly started downloads unmarked', () => {
    const rows = buildTransferRows([download({ id: 'd-new' })], []);
    expect(rows[0].resumed).toBeUndefined();
  });

  it('carries the resume offset so the UI can show where it continued from', () => {
    const rows = buildTransferRows([download({ id: 'd-off', resumeFrom: 4096 })], []);
    expect(rows[0].resumeFrom).toBe(4096);
  });
});

describe('buildTransferRows — uploads', () => {
  it('maps in-flight upload messages and ignores history without live status', () => {
    const rows = buildTransferRows([], [
      fileMessage({ uploadId: 'u-active', timestamp: 300 }),
      fileMessage({ uploadId: 'u-history', timestamp: 100, uploadStatus: undefined, uploadProgress: undefined }),
      fileMessage({ uploadId: 'u-done', timestamp: 200, uploadStatus: 'completed', uploadProgress: 100 }),
    ]);

    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.id)).toEqual(['u-active', 'u-done']);
    expect(rows[0].status).toBe('streaming');
    expect(rows[1].status).toBe('completed');
  });

  it('never reports an in-flight upload as 100 percent before the host ACK', () => {
    const [row] = buildTransferRows([], [
      fileMessage({ uploadProgress: 100, uploadStatus: 'uploading', fileSize: 100 }),
    ]);
    expect(row.progress).toBe(99);
    expect(row.transferredBytes).toBe(99);
  });

  it('marks upload failures as error even without a host reason', () => {
    const [row] = buildTransferRows([], [
      fileMessage({ uploadStatus: 'error' }),
    ]);
    expect(row.status).toBe('error');
    expect(row.error).toBeUndefined();
    expect(isTerminalTransfer(row)).toBe(true);
  });

  it('uses the host-provided failure reason when present', () => {
    const [row] = buildTransferRows([], [
      fileMessage({ uploadStatus: 'error', uploadError: '磁盘空间不足，上传已中止' }),
    ]);
    expect(row.error).toBe('磁盘空间不足，上传已中止');
  });

  it('marks skipped uploads as terminal with the conflict reason', () => {
    const [row] = buildTransferRows([], [
      fileMessage({ uploadStatus: 'skipped', uploadError: '同名文件已存在，已跳过' }),
    ]);
    expect(row.status).toBe('skipped');
    expect(row.error).toBe('同名文件已存在，已跳过');
    expect(isActiveTransfer(row)).toBe(false);
  });

  it('carries the upload lifecycle phase so the UI can tell hashing from transfer', () => {
    const rows = buildTransferRows([], [
      fileMessage({ uploadId: 'u-hash', uploadStatus: 'uploading', uploadPhase: 'hashing', uploadProgress: 0 }),
      fileMessage({ uploadId: 'u-move', uploadStatus: 'uploading', uploadPhase: 'transferring', uploadProgress: 40 }),
      // 历史消息没有实时阶段，不应凭空补一个
      fileMessage({ uploadId: 'u-history', uploadStatus: undefined, uploadPhase: undefined }),
    ]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get('u-hash')?.phase).toBe('hashing');
    expect(byId.get('u-move')?.phase).toBe('transferring');
    expect(byId.has('u-history')).toBe(false);
  });
});

describe('buildTransferRows — ordering and activity', () => {
  it('sorts downloads and uploads together, newest first', () => {
    const rows = buildTransferRows(
      [download({ id: 'd-new', startedAt: 300 })],
      [fileMessage({ uploadId: 'u-old', timestamp: 100 })],
    );
    expect(rows.map((r) => r.id)).toEqual(['d-new', 'u-old']);
  });

  it('treats pending and streaming rows as active', () => {
    const rows = buildTransferRows([
      download({ id: 'd-active', status: 'downloading' }),
      download({ id: 'd-pending', status: 'pending' }),
      download({ id: 'd-done', status: 'completed' }),
      download({ id: 'd-error', status: 'error' }),
    ], []);
    expect(rows.filter(isActiveTransfer).map((r) => r.id)).toEqual(['d-active', 'd-pending']);
  });
});

describe('isTerminalTransfer', () => {
  it('groups completed, error, cancelled and skipped as terminal states', () => {
    const rows = buildTransferRows(
      [
        download({ id: 'd-done', status: 'completed', startedAt: 120 }),
        download({ id: 'd-error', status: 'error', error: 'HTTP 500', startedAt: 110 }),
        download({ id: 'd-cancelled', status: 'error', error: '下载已取消', startedAt: 100 }),
        download({ id: 'd-pending', status: 'pending', startedAt: 150 }),
        download({ id: 'd-active', status: 'downloading', startedAt: 140 }),
      ],
      [
        fileMessage({
          uploadId: 'u-skipped', uploadStatus: 'skipped', uploadError: '同名文件已存在，已跳过', timestamp: 90,
        }),
        fileMessage({ uploadId: 'u-paused', uploadStatus: 'paused', uploadProgress: 20, timestamp: 130 }),
      ],
    );
    const terminal = rows.filter(isTerminalTransfer).map((row) => [row.id, row.status]);
    expect(terminal).toEqual([
      ['d-done', 'completed'],
      ['d-error', 'error'],
      ['d-cancelled', 'cancelled'],
      ['u-skipped', 'skipped'],
    ]);
    expect(rows.filter(isActiveTransfer).map((row) => row.id)).toEqual(['d-pending', 'd-active', 'u-paused']);
  });
});

describe('buildTransferRows — paused uploads', () => {
  it('keeps a paused upload visible as active with its last Host-confirmed progress', () => {
    const rows = buildTransferRows([], [fileMessage({
      uploadStatus: 'paused',
      uploadProgress: 42,
      uploadError: '连接已断开，等待重连后继续',
    })]);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('paused');
    expect(rows[0].progress).toBe(42);
    expect(isActiveTransfer(rows[0])).toBe(true);
  });
});
