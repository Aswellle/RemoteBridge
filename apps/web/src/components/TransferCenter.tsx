'use client';

import { useMemo, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle,
  XCircle,
  X,
  Trash2,
  HardDrive,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import { WSMessageType, formatFileSize } from '@remotebridge/shared';
import { useAppStore, cancelPendingUpload } from '@/store/app-store';
import { cancelDownload } from '@/lib/download-manager';
import { buildTransferRows, isActiveTransfer, isTerminalTransfer, type TransferRow } from '@/lib/transfer-view';
import { hasRetryableUpload } from '@/lib/upload-retry';

// ===== 传输中心 =====
// 数据全部来自 useAppStore 的真实运行时状态：下载看 activeDownloads，
// 上传看消息列表里的 uploadStatus/uploadProgress。这里不再维护第二份传输状态。

// 时间戳与随机 ID 属于副作用，放在模块级函数里构造，避免渲染期纯度规则误判。
function createUploadCancelMessage(uploadId: string, sessionId?: string): string {
  return JSON.stringify({
    id: crypto.randomUUID(),
    type: WSMessageType.UPLOAD_CANCEL,
    payload: { uploadId, reason: 'user_cancel' },
    timestamp: Date.now(),
    sessionId: sessionId || undefined,
  });
}

export default function TransferCenter({ onClose }: { onClose?: () => void }) {
  const activeDownloads = useAppStore((s) => s.activeDownloads);
  const messages = useAppStore((s) => s.messages);
  const clearCompletedDownloads = useAppStore((s) => s.clearCompletedDownloads);

  const [activeTab, setActiveTab] = useState<'all' | 'downloading' | 'uploading' | 'history'>('all');

  const rows = useMemo(
    () => buildTransferRows(activeDownloads, messages),
    [activeDownloads, messages],
  );

  const activeRows = rows.filter(isActiveTransfer);
  const historyRows = rows.filter(isTerminalTransfer);
  const completedDownloads = activeDownloads.filter((d) => d.status === 'completed').length;

  const filtered = rows.filter((row) => {
    if (activeTab === 'all') return true;
    if (activeTab === 'downloading') return row.kind === 'download' && isActiveTransfer(row);
    if (activeTab === 'uploading') return row.kind === 'upload' && isActiveTransfer(row);
    return isTerminalTransfer(row);
  });

  const totalBytes = rows.reduce((sum, row) => sum + row.transferredBytes, 0);
  const speeds = activeRows.filter((row) => row.speed > 0);
  const averageSpeed = speeds.length > 0
    ? speeds.reduce((sum, row) => sum + row.speed, 0) / speeds.length
    : 0;

  const handleCancel = (row: TransferRow) => {
    if (row.kind === 'download') {
      cancelDownload(row.id);
      return;
    }

    const { wsInstance, sessionId, updateFileMessage } = useAppStore.getState();
    // 释放待续传文件的引用；若连接已断，Host 的暂停临时文件由 TTL 清理
    cancelPendingUpload(row.id);
    if (wsInstance && wsInstance.readyState === WebSocket.OPEN) {
      wsInstance.send(createUploadCancelMessage(row.id, sessionId || undefined));
    }
    // Host 会用 RESP_UPLOAD_ERROR 收尾；先回写错误，避免断线时行一直显示进行中
    updateFileMessage(row.id, { uploadStatus: 'error' });
  };

  const handleRetry = (row: TransferRow) => {
    if (row.kind === 'download') {
      useAppStore.getState().requestDownload(row.filePath);
      return;
    }
    useAppStore.getState().retryUpload(row.id);
  };

  return (
    // 自身不再绘制卡片/阴影：由宿主（桌面固定侧栏或移动端抽屉）提供表面，
    // 面板只负责铺满可用高度并把滚动限制在列表区域
    <div className="flex h-full min-h-0 flex-col">
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <HardDrive className="h-5 w-5 shrink-0 text-accent-text" aria-hidden="true" />
          <h2 className="font-semibold text-foreground">传输中心</h2>
          {activeRows.length > 0 && (
            <span className="shrink-0 whitespace-nowrap rounded-full bg-accent-surface/10 px-2 py-0.5 text-xs text-accent-text">
              {activeRows.length} 进行中
            </span>
          )}
        </div>
        {(completedDownloads > 0 || onClose) && (
          <div className="flex shrink-0 items-center gap-1">
            {completedDownloads > 0 && (
              <button
                type="button"
                onClick={clearCompletedDownloads}
                className="flex items-center gap-1 px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-secondary rounded transition-colors pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                title="仅清除状态为已完成的下载记录，不影响上传与失败/取消的任务"
              >
                <Trash2 className="w-3 h-3" aria-hidden="true" />
                清除已完成下载
              </button>
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭传输中心"
                className="rounded p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Tabs：四等分网格，窄到 320px 时也不会横向溢出或出现横向滚动条 */}
      <div className="grid shrink-0 grid-cols-4 gap-1 border-b border-border px-4 py-2">
        {([
          { key: 'all', label: '全部', count: rows.length },
          { key: 'downloading', label: '下载', count: rows.filter((row) => row.kind === 'download' && isActiveTransfer(row)).length },
          { key: 'uploading', label: '上传', count: rows.filter((row) => row.kind === 'upload' && isActiveTransfer(row)).length },
          { key: 'history', label: '历史', count: historyRows.length },
        ] as const).map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            aria-pressed={activeTab === tab.key}
            className={`flex min-w-0 items-center justify-center whitespace-nowrap rounded-full px-1 py-1 text-xs transition-colors pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${
              activeTab === tab.key
                ? 'bg-primary text-primary-foreground'
                : 'bg-secondary text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.label}
            {tab.count > 0 && (
              <span className="ml-0.5 tabular-nums">({tab.count})</span>
            )}
          </button>
        ))}
      </div>

      {/* Transfer List：仅列表区域滚动，条目溢出时才出现纵向滚动条 */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {filtered.length === 0 ? (
          <div className="flex h-full min-h-40 flex-col items-center justify-center px-4 py-8 text-center text-muted-foreground">
            <HardDrive className="mb-2 h-12 w-12 opacity-30" aria-hidden="true" />
            <p className="text-sm">暂无传输任务</p>
            <p className="mt-1 max-w-[16rem] text-xs">上传或下载文件后，进度、速度与失败原因会显示在这里</p>
          </div>
        ) : (
          <div className="[&>*+*]:border-t [&>*+*]:border-border">
            {filtered.map((row) => (
              <TransferItem
                key={`${row.kind}-${row.id}`}
                transfer={row}
                onCancel={() => handleCancel(row)}
                onRetry={() => handleRetry(row)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Footer Stats */}
      {rows.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border px-4 py-2 text-xs text-muted-foreground">
          <span>总传输: {formatFileSize(totalBytes)}</span>
          {averageSpeed > 0 && (
            <span>平均速度: {formatSpeed(averageSpeed)}</span>
          )}
        </div>
      )}
    </div>
  );
}

// ===== Transfer Item Component =====

interface TransferItemProps {
  transfer: TransferRow;
  onCancel: () => void;
  onRetry: () => void;
}

function TransferItem({ transfer, onCancel, onRetry }: TransferItemProps) {
  const isDownloading = transfer.kind === 'download';
  const isActive = isActiveTransfer(transfer);
  const isCompleted = transfer.status === 'completed';
  const isError = transfer.status === 'error';
  const isCancelled = transfer.status === 'cancelled';
  const isSkipped = transfer.status === 'skipped';
  const isPaused = transfer.status === 'paused';
  // 下一步动作：只有存在重试入口时才提示，避免指向不存在的按钮
  const canRetry = isError && (transfer.kind === 'download' || hasRetryableUpload(transfer.id));
  // 生命周期阶段：同一行内区分「等待主机响应 / 校验中 / 传输中 / 等待主机确认」。
  // 上传在哈希阶段还没有可报的传输字节，不标出阶段会让长文件看起来卡在 0%。
  const phaseText = isPaused
    ? undefined
    : transfer.kind === 'download'
      ? transfer.status === 'pending'
        ? '等待主机响应'
        : undefined
      : transfer.phase === 'hashing'
        ? '校验中'
        : transfer.phase === 'transferring'
          ? transfer.progress >= 99
            ? '等待主机确认'
            : '传输中'
          : undefined;
  const phaseBusy = transfer.status === 'pending' || transfer.phase === 'hashing';

  return (
    <div className="px-4 py-3 hover:bg-secondary/30 transition-colors">
      <div className="flex items-start gap-3">
        {/* Icon */}
        <div className="mt-0.5">
          {isDownloading ? (
            <ArrowDownToLine className="w-5 h-5 text-accent-text" aria-hidden="true" />
          ) : (
            <ArrowUpFromLine className="w-5 h-5 text-success" aria-hidden="true" />
          )}
        </div>

        {/* Info */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm text-foreground truncate" title={transfer.fileName}>{transfer.fileName}</span>
            <div className="flex items-center gap-1 shrink-0">
              {transfer.resumed && (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs bg-warning/15 text-warning"
                  title="刷新后从上次中断处继续"
                >
                  <RotateCcw className="w-3 h-3" aria-hidden="true" />
                  恢复
                </span>
              )}
              <TransportBadge
                transport={transfer.transport}
                peerPath={transfer.peerPath}
                fallbackReason={transfer.fallbackReason}
              />
              {isActive && (
                <button
                  type="button"
                  onClick={onCancel}
                  className="inline-flex items-center justify-center p-1 hover:bg-secondary rounded text-muted-foreground hover:text-danger-text transition-colors pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  title="取消"
                  aria-label={`取消 ${transfer.fileName} 的传输`}
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
              {isCompleted && <CheckCircle className="w-4 h-4 text-success" aria-hidden="true" />}
              {isError && (transfer.kind === 'download' || hasRetryableUpload(transfer.id)) && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center justify-center p-1 hover:bg-secondary rounded text-muted-foreground hover:text-accent-text transition-colors pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  title="重试"
                  aria-label={`重试 ${transfer.fileName} 的传输`}
                >
                  <RotateCcw className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
              {isError && <XCircle className="w-4 h-4 text-danger-text" aria-hidden="true" />}
              {isCancelled && <XCircle className="w-4 h-4 text-muted-foreground" aria-hidden="true" />}
              {isSkipped && <XCircle className="w-4 h-4 text-muted-foreground" aria-hidden="true" />}
            </div>
          </div>

          {/* Progress bar */}
          {isActive && (
            <div className="mt-2">
              <div
                className="h-1.5 bg-secondary rounded-full overflow-hidden"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={transfer.progress}
                aria-label={`${transfer.fileName} 传输进度`}
              >
                <div
                  className={`h-full rounded-full transition-[width,background-color] duration-300 ${isPaused ? 'bg-warning' : 'bg-primary'}`}
                  style={{ width: `${transfer.progress}%` }}
                />
              </div>
              <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {phaseText && (
                    <span
                      className="mr-2 inline-flex items-center gap-1 text-accent-text"
                      data-transfer-phase={transfer.phase ?? transfer.status}
                    >
                      {phaseBusy && (
                        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                      )}
                      {phaseText}
                    </span>
                  )}
                  <span className="tabular-nums">{formatFileSize(transfer.transferredBytes)} / {formatFileSize(transfer.fileSize)}</span>
                  {/* 续传起点是固定值（暂存里已有的字节），不会随进度增长 */}
                  {transfer.resumeFrom !== undefined && transfer.resumeFrom > 0 && (
                    <span className="ml-2 text-warning" title="本次从中断处继续，未从头下载">
                      续传自 {formatFileSize(transfer.resumeFrom)}
                    </span>
                  )}
                </span>
                <span className="flex items-center gap-2 tabular-nums">
                  {isPaused && <span className="text-warning">等待重连</span>}
                  {transfer.speed > 0 && <span>{formatSpeed(transfer.speed)}</span>}
                  {transfer.eta > 0 && transfer.eta < 3600 && (
                    <span>剩余 {formatEta(transfer.eta)}</span>
                  )}
                  <span>{transfer.progress}%</span>
                </span>
              </div>
            </div>
          )}

          {/* Status text */}
          {!isActive && (
            <div className="mt-1 text-xs text-muted-foreground">
              {isCompleted && <span>已完成 · {formatFileSize(transfer.fileSize)}</span>}
              {isError && (
                <span className="text-danger-text">
                  失败{transfer.error ? `：${transfer.error}` : ''}
                  {canRetry && <span className="text-muted-foreground"> · 可点击右侧重试</span>}
                </span>
              )}
              {isCancelled && <span>已取消</span>}
              {isSkipped && <span>已跳过 · {transfer.error || '同名文件已存在'}</span>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===== Helpers =====

/** 实际数据通道标记：P2P 直连 / 中继（含自动回退原因） */
function TransportBadge({
  transport,
  peerPath,
  fallbackReason,
}: {
  transport?: TransferRow['transport'];
  peerPath?: TransferRow['peerPath'];
  fallbackReason?: string;
}) {
  if (!transport) return null;
  const isP2p = transport === 'p2p';
  const isTurn = isP2p && peerPath === 'turn';
  const label = isTurn ? 'P2P·TURN' : isP2p ? 'P2P' : '中继';
  const title = fallbackReason
    ? `P2P 失败，已回退中继：${fallbackReason}`
    : isTurn
      ? 'P2P 经 TURN 中继（UDP/TCP/TLS 受限网络）'
      : isP2p
        ? 'P2P 直连传输'
        : '经 Relay 中继传输';
  return (
    <span
      className={`px-1.5 py-0.5 text-xs leading-none rounded border ${
        isP2p
          ? 'border-success/40 text-success bg-success/10'
          : 'border-border text-muted-foreground bg-secondary/60'
      }`}
      title={title}
    >
      {label}
    </span>
  );
}

function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond >= 1024 * 1024) {
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  if (bytesPerSecond >= 1024) {
    return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  }
  return `${Math.round(bytesPerSecond)} B/s`;
}

// 中文单位（s/m/h 英文缩写与全站中文表述不一致）
function formatEta(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}秒`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}分`;
  return `${Math.round(seconds / 3600)}时`;
}
