'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Folder, File, FileText, FileCode, FileImage, FileVideo, FileAudio, FileArchive, FileSpreadsheet, FileKey, FileType, FolderOpen, Eye, Download, Search, ChevronLeft, ChevronRight } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Skeleton } from '@/components/ui/Skeleton';
import { canDownloadFile, type SharedRootEntry } from '@/lib/file-permission';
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
  toggleAllSelected,
  toggleSelected,
} from '@/lib/file-selection';

// 大目录实测（Chrome，生产构建）：200 行/页在 4x CPU 降速下排序/筛选约 140–240ms、
// 翻页约 500ms；降到 100 行/页后交互耗时约减半，同时保留原生分页与完整键盘/焦点行为，
// 不引入虚拟列表。数据层排序已由复用的 Intl.Collator 降至 5000 项 <3ms。
const PAGE_SIZE = 100;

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

export default function FileList({ entries, onDirClick, onFileClick, onBulkDownload, onDownload, loading, isRootView, sharedRoots = [], onRefreshRoots }: FileListProps) {
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<FileTypeFilter>('all');
  const [sortKey, setSortKey] = useState<FileSortKey>('name');
  const [sortDir, setSortDir] = useState<SortDirection>('asc');
  const [page, setPage] = useState(0);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const prevPageRef = useRef<HTMLButtonElement | null>(null);
  const nextPageRef = useRef<HTMLButtonElement | null>(null);
  const pendingPageFocusRef = useRef<'prev' | 'next' | null>(null);

  // 目录切换（父组件用 key 重建）或列表刷新时清空选择，避免下载到上一目录的路径
  useEffect(() => {
    setSelectedPaths(new Set());
  }, [entries]);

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
  // 只读目录内的文件不提供勾选与批量下载，避免用户选了一堆文件却全部失败
  const selectableFiles = useMemo(
    () => paged.items.filter((entry) => entry.type === 'file' && canDownloadFile(entry, sharedRoots)),
    [paged.items, sharedRoots],
  );
  const selectedEntries = useMemo(
    () => visibleEntries.filter((entry) => entry.type === 'file' && canDownloadFile(entry, sharedRoots) && selectedPaths.has(entry.path)),
    [visibleEntries, selectedPaths, sharedRoots],
  );

  const toggleOne = useCallback((entry: FileEntry) => {
    setSelectedPaths((current) => toggleSelected(current, entry.path));
  }, []);
  const toggleAll = () => {
    setSelectedPaths((current) => toggleAllSelected(current, selectableFiles.map((entry) => entry.path)));
  };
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
          <label className="flex items-center gap-2 text-muted-foreground">
            <input
              type="checkbox"
              checked={selectableFiles.length > 0 && selectableFiles.every((entry) => selectedPaths.has(entry.path))}
              onChange={toggleAll}
              aria-label="全选本页文件"
              className="h-4 w-4 accent-primary pointer-coarse:h-6 pointer-coarse:w-6"
            />
            全选本页文件
          </label>
          <div className="flex items-center gap-2">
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
            className="hidden md:grid grid-cols-12 gap-4 px-6 py-3 text-sm font-medium text-muted-foreground bg-card/80 whitespace-nowrap"
          >
            <div className={isRootView ? 'col-span-3' : 'col-span-5'}>名称</div>
            {isRootView && <div className="col-span-2">权限</div>}
            <div className="col-span-2 text-right">大小</div>
            <div className="col-span-2">类型</div>
            <div className="col-span-2 text-right">修改时间</div>
            {/* 行内下载入口占一列，表头留空位保持列对齐 */}
            <div className="col-span-1" />
          </div>

          {/* 文件列表（当前页）：列表语义只包含文件/目录条目 */}
          <ul className="m-0 list-none p-0 [&>li+li]:border-t [&>li+li]:border-border">
            {paged.items.map((entry) => (
              <li key={entry.path}>
                <FileRow
                  entry={entry}
                  onDirClick={onDirClick}
                  onFileClick={onFileClick}
                  onDownload={onDownload}
                  sharedRoots={sharedRoots}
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
  sharedRoots?: SharedRootEntry[];
  isRootView?: boolean;
  selected?: boolean;
  selectionDisabled?: boolean;
  onToggleSelected?: (entry: FileEntry) => void;
}

const FileRow = memo(function FileRow({
  entry,
  onDirClick,
  onFileClick,
  onDownload,
  sharedRoots = [],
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

  // 只读目录不提供下载入口：Host 必然拒绝，给出按钮反而是误导。
  // 子目录条目的 permission 为 undefined，需结合白名单根推算；根列表条目自带 permission
  const downloadable = canDownloadFile(entry, sharedRoots);
  const canDownload = Boolean(onDownload) && downloadable;
  const canSelect = downloadable && Boolean(onToggleSelected);

  const handleClick = () => {
    if (isDir) {
      onDirClick(entry.path);
    } else {
      onFileClick(entry);
    }
  };
  return (
    <div
      // 移动端两列（名称自适应 + 大小按内容宽度），避免 12 列网格把大小列压到几像素；
      // md 起恢复 12 列布局
      className="grid grid-cols-[minmax(0,1fr)_auto_auto] md:grid-cols-12 gap-4 px-4 md:px-6 py-3 md:py-4 hover:bg-secondary/50 active:bg-secondary/60 transition-colors items-center min-h-[44px]"
      onClick={handleClick}
    >
      {/* 名称 */}
      <div className={`${isRootView ? 'md:col-span-3' : 'md:col-span-5'} flex items-center min-w-0`}>
        {canSelect ? (
          <input
            type="checkbox"
            checked={selected}
            disabled={selectionDisabled}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onChange={() => onToggleSelected?.(entry)}
            aria-label={`选择 ${entry.name}`}
            className="w-4 h-4 mr-2 shrink-0 accent-primary cursor-pointer disabled:cursor-not-allowed pointer-coarse:h-6 pointer-coarse:w-6"
          />
        ) : (
          <span className="w-4 mr-2 shrink-0" aria-hidden="true" />
        )}
        <IconComponent className={`w-5 h-5 mr-3 shrink-0 ${iconColor}`} aria-hidden="true" />
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            handleClick();
          }}
          className={`truncate text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring rounded ${
            isDir ? 'text-accent-text hover:underline' : 'text-foreground'
          }`}
          title={entry.name}
        >
          {entry.name}
        </button>
        {isRootView && entry.permission && (
          <span
            className={`ml-2 inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs md:hidden ${
              entry.permission === 'download'
                ? 'bg-success/15 text-success'
                : 'bg-secondary text-muted-foreground'
            }`}
          >
            {entry.permission === 'download' ? '可下载' : '只读'}
          </span>
        )}
      </div>

      {/* 权限徽章（仅白名单根列表）- 桌面端 */}
      {isRootView && (
        <div className="hidden md:block col-span-2">
          {entry.permission === 'download' ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-success/15 text-success">
              <Download className="w-3 h-3" aria-hidden="true" />
              可下载
            </span>
          ) : entry.permission === 'readonly' ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-secondary text-muted-foreground">
              <Eye className="w-3 h-3" aria-hidden="true" />
              只读
            </span>
          ) : null}
        </div>
      )}

      {/* 文件在非根目录中不可下载（只读）时给出明确文字说明，移动端同样可见 */}
      {!isRootView && !isDir && !downloadable && (
        <span className="col-span-3 -mt-2 ml-6 text-xs text-muted-foreground md:col-span-5 md:ml-0 md:hidden">
          只读目录 · 仅支持在线预览
        </span>
      )}

      {/* 大小 - 右对齐，移动端可见 */}
      <div className="md:col-span-2 text-right text-muted-foreground text-sm whitespace-nowrap tabular-nums">
        {isDir ? '—' : formatFileSize(entry.size)}
      </div>

      {/* 类型 - 仅桌面端 */}
      <div className="hidden md:block col-span-2 text-muted-foreground text-sm whitespace-nowrap">
        {isDir ? '文件夹' : (entry.extension ? `.${entry.extension}` : '文件')}
      </div>

      {/* 修改时间 - 仅桌面端 */}
      <div className="hidden md:block col-span-2 text-right text-muted-foreground text-sm whitespace-nowrap">
        {formatRelativeTime(entry.modifiedAt)}
      </div>

      {/* 行内下载：直接对当前文件发起下载授权，省去先开预览再找下载按钮 */}
      <div className="md:col-span-1 flex justify-end">
        {canDownload ? (
          <button
            type="button"
            onClick={(event) => {
              // 行本身点击会打开预览，下载按钮不能再冒泡触发它
              event.stopPropagation();
              onDownload?.(entry);
            }}
            aria-label={`下载 ${entry.name}`}
            title={`下载 ${entry.name}`}
            className="inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-primary pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
          </button>
        ) : (
          <span className="block w-8" aria-hidden="true" />
        )}
      </div>
    </div>
  );
});
