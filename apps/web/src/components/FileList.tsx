'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Folder, File, FileText, FileCode, FileImage, FileVideo, FileAudio, FileArchive, FileSpreadsheet, FileKey, FileType, FolderOpen, Download, Search, ChevronLeft, ChevronRight, MoreHorizontal, ExternalLink, Copy, Lock, X } from 'lucide-react';
import { toast } from 'sonner';
import type { LucideIcon } from 'lucide-react';
import { Skeleton } from '@/components/ui/Skeleton';
import { buildDownloadRootPrefixes, canDownloadFileWithPrefixes, type SharedRootEntry } from '@/lib/file-permission';
import { FileEntry } from '@remotebridge/shared';
import { formatFileSize, formatRelativeTime, getFileCategory } from '@remotebridge/shared';
import {
  applyFileView,
  paginate,
  type FileSortKey,
  type FileTypeFilter,
  type SortDirection,
} from '@/lib/file-browser-view';
import {
  MAX_BULK_DOWNLOAD,
  selectRange,
  toggleAllSelected,
  toggleSelected,
} from '@/lib/file-selection';

// 大目录实测（Chrome，生产构建）：200 行/页在 4x CPU 降速下排序/筛选约 140–240ms、
// 翻页约 500ms；降到 100 行/页后交互耗时约减半，同时保留原生分页与完整键盘/焦点行为，
// 不引入虚拟列表。数据层排序已由复用的 Intl.Collator 降至 5000 项 <3ms。
const PAGE_SIZE = 100;
const EMPTY_SHARED_ROOTS: SharedRootEntry[] = [];

interface FileListProps {
  entries: FileEntry[];
  onDirClick: (path: string) => void;
  onFileClick: (entry: FileEntry) => void;
  /** 批量下载用户勾选的文件（由页面负责发起真实下载请求） */
  onBulkDownload?: (entries: FileEntry[]) => void;
  /** 单行下载：行内提供直接下载入口（由页面负责发起真实下载请求） */
  onDownload?: (entry: FileEntry) => void;
  loading?: boolean;
  /** 当前展示的是白名单根目录列表（无 currentPath），用于显示权限徽章 */
  isRootView?: boolean;
  /** 共享白名单根目录：子目录条目 permission 为空时据此推算只读/可下载权限 */
  sharedRoots?: SharedRootEntry[];
  /** 根白名单为空时的「刷新列表」回调 */
  onRefreshRoots?: () => void;
}

// 扩展名 → 图标组件。组件本身在模块作用域定义，渲染时只做引用查找，
// 避免 react-hooks/static-components 认为每次渲染都创建新组件。
const EXT_ICON_MAP: Record<string, LucideIcon> = {
  mp4: FileVideo, mkv: FileVideo, avi: FileVideo, mov: FileVideo, wmv: FileVideo, flv: FileVideo,
  mp3: FileAudio, wav: FileAudio, flac: FileAudio, aac: FileAudio, ogg: FileAudio, wma: FileAudio,
  zip: FileArchive, rar: FileArchive, '7z': FileArchive, tar: FileArchive, gz: FileArchive, bz2: FileArchive,
  pem: FileKey, key: FileKey, cert: FileKey, crt: FileKey, p12: FileKey,
  xls: FileSpreadsheet, xlsx: FileSpreadsheet, csv: FileSpreadsheet,
  pdf: FileType,
};

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'h',
  'css', 'scss', 'less', 'sh', 'bash', 'html', 'sql',
]);

const CATEGORY_ICON_MAP: Record<string, LucideIcon> = {
  image: FileImage,
  text: FileText,
};

