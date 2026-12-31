/**
 * 自托管 Relay 的 TLS 信任引导
 *
 * 问题：Electron 内置的 Node 运行时默认只信任随包分发的 Mozilla 根证书，
 * 不读 Windows / macOS 的系统信任库。自托管 Relay 用私有 CA（例如 Caddy 的
 * 本地 CA）签发证书时，主进程会报 UNABLE_TO_GET_ISSUER_CERT_LOCALLY，
 * 而网上常见的"解决办法"是 NODE_TLS_REJECT_UNAUTHORIZED=0 —— 那等于关掉
 * 全部证书校验，中间人可以随意替换证书。
 *
 * 正确做法是扩大"信任来源"而不是取消校验：在进程启动、任何 TLS 连接建立
 * 之前，把系统信任库和用户导入的 PEM 合并进默认 CA 列表。证书链校验、
 * 主机名校验、有效期校验全部照常执行。
 */
import fs from 'fs/promises';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import log from '../logger';

export interface CertificateSummary {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  fingerprint256: string;
  isCA: boolean;
}

export interface TrustSnapshot {
  /** 系统信任库是否已合并进默认 CA 列表 */
  systemStoreMerged: boolean;
  /** 合并失败时的原因（平台不支持读取系统库等） */
  systemStoreError: string | null;
  /** 系统信任库贡献的证书数量 */
  systemStoreCount: number;
  /** 当前生效的默认 CA 总数（去重后） */
  defaultCount: number;
  /** 已导入的额外证书文件路径，未配置时为 null */
  extraCertPath: string | null;
  /** 额外证书文件里第一张证书的信息 */
  extraCert: CertificateSummary | null;
  /** 额外证书文件里的证书张数 */
  extraCertCount: number;
  /** 额外证书读取或解析失败的原因 */
  extraCertError: string | null;
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/** 从任意文本中提取全部 PEM 证书块（容忍前后夹带说明文字） */
export function extractPemCertificates(text: string): string[] {
  const blocks = text.match(PEM_BLOCK);
  return blocks ? blocks.map((block) => `${block.trim()}\n`) : [];
}

/**
 * 去重键：PEM 的换行/缩进差异不影响证书本身，按去掉空白后的 base64 比较，
 * 否则系统库和内置库里的同一张根证书会被当成两张。
 */
function dedupeKey(pem: string): string {
  return pem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
}

function dedupe(certs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cert of certs) {
    const key = dedupeKey(cert);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cert);
  }
  return out;
}

/** 解析单张证书的展示信息；解析失败抛错，由调用方转成用户可读提示 */
export function describeCertificate(pem: string): CertificateSummary {
  const cert = new X509Certificate(pem);
  return {
    subject: cert.subject,
    issuer: cert.issuer,
    validFrom: cert.validFrom,
    validTo: cert.validTo,
    fingerprint256: cert.fingerprint256,
    isCA: cert.ca === true,
  };
}

/** 平台是否支持读写默认 CA 列表（Node >= 22.15 / 23.10） */
export function isCaApiAvailable(): boolean {
  return typeof tls.getCACertificates === 'function'
    && typeof tls.setDefaultCACertificates === 'function';
}

function readCaList(type: 'default' | 'system'): string[] {
  if (typeof tls.getCACertificates !== 'function') return [];
  const list = tls.getCACertificates(type);
  return Array.isArray(list) ? list : [];
}

let lastSnapshot: TrustSnapshot | null = null;

/**
 * 原始默认 CA 列表（进程启动时、任何一次 setDefaultCACertificates 之前）。
 *
 * 必须缓存：如果每次都拿"当前默认列表"当基线，上一轮导入的证书会一直留在
 * 里面，移除证书就永远不生效（测试里正是这条先失败的）。
 */
let baselineCaCerts: string[] | null = null;

function getBaselineCaCerts(): string[] {
  if (baselineCaCerts === null) {
    baselineCaCerts = readCaList('default');
  }
  return baselineCaCerts;
}

/**
 * 应用信任配置。必须在建立任何 TLS 连接之前调用：
 * setDefaultCACertificates 只影响此后新建的连接，已被 HTTPS agent 缓存的
 * 会话不会重新校验。
 *
 * 幂等：重复调用只是按当前配置重算一次默认 CA 列表。
 */
