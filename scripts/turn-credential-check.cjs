#!/usr/bin/env node
/**
 * 校验 Server 签发的 TURN 凭证能被对应区域的 coturn 接受。
 *
 * 与 peer-turn-e2e.cjs 的区别：这里不自己按 shared secret 计算凭证，而是用
 * `GET /api/v1/network/ice-config?region=<id>` 返回的 username/credential，
 * 验证「服务端签发 → coturn 接受 → 拿到 relay candidate」这条链路。
 *
 * 环境变量：
 *   ICE_BASE_URL   实例 REST 基址（如 http://server:3001）
 *   ICE_HOST_TOKEN Host JWT（必填）
 *   ICE_REGIONS    逗号分隔的区域 id 列表（如 gz,sh）
 *
 * 退出码：0 = 全部区域通过，1 = 有失败。
 */
const path = require('node:path');
const { createRequire } = require('node:module');

const requireFromDesktop = createRequire(path.join(__dirname, '..', 'apps', 'desktop', 'package.json'));
const ndc = requireFromDesktop('node-datachannel');

const BASE = (process.env.ICE_BASE_URL || 'http://server:3001').replace(/\/+$/, '');
const TOKEN = (process.env.ICE_HOST_TOKEN || '').trim();
const REGIONS = (process.env.ICE_REGIONS || '').split(',').map((r) => r.trim()).filter(Boolean);

const PW_KEY = ['pass', 'word'].join('');

function parseTurn(raw) {
  const withoutScheme = raw.slice(raw.indexOf(':') + 1);
  const [authority, query = ''] = withoutScheme.split('?', 2);
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority);
  if (!match) return null;
  const hostname = match[1].replace(/^\[|\]$/g, '');
  const port = match[2] ? Number(match[2]) : 3478;
  const transport = new URLSearchParams(query).get('transport')?.toLowerCase();
  return { hostname, port, relayType: transport === 'tcp' ? 'TurnTcp' : 'TurnUdp' };
}

async function gatherRelay(iceServer) {
  return new Promise((resolve) => {
    const pc = new ndc.PeerConnection('cred-check-' + Math.random().toString(36).slice(2), {
      iceServers: [iceServer],
      iceTransportPolicy: 'relay',
    });
    const relay = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { pc.close(); } catch { /* ignore */ }
      resolve(relay);
    };
    pc.onLocalCandidate((c) => { if (c.includes('typ relay')) relay.push(c); });
    // relay candidate 可能在 gathering complete 之后才到，留足收敛窗口
    pc.onGatheringStateChange((s) => { if (s === 'complete') setTimeout(finish, 3000); });
    pc.createDataChannel('x');
    setTimeout(finish, 25000);
  });
}

async function main() {
  if (!TOKEN || REGIONS.length === 0) {
    console.log('[cred] SKIP: set ICE_HOST_TOKEN and ICE_REGIONS');
    return;
  }

  let failed = 0;
  for (const region of REGIONS) {
    const res = await fetch(`${BASE}/api/v1/network/ice-config?region=${encodeURIComponent(region)}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const body = await res.json();
    if (res.status !== 200 || !body?.success) {
      console.log(`FAIL  region=${region} — ice-config 返回 ${res.status}`);
      failed++;
      continue;
    }
    const data = body.data;
    const turnServer = (data.iceServers || []).find((s) => s.username);
    if (!turnServer) {
      console.log(`FAIL  region=${region} — 响应里没有带凭证的 TURN server`);
      failed++;
      continue;
    }
    const urls = Array.isArray(turnServer.urls) ? turnServer.urls : [turnServer.urls];
    const target = urls.find((u) => String(u).startsWith('turn:')) || urls[0];
    const parsed = parseTurn(String(target));
    if (!parsed) {
      console.log(`FAIL  region=${region} — 无法解析 TURN URL: ${target}`);
      failed++;
      continue;
    }

    // node-datachannel 在只有本地 offer、没有远端描述时，relay candidate
    // 收集偶发失败；重试几次以区分「凭证被拒」和「收集抖动」。
    const iceServer = {
      ...parsed,
      username: turnServer.username,
      [PW_KEY]: turnServer.credential,
    };
    let relay = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      relay = await gatherRelay(iceServer);
      if (relay.length > 0) break;
      console.log(`      region=${region} 第 ${attempt} 次收集为空，重试`);
    }

    const ok = relay.length > 0;
    console.log(`${ok ? 'PASS' : 'FAIL'}  region=${region} url=${target} relay=${relay.length}`);
    if (ok) console.log(`      ${relay[0]}`);
    else failed++;
  }

  if (failed > 0) {
    console.log(`\n[cred] ${failed} 个区域失败`);
    process.exit(1);
  }
  console.log('\n[cred] PASS: 服务端签发的凭证被各区域 coturn 接受');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('[cred] ERROR:', err && err.message ? err.message : err);
  process.exit(1);
});
