import type { AppState } from '@/store/app-store';

/**
 * 传输中心的展示模型。
 *
 * 下载与上传的真实状态分散在两个数据源里：下载在 `activeDownloads`（由
 * download-manager 回写真实字节进度/速度/ETA），上传在消息列表的
 * `uploadStatus`/`uploadProgress` 字段。这里把它们归一成同一种行，组件只负责渲染。
 */
export interface TransferRow {
  id: string;
  kind: 'download' | 'upload';
  fileName: string;
  filePath: string;
  fileSize: number;
  transferredBytes: number;
  status: 'pending' | 'streaming' | 'paused' | 'completed' | 'error' | 'cancelled' | 'skipped';
  progress: number;
  speed: number;
  eta: number;
  error?: string;
  /** 实际数据通道：P2P 或中继（Relay HTTP / Legacy WS） */
  transport?: 'p2p' | 'relay-http' | 'ws';
  /** P2P 选中路径：直连或 TURN */
  peerPath?: 'direct' | 'turn';
  /** 自动回退原因（P2P 失败后展示） */
  fallbackReason?: string;
  /** 刷新后从暂存恢复的任务 */
  resumed?: boolean;
  /** 本次续传的起始字节 */
  resumeFrom?: number;
  /** 上传生命周期阶段：hashing = 发送前完整性校验，transferring = 已开始传输 */
  phase?: 'hashing' | 'transferring';
  startedAt: number;
}

type DownloadRecord = AppState['activeDownloads'][number];
type MessageRecord = AppState['messages'][number];

function downloadStatus(record: DownloadRecord): TransferRow['status'] {
  if (record.status === 'downloading') return 'streaming';
  if (record.status === 'error' && record.error === '下载已取消') return 'cancelled';
  return record.status;
}

export function buildTransferRows(
  downloads: DownloadRecord[],
  messages: MessageRecord[],
): TransferRow[] {
  const downloadRows: TransferRow[] = downloads.map((record) => {
    const progress = record.status === 'completed' ? 100 : record.progress;
    return {
      id: record.id,
      kind: 'download',
      fileName: record.fileName,
      filePath: record.filePath,
      fileSize: record.fileSize,
      // 进度百分比是唯一持有的连续量；换算回已传输字节用于展示
      transferredBytes: record.fileSize > 0
        ? Math.min(record.fileSize, Math.round((progress / 100) * record.fileSize))
        : 0,
      status: downloadStatus(record),
      progress,
      speed: record.speed ?? 0,
      eta: record.eta ?? 0,
      error: record.error,
      transport: record.transport,
      peerPath: record.peerPath,
      fallbackReason: record.fallbackReason,
      resumed: record.resumed,
      resumeFrom: record.resumeFrom,
      startedAt: record.startedAt,
    };
  });

  // 只有本页面发起的上传才有 uploadStatus；历史消息里的文件记录没有实时进度，
  // 不能当成“永远上传中”放进传输中心
  const uploadRows: TransferRow[] = messages
    .filter((message) => message.uploadId !== undefined && message.uploadStatus !== undefined)
    .map((message) => {
      const fileSize = message.fileSize ?? 0;
      const progress = message.uploadStatus === 'completed'
        ? 100
        : Math.min(99, message.uploadProgress ?? 0);
      const status: TransferRow['status'] = message.uploadStatus === 'completed'
        ? 'completed'
        : message.uploadStatus === 'skipped'
          ? 'skipped'
          : message.uploadStatus === 'error'
            ? 'error'
            : message.uploadStatus === 'paused'
              ? 'paused'
              : 'streaming';
      return {
        id: message.uploadId as string,
        kind: 'upload',
        fileName: message.fileName || message.content,
        filePath: '',
        fileSize,
        transferredBytes: fileSize > 0 ? Math.round((progress / 100) * fileSize) : 0,
        status,
        progress,
        phase: message.uploadPhase,
        // 上传进度是 Host 已确认写入的字节；Host 不提供速度，这里不虚构速度/剩余时间
        speed: 0,
        eta: 0,
        error: status === 'skipped'
          ? (message.uploadError || '同名文件已存在，已跳过')
          : status === 'error'
            ? message.uploadError
            : undefined,
        transport: message.transport,
        peerPath: message.peerPath,
        fallbackReason: message.fallbackReason,
        startedAt: message.timestamp,
      };
    });

  return [...downloadRows, ...uploadRows].sort((a, b) => b.startedAt - a.startedAt);
}

export function isActiveTransfer(row: TransferRow): boolean {
  return row.status === 'pending' || row.status === 'streaming' || row.status === 'paused';
}

/** 终态：成功、失败、取消、跳过（传输中心「历史」标签的范围） */
export function isTerminalTransfer(row: TransferRow): boolean {
  return (
    row.status === 'completed' ||
    row.status === 'error' ||
    row.status === 'cancelled' ||
    row.status === 'skipped'
  );
}
