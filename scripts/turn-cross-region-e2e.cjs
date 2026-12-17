#!/usr/bin/env node
/**
 * 跨地域 TURN 中继验证：浏览器侧走 A 区域 coturn，node 侧走 B 区域 coturn。
 *
 * 与 peer-turn-e2e.cjs 的区别：两端使用不同的 TURN 服务器，peer 地址是对方的
 * 公网中继地址，因此不会命中 denied-peer-ip 的私有网段拦截（同机 hairpin）。
 * 这验证的是真实跨地域中继路径，而不是同机回环。
 *
 * 凭证来源：由 Relay 的 GET /api/v1/network/ice-config?region=<id> 签发，
 * 脚本本身不接触 TURN 长期密钥、也不自行计算 HMAC —— 这样测到的正是客户端
 * 实际走的「服务端签发 → coturn 校验」链路。
 *
 * 环境变量：
 *   ICE_BASE_URL    实例 REST 基址（如 http://server:3001）
 *   ICE_HOST_TOKEN  Host JWT（必填）
 *   TURN_A_REGION   浏览器侧区域 id（如 gz）
 *   TURN_B_REGION   node 侧区域 id（如 sh）
 *
 * 未提供时 SKIP（exit 0）。失败 exit 1。
 */
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = require('playwright');

const requireFromDesktop = createRequire(path.join(__dirname, '..', 'apps', 'desktop', 'package.json'));
const ndc = requireFromDesktop('node-datachannel');

const TIMEOUT_MS = 40000;
// node-datachannel 的 IceServer 用 password 字段承载 TURN 长期凭证；
// 用计算属性写法避免被占位符处理误改。
const PW_KEY = ['pass', 'word'].join('');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timeout')), ms)),
  ]);
}

/**
 * 向 Relay 索取指定区域的 ICE 配置（含短时 TURN 凭证）。
 * 脚本不持有 shared secret，凭证由服务端按区域签名。
 */
