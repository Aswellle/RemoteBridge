'use client';

import { useEffect, useState } from 'react';
import { Clock, Folder, Star } from 'lucide-react';
import {
  isFavorite,
  loadFavorites,
  loadRecent,
  recordRecent,
  toggleFavorite,
  type DirectoryShortcut,
} from '@/lib/file-shortcuts';

interface FileShortcutsProps {
  hostId: string;
  currentPath: string | null;
  onNavigate: (path: string) => void;
}

function displayName(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

export default function FileShortcuts({ hostId, currentPath, onNavigate }: FileShortcutsProps) {
  const [favorites, setFavorites] = useState<DirectoryShortcut[]>([]);
  const [recent, setRecent] = useState<DirectoryShortcut[]>([]);
  const [favorite, setFavorite] = useState(false);

  useEffect(() => {
    if (!hostId) {
      setFavorites([]);
      setRecent([]);
      setFavorite(false);
      return;
    }
    setFavorites(loadFavorites(hostId));
    setRecent(loadRecent(hostId));
    setFavorite(currentPath ? isFavorite(hostId, currentPath) : false);
  }, [hostId, currentPath]);

  useEffect(() => {
    if (!hostId || !currentPath) return;
    setRecent(recordRecent(hostId, currentPath, displayName(currentPath)));
    setFavorite(isFavorite(hostId, currentPath));
  }, [hostId, currentPath]);

  if (!hostId) return null;

  const handleToggleFavorite = () => {
    if (!currentPath) return;
    setFavorites(toggleFavorite(hostId, currentPath, displayName(currentPath)));
    setFavorite((value) => !value);
  };

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
      {currentPath && (
        <button
          type="button"
          onClick={handleToggleFavorite}
          aria-pressed={favorite}
          className={`inline-flex min-h-[28px] items-center gap-1 rounded-full border px-3 transition-colors ${
            favorite
              ? 'border-amber-400/60 bg-amber-400/10 text-amber-600'
              : 'border-border text-muted-foreground hover:text-foreground'
          }`}
        >
          <Star className={`h-3.5 w-3.5 ${favorite ? 'fill-current' : ''}`} />
          {favorite ? '已收藏' : '收藏当前目录'}
        </button>
      )}

      {favorites.length > 0 && (
        <span className="inline-flex flex-wrap items-center gap-1">
          <Star className="h-3.5 w-3.5 text-amber-500" />
          {favorites.map((item) => (
            <button
              key={`fav:${item.path}`}
              type="button"
              onClick={() => onNavigate(item.path)}
              title={item.path}
              className="inline-flex min-h-[28px] items-center gap-1 rounded-full bg-muted px-3 text-foreground hover:bg-muted/70"
            >
              <Folder className="h-3 w-3" />
              {item.name}
            </button>
          ))}
        </span>
      )}

      {recent.length > 0 && (
        <span className="inline-flex flex-wrap items-center gap-1">
          <Clock className="h-3.5 w-3.5 text-muted-foreground" />
          {recent.map((item) => (
            <button
              key={`recent:${item.path}`}
              type="button"
              onClick={() => onNavigate(item.path)}
              title={item.path}
              className="inline-flex min-h-[28px] items-center gap-1 rounded-full px-2 text-muted-foreground hover:text-foreground"
            >
              {item.name}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}
