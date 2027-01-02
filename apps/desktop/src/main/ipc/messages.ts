import { ipcMain } from 'electron';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { nanoid } from 'nanoid';
import { WSMessageType } from '@remotebridge/shared';
import { getRelayClient } from '../ws-client/client';
import { config, getDefaultUploadPaths, UploadPaths } from '../config/store';
import db from '../db/client';
import log from '../logger';
import { isSystemDirectory } from '../security/path-guard';

// ===== 注册消息相关 IPC =====
export function registerMessagesHandlers(): void {
  ipcMain.handle('messages:send', async (_, clientId: string, content: string) => {
    try {
      const client = getRelayClient();
      if (!client || !client.isConnected()) {
        return { success: false, error: '未连接到 Relay 服务器' };
      }

      // id 在这里显式生成：线上消息、本地持久化、对端持久化共用同一个 id，
      // 三方才能按 id 去重（Relay 会把它作为 messageId 注入 payload）
      const messageId = nanoid();

      client.send({
        id: messageId,
        type: WSMessageType.MSG_TEXT,
        payload: {
          content,
          clientId,
          senderLabel: os.hostname(),
          // 幂等键与消息 id 相同：Relay 据此去重，重发不会写出两条历史
          idempotencyKey: messageId,
          clientTimestamp: Date.now(),
        },
      });

      // 发出的消息同样落本地库——此前只发不存，
      // 重启后历史里只剩收到的消息，自己说过什么全丢了
      try {
        db.insertMessage({
          id: messageId,
          direction: 'host_to_client',
          content,
          type: 'text',
          // 落库时记录目标客户端 id，消息中心才能按会话过滤出"自己发过的消息"
          senderId: clientId,
          senderLabel: os.hostname(),
        });
      } catch (err) {
        log.error('持久化发出的消息失败:', err);
      }

      return { success: true, data: { messageId } };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('messages:get-history', (_, limit?: number) => {
    try {
      // limit 直接进 SQL LIMIT：负数在 SQLite 语义下等于无上限
      const safeLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), 500)
        : 200;
      return db.getMessages(safeLimit);
    } catch (error: any) {
      log.error('获取消息历史失败:', error);
      return [];
    }
  });

  // --- 获取文件上传保存路径 ---
  // data.paths: 当前实际生效的完整路径（未配置时为平台默认值），设置页据此回显，
  //             用户未自定义时也能看到真实落盘位置，而不是只看到"使用默认路径"占位符。
  // data.defaults: 平台默认路径，用于判断哪些类别处于"默认"状态并提供一键恢复默认。
  ipcMain.handle('upload:get-paths', async () => {
    try {
      const stored = config.getUploadPaths();
      const defaults = await getDefaultUploadPaths();
      return { success: true, data: { paths: stored ?? defaults, defaults } };
    } catch (error: any) {
      log.error('获取上传路径失败:', error);
      return { success: false, error: error.message };
    }
  });

  // --- 保存文件上传路径配置 ---
  // 渲染层不可信：五类键都必须是非空绝对路径，且不得是系统保护目录；
  // 否则远程客户端的后续上传会直接落到敏感位置（如启动目录）
  ipcMain.handle('upload:set-paths', async (_event, paths: UploadPaths) => {
    if (!paths || typeof paths !== 'object') {
      return { success: false, error: '参数格式错误' };
    }
    const requiredKeys: Array<keyof UploadPaths> = ['images', 'videos', 'documents', 'archives', 'markdown'];
    for (const key of requiredKeys) {
      const value = (paths as unknown as Record<string, unknown>)[key];
      if (typeof value !== 'string' || !value.trim()) {
        return { success: false, error: `${key} 路径为空` };
      }
      if (!path.isAbsolute(value)) {
        return { success: false, error: `${key} 必须是绝对路径` };
      }
      if (isSystemDirectory(value)) {
        return { success: false, error: `${key} 不能设置为系统保护目录` };
      }
      try {
        const stat = await fs.promises.stat(value);
        if (!stat.isDirectory()) {
          return { success: false, error: `${key} 不是目录` };
        }
      } catch {
        return { success: false, error: `${key} 目录不存在` };
      }
    }
    try {
      // 只持久化白名单内的五个键，丢弃渲染层附带的任意额外字段
      const sanitized: UploadPaths = {
        images: (paths as UploadPaths).images,
        videos: (paths as UploadPaths).videos,
        documents: (paths as UploadPaths).documents,
        archives: (paths as UploadPaths).archives,
        markdown: (paths as UploadPaths).markdown,
      };
      config.setUploadPaths(sanitized);
      return { success: true };
    } catch (error: any) {
      log.error('保存上传路径失败:', error);
      return { success: false, error: error.message };
    }
  });
}
