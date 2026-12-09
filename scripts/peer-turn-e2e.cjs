#!/usr/bin/env node
/**
 * M6 TURN relay-only spike: Chromium ↔ node-datachannel echo over TURN.
 *
 * 需要真实 coturn（见 deploy/coturn/README.md）。未提供 TURN 环境变量时
 * 明确 SKIP（exit 0），不伪造 TURN 结果。
 *
 * 环境变量：
 *   TURN_URLS=turn:host:3478?transport=udp,turns:host:5349?transport=tcp
 *   TURN_USERNAME / TURN_PASSWORD   （静态测试凭证，可选）
 *   或 TURN_SHARED_SECRET           （按 coturn REST 规则生成短时凭证）
 *   TURN_TTL_SECONDS=600
 *
 * 两端强制 iceTransportPolicy=relay，校验 selected candidate 为 relay。
 * 负向测试：TURN_ANONYMOUS=1 时不提供任何凭证，预期连接失败（exit 1）。
 */
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = require('playwright');

const requireFromDesktop = createRequire(path.join(__dirname, '..', 'apps', 'desktop', 'package.json'));
const ndc = requireFromDesktop('node-datachannel');

const TIMEOUT_MS = 30000;
const DEFAULT_TTL_SECONDS = 600;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timeout')), ms)),
  ]);
}

function parseTurnServer(raw, username, password) {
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
  return {
    hostname,
    port,
    relayType,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

function buildCredentials() {
  const urls = (process.env.TURN_URLS || '').split(',').map((u) => u.trim()).filter(Boolean);
  if (urls.length === 0) return null;
  if (process.env.TURN_ANONYMOUS === '1') {
    // Negative test：不提供任何 username/credential，匿名分配必须失败
    return { urls, anonymous: true };
  }
  if (process.env.TURN_USERNAME && process.env.TURN_PASSWORD) {
    return { urls, username: process.env.TURN_USERNAME, password: process.env.TURN_PASSWORD };
  }
  if (process.env.TURN_SHARED_SECRET) {
    const ttl = Number(process.env.TURN_TTL_SECONDS) || DEFAULT_TTL_SECONDS;
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    const username = `${expiry}:rb:client:turn-${crypto.randomBytes(4).toString('hex')}`;
    const password = crypto.createHmac('sha1', process.env.TURN_SHARED_SECRET)
      .update(username)
      .digest('base64');
    return { urls, username, password };
  }
  return null;
}

async function main() {
  const credentials = buildCredentials();
  if (!credentials) {
    console.log('[turn] SKIP: set TURN_URLS + (TURN_USERNAME/TURN_PASSWORD or TURN_SHARED_SECRET) to run');
    return;
  }

  const hostIceServers = credentials.urls
    .map((url) => parseTurnServer(url, credentials.username, credentials.password))
    .filter(Boolean);
  console.log('[turn] mode:', credentials.anonymous ? 'anonymous (expected failure)' : 'long-term credential');
  if (hostIceServers.length === 0) {
    throw new Error('no valid TURN URL');
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>turn spike</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--allow-loopback-in-peer-connection',
    ],
  });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);

  const browserSide = await withTimeout(page.evaluate(async ({ urls, username, credential, anonymous }) => {
    const pc = new RTCPeerConnection({
      iceServers: [anonymous ? { urls } : { urls, username, credential }],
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
  }, {
    urls: credentials.urls,
    username: credentials.username,
    credential: credentials.password,
    anonymous: credentials.anonymous === true,
  }), TIMEOUT_MS, 'browser offer');
  console.log('[turn] browser candidates:', browserSide.candidates.length);

  const nodeCandidates = [];
  let nodeDc = null;
  const pc = new ndc.PeerConnection('turn-spike', {
    iceServers: hostIceServers,
    iceTransportPolicy: 'relay',
  });
  pc.onLocalCandidate((candidate, mid) => nodeCandidates.push({ candidate, mid }));
  pc.onDataChannel((dc) => {
    nodeDc = dc;
    dc.onMessage((msg) => {
      const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
      dc.sendMessageBinary(buf);
    });
    dc.onError((err) => console.error('[turn] node dc error:', err));
  });

  const answerPromise = new Promise((resolve) => {
    pc.onLocalDescription((sdp, type) => resolve({ sdp, type }));
  });
  pc.setRemoteDescription(browserSide.sdp, 'offer');
  for (const c of browserSide.candidates) {
    try {
      pc.addRemoteCandidate(c.candidate, c.sdpMid);
    } catch (err) {
      console.log('[turn] add browser candidate failed:', err.message);
    }
  }

  const answer = await withTimeout(answerPromise, TIMEOUT_MS, 'node answer');
  // node-datachannel 在 relay-only + TURN 保活时可能长时间不进入 gathering complete；
  // 等候选出现即可，后续用 trickle 继续补发。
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

  // 后续 relay candidate 陆续到达：持续 trickle，直到 DataChannel open
  for (let i = 0; i < 30; i++) {
    if (nodeDc && nodeDc.isOpen()) break;
    const fresh = nodeCandidates.slice(sentCandidates);
    if (fresh.length > 0) {
      sentCandidates = nodeCandidates.length;
      await sendCandidates(fresh);
    }
    await sleep(500);
  }

  await withTimeout(page.evaluate(() => new Promise((resolve, reject) => {
    if (window.__dc.readyState === 'open') return resolve();
    const timer = setTimeout(() => reject(new Error('browser dc open timeout')), 20000);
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
      const timer = setTimeout(() => reject(new Error('echo timeout')), 20000);
      window.__dc.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
    });
    window.__dc.send(data);
    const got = new Uint8Array(await echoed);

    const stats = await window.__pc.getStats();
    let pairId;
    stats.forEach((report) => {
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        pairId = report.selectedCandidatePairId;
      }
    });
    let relay = false;
    if (pairId) {
      const pair = stats.get(pairId);
      const local = pair?.localCandidateId ? stats.get(pair.localCandidateId) : undefined;
      const remote = pair?.remoteCandidateId ? stats.get(pair.remoteCandidateId) : undefined;
      relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
    }
    return {
      bytes: got.length,
      ok: got.length === data.length && (await hex(got)) === expected,
      browserRelay: relay,
    };
  });
  console.log('[turn] browser echo result:', JSON.stringify(result));

  const pair = pc.getSelectedCandidatePair();
  console.log('[turn] node selected pair:', pair ? `${pair.local.type} -> ${pair.remote.type}` : 'none');
  const nodeRelay = pair?.local.type === 'relay' || pair?.remote.type === 'relay';

  if (nodeDc) nodeDc.close();
  pc.close();
  try { ndc.cleanup(); } catch {}
  await browser.close();
  server.close();

  if (!result.ok) throw new Error('SHA-256 mismatch or truncated echo');
  if (!result.browserRelay || !nodeRelay) {
    throw new Error('relay-only connection did not select a relay candidate');
  }
  console.log('[turn] PASS');
}

main().catch((err) => {
  console.error('[turn] FAIL:', err);
  try { ndc.cleanup(); } catch {}
  process.exit(1);
});
