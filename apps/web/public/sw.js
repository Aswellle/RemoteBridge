/*
 * RemoteBridge service worker.
 *
 * 只缓存同源的静态资源（Next 构建产物与 PWA 图标），绝不缓存：
 * - /api/*、/proxy/*（鉴权与文件内容）
 * - 任何 HTML 文档 / RSC 响应（仪表盘由客户端状态驱动）
 * - 跨源请求
 * 退出会话时由页面发送 CLEAR_CACHES 清空全部缓存。
 */

const STATIC_CACHE = 'rb-static-v1';
const PRECACHE_URLS = [
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/manifest.webmanifest',
];

const CACHEABLE_PATH_PREFIXES = ['/_next/static/', '/icons/'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
      // 预缓存失败不应阻止安装（离线首装场景仍可联网后再缓存）
      .catch(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== STATIC_CACHE).map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

async function cacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  // 只缓存成功的同源基本响应；带 Set-Cookie / no-store 的一律跳过
  if (response.ok && response.type === 'basic') {
    const cacheControl = response.headers.get('Cache-Control') || '';
    if (!cacheControl.includes('no-store')) {
      cache.put(request, response.clone()).catch(() => {});
    }
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!CACHEABLE_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return;

  event.respondWith(cacheFirst(request));
});

self.addEventListener('message', (event) => {
  // 只接受同源页面的指令：跨源 iframe / 其他标签页不得触发缓存清理
  if (event.origin !== self.location.origin) return;
  if (event.data && event.data.type === 'CLEAR_CACHES') {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))));
  }
});
