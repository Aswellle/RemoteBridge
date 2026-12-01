import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_FAVORITES,
  MAX_RECENT,
  isFavorite,
  loadFavorites,
  loadRecent,
  recordRecent,
  toggleFavorite,
} from '../src/lib/file-shortcuts';

beforeEach(() => {
  localStorage.clear();
});

describe('directory favorites', () => {
  it('toggles a favorite on and off', () => {
    expect(isFavorite('host-a', '/docs')).toBe(false);
    expect(toggleFavorite('host-a', '/docs', 'docs', 1000)).toHaveLength(1);
    expect(isFavorite('host-a', '/docs')).toBe(true);
    expect(toggleFavorite('host-a', '/docs', 'docs', 2000)).toHaveLength(0);
    expect(isFavorite('host-a', '/docs')).toBe(false);
  });

  it('isolates favorites by host', () => {
    toggleFavorite('host-a', '/docs', 'docs', 1000);
    toggleFavorite('host-b', '/photos', 'photos', 1000);
    expect(loadFavorites('host-a')).toEqual([
      expect.objectContaining({ path: '/docs', hostId: 'host-a' }),
    ]);
    expect(loadFavorites('host-b')).toEqual([
      expect.objectContaining({ path: '/photos', hostId: 'host-b' }),
    ]);
  });

  it('caps favorites and keeps the most recent', () => {
    for (let i = 0; i < MAX_FAVORITES + 5; i++) {
      toggleFavorite('host-a', `/dir-${i}`, `dir-${i}`, 1000 + i);
    }
    const favorites = loadFavorites('host-a');
    expect(favorites).toHaveLength(MAX_FAVORITES);
    expect(favorites[0].path).toBe(`/dir-${MAX_FAVORITES + 4}`);
    expect(favorites.some((item) => item.path === '/dir-0')).toBe(false);
  });
});

describe('recent directories', () => {
  it('moves a revisited directory to the front without duplicating', () => {
    recordRecent('host-a', '/a', 'a', 1000);
    recordRecent('host-a', '/b', 'b', 2000);
    recordRecent('host-a', '/a', 'a', 3000);
    const recent = loadRecent('host-a');
    expect(recent.map((item) => item.path)).toEqual(['/a', '/b']);
  });

  it('caps recent entries', () => {
    for (let i = 0; i < MAX_RECENT + 3; i++) {
      recordRecent('host-a', `/dir-${i}`, `dir-${i}`, 1000 + i);
    }
    expect(loadRecent('host-a')).toHaveLength(MAX_RECENT);
  });

  it('ignores malformed storage', () => {
    localStorage.setItem('rb-recent-dirs', '{not-json');
    expect(loadRecent('host-a')).toEqual([]);
  });
});
