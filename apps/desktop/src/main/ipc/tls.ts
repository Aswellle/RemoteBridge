/**
 * 自托管证书 IPC
 *
 * 自托管 Relay 常用私有 CA（Caddy 本地 CA、内部 PKI 等）签发证书。桌面端默认
 * 只信任内置根证书，会报 UNABLE_TO_GET_ISSUER_CERT_LOCALLY。这里提供"导入
 * 一张 CA 证书"的正规入口，导入后证书链校验照常执行，而不是关掉校验。
 */
import { ipcMain, BrowserWindow, dialog } from 'electron';
import tls from 'node:tls';
import { config } from '../config/store';
import { getRelayClient } from '../ws-client/client';
import { ensureHostRegisteredAndConnected, cancelAuthRecovery } from './auth';
import log from '../logger';
import {
  applyTrustConfiguration,
  getTrustSnapshot,
  isCaApiAvailable,
  resolveRelayTlsVerifyTarget,
  validateCertificateFile,
  type TrustSnapshot,
} from '../security/tls-trust';

export interface TrustInfo extends TrustSnapshot {
  /** 证书路径来自 REMOTEBRIDGE_EXTRA_CA_CERT，界面导入会被环境变量覆盖 */
  fromEnvironment: boolean;
  /** 运行时是否支持读写默认 CA 列表 */
  caApiAvailable: boolean;
  /** 证书已导入但已过期/尚未生效 */
  extraCertExpired: boolean;
}

function buildTrustInfo(): TrustInfo {
  const snapshot = getTrustSnapshot();
  const fromEnvironment = Boolean(process.env.REMOTEBRIDGE_EXTRA_CA_CERT?.trim());
  const extraCert = snapshot?.extraCert ?? null;
  let extraCertExpired = false;
  if (extraCert) {
    const now = Date.now();
    const to = Date.parse(extraCert.validTo);
    const from = Date.parse(extraCert.validFrom);
    extraCertExpired = (Number.isFinite(to) && to < now) || (Number.isFinite(from) && from > now);
  }
  return {
    ...(snapshot ?? {
      systemStoreMerged: false,
      systemStoreError: null,
      systemStoreCount: 0,
      defaultCount: 0,
      extraCertPath: null,
      extraCert: null,
      extraCertCount: 0,
      extraCertError: null,
    }),
    fromEnvironment,
    caApiAvailable: isCaApiAvailable(),
    extraCertExpired,
  };
}

/** 把 ws[s]:// / http[s]:// 地址拆成 TLS 连接目标 */
function toTlsTarget(apiUrl: string): { host: string; port: number; servername?: string } | null {
  try {
    const url = new URL(apiUrl);
    const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname) || url.hostname.includes(':');
    const port = Number(url.port) || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80);
    if (url.protocol === 'http:' || url.protocol === 'ws:') return null;
    // IP 字面量按 RFC 6066 不能放 SNI；省略 servername 时 Node 用 host 校验主机名
    return { host: url.hostname, port, ...(isIp ? {} : { servername: url.hostname }) };
  } catch {
    return null;
  }
}

/**
 * 用"当前生效的信任配置"对 Relay 端点做一次完整校验握手。
 * 返回失败原因而不是抛错，方便界面直接展示。
 */
function verifyRelayTls(apiUrl: string): Promise<{ ok: boolean; error?: string; subject?: string; issuer?: string }> {
  const target = toTlsTarget(apiUrl);
  if (!target) {
    return Promise.resolve({ ok: false, error: '当前 Relay 地址不是 HTTPS/WSS，无需证书' });
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: { ok: boolean; error?: string; subject?: string; issuer?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    // CN 可能是数组（同一字段多次出现），统一取第一条
    const cn = (value: string | string[] | undefined): string | undefined =>
      Array.isArray(value) ? value[0] : value;
    const socket = tls.connect({ ...target, timeout: 8000 }, () => {
      const cert = socket.getPeerCertificate();
      const chain = socket.getPeerCertificate(true);
      const authError = socket.authorized ? undefined : String(socket.authorizationError ?? '');
      done({
        ok: socket.authorized,
        ...(authError ? { error: authError } : {}),
        subject: cn(cert?.subject?.CN),
        // 中间证书的签发者更能说明用的是哪条链
        issuer: cn(chain?.issuerCertificate?.subject?.CN) ?? cn(cert?.issuer?.CN),
      });
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      const message = err.code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
        ? '证书签发者不受信任：需要导入自托管 Relay 的根证书'
        : err.code === 'CERT_HAS_EXPIRED'
          ? '服务器证书已过期'
          : err.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
            ? '证书里的域名/IP 与 Relay 地址不一致'
            : `TLS 握手失败：${err.message}`;
      done({ ok: false, error: message });
    });
    socket.on('timeout', () => done({ ok: false, error: '连接超时，无法访问 Relay 的 TLS 端口' }));
  });
}