export async function applyTrustConfiguration(extraCertPath: string | null): Promise<TrustSnapshot> {
  if (!isCaApiAvailable()) {
    lastSnapshot = {
      systemStoreMerged: false,
      systemStoreError: '当前运行时版本不支持读取系统信任库（需要 Node 22.15 及以上）',
      systemStoreCount: 0,
      defaultCount: 0,
      extraCertPath,
      extraCert: null,
      extraCertCount: 0,
      extraCertError: null,
    };
    return lastSnapshot;
  }

  // 以进程启动时的默认列表为基线：这样 NODE_EXTRA_CA_CERTS 之类的既有配置
  // 不会被抹掉，同时上一轮导入的证书也不会残留
  const base = getBaselineCaCerts();

  let systemCerts: string[] = [];
  let systemStoreError: string | null = null;
  try {
    systemCerts = readCaList('system');
  } catch (err) {
    // 某些平台/精简发行版读不到系统库。此时退回内置根证书即可，不能因此崩溃
    systemStoreError = (err as Error)?.message || '读取系统信任库失败';
    log.warn('读取系统信任库失败，仅使用内置根证书:', systemStoreError);
  }

  let extraCerts: string[] = [];
  let extraCertError: string | null = null;
  if (extraCertPath) {
    try {
      const text = await fs.readFile(extraCertPath, 'utf8');
      extraCerts = extractPemCertificates(text);
      if (extraCerts.length === 0) {
        extraCertError = '文件里没有找到 PEM 格式的证书（需要 -----BEGIN CERTIFICATE----- 块）';
      }
    } catch (err) {
      extraCertError = `读取证书文件失败：${(err as Error)?.message || '未知错误'}`;
    }
  }

  const merged = dedupe([...base, ...systemCerts, ...extraCerts]);
  try {
    tls.setDefaultCACertificates(merged);
  } catch (err) {
    log.error('设置默认 CA 证书失败:', err);
  }

  let extraCert: CertificateSummary | null = null;
  if (extraCerts.length > 0) {
    try {
      extraCert = describeCertificate(extraCerts[0]);
    } catch (err) {
      extraCertError = `证书解析失败：${(err as Error)?.message || '未知错误'}`;
      extraCerts = [];
    }
  }

  lastSnapshot = {
    systemStoreMerged: systemCerts.length > 0,
    systemStoreError,
    systemStoreCount: systemCerts.length,
    defaultCount: merged.length,
    extraCertPath,
    extraCert,
    extraCertCount: extraCerts.length,
    extraCertError,
  };

  if (systemCerts.length > 0) {
    log.info(`TLS 信任库：内置 ${base.length} + 系统 ${systemCerts.length} + 导入 ${extraCerts.length}，合并后 ${merged.length}`);
  }
  if (extraCertError) {
    log.warn('导入的证书未生效:', extraCertError);
  }

  return lastSnapshot;
}

/** 最近一次应用的信任状态（未应用过时返回 null） */
export function getTrustSnapshot(): TrustSnapshot | null {
  return lastSnapshot;
}

export type CertFileValidation =
  | { ok: true; cert: CertificateSummary; count: number }
  | { ok: false; error: string };

/**
 * 校验用户选中的证书文件。
 * 只接受 CA 证书：把服务器证书（终端实体证书）导进来既不会被用于校验，
 * 又会让用户误以为已经配置好了。
 */
export async function validateCertificateFile(filePath: string): Promise<CertFileValidation> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    return { ok: false, error: `读取文件失败：${(err as Error)?.message || '未知错误'}` };
  }
  const blocks = extractPemCertificates(text);
  if (blocks.length === 0) {
    return { ok: false, error: '文件里没有找到 PEM 证书（需要 -----BEGIN CERTIFICATE----- 块）' };
  }
  try {
    const cert = describeCertificate(blocks[0]);
    if (!cert.isCA) {
      return { ok: false, error: '这张证书不是 CA 证书（缺少 CA:TRUE），请导入根证书而不是服务器证书' };
    }
    return { ok: true, cert, count: blocks.length };
  } catch (err) {
    return { ok: false, error: `证书解析失败：${(err as Error)?.message || '未知错误'}` };
  }
}

/** 供测试重置模块级状态 */
export function resetTrustStateForTests(): void {
  lastSnapshot = null;
  baselineCaCerts = null;
}

/** 解析 Relay 端点的主机名与有效端口（用于 TLS 验证目标白名单比较） */
function endpointOf(raw: string): { hostname: string; port: number } | null {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return null;
    if (url.username || url.password) return null;
    const defaultPort = url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80;
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return { hostname, port: Number(url.port) || defaultPort };
  } catch {
    return null;
  }
}

export type RelayTlsVerifyTarget =
  | { ok: true; target: string }
  | { ok: false; error: string };

/**
 * 校验 `tls:verify-relay` 的探测目标，防止渲染进程把它当作任意内网 TLS 探针。
 * 只允许验证当前已保存的 Relay API/WS 端点（相同主机与端口）；草稿地址需先保存。
 */
export function resolveRelayTlsVerifyTarget(
  requested: string | undefined,
  configured: { apiUrl: string; wsUrl: string },
): RelayTlsVerifyTarget {
  const target = typeof requested === 'string' && requested.trim()
    ? requested.trim()
    : configured.apiUrl;
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { ok: false, error: 'Relay 地址格式无效' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') {
    return { ok: false, error: '当前 Relay 地址不是 HTTPS/WSS，无需证书' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Relay 地址不能包含用户名或密码' };
  }
  const targetEndpoint = endpointOf(target);
  if (!targetEndpoint) {
    return { ok: false, error: 'Relay 地址格式无效' };
  }
  const allowed = [configured.apiUrl, configured.wsUrl]
    .map(endpointOf)
    .filter((e): e is { hostname: string; port: number } => e !== null);
  const matches = allowed.some(
    (e) => e.hostname === targetEndpoint.hostname && e.port === targetEndpoint.port,
  );
  if (!matches) {
    return { ok: false, error: '只能验证当前已保存的 Relay 地址；如需验证新地址请先保存连接设置' };
  }
  return { ok: true, target };
}
