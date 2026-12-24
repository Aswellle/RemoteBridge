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
        <Folder className="w-4 h-4" aria-hidden="true" />
        <span>/</span>
      </div>
    );
  }

  return (
    <nav aria-label="面包屑导航" className="flex items-center gap-1 text-sm overflow-x-auto">
      <Folder className="w-4 h-4 text-muted-foreground mr-1 shrink-0" aria-hidden="true" />

      {items.map((item, index) => (
        <span key={item.path} className="flex shrink-0 items-center whitespace-nowrap">
          {index > 0 && <span className="text-muted-foreground mx-1" aria-hidden="true">/</span>}

          {index === items.length - 1 ? (
            // 当前目录（不可点击）
            <span className="text-foreground font-medium" aria-current="location">{item.name}</span>
          ) : (
            // 可点击的上级目录（使用 accent-text 文字令牌：深色主题下 primary 仅 3.80:1）
            <button
              onClick={() => onNavigate(item.path)}
              type="button"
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
