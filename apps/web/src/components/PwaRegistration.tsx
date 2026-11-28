'use client';

import { useEffect } from 'react';
import { registerServiceWorker } from '@/lib/pwa';

/** 根布局中的空组件：生产构建下注册 Service Worker */
export default function PwaRegistration() {
  useEffect(() => {
    registerServiceWorker();
  }, []);

  return null;
}
