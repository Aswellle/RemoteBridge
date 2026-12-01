import type { FastifyCorsOptions } from '@fastify/cors';

// ===== CORS 策略（唯一定义点） =====
// 两个消费方必须保持同一来源策略：
// 1. index.ts 注册 @fastify/cors 插件（覆盖所有常规路由）；
// 2. routes/proxy.ts 的隧道响应 —— reply.hijack() 之后插件的 onSend 钩子
//    不再执行，必须用 corsHeadersFor() 手动补头，否则浏览器拦截代理下载/预览。
// 修改策略只改这里。

export const ALLOWED_ORIGINS: string[] =
  process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000', 'http://localhost:9666'];

// localhost 判定用解析后的 hostname 精确比较：origin.includes('localhost')
// 会被 https://notlocalhost.evil.com 这类子串命中并反射 Allow-Origin
function isLocalhostOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

// @fastify/cors 插件选项
// 验证 origin 是否在白名单或 localhost，不再反射任意 Origin
export function validateOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (isLocalhostOrigin(origin)) return true;
  return ALLOWED_ORIGINS.includes(origin);
}

// 浏览器默认只暴露少数安全响应头；断点续传需要读取 Content-Range/ETag，
// 且 If-Range 不是可安全发送的请求头，必须由预检允许
const EXPOSED_HEADERS = [
  'Content-Range',
  'Content-Length',
  'Content-Disposition',
  'Accept-Ranges',
  'ETag',
  'Last-Modified',
];

export const CORS_OPTIONS: FastifyCorsOptions = {
  origin: (origin, cb) => {
    // 不抛错：回应继续由业务层/CSRF 钩子处理；这里只决定是否补 ACAO。
    // 抛错会让 @fastify/cors 返回 500，掩盖真正的 403/401 语义。
    cb(null, !origin || validateOrigin(origin));
  },
  credentials: true,
  // @fastify/cors v11 默认只允许 CORS-safelisted 方法（GET/HEAD/POST）；
  // 显式固定完整方法集，避免浏览器端 DELETE/PUT/PATCH 预检失败。
  methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'],
  exposedHeaders: EXPOSED_HEADERS,
};

// 为接管（hijack）的原始响应手动生成 CORS 头；来源不在白名单时返回空对象
// （不带头 = 浏览器拦截，与插件对未授权来源的行为一致）
export function corsHeadersFor(origin: string | undefined): Record<string, string> {
  if (!origin) return {};
  // 允许 localhost 任意端口 + 白名单
  if (isLocalhostOrigin(origin) || ALLOWED_ORIGINS.includes(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Expose-Headers': EXPOSED_HEADERS.join(', '),
      'Vary': 'Origin',
    };
  }
  return {};
}