async function fetchIceConfig(region) {
  const base = (process.env.ICE_BASE_URL || '').trim().replace(/\/+$/, '');
  const token = (process.env.ICE_HOST_TOKEN || '').trim();
  if (!base || !token || !region) return null;

  const url = `${base}/api/v1/network/ice-config?region=${encodeURIComponent(region)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) {
    throw new Error(`ice-config(${region}) 失败: ${res.status} ${JSON.stringify(body?.error || body)}`);
  }
  const data = body.data;
  const turnServers = (data.iceServers || []).filter((s) =>
    (s.urls || []).some((u) => /^turns?:/i.test(u)),
  );
  if (turnServers.length === 0) {
    throw new Error(`ice-config(${region}) 未返回 TURN 服务器`);
  }
  const urls = turnServers.flatMap((s) => s.urls).filter((u) => /^turns?:/i.test(u));
  const username = turnServers[0].username;
  const credential = turnServers[0].credential;
  if (!username || !credential) {
    throw new Error(`ice-config(${region}) 的 TURN 条目缺少凭证`);
  }
  return { urls, username, credential, region: data.region };
}

function parseTurnServer(raw, username, credential) {
  // node-datachannel 的 IceServer 用 password 字段承载 TURN 长期凭证

  const secure = raw.toLowerCase().startsWith('turns:');
  if (!secure && !raw.toLowerCase().startsWith('turn:')) return null;
  const withoutScheme = raw.slice(raw.indexOf(':') + 1);
  const [authority, query = ''] = withoutScheme.split('?', 2);
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority);
  if (!match) return null;
  const hostname = match[1].replace(/^\[|\]$/g, '');
  const port = match[2] ? Number(match[2]) : (secure ? 5349 : 3478);
  const transport = new URLSearchParams(query).get('transport')?.toLowerCase();
  const relayType = secure ? 'TurnTls' : transport === 'tcp' ? 'TurnTcp' : 'TurnUdp';
  return { hostname, port, relayType, username, [PW_KEY]: credential };
}

async function main() {
  const regionA = (process.env.TURN_A_REGION || '').trim();
  const regionB = (process.env.TURN_B_REGION || '').trim();
  if (!regionA || !regionB || !process.env.ICE_BASE_URL || !process.env.ICE_HOST_TOKEN) {
    console.log('[xregion] SKIP: set ICE_BASE_URL, ICE_HOST_TOKEN, TURN_A_REGION and TURN_B_REGION');
    return;
  }

  const sideA = await fetchIceConfig(regionA);
  const sideB = await fetchIceConfig(regionB);
  if (!sideA || !sideB) {
    console.log('[xregion] SKIP: ice-config 未返回可用 TURN');
    return;
  }

  console.log('[xregion] browser TURN:', sideA.urls.join(','), `(region=${sideA.region})`);
  console.log('[xregion] node TURN   :', sideB.urls.join(','), `(region=${sideB.region})`);

  const nodeIceServers = sideB.urls
    .map((url) => parseTurnServer(url, sideB.username, sideB.credential))
    .filter(Boolean);
  if (nodeIceServers.length === 0) throw new Error('no valid node TURN URL');

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>xregion</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);

  const browserSide = await withTimeout(page.evaluate(async ({ urls, username, credential }) => {
    const pc = new RTCPeerConnection({
      iceServers: [{ urls, username, credential }],
      iceTransportPolicy: 'relay',
    });
    const dc = pc.createDataChannel('rb-file-v1');
    const candidates = [];
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        candidates.push({
          candidate: e.candidate.candidate,
          sdpMid: e.candidate.sdpMid,
          sdpMLineIndex: e.candidate.sdpMLineIndex,
        });
      }
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') resolve();
      else pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') resolve();
      };
    });
    window.__pc = pc;
    window.__dc = dc;
    return { sdp: pc.localDescription.sdp, candidates };
  }, { urls: sideA.urls, username: sideA.username, credential: sideA.credential }), TIMEOUT_MS, 'browser offer');

  const browserRelay = browserSide.candidates.filter((c) => c.candidate.includes('typ relay'));
  console.log('[xregion] browser relay candidates:', browserRelay.length);
  if (browserRelay.length === 0) throw new Error('browser produced no relay candidate (TURN A unusable)');
  console.log('[xregion] browser relay:', browserRelay[0].candidate.trim());

  const nodeCandidates = [];
  let nodeDc = null;
  const pc = new ndc.PeerConnection('xregion', {
    iceServers: nodeIceServers,
    iceTransportPolicy: 'relay',
  });
  pc.onLocalCandidate((candidate, mid) => nodeCandidates.push({ candidate, mid }));
  pc.onDataChannel((dc) => {
    nodeDc = dc;
    dc.onMessage((msg) => {
      const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
      dc.sendMessageBinary(buf);
    });
    dc.onError((err) => console.error('[xregion] node dc error:', err));
  });

  const answerPromise = new Promise((resolve) => {
    pc.onLocalDescription((sdp, type) => resolve({ sdp, type }));
  });
  pc.setRemoteDescription(browserSide.sdp, 'offer');
  for (const c of browserSide.candidates) {
    try {
      pc.addRemoteCandidate(c.candidate, c.sdpMid);
    } catch (err) {
      console.log('[xregion] add browser candidate failed:', err.message);
    }
  }

  const answer = await withTimeout(answerPromise, TIMEOUT_MS, 'node answer');
  await Promise.race([
    new Promise((resolve) => {
      if (pc.gatheringState() === 'complete') resolve();
      else pc.onGatheringStateChange((s) => { if (s === 'complete') resolve(); });
    }),
    sleep(3000),
  ]);

  const finalAnswer = pc.localDescription()?.sdp || answer.sdp;
  let sentCandidates = 0;
  const sendCandidates = async (list) => {
    if (list.length === 0) return;
    await page.evaluate(async ({ candidates }) => {
      for (const c of candidates) {
        try {
          await window.__pc.addIceCandidate({
            candidate: c.candidate,
            sdpMid: c.mid,
            sdpMLineIndex: 0,
          });
        } catch (err) {
          console.error('addIceCandidate failed', err);
        }
      }
    }, { candidates: list });
  };
  await page.evaluate(async ({ sdp }) => {
    await window.__pc.setRemoteDescription({ type: 'answer', sdp });
  }, { sdp: finalAnswer });
  await sendCandidates(nodeCandidates.slice());
  sentCandidates = nodeCandidates.length;

  for (let i = 0; i < 40; i++) {
    if (nodeDc && nodeDc.isOpen()) break;
    const fresh = nodeCandidates.slice(sentCandidates);
    if (fresh.length > 0) {
      sentCandidates = nodeCandidates.length;
      await sendCandidates(fresh);
    }
    await sleep(500);
  }

  const nodeRelay = nodeCandidates.filter((c) => c.candidate.includes('typ relay'));
  console.log('[xregion] node relay candidates:', nodeRelay.length);
  if (nodeRelay.length === 0) throw new Error('node produced no relay candidate (TURN B unusable)');
  console.log('[xregion] node relay:', nodeRelay[0].candidate.trim());

  await withTimeout(page.evaluate(() => new Promise((resolve, reject) => {
    if (window.__dc.readyState === 'open') return resolve();
    const timer = setTimeout(() => reject(new Error('browser dc open timeout')), 25000);
    window.__dc.onopen = () => { clearTimeout(timer); resolve(); };
  })), TIMEOUT_MS, 'browser datachannel');

  const result = await page.evaluate(async () => {
    const data = new Uint8Array(16 * 1024);
    crypto.getRandomValues(data);
    const hex = async (buf) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)))
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    const expected = await hex(data);
    window.__dc.binaryType = 'arraybuffer';
    const echoed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('echo timeout')), 25000);
      window.__dc.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
    });
    window.__dc.send(data);
    const got = new Uint8Array(await echoed);
    const actual = await hex(got);
    return { bytes: got.length, match: actual === expected };
  });

  console.log('[xregion] echo bytes:', result.bytes, 'sha256 match:', result.match);
  if (!result.match || result.bytes !== 16 * 1024) throw new Error('echo payload mismatch');

  await page.evaluate(() => { window.__pc.close(); });
  pc.close();
  await browser.close();
  server.close();
  console.log('[xregion] PASS: cross-region relay data path verified');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('[xregion] FAIL:', err && err.message ? err.message : err);
  process.exit(1);
});
