'use client';

import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

/**
 * 水合完成前返回 false，水合完成后返回 true。
 *
 * 用于渲染依赖 localStorage 等仅客户端状态的文本（会话 ID、主机信息等）：
 * 服务端预渲染拿不到这些值，客户端首帧直接渲染持久化值会造成水合不匹配
 * （React #418），所以首帧先渲染与预渲染一致的占位值，水合完成后再显示真实值。
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(subscribe, getClientSnapshot, getServerSnapshot);
}
