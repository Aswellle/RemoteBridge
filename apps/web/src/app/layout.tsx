import type { Metadata, Viewport } from 'next';
import { Toaster } from 'sonner';
import PwaRegistration from '@/components/PwaRegistration';
import MotionProvider from '@/components/MotionProvider';
import './globals.css';

export const metadata: Metadata = {
  title: 'RemoteBridge - 远程文件桥接系统',
  description: '安全地从任何设备访问您的电脑文件',
  applicationName: 'RemoteBridge',
  manifest: '/manifest.webmanifest',
  icons: {
    icon: [
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: '/icons/apple-touch-icon.png',
  },
  appleWebApp: {
    capable: true,
    title: 'RemoteBridge',
    statusBarStyle: 'black-translucent',
  },
};

export const viewport: Viewport = {
  themeColor: '#0B1220',
  viewportFit: 'cover',
  // 移动端软键盘弹出时让布局视口随可视区域收缩，底部消息输入栏不被键盘遮挡
  interactiveWidget: 'resizes-content',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      {/* 阻塞式内联脚本：在 React 水合前从 localStorage 读取主题并写入 <html> class，
          消除从默认色 → 持久化主题的视觉闪烁 */}
      <head>
        <script dangerouslySetInnerHTML={{ __html: `(function(){var t=localStorage.getItem('theme');document.documentElement.classList.toggle('light',t!=='dark');}())` }} />
      </head>
      <body>
        <MotionProvider>{children}</MotionProvider>
        <PwaRegistration />
        <Toaster
          richColors
          position="top-right"
          closeButton
          // 移动端汉堡按钮与全局传输入口固定在左上角/右上角（top:12，高 44，底边 56）：
          // Sonner 窄屏会把 toast 铺满整行，默认 top:16 会盖住这两个常驻按钮（悬停后还会停留不消失）。
          // 顶边下移到 76px 避开常驻导航按钮；左右保持对称（Sonner 移动端宽度按 left*2 扣除）。
          offset={{ top: '20px', right: '24px', bottom: '24px', left: '24px' }}
          mobileOffset={{ top: '76px', right: '12px', bottom: '16px', left: '12px' }}
          toastOptions={{
            closeButtonAriaLabel: '关闭通知',
            classNames: {
              // Sonner 的 richColors 浅色默认文字对比度不足（成功/信息/警告/错误均低于 4.5:1），
              // 直接在 toast 上覆盖文字色变量，满足 WCAG AA
              success: '[--success-text:hsl(140_100%_21%)]',
              info: '[--info-text:hsl(210_92%_38%)]',
              warning: '[--warning-text:hsl(31_92%_34%)]',
              error: '[--error-text:hsl(360_100%_38%)]',
            },
          }}
        />
      </body>
    </html>
  );
}