export default function FileList({ entries, onDirClick, onFileClick, onBulkDownload, onDownload, loading, isRootView, sharedRoots = EMPTY_SHARED_ROOTS, onRefreshRoots }: FileListProps) {
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<FileTypeFilter>('all');
  const [sortKey, setSortKey] = useState<FileSortKey>('name');
  const [sortDir, setSortDir] = useState<SortDirection>('asc');
  const [page, setPage] = useState(0);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const anchorIndexRef = useRef<number | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const allCheckboxRef = useRef<HTMLInputElement | null>(null);
  const prevPageRef = useRef<HTMLButtonElement | null>(null);
  const nextPageRef = useRef<HTMLButtonElement | null>(null);
  const pendingPageFocusRef = useRef<'prev' | 'next' | null>(null);

  // 目录切换（父组件用 key 重建）或列表刷新时清空选择，避免下载到上一目录的路径
  useEffect(() => {
    setSelectedPaths(new Set());
  }, [entries]);

  // 翻页、筛选、排序或目录变化后，锚点下标不再对应原来的文件，清除以免 Shift 选区错位
  useEffect(() => {
    anchorIndexRef.current = null;
  }, [entries, page, query, typeFilter, sortKey, sortDir]);

  // 目录在前，组内按所选字段排序；搜索/筛选后再分页，避免一次渲染上千行
  const visibleEntries = useMemo(
    () => applyFileView(entries, { query, sortKey, sortDir, typeFilter }),
    [entries, query, sortKey, sortDir, typeFilter],
  );
  const paged = useMemo(() => paginate(visibleEntries, page, PAGE_SIZE), [visibleEntries, page]);

  // 翻到首页/末页时原按钮变为 disabled 会失去焦点，把焦点移到仍可用的另一个按钮，
  // 避免键盘用户焦点掉回 body。
  useEffect(() => {
    const pending = pendingPageFocusRef.current;
    if (!pending) return;
    pendingPageFocusRef.current = null;
    (pending === 'prev' ? prevPageRef.current : nextPageRef.current)?.focus();
  }, [paged.page]);
  // 预归一化根白名单：大目录（如 5000 项根列表）下避免每个条目 × 每个根各做一次正则归一化
  const downloadPrefixes = useMemo(() => buildDownloadRootPrefixes(sharedRoots), [sharedRoots]);
  const hasRoots = sharedRoots.length > 0;
  const canDownloadCached = useCallback(
    (entry: FileEntry) => canDownloadFileWithPrefixes(entry, downloadPrefixes, hasRoots),
    [downloadPrefixes, hasRoots],
  );

  // 只读目录内的文件不提供勾选与批量下载，避免用户选了一堆文件却全部失败
  const selectableFiles = useMemo(
    () => paged.items.filter(canDownloadCached),
    [paged.items, canDownloadCached],
  );
  // selectedEntries 只按已选集合查找（通常 ≤20 项），不遍历整个 visibleEntries
  const selectedEntries = useMemo(() => {
    if (selectedPaths.size === 0) return [];
    const result: FileEntry[] = [];
    for (const entry of entries) {
      if (entry.type === 'file' && selectedPaths.has(entry.path) && canDownloadCached(entry)) {
        result.push(entry);
        if (result.length >= MAX_BULK_DOWNLOAD) break;
      }
    }
    return result;
  }, [entries, selectedPaths, canDownloadCached]);

  // 用 ref 读取当前页条目，让 toggleOne 引用保持恒定（不击穿 100 个 memo FileRow）
  const pageFilesRef = useRef<string[]>([]);
  const currentPageFiles = useMemo(
    () => paged.items.filter(canDownloadCached).map((item) => item.path),
    [paged.items, canDownloadCached],
  );
  useEffect(() => {
    pageFilesRef.current = currentPageFiles;
  }, [currentPageFiles]);

  const toggleOne = useCallback((entry: FileEntry, shiftKey = false) => {
    const pagePaths = pageFilesRef.current;
    const idx = pagePaths.indexOf(entry.path);
    if (shiftKey && anchorIndexRef.current !== null && idx >= 0) {
      const from = anchorIndexRef.current;
      setSelectedPaths((current) => selectRange(current, pagePaths, from, idx));
    } else {
      setSelectedPaths((current) => toggleSelected(current, entry.path));
      if (idx >= 0) anchorIndexRef.current = idx;
    }
  }, []);

  const toggleAll = () => {
    setSelectedPaths((current) => toggleAllSelected(current, selectableFiles.map((entry) => entry.path)));
  };

  // 部分选中时全选框显示半选（indeterminate）态
  const allChecked = selectableFiles.length > 0 && selectableFiles.every((entry) => selectedPaths.has(entry.path));
  const someChecked = selectedEntries.length > 0 && !allChecked;
  useEffect(() => {
    if (allCheckboxRef.current) allCheckboxRef.current.indeterminate = someChecked;
  }, [someChecked]);

  const clearSelection = useCallback(() => {
    setSelectedPaths(new Set());
    anchorIndexRef.current = null;
  }, []);

  // 列表键盘导航：Escape 清空选择/关闭菜单；ArrowUp/ArrowDown 在文件名主按钮间移动
  const handleListKeyDown = useCallback((event: React.KeyboardEvent<HTMLUListElement>) => {
    if (event.key === 'Escape') {
      if (selectedPaths.size > 0) {
        event.preventDefault();
        clearSelection();
      }
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const target = event.target as HTMLElement | null;
    if (!target || !target.closest('[data-file-primary]')) return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-file-primary]') ?? []);
    const idx = buttons.indexOf(target as HTMLButtonElement);
    if (idx < 0) return;
    const nextIdx = event.key === 'ArrowDown' ? Math.min(buttons.length - 1, idx + 1) : Math.max(0, idx - 1);
    if (nextIdx !== idx) {
      event.preventDefault();
      buttons[nextIdx]?.focus();
    }
  }, [selectedPaths.size, clearSelection]);
  const downloadSelected = () => {
    if (!onBulkDownload || selectedEntries.length === 0) return;
    onBulkDownload(selectedEntries);
    setSelectedPaths(new Set());
  };

  const changeQuery = (value: string) => { setQuery(value); setPage(0); };
  const changeTypeFilter = (value: FileTypeFilter) => { setTypeFilter(value); setPage(0); };
  const changeSort = (value: string) => {
    const [key, dir] = value.split(':') as [FileSortKey, SortDirection];
    setSortKey(key);
    setSortDir(dir);
    setPage(0);
  };
  const goToPrevPage = () => {
    const target = paged.page - 1;
    if (target === 0) pendingPageFocusRef.current = 'next';
    setPage(target);
  };
  const goToNextPage = () => {
    const target = paged.page + 1;
    if (target >= paged.totalPages - 1) pendingPageFocusRef.current = 'prev';
    setPage(target);
  };

  if (loading) {
    return (
      <div className="[&>*+*]:border-t [&>*+*]:border-border">
        <div className="grid grid-cols-12 gap-4 px-6 py-3 text-sm font-medium text-muted-foreground bg-card/80">
          <div className="col-span-5">名称</div>
          <div className="col-span-2 text-right">大小</div>
          <div className="col-span-2">类型</div>
          <div className="col-span-2 text-right">修改时间</div>
          {/* 行内下载入口占一列，与列表保持一致 */}
          <div className="col-span-1" />
        </div>
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="grid grid-cols-12 gap-4 px-6 py-3 items-center">
            <div className="col-span-5 flex items-center">
              <Skeleton className="w-5 h-5 mr-3 rounded" />
              <Skeleton className="h-4 w-32" />
            </div>
            <div className="col-span-2 flex justify-end">
              <Skeleton className="h-4 w-14" />
            </div>
            <div className="col-span-2">
              <Skeleton className="h-4 w-10" />
            </div>
            <div className="col-span-2 flex justify-end">
              <Skeleton className="h-4 w-20" />
            </div>
            <div className="col-span-1 flex justify-end">
              <Skeleton className="h-4 w-4" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (entries.length === 0) {
    if (isRootView) {
      return (
        <div className="px-6 py-12 text-center text-muted-foreground">
          <FolderOpen className="w-10 h-10 mx-auto mb-2 text-muted-foreground" aria-hidden="true" />
          <p className="font-medium text-foreground">主机尚未配置共享目录</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
            远程桌面端尚未添加允许访问的文件夹，或当前连接无权查看。请在桌面端「共享目录」中添加目录后刷新。
          </p>
          {onRefreshRoots && (
            <button
              type="button"
              onClick={onRefreshRoots}
              className="mt-4 inline-flex min-h-[36px] items-center justify-center rounded-md border border-border px-4 text-sm text-foreground transition-colors hover:bg-secondary pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              刷新共享目录
            </button>
          )}
        </div>
      );
    }
    return (
      <div className="text-center py-12 text-muted-foreground">
        <FolderOpen className="w-10 h-10 mx-auto mb-2 text-muted-foreground" aria-hidden="true" />
        <p>此目录为空</p>
        <p className="text-sm mt-1 text-muted-foreground">在主机端向共享目录添加文件后刷新此处</p>
      </div>
    );
  }

  return (
    <div className="[&>*+*]:border-t [&>*+*]:border-border">

      {/* 搜索 / 类型筛选 / 排序 */}
      <div className="flex flex-col sm:flex-row gap-3 px-4 md:px-6 py-3 bg-card/60">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
            placeholder="搜索当前目录"
            aria-label="搜索当前目录"
            className="w-full pl-8 pr-3 py-1.5 text-base sm:text-sm bg-background border border-border rounded-md pointer-coarse:min-h-[44px] focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <select
          value={typeFilter}
          onChange={(e) => changeTypeFilter(e.target.value as FileTypeFilter)}
          aria-label="按类型筛选"
          className="px-2 py-1.5 text-base sm:text-sm bg-background border border-border rounded-md pointer-coarse:min-h-[44px] focus:outline-hidden focus:ring-2 focus:ring-ring"
        >
          <option value="all">全部类型</option>
          <option value="folders">文件夹</option>
          <option value="images">图片</option>
          <option value="documents">文档</option>
          <option value="media">视频</option>
          <option value="other">其他</option>
        </select>
        <select
          value={`${sortKey}:${sortDir}`}
          onChange={(e) => changeSort(e.target.value)}
          aria-label="排序方式"
          className="px-2 py-1.5 text-base sm:text-sm bg-background border border-border rounded-md pointer-coarse:min-h-[44px] focus:outline-hidden focus:ring-2 focus:ring-ring"
        >
          <option value="name:asc">名称 A→Z</option>
          <option value="name:desc">名称 Z→A</option>
          <option value="modified:desc">最近修改</option>
          <option value="modified:asc">最早修改</option>
          <option value="size:desc">从大到小</option>
          <option value="size:asc">从小到大</option>
        </select>
      </div>

      {/* 批量下载：仅可下载文件可勾选（只读目录中的文件不可勾选），最多 20 个 */}
      {onBulkDownload && selectableFiles.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 md:px-6 py-2 border-t border-border bg-card/40 text-sm">
          <label className="flex min-h-[32px] cursor-pointer items-center gap-2 text-muted-foreground">
            <input
              ref={allCheckboxRef}
              type="checkbox"
              checked={allChecked}
              onChange={toggleAll}
              aria-label="全选本页文件"
              className="h-4 w-4 accent-primary pointer-coarse:h-6 pointer-coarse:w-6"
            />
            全选本页文件
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {selectedPaths.size > 0 && (
              <>
                <span className="text-xs font-medium text-foreground tabular-nums" role="status">
                  已选择 {selectedEntries.length} 项
                </span>
                <button
                  type="button"
                  onClick={clearSelection}
                  className="inline-flex min-h-[32px] items-center gap-1 rounded px-2 text-xs text-accent-text hover:underline pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                  取消选择
                </button>
              </>
            )}
            {selectedPaths.size >= MAX_BULK_DOWNLOAD && (
              <span className="text-xs text-muted-foreground">最多选择 {MAX_BULK_DOWNLOAD} 个</span>
            )}
            <button
              type="button"
              onClick={downloadSelected}
              disabled={selectedEntries.length === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-primary hover:bg-primary/90 disabled:bg-secondary disabled:cursor-not-allowed text-primary-foreground text-xs font-medium rounded-lg transition-colors pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              下载选中 ({selectedEntries.length})
            </button>
          </div>
        </div>
      )}

      {visibleEntries.length === 0 ? (
        <div className="text-center py-12 text-muted-foreground">
          <Search className="w-10 h-10 mx-auto mb-2 text-muted-foreground" aria-hidden="true" />
          <p>没有匹配的文件</p>
          <button
            type="button"
            onClick={() => { changeQuery(''); changeTypeFilter('all'); }}
            className="mt-2 inline-flex min-h-[36px] items-center justify-center px-2 text-sm text-accent-text hover:underline pointer-coarse:min-h-[44px]"
          >
            清除筛选条件
          </button>
        </div>
      ) : (
        <>
          {/* Desktop header: hidden on mobile（纯视觉列头，列表项自身带有完整文本） */}
          <div
            aria-hidden="true"
            className="hidden md:grid grid-cols-12 gap-3 px-6 py-3 text-sm font-medium text-muted-foreground bg-card/80 whitespace-nowrap"
          >
            <div className="md:col-span-4">名称</div>
            <div className="md:col-span-2 text-right">大小</div>
            <div className="md:col-span-2">类型</div>
            <div className="md:col-span-2 text-right">修改时间</div>
            <div className="md:col-span-2" />
          </div>

          {/* 文件列表（当前页）：列表语义只包含文件/目录条目 */}
          <ul
            ref={listRef}
            onKeyDown={handleListKeyDown}
            className="m-0 list-none p-0 [&>li+li]:border-t [&>li+li]:border-border"
          >
            {paged.items.map((entry) => (
              <li key={entry.path}>
                <FileRow
                  entry={entry}
                  onDirClick={onDirClick}
                  onFileClick={onFileClick}
                  onDownload={onDownload}
                  downloadable={canDownloadCached(entry)}
                  isRootView={isRootView}
                  selected={selectedPaths.has(entry.path)}
                  selectionDisabled={!selectedPaths.has(entry.path) && selectedPaths.size >= MAX_BULK_DOWNLOAD}
                  onToggleSelected={toggleOne}
                />
              </li>
            ))}
          </ul>

          {paged.totalPages > 1 && (
            <div className="flex items-center justify-between px-4 md:px-6 py-3 text-sm text-muted-foreground">
              <span className="tabular-nums">共 {visibleEntries.length} 项 · 第 {paged.page + 1}/{paged.totalPages} 页</span>
              <div className="flex items-center gap-2">
                <button
                  ref={prevPageRef}
                  onClick={goToPrevPage}
                  disabled={paged.page === 0}
                  className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] rounded border border-border hover:bg-secondary disabled:opacity-40 disabled:cursor-not-allowed pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                  aria-label="上一页"
                >
                  <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                </button>
                <button
                  ref={nextPageRef}
                  onClick={goToNextPage}
                  disabled={paged.page >= paged.totalPages - 1}
                  className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] rounded border border-border hover:bg-secondary disabled:opacity-40 disabled:cursor-not-allowed pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                  aria-label="下一页"
                >
                  <ChevronRight className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ===== 单行文件组件 =====
interface FileRowProps {
  entry: FileEntry;
  onDirClick: (path: string) => void;
  onFileClick: (entry: FileEntry) => void;
  onDownload?: (entry: FileEntry) => void;
  /** 是否可下载（由 FileList 用预归一化前缀统一计算后传入，避免每行重复归一化） */
  downloadable?: boolean;
  isRootView?: boolean;
  selected?: boolean;
  selectionDisabled?: boolean;
  onToggleSelected?: (entry: FileEntry, shiftKey?: boolean) => void;
}

interface RowMenuState {
  x: number;
  y: number;
  returnFocusEl: HTMLElement | null;
}

const FileRow = memo(function FileRow({
  entry,
  onDirClick,
  onFileClick,
  onDownload,
  downloadable = false,
  isRootView,
  selected = false,
  selectionDisabled = false,
  onToggleSelected,
}: FileRowProps) {
  const isDir = entry.type === 'dir';
  const ext = entry.extension?.toLowerCase();
  let IconComponent: LucideIcon = isDir ? Folder : File;
  if (!isDir && ext) {
    if (CODE_EXTENSIONS.has(ext)) IconComponent = FileCode;
    else if (EXT_ICON_MAP[ext]) IconComponent = EXT_ICON_MAP[ext];
    else IconComponent = CATEGORY_ICON_MAP[getFileCategory(ext)] ?? File;
  }
  const category = isDir ? null : getFileCategory(entry.extension);

  const iconColor = isDir
    ? 'text-accent-text'
    : category === 'image'
    ? 'text-accent-text'
    : category === 'text'
    ? 'text-success'
    : category === 'pdf'
    ? 'text-danger-text'
    : 'text-muted-foreground';

  const canDownload = Boolean(onDownload) && downloadable;
  const canSelect = downloadable && Boolean(onToggleSelected);
  const menuId = useMemo(() => `row-menu-${entry.path.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-40)}`, [entry.path]);

  const [menu, setMenu] = useState<RowMenuState | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);

  const handleClick = () => {
    if (isDir) {
      onDirClick(entry.path);
    } else {
      onFileClick(entry);
    }
  };

  const openMenuAtButton = () => {
    const btn = menuButtonRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const menuWidth = 208;
    const menuHeight = isDir ? 96 : 210;
    const x = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    const y = rect.bottom + menuHeight + 8 > window.innerHeight
      ? Math.max(8, rect.top - menuHeight - 4)
      : rect.bottom + 4;
    setMenu((prev) => prev ? null : { x, y, returnFocusEl: btn });
  };

  const openContextMenu = (clientX: number, clientY: number, source: HTMLElement | null) => {
    const menuWidth = 208;
    const menuHeight = isDir ? 96 : 210;
    const x = Math.max(8, Math.min(clientX, window.innerWidth - menuWidth - 8));
    const y = Math.min(clientY, window.innerHeight - menuHeight - 8);
    setMenu({ x: Math.max(8, x), y: Math.max(8, y), returnFocusEl: source });
  };

  const closeMenuRef = useRef<(restoreFocus?: boolean) => void>(() => {});
  useEffect(() => {
    closeMenuRef.current = (restoreFocus = true) => {
      setMenu(null);
      if (restoreFocus) {
        menu?.returnFocusEl?.focus?.();
      }
    };
  }, [menu]);
  const closeMenu = useCallback((restoreFocus = true) => {
    closeMenuRef.current(restoreFocus);
  }, []);

  const handleCopyPath = async () => {
    closeMenu(false);
    try {
      await navigator.clipboard.writeText(entry.path);
      toast.success('已复制路径', { description: entry.name });
    } catch {
      toast.error('复制路径失败', { description: '当前环境不支持剪贴板访问' });
    }
  };

  const handleOpenInNewTab = () => {
    closeMenu(false);
    const params = new URLSearchParams({
      path: entry.path,
      name: entry.name,
      ext: entry.extension || '',
    });
    // 独立预览页默认不提供下载/导出，只有可下载文件才显式标记
    if (downloadable) params.set('download', '1');
    window.open(`/preview?${params.toString()}`, '_blank', 'noopener');
  };

  const fileTypeLabel = isDir ? '文件夹' : (ext ? `.${ext}` : '文件');
  const fullModifiedTitle = (() => {
    try {
      return new Date(entry.modifiedAt).toLocaleString('zh-CN');
    } catch {
      return undefined;
    }
  })();
  const isoModified = (() => {
    try {
      return new Date(entry.modifiedAt).toISOString();
    } catch {
      return undefined;
    }
  })();

  return (
    <div
      className="relative grid grid-cols-[minmax(0,1fr)_auto_auto] md:grid-cols-12 md:gap-3 gap-x-3 px-4 md:px-6 py-3 md:py-3.5 hover:bg-secondary/50 active:bg-secondary/60 transition-colors items-center min-h-[44px]"
      onClick={handleClick}
      onContextMenu={(e) => {
        // 不拦截输入框原生右键菜单
        if ((e.target as HTMLElement).closest('input, textarea')) return;
        e.preventDefault();
        openContextMenu(e.clientX, e.clientY, e.currentTarget.querySelector<HTMLElement>('[data-file-primary]'));
      }}
    >
      {/* 名称 + 次级元数据（移动端次级行承载类型/时间/权限；桌面显示名称与只读标签） */}
      <div className="md:col-span-4 flex items-start gap-2 min-w-0">
        {canSelect ? (
          <input
            type="checkbox"
            checked={selected}
            disabled={selectionDisabled}
            onClick={(event) => {
              event.stopPropagation();
              onToggleSelected?.(entry, event.shiftKey);
            }}
            onKeyDown={(event) => event.stopPropagation()}
            onChange={() => {}}
            aria-label={`选择 ${entry.name}`}
            title="点击选择，按住 Shift 可连续选择多个文件"
            className="mt-0.5 h-4 w-4 shrink-0 accent-primary cursor-pointer disabled:cursor-not-allowed pointer-coarse:h-6 pointer-coarse:w-6"
          />
        ) : (
          <span className="w-4 shrink-0" aria-hidden="true" />
        )}
        <IconComponent className={`mt-0.5 w-5 h-5 shrink-0 ${iconColor}`} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center min-w-0">
            <button
              type="button"
              data-file-primary="true"
              onClick={(event) => {
                event.stopPropagation();
                handleClick();
              }}
              className={`min-h-[24px] truncate text-left rounded focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${
                isDir ? 'text-accent-text hover:underline' : 'text-foreground'
              }`}
              title={entry.name}
            >
              {entry.name}
            </button>
            {isRootView && entry.permission && (
              <span
                className={`ml-2 inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs whitespace-nowrap ${
                  entry.permission === 'download'
                    ? 'bg-success/15 text-success'
                    : 'bg-secondary text-muted-foreground'
                }`}
                title={entry.permission === 'download' ? '该共享目录允许下载' : '该共享目录为只读权限'}
              >
                {entry.permission === 'download' ? '可下载' : '只读'}
              </span>
            )}
            {!isRootView && !isDir && !downloadable && (
              <span className="ml-2 inline-flex shrink-0 items-center gap-0.5 rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                只读
              </span>
            )}
          </div>

          {/* 移动端次级元数据行：类型 · 修改时间（不塞进大小列，保持大小列纯文本） */}
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground md:hidden">
            <span>{isDir ? '文件夹' : fileTypeLabel}</span>
            <span aria-hidden="true">·</span>
            <time dateTime={isoModified} title={fullModifiedTitle}>{formatRelativeTime(entry.modifiedAt)}</time>

          </div>
        </div>
      </div>

      {/* 大小 - 右对齐，移动端可见；保持纯大小文本（不混时间/权限） */}
      <div className="md:col-span-2 text-right text-muted-foreground text-sm whitespace-nowrap tabular-nums">
        {isDir ? '—' : formatFileSize(entry.size)}
      </div>

      {/* 类型 - 仅桌面端（纯扩展名文本，如 .pdf） */}
      <div className="hidden md:block md:col-span-2 text-muted-foreground text-sm whitespace-nowrap">
        {isDir ? '文件夹' : (entry.extension ? `.${entry.extension}` : '文件')}
      </div>

      {/* 修改时间 - 仅桌面端，带完整时间 title */}
      <div className="hidden md:block md:col-span-2 text-right text-muted-foreground text-sm whitespace-nowrap">
        <time dateTime={isoModified} title={fullModifiedTitle}>{formatRelativeTime(entry.modifiedAt)}</time>
      </div>

      {/* 行内操作：下载（桌面端，权限允许时）与「更多操作」菜单 */}
      <div className="md:col-span-2 flex items-center justify-end gap-1">
        {canDownload && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onDownload?.(entry);
            }}
            aria-label={`下载 ${entry.name}`}
            title={`下载 ${entry.name}`}
            className="inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-accent-text pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
        <button
          ref={menuButtonRef}
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            openMenuAtButton();
          }}
          aria-label={`更多操作：${entry.name}`}
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          aria-controls={menu !== null ? menuId : undefined}
          title="更多操作"
          className="inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground aria-expanded:bg-secondary aria-expanded:text-foreground pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {menu && (
        <RowContextMenu
          id={menuId}
          x={menu.x}
          y={menu.y}
          entry={entry}
          isDir={isDir}
          canDownload={canDownload}
          onClose={closeMenu}
          onOpen={() => {
            closeMenu(false);
            handleClick();
          }}
          onDownload={canDownload && onDownload ? () => {
            closeMenu(false);
            onDownload(entry);
          } : undefined}
          onOpenInNewTab={!isDir ? handleOpenInNewTab : undefined}
          onCopyPath={() => void handleCopyPath()}
        />
      )}
    </div>
  );
});

