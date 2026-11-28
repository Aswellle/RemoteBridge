/**
 * PWA 注册与缓存清理。
 *
 * 缓存策略只覆盖静态资源（见 public/sw.js），因此清理是“退出会话后的额外保险”：
 * 静态资源本身不含私密数据，但清理可以避免共享设备上的旧版本资源继续被复用。
 */

export function registerServiceWorker(): void {
  if (typeof window === 'undefined') return;
  if (process.env.NODE_ENV !== 'production') return;
  if (!('serviceWorker' in navigator)) return;

  const register = () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // 注册失败（如非 HTTPS）不影响应用本身
    });
  };

  if (document.readyState === 'complete') {
    register();
  } else {
    window.addEventListener('load', register, { once: true });
  }
}

export async function clearRuntimeCaches(): Promise<void> {
  if (typeof window === 'undefined') return;

  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    registration?.active?.postMessage({ type: 'CLEAR_CACHES' });
  } catch {
    // ignore
  }

  if (typeof caches === 'undefined') return;
  try {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
  } catch {
    // ignore
  }
}
