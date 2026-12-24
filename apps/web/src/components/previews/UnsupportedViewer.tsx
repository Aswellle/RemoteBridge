'use client';

import { Download, Archive, Cog, Disc, Music, Film, FileText, Table, Presentation, FileQuestion } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

interface UnsupportedViewerProps {
  fileName: string;
  onDownload?: () => void;
}

const FILE_TYPE_DESCRIPTIONS: Record<string, string> = {
  zip: 'ZIP 压缩包',
  rar: 'RAR 压缩包',
  '7z': '7-Zip 压缩包',
  tar: 'TAR 归档文件',
  gz: 'Gzip 压缩文件',
  exe: 'Windows 可执行文件',
  msi: 'Windows 安装包',
  dmg: 'macOS 磁盘映像',
  pkg: 'macOS 安装包',
  deb: 'Debian 软件包',
  rpm: 'RPM 软件包',
  mp3: 'MP3 音频文件',
  wav: 'WAV 音频文件',
  flac: 'FLAC 无损音频',
  mp4: 'MP4 视频文件',
  mkv: 'MKV 视频文件',
  avi: 'AVI 视频文件',
  mov: 'MOV 视频文件',
  doc: 'Word 文档',
  docx: 'Word 文档',
  xls: 'Excel 表格',
  xlsx: 'Excel 表格',
  ppt: 'PowerPoint 演示文稿',
  pptx: 'PowerPoint 演示文稿',
};

// 图标组件在模块作用域固定下来，渲染时只做引用查找，
// 避免 react-hooks/static-components 认为每次渲染都创建新组件。
const EXTENSION_ICONS: Record<string, LucideIcon> = {
  zip: Archive, rar: Archive, '7z': Archive, tar: Archive, gz: Archive,
  exe: Cog, msi: Cog,
  dmg: Disc, pkg: Disc, deb: Disc, rpm: Disc,
  mp3: Music, wav: Music, flac: Music, aac: Music, ogg: Music,
  mp4: Film, mkv: Film, avi: Film, mov: Film, wmv: Film,
  doc: FileText, docx: FileText,
  xls: Table, xlsx: Table,
  ppt: Presentation, pptx: Presentation,
};

export default function UnsupportedViewer({ fileName, onDownload }: UnsupportedViewerProps) {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  const IconComponent = EXTENSION_ICONS[ext] ?? FileQuestion;
  const description = FILE_TYPE_DESCRIPTIONS[ext] ?? '未知文件类型';

  return (
    <div className="flex items-center justify-center h-96">
      <div className="text-center max-w-md">
        <IconComponent className="w-16 h-16 mx-auto mb-6 text-muted-foreground" aria-hidden="true" />
        <h3 className="text-xl font-semibold text-foreground mb-2">{fileName}</h3>
        <p className="text-muted-foreground mb-2">{description}</p>
        <p className="text-muted-foreground text-sm mb-8">
          此文件类型暂不支持在线预览，请下载后使用本地应用打开。
        </p>
        {onDownload ? (
          <button
            onClick={onDownload}
            className="flex min-h-[44px] items-center gap-2 mx-auto px-8 py-3 bg-primary hover:bg-primary/90 text-primary-foreground font-medium rounded-lg transition-colors"
          >
            <Download className="w-5 h-5" aria-hidden="true" />
            下载文件
          </button>
        ) : (
          <p className="text-sm text-muted-foreground">该文件所在的共享目录为只读权限，不支持下载原文件。</p>
        )}
      </div>
    </div>
  );
}
