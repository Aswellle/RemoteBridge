// ===== 设备级持久 clientId =====
// clientId 标识"这台设备"，必须跨会话稳定 —— 每次连接随机生成会导致
// Host 端的"信任客户端"永远无法命中同一设备
export function getOrCreateClientId(): string {
  if (typeof window === 'undefined') return crypto.randomUUID();
  try {
    let id = localStorage.getItem('clientId');
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem('clientId', id);
    }
    return id;
  } catch {
    return crypto.randomUUID();
  }
}
