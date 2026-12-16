import { randomUUID } from 'node:crypto';

/** 实例唯一标识，启动时生成，用于多实例部署区分和客户端重连路由 */
export const INSTANCE_ID = process.env.RB_INSTANCE_ID || randomUUID();
