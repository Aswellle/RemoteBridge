import { ipcMain, BrowserWindow, dialog } from 'electron';
import fs from 'fs';
import { WSMessageType } from '@remotebridge/shared';
import db from '../db/client';
import { isSystemDirectory } from '../security/path-guard';
import { getRelayClient } from '../ws-client/client';
import { invalidateAllowedDirsCache } from '../ws-client/dir-handlers';

function pushDirsUpdated(): void {
  invalidateAllowedDirsCache();
  const client = getRelayClient();
  if (!client || !client.isConnected()) return;
  client.send({ type: WSMessageType.HOST_DIRS_UPDATED, payload: { timestamp: Date.now() } });
}

// ===== 注册目录管理 IPC =====
export function registerDirsHandlers(getMainWindow: () => BrowserWindow | null): void {
  let _selectDialogOpen = false;
  ipcMain.handle('dirs:select-dialog', async () => {
    if (_selectDialogOpen) return null;
    const mainWindow = getMainWindow();
    if (!mainWindow) return null;
    _selectDialogOpen = true;
    // 确保窗口在前台，避免 Windows 上对话框出现在应用窗口后面
    mainWindow.focus();
    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'],
        title: '选择共享目录',
      });
      return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
    } finally {
      _selectDialogOpen = false;
    }
  });

  ipcMain.handle('dirs:add', async (_, dirPath: string) => {
    if (isSystemDirectory(dirPath)) {
      return { success: false, error: '不能添加系统保护目录' };
    }

    if (!fs.existsSync(dirPath)) {
      return { success: false, error: '目录不存在' };
    }

    db.addAllowedDirectory(dirPath);
    pushDirsUpdated();
    return { success: true };
  });

  ipcMain.handle('dirs:remove', (_, id: number) => {
    db.removeAllowedDirectory(id);
    pushDirsUpdated();
    return { success: true };
  });

  ipcMain.handle('dirs:list', () => {
    return db.getAllowedDirectories();
  });

  // permission 入库前校验：任意字符串会写入 permission 列并被
  // 下载/预览授权按枚举语义消费（shared AllowedDirectory 的联合取值）
  const VALID_PERMISSIONS = new Set(['readonly', 'download']);

  ipcMain.handle('dirs:update-permission', (_, id: number, permission: string) => {
    if (typeof permission !== 'string' || !VALID_PERMISSIONS.has(permission)) {
      return { success: false, error: '权限值不合法' };
    }
    db.updateDirectoryPermission(id, permission);
    pushDirsUpdated();
    return { success: true };
  });

  ipcMain.handle('dirs:save-alias', (_, id: number, alias: string) => {
    if (typeof alias !== 'string' || alias.length > 64) {
      return { success: false, error: '别名不合法（最长 64 字符）' };
    }
    try {
      db.updateDirectoryAlias(id, alias);
      pushDirsUpdated();
      return { success: true };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('dirs:clear-all', () => {
    db.clearAllDirectories();
    pushDirsUpdated();
    return { success: true };
  });
}
