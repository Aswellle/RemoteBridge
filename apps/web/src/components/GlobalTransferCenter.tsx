'use client';

import { useMemo, useRef, type MouseEvent, type RefObject } from 'react';
import { HardDrive } from 'lucide-react';
import TransferCenter from '@/components/TransferCenter';
import { useAppStore } from '@/store/app-store';
import { buildTransferRows, isActiveTransfer } from '@/lib/transfer-view';
import { useDialogA11y } from '@/components/ui/Dialog';

/**
 * 全局传输中心入口。
 *
 * 传输是产品核心能力，不能只在文件浏览页里出现：桌面侧栏与移动端顶部入口
 * 让用户在任意页面都能看到进行中的下载/上传。文件页自带固定侧栏与底部
 * 摘要条，由布局层判断后不再重复渲染这里的入口与面板。
 */

const GLOBAL_TRANSFER_PANEL_ID = 'global-transfer-panel';

type OpenHandler = (event: MouseEvent<HTMLButtonElement>) => void;

/** 进行中任务数：下载与上传归一后按 isActiveTransfer 统计 */
function useActiveTransferCount(): number {
  const activeDownloads = useAppStore((s) => s.activeDownloads);
  const messages = useAppStore((s) => s.messages);
  return useMemo(
    () => buildTransferRows(activeDownloads, messages).filter(isActiveTransfer).length,
    [activeDownloads, messages],
  );
}

/** 桌面侧栏入口：与导航项同一视觉层级，右侧显示进行中数量 */
export function SidebarTransferEntry({ onOpen }: { onOpen: OpenHandler }) {
  const activeCount = useActiveTransferCount();

  return (
    <div className="mt-2 border-t border-border pt-2">
      <button
        type="button"
        onClick={onOpen}
        aria-haspopup="dialog"
        aria-label={`打开传输中心，传输中心 ${activeCount > 0 ? `${activeCount} 进行中` : '空闲'}`}
        className="flex w-full items-center px-4 py-3 text-muted-foreground transition-colors duration-150 hover:bg-secondary/50 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      >
        <HardDrive className="mr-3 h-5 w-5 shrink-0" aria-hidden="true" />
        <span className="text-sm font-medium">传输中心</span>
        {activeCount > 0 ? (
          <span className="ml-auto shrink-0 whitespace-nowrap rounded-full bg-accent-surface/10 px-2 py-0.5 text-xs text-accent-text tabular-nums">
            {activeCount} 进行中
          </span>
        ) : (
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">空闲</span>
        )}
      </button>
    </div>
  );
}

/** 移动端入口：顶部右侧常驻，避开底部输入栏与文件页的摘要条 */
export function GlobalTransferChip({ onOpen }: { onOpen: OpenHandler }) {
  const activeCount = useActiveTransferCount();

  return (
    <div className="fixed right-3 top-3 z-30 lg:hidden">
      <button
        type="button"
        onClick={onOpen}
        aria-haspopup="dialog"
        aria-label={`打开传输中心：传输${activeCount > 0 ? ` ${activeCount}` : ''}`}
        className="flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-2 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-secondary pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      >
        <HardDrive className="h-4 w-4 shrink-0 text-accent-text" aria-hidden="true" />
        <span>传输</span>
        {activeCount > 0 && (
          <span className="rounded-full bg-accent-surface/10 px-1.5 text-xs text-accent-text tabular-nums">
            {activeCount}
          </span>
        )}
      </button>
    </div>
  );
}

/** 传输中心面板：移动端底部抽屉，sm 以上改为右侧固定宽度面板 */
export function GlobalTransferDialog({
  open,
  onClose,
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useDialogA11y({
    open,
    containerRef: panelRef,
    onClose,
    returnFocusRef,
    focusContainer: true,
  });

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        id={GLOBAL_TRANSFER_PANEL_ID}
        role="dialog"
        aria-modal="true"
        aria-label="传输中心"
        tabIndex={-1}
        className="absolute inset-x-0 bottom-0 flex h-[min(75dvh,560px)] flex-col overflow-hidden rounded-t-2xl border-t border-border bg-card shadow-2xl focus:outline-hidden sm:inset-y-0 sm:left-auto sm:right-0 sm:h-full sm:w-96 sm:rounded-none sm:border-l sm:border-t-0"
      >
        <TransferCenter onClose={onClose} />
      </div>
    </div>
  );
}
