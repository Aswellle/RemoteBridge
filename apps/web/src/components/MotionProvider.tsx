'use client';

import { MotionConfig } from 'framer-motion';
import type { ReactNode } from 'react';

/**
 * 全站动效偏好：系统开启「减少动态效果」时，framer-motion 的位移、缩放与
 * 共享布局动画直接落到终态（透明度等颜色过渡保留）。CSS 动画/过渡的同类
 * 约束由 globals.css 的 prefers-reduced-motion 规则兜底。
 */
export default function MotionProvider({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}
