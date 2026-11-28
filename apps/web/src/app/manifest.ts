import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'RemoteBridge - 远程文件桥接',
    short_name: 'RemoteBridge',
    description: '安全地从任何设备访问您的电脑文件',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#0B1220',
    theme_color: '#0B1220',
    orientation: 'any',
    icons: [
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
