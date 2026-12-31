/**
 * 自托管证书信任引导
 *
 * 回归背景：Electron 内置的 Node 默认只信任随包分发的根证书，不读系统信任库。
 * 自托管 Relay 用私有 CA 签发证书时主进程会报 UNABLE_TO_GET_ISSUER_CERT_LOCALLY，
 * 常见的"绕过"是 NODE_TLS_REJECT_UNAUTHORIZED=0，那等于关掉全部证书校验。
 *
 * 这里固定几条契约：
 *  1. 应用信任配置后，系统信任库里的根证书出现在默认 CA 列表里；
 *  2. 导入的 PEM 会被追加进去，且与系统库里的同一张证书不会重复计入；
 *  3. 只接受 CA 证书 —— 服务器证书导进来不会被用于校验，必须明确拒绝；
 *  4. 证书文件损坏/不存在时给出可读错误，而不是让整个应用启动失败。
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';

vi.mock('../src/main/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  applyTrustConfiguration,
  describeCertificate,
  extractPemCertificates,
  getTrustSnapshot,
  isCaApiAvailable,
  resetTrustStateForTests,
  resolveRelayTlsVerifyTarget,
  validateCertificateFile,
} from '../src/main/security/tls-trust';

// 测试用根证书（CA:TRUE，仅用于本文件，与任何真实服务无关）
const TEST_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDGDCCAgCgAwIBAgIUEi/DwUtqSloDWC7lZ7Y5k+pG6l8wDQYJKoZIhvcNAQEL
BQAwJDEiMCAGA1UEAwwZUmVtb3RlQnJpZGdlIFRlc3QgUm9vdCBDQTAeFw0yNjEy
MDgxNTQ1MThaFw0zNjEyMDUxNTQ1MThaMCQxIjAgBgNVBAMMGVJlbW90ZUJyaWRn
ZSBUZXN0IFJvb3QgQ0EwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDb
mqPH6IQRfQjS7BqDUFkLss1ScNF8oIaHydryfNFNcQnWnuEMWYg+AKwnrtQ00X+r
RoXfl2TfJ6vhJROH/QlxBk3dT6ypxvx7LqurRjDk4Cn3bxT6AcjHBYgO3e4c0dkz
2WKUBCHmsFXL1zUD09NzjyQ7tjnEsDN4VgCJc8FHUXTBCGBowF6PMgCz1x7LV0yR
1iN7Rq3eiax86Cf7o8HHLEYDLUtv7xIbX8iSyCj/ID2kxtxistKMPMcDlvs17A6b
yF9FQuyiRQkH2s2pbnpcvFfN9+RhMQTu8maKS8gHVE2f3z4zUnx3zvUxv9/eOob2
cATFZsNbzH2oT1cKeu8dAgMBAAGjQjBAMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0P
AQH/BAQDAgEGMB0GA1UdDgQWBBQbjhJCtOUzQlI0naOk/g2XrMW2rTANBgkqhkiG
9w0BAQsFAAOCAQEAZTpRL/3dMjkr5EnQUtbg6Hh8cVZ+HeCJKjIWYpanma5PdzFr
0KoRcfSA/B3eKb3nWK2727/motWejGBKk74Y4D5wvDm+mM1lX7Pd+OdWlMytHE99
1C7Ydt85IViLVElpVt1hfVjQCB3oJ32CFY4TXlQCZAFQH2xu+ITwV5Rfh9OQvJrC
pyLCcTYnz/By9cjn9KLYxjz4t8GWI6ODhc+9qMHuwR+yQhOROMaNeaupRJrY6Otg
wt59BZAL6RMDtC9aV8TH6318xddz3IUcZCIIP49sqJRU92uKAFIvxZ6pLxisZ7Wp
t4/WP4GC2mZs9BFydEElrhxWHGe3L91sc7GC6A==
-----END CERTIFICATE-----
`;

// 非 CA 证书（CA:FALSE）—— 模拟用户误把服务器证书当根证书导入
const NON_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDNzCCAh+gAwIBAgIUGPPTidTs7TebsGHrvMIHOqPfpuowDQYJKoZIhvcNAQEL
BQAwHDEaMBgGA1UEAwwRbGVhZi1vbmx5LmV4YW1wbGUwHhcNMjYxMjA4MTU0NDU5
WhcNMjcxMjA4MTU0NDU5WjAcMRowGAYDVQQDDBFsZWFmLW9ubHkuZXhhbXBsZTCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALylOO93CsVshdIv19xn/M3z
NFnMtZ5ZQwW5g6DQ9ZXP9kpu6V+BjCyo+uOUrc3zfb6kxq6DlNXN1Ed3vGgTu7PF
EABgVVk9+H8+4miouBKm82uPU1Px+OL+mT8AUiKIeKQpqn44PNXpjyECay+9uoRP
F/PxELRWMAoTxF1LDjwiXSm3sB9DaI+L+mM1hkAvhRtiAueNJ0xiDBX0fsMInHen
8/xAXsGBENKMJ3SpL48ecjibi4Y4OTebp2HIcApKtEEkTXeaWQGHFNgV56Jnoxox
R0p+/pFQHY3VoKiEwibFbgS8CTNsPVkwUhILCD+R0fLGRlfp49i5DQTBO3nRcacC
AwEAAaNxMG8wHQYDVR0OBBYEFIEk50J5bT384n7SPdxgHh/4FgTAMB8GA1UdIwQY
MBaAFIEk50J5bT384n7SPdxgHh/4FgTAMA8GA1UdEwEB/wQFMAMBAf8wDAYDVR0T
AQH/BAIwADAOBgNVHQ8BAf8EBAMCBaAwDQYJKoZIhvcNAQELBQADggEBAGpfzsR6
Adhagcs6j4uXOwCj0rRwlEQcGVMFEEd+yB/NQLpSEyLrjB8Mj7tLnAgMNSE71edf
ITqfLvJJichZIk0qwQnXZGowia7lJPyR/wfW+n/fIU6g5SvGCe0NckzGHZng3KF2
Wd5GyLsXEthhcSgRxBFMvO8mdMk6Epaw1wO/b+wajwbOM4srX72oMoP0HxOiXTAu
icZiTPQHrvVLvwXhPc5DfZ5LqmHF+OgtuyzJQPyM3gJrTwDL2mzuQ/+wRwCApw2T
J9bQGhoLWchQM7COM+SaDqxh15HuAQP8+4Ghe0iyNhQEoBR0dVteQ3G8i9UqqC1B
g0enhFJ8vKMYroE=
-----END CERTIFICATE-----
`;

// 进程级的原始默认 CA 列表：测试会改写它，必须在每个用例前恢复，
// 否则上一个用例导入的证书会漏到下一个用例里
const ORIGINAL_DEFAULT_CAS = tls.getCACertificates('default');

let workDir = '';

function writeFixture(name: string, content: string): string {
  const target = path.join(workDir, name);
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

function defaultHas(fingerprint: string): boolean {
  return tls.getCACertificates('default').some((pem) => {
    try {
      return new X509Certificate(pem).fingerprint256 === fingerprint;
    } catch {
      return false;
    }
  });
}

const TEST_CA_FP = new X509Certificate(TEST_CA_PEM).fingerprint256;

beforeAll(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-tls-trust-'));
});

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
  resetTrustStateForTests();
});

describe('PEM 提取', () => {
  it('从夹带说明文字的文件里取出证书块', () => {
    const text = `这是 Relay 的根证书：\n${TEST_CA_PEM}\n请妥善保管。`;
    const blocks = extractPemCertificates(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain('BEGIN CERTIFICATE');
  });

  it('没有证书块时返回空数组', () => {
    expect(extractPemCertificates('hello world')).toEqual([]);
  });

  it('证书信息包含主体、有效期与指纹', () => {
    const info = describeCertificate(TEST_CA_PEM);
    expect(info.subject).toContain('RemoteBridge Test Root CA');
    expect(info.isCA).toBe(true);
    expect(info.fingerprint256).toBe(TEST_CA_FP);
    expect(Number.isFinite(Date.parse(info.validTo))).toBe(true);
  });
});

describe('应用信任配置', () => {
  it('把导入的根证书合并进默认 CA 列表', async () => {
    expect(defaultHas(TEST_CA_FP)).toBe(false);

    const certPath = writeFixture('root.crt', TEST_CA_PEM);
    const snapshot = await applyTrustConfiguration(certPath);

    expect(snapshot.extraCertPath).toBe(certPath);
    expect(snapshot.extraCertCount).toBe(1);
    expect(snapshot.extraCert?.isCA).toBe(true);
    expect(snapshot.extraCertError).toBeNull();
    // 关键断言：证书真的进了默认列表，后续 TLS 连接会用它校验
    expect(defaultHas(TEST_CA_FP)).toBe(true);
  });

  it('系统信任库可用时一并合并，并报告数量', async () => {
    const snapshot = await applyTrustConfiguration(null);
    if (!isCaApiAvailable()) {
      expect(snapshot.systemStoreError).toBeTruthy();
      return;
    }
    expect(snapshot.defaultCount).toBeGreaterThan(0);

    // 不能直接比较 defaultCount 与 systemStoreCount：Windows 上系统库会把
    // CurrentUser 与 LocalMachine 两个存储各返回一份，同一张证书出现两次，
    // 合并去重后数量反而更少。真正要验证的是"系统库里的每一张唯一证书都进了
    // 默认列表"。
    const systemFingerprints = new Set<string>();
    for (const pem of tls.getCACertificates('system')) {
      try {
        systemFingerprints.add(new X509Certificate(pem).fingerprint256);
      } catch {
        // 无法解析的条目不计入，与实现里的容错口径一致
      }
    }
    if (systemFingerprints.size === 0) return; // 平台返回空系统库时无可断言

    const merged = new Set<string>();
    for (const pem of tls.getCACertificates('default')) {
      try {
        merged.add(new X509Certificate(pem).fingerprint256);
      } catch {
        // 同上
      }
    }

    const missing = [...systemFingerprints].filter((fp) => !merged.has(fp));
    expect(missing).toEqual([]);
  });

  it('同一张证书不会因为重复导入而叠加', async () => {
    const certPath = writeFixture('root.crt', TEST_CA_PEM);
    const once = await applyTrustConfiguration(certPath);
    const twice = await applyTrustConfiguration(certPath);
    expect(twice.defaultCount).toBe(once.defaultCount);
  });

  it('清空配置后导入的证书从默认列表移除', async () => {
    const certPath = writeFixture('root.crt', TEST_CA_PEM);
    await applyTrustConfiguration(certPath);
    expect(defaultHas(TEST_CA_FP)).toBe(true);

    await applyTrustConfiguration(null);
    expect(defaultHas(TEST_CA_FP)).toBe(false);
  });

  it('证书文件不存在时给出可读错误，不影响其他信任来源', async () => {
    const snapshot = await applyTrustConfiguration(path.join(workDir, 'missing.crt'));
    expect(snapshot.extraCertError).toContain('读取证书文件失败');
    expect(snapshot.extraCert).toBeNull();
    expect(snapshot.defaultCount).toBeGreaterThan(0);
  });

  it('文件里没有 PEM 块时明确说明格式要求', async () => {
    const certPath = writeFixture('notes.txt', 'just some notes');
    const snapshot = await applyTrustConfiguration(certPath);
    expect(snapshot.extraCertError).toContain('PEM');
  });

  it('信任状态可从模块读取（供设置页展示）', async () => {
    expect(getTrustSnapshot()).toBeNull();
    const certPath = writeFixture('root.crt', TEST_CA_PEM);
    await applyTrustConfiguration(certPath);
    expect(getTrustSnapshot()?.extraCertPath).toBe(certPath);
  });
});

describe('导入前校验', () => {
  it('接受 CA 证书', async () => {
    const certPath = writeFixture('root.crt', TEST_CA_PEM);
    const result = await validateCertificateFile(certPath);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.cert.isCA).toBe(true);
      expect(result.count).toBe(1);
    }
  });

  it('拒绝服务器证书（非 CA）', async () => {
    const certPath = writeFixture('leaf.crt', NON_CA_PEM);
    const result = await validateCertificateFile(certPath);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('不是 CA 证书');
    }
  });

  it('拒绝无法解析的文件', async () => {
    const certPath = writeFixture('broken.crt', '-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----\n');
    const result = await validateCertificateFile(certPath);
    expect(result.ok).toBe(false);
  });

  it('文件不存在时返回读取失败', async () => {
    const result = await validateCertificateFile(path.join(workDir, 'nope.crt'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('读取文件失败');
  });
});

describe('tls:verify-relay 探测目标白名单', () => {
  const configured = {
    apiUrl: 'https://relay.example.com:8443/api/v1',
    wsUrl: 'wss://relay.example.com:8443/ws',
  };

  it('允许当前已保存的 API 端点', () => {
    const result = resolveRelayTlsVerifyTarget('https://relay.example.com:8443/api/v1', configured);
    expect(result).toEqual({ ok: true, target: 'https://relay.example.com:8443/api/v1' });
  });

  it('缺省目标回退到已保存的 API 地址', () => {
    const result = resolveRelayTlsVerifyTarget(undefined, configured);
    expect(result.ok).toBe(true);
  });

  it('拒绝未保存的其他主机或端口（防止任意 TLS 探测）', () => {
    expect(resolveRelayTlsVerifyTarget('https://evil.example.com/api/v1', configured).ok).toBe(false);
    expect(resolveRelayTlsVerifyTarget('https://relay.example.com:9443/api/v1', configured).ok).toBe(false);
  });

  it('拒绝明文协议与带凭证的 URL', () => {
    expect(resolveRelayTlsVerifyTarget('http://relay.example.com:8443/api/v1', configured).ok).toBe(false);
    expect(resolveRelayTlsVerifyTarget('https://user:pw@relay.example.com:8443/api/v1', configured).ok).toBe(false);
  });

  it('http 配置下验证 https 同主机端口可以放行（本地调试常见）', () => {
    const local = {
      apiUrl: 'http://127.0.0.1:3002/api/v1',
      wsUrl: 'ws://127.0.0.1:3002/ws',
    };
    expect(resolveRelayTlsVerifyTarget('https://127.0.0.1:3002/api/v1', local).ok).toBe(true);
    expect(resolveRelayTlsVerifyTarget('https://127.0.0.1:3999/api/v1', local).ok).toBe(false);
  });
});
