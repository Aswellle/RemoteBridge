import { isTelemetryEnabled } from '@remotebridge/shared';

export const RELAY_API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3002/api/v1';
export const RELAY_WS_URL = process.env.NEXT_PUBLIC_WS_URL || 'ws://localhost:3002/ws';

// Web 端版本号：构建时由 next.config.mjs 从 package.json 注入（见该文件的 env 配置），
// 运行时上报给 Relay，Host 端据此展示 Web 端版本
export const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || 'unknown';

// 下一代 RTC 能力开关：信令/DataChannel 尚未实现，默认关闭；
// 关闭时上传下载仍走现有 WSS Relay，行为与旧版一致。
export const RTC_ENABLED = process.env.NEXT_PUBLIC_RTC_ENABLED === 'true';

// 客户端遥测上报开关：与服务端 RB_TELEMETRY_ENABLED 语义一致（0/false/off/no 关闭）。
// 关闭后不再发送 RTC_STATS——样本在服务端也不聚合，省掉一次 WS 往返与一次
// 统计计算；未设置时保持开启，与服务端默认值对齐。
export const TELEMETRY_ENABLED = isTelemetryEnabled(process.env.NEXT_PUBLIC_TELEMETRY_ENABLED);
