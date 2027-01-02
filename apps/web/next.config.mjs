/** @type {import('next').NextConfig} */
import { readFileSync } from 'node:fs';

// 该文件是 ESM（.mjs），不能用 require；用 import.meta.url 解析 package.json
const { version: pkgVersion } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf-8'),
);

function originOf(value, fallback) {
  try {
    return new URL(value || fallback).origin;
  } catch {
    // 相对路径（同源代理）由 'self' 覆盖
    return '';
  }
}

// 本地分端口运行（Web :3000 / Relay :3002）时，API/WS 与页面不同源；
// CSP 必须显式允许构建时配置的 Relay 源，否则浏览器会以 connect-src 拦截。
// blob: 用于预览：文本/文档查看器 fetch 的是自己刚创建的 blob URL，
// 不放行会让预览页直接报 "Failed to fetch"。
const API_ORIGIN = originOf(process.env.NEXT_PUBLIC_API_URL, 'http://localhost:3002/api/v1');
const WS_ORIGIN = originOf(process.env.NEXT_PUBLIC_WS_URL, 'ws://localhost:3002/ws');
const CONNECT_SRC = ["'self'", 'blob:', API_ORIGIN, WS_ORIGIN].filter(Boolean).join(' ');
// 流式视频把代理 URL 直接交给 <video src>：media-src 不单独声明时会回落到
// default-src 'self'，跨源（Web :3000 / Relay :3002）的媒体会被直接拒绝。
const MEDIA_SRC = ["'self'", 'blob:', API_ORIGIN].filter(Boolean).join(' ');
// PDF 流式预览把跨源代理 URL 交给 <iframe src>：frame-src 同样需要放行 API 源，
// 否则 Web 与 Relay 分端口/分域名部署时 PDF 会被 CSP 拦成空白页。
const FRAME_SRC = ["'self'", 'blob:', API_ORIGIN].filter(Boolean).join(' ');

const nextConfig = {
  reactStrictMode: true,
  // Playwright 以 127.0.0.1 访问开发服务器（IPv4），Next 默认只信任 localhost，
  // 不声明会拦掉 HMR 等开发资源；生产构建不受影响。
  allowedDevOrigins: ['127.0.0.1'],
  transpilePackages: ['@remotebridge/shared'],
  output: 'standalone',
  // Web 端版本号：构建时从 package.json 注入，客户端上报给 Relay 供 Host 端展示。
  // 用 env 而非 NEXT_PUBLIC_ 文件约定，保证 Docker 构建（standalone）下也能取到。
  env: {
    NEXT_PUBLIC_APP_VERSION: pkgVersion,
  },

  // ===== 安全响应头 (P1-10) =====
  // script-src/style-src 仍保留 'unsafe-inline'/'unsafe-eval'：Next.js 开发模式的
  // Fast Refresh 与 hydration 内联脚本依赖它们,收紧为基于 nonce 的 CSP 是后续工作。
  // connect-src 只放行构建时配置的 Relay API/WS 源（同源由 'self' 覆盖），
  // 避免为本地分端口场景直接放开 http(s)/ws(s) 全集。
  // 重点是 object-src / frame-ancestors / frame-src / base-uri / form-action:
  // PDF 预览走 iframe（为兼容 Chrome 内置 PDF 阅读器未设 sandbox），允许
  // 'self'/blob:/API 源；blob: 文档默认继承创建者文档的 CSP，因此这里的
  // script-src 仍作用于该 iframe。主动内容防护依赖：Host 校验文件签名、
  // PdfViewer 探测失败 fail-closed、Relay 预览响应强制 CSP sandbox /
  // Referrer-Policy no-referrer 并对 HTML/SVG/JS/CSS/XML 强制附件下载。
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob:",
              "font-src 'self' data:",
              `connect-src ${CONNECT_SRC}`,
              `media-src ${MEDIA_SRC}`,
              `frame-src ${FRAME_SRC}`,
              "object-src 'none'",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
            ].join('; '),
          },
          // 禁止 MIME 类型嗅探（防止 Content-Type 欺骗攻击）
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // 兼容不支持 CSP frame-ancestors 的旧浏览器
          { key: 'X-Frame-Options', value: 'DENY' },
          // 跨域请求只暴露 origin，不泄露完整 URL
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // 关闭所有浏览器设备权限，防止被嵌入页面滥用
          { key: 'Permissions-Policy', value: 'geolocation=(), microphone=(), camera=(), payment=()' },
        ],
      },
    ];
  },
};

export default nextConfig;
