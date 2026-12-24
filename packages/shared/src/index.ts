/**
 * @remotebridge/shared
 * 共享类型定义、协议常量、工具函数
 */

// WebSocket 消息类型
export * from './ws-types';

// REST API 类型
export * from './api-types';

// 安全模块
export * from './security';

// 文件工具
export * from './file-utils';
// 文件内容签名（magic bytes）：预览前确认内容与扩展名一致
export * from './file-signature';

// 安全日志 UI 常量（事件类型标签/颜色）
export * from './security-log-ui';

// 跨端消息状态展示词汇
export * from './message-status-ui';

// 跨端连接状态解释词汇（区分进程、Relay 连接、主机在线与自动重连）
export * from './connection-status-ui';

// 跨平台系统字体栈（零网络依赖）
export * from './ui-fonts';
export * from './hash';
export * from './file-tunnel-codec';
// V2 Transfer Engine — unified transfer model and base manager
export * from './transfer';
// 下一代连接配置类型（控制面来源 + 传输策略）
export * from './connection-profile';
// Peer 生命周期与失败原因（两端共用）
export * from './peer-state';
export * from './protocol/schemas';
export * from './protocol/errors';

export * from './telemetry';
