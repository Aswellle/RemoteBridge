'use client';

import { Folder } from 'lucide-react';

interface BreadcrumbItem {
  name: string;
  path: string;
}

interface BreadcrumbProps {
  items: BreadcrumbItem[];
  onNavigate: (path: string) => void;
}

export default function Breadcrumb({ items, onNavigate }: BreadcrumbProps) {
  if (items.length === 0) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Folder className="w-4 h-4" />
        <span>/</span>
      </div>
    );
  }

  return (
    <nav className="flex items-center gap-1 text-sm overflow-x-auto">
      <Folder className="w-4 h-4 text-muted-foreground mr-1 shrink-0" />

      {items.map((item, index) => (
        <span key={item.path} className="flex shrink-0 items-center whitespace-nowrap">
          {index > 0 && <span className="text-muted-foreground mx-1">/</span>}

          {index === items.length - 1 ? (
            // 当前目录（不可点击）
            <span className="text-foreground font-medium">{item.name}</span>
          ) : (
            // 可点击的上级目录（使用 accent-text 文字令牌：深色主题下 primary 仅 3.80:1）
            <button
              onClick={() => onNavigate(item.path)}
              className="inline-flex min-h-[24px] items-center text-accent-text hover:underline pointer-coarse:min-h-[44px]"
            >
              {item.name}
            </button>
          )}
        </span>
      ))}
    </nav>
  );
}