export function registerTlsHandlers(
  getMainWindow: () => BrowserWindow | null,
  getRelayApi: () => string,
  getRelayUrl: () => string,
): void {
  /**
   * 信任配置只影响此后新建的 TLS 连接：已经握手的 socket 不会重新校验。
   * 导入/移除证书后主动重连一次，用户不必手动重启应用。
   */
  async function reconnectRelay(): Promise<{ reconnected: boolean; error?: string }> {
    cancelAuthRecovery();
    getRelayClient()?.disconnect();
    try {
      const result = await ensureHostRegisteredAndConnected(getMainWindow, getRelayApi, getRelayUrl);
      return result.success ? { reconnected: true } : { reconnected: false, error: result.error };
    } catch (err) {
      return { reconnected: false, error: (err as Error)?.message || '重连失败' };
    }
  }

  ipcMain.handle('tls:get-trust', (): TrustInfo => buildTrustInfo());

  // 导入证书：选文件 → 校验是不是 CA → 持久化路径 → 立即生效
  ipcMain.handle('tls:import-cert', async () => {
    const mainWindow = getMainWindow();
    if (!mainWindow) return { success: false, error: '窗口未就绪' };
    mainWindow.focus();
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Relay 的根证书',
      properties: ['openFile'],
      filters: [
        { name: '证书', extensions: ['pem', 'crt', 'cer', 'txt'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (picked.canceled || !picked.filePaths.length) {
      return { success: false, canceled: true };
    }
    const filePath = picked.filePaths[0];

    const checked = await validateCertificateFile(filePath);
    if (!checked.ok) return { success: false, error: checked.error };

    config.setExtraCaCertPath(filePath);
    await applyTrustConfiguration(config.getExtraCaCertPath() || null);
    log.info(`已导入自托管 Relay 证书: ${checked.cert.subject}`);

    // 已建立的连接仍沿用旧证书链，重连一次让新证书生效
    const reconnect = await reconnectRelay();
    return { success: true, trust: buildTrustInfo(), reconnect };
  });

  // 移除导入的证书（环境变量下发的证书不受影响）
  ipcMain.handle('tls:clear-cert', async () => {
    if (process.env.REMOTEBRIDGE_EXTRA_CA_CERT?.trim()) {
      return {
        success: false,
        error: '当前证书由环境变量 REMOTEBRIDGE_EXTRA_CA_CERT 指定，请在启动环境里移除',
      };
    }
    config.setExtraCaCertPath('');
    await applyTrustConfiguration(null);
    const reconnect = await reconnectRelay();
    return { success: true, trust: buildTrustInfo(), reconnect };
  });

  // 重新应用（用户可能在系统信任库里装了证书）
  ipcMain.handle('tls:refresh', async () => {
    await applyTrustConfiguration(config.getExtraCaCertPath() || null);
    return { success: true, trust: buildTrustInfo() };
  });

  // 用当前信任配置校验一次 Relay 端点（目标限定为已保存的 Relay 主机/端口）
  ipcMain.handle('tls:verify-relay', async (_, apiUrl: string) => {
    const resolved = resolveRelayTlsVerifyTarget(apiUrl, {
      apiUrl: getRelayApi(),
      wsUrl: getRelayUrl(),
    });
    if (!resolved.ok) {
      return { ok: false, error: resolved.error, target: typeof apiUrl === 'string' ? apiUrl : '' };
    }
    const result = await verifyRelayTls(resolved.target);
    return { ...result, target: resolved.target };
  });
}