// ===== 行上下文菜单（「更多操作」按钮与右键共用） =====
function RowContextMenu({
  id,
  x,
  y,
  entry,
  isDir,
  canDownload,
  onClose,
  onOpen,
  onDownload,
  onOpenInNewTab,
  onCopyPath,
}: {
  id: string;
  x: number;
  y: number;
  entry: FileEntry;
  isDir: boolean;
  canDownload: boolean;
  onClose: (restoreFocus?: boolean) => void;
  onOpen: () => void;
  onDownload?: () => void;
  onOpenInNewTab?: () => void;
  onCopyPath: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = menuRef.current;
    if (!container) return;
    // 初始焦点移到第一项，键盘即可上下选择
    container.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();

    const onPointerDown = (event: PointerEvent) => {
      if (container.contains(event.target as Node)) return;
      onClose(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [onClose]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) {
      items[0]?.focus();
      return;
    }
    const next = event.key === 'ArrowDown'
      ? (idx + 1) % items.length
      : (idx - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const itemClass = 'flex w-full min-h-[36px] items-center gap-2.5 px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-secondary focus:bg-secondary focus:outline-hidden pointer-coarse:min-h-[44px]';

  return (
    <div
      ref={menuRef}
      id={id}
      role="menu"
      aria-label={`${entry.name} 的操作菜单`}
      style={{ position: 'fixed', left: `${x}px`, top: `${y}px`, zIndex: 60 }}
      onKeyDown={handleKeyDown}
      onClick={(event) => event.stopPropagation()}
      className="w-52 overflow-hidden rounded-lg border border-border bg-surface-overlay text-popover-foreground py-1 shadow-lg"
    >
      <button type="button" role="menuitem" onClick={onOpen} className={itemClass}>
        {isDir ? <FolderOpen className="h-4 w-4 text-muted-foreground" aria-hidden="true" /> : <FileText className="h-4 w-4 text-muted-foreground" aria-hidden="true" />}
        {isDir ? '打开文件夹' : '预览文件'}
      </button>
      {!isDir && onDownload && canDownload && (
        <button type="button" role="menuitem" onClick={onDownload} className={itemClass}>
          <Download className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          下载文件
        </button>
      )}
      {!isDir && onOpenInNewTab && (
        <button type="button" role="menuitem" onClick={onOpenInNewTab} className={itemClass}>
          <ExternalLink className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          在新标签页打开
        </button>
      )}
      <button type="button" role="menuitem" onClick={onCopyPath} className={itemClass}>
        <Copy className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        复制路径
      </button>
    </div>
  );
}
