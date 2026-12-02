#!/usr/bin/env node
/**
 * M3 spike: Chromium RTCPeerConnection ↔ node-datachannel DataChannel echo.
 *
 * Browser (Playwright Chromium) creates rb-file-v1 and an offer; the Node side
 * answers with node-datachannel. SDP/candidates are exchanged in-memory (trickle
 * both ways). A random 16 KiB buffer is echoed and SHA-256 compared on both ends.
 */
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = require('playwright');

const requireFromDesktop = createRequire(path.join(__dirname, '..', 'apps', 'desktop', 'package.json'));
const ndc = requireFromDesktop('node-datachannel');

const TIMEOUT_MS = 20000;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timeout')), ms)),
  ]);
}

async function main() {
  // crypto.subtle 只在安全上下文可用；127.0.0.1 视为 secure context
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>peer spike</body></html>');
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

  const browserSide = await page.evaluate(async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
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
  });
  console.log('[spike] browser offer candidates:', browserSide.candidates.length);

  const nodeCandidates = [];
  let nodeDc = null;
  const pc = new ndc.PeerConnection('browser-spike', { iceServers: [] });
  pc.onLocalCandidate((candidate, mid) => nodeCandidates.push({ candidate, mid }));
  pc.onDataChannel((dc) => {
    nodeDc = dc;
    console.log('[spike] node got DataChannel:', dc.getLabel());
    dc.onMessage((msg) => {
      const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
      dc.sendMessageBinary(buf);
    });
    dc.onError((err) => console.error('[spike] node dc error:', err));
  });

  const answerPromise = new Promise((resolve) => {
    pc.onLocalDescription((sdp, type) => resolve({ sdp, type }));
  });
  pc.setRemoteDescription(browserSide.sdp, 'offer');
  for (const c of browserSide.candidates) {
    try {
      pc.addRemoteCandidate(c.candidate, c.sdpMid);
    } catch (err) {
      console.log('[spike] add browser candidate failed:', err.message);
    }
  }

  const answer = await withTimeout(answerPromise, TIMEOUT_MS, 'node answer');
  await withTimeout(new Promise((resolve) => {
    if (pc.gatheringState() === 'complete') resolve();
    else pc.onGatheringStateChange((s) => { if (s === 'complete') resolve(); });
  }), TIMEOUT_MS, 'node gathering');

  const finalAnswer = pc.localDescription()?.sdp || answer.sdp;
  await page.evaluate(async ({ sdp, candidates }) => {
    await window.__pc.setRemoteDescription({ type: 'answer', sdp });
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
  }, { sdp: finalAnswer, candidates: nodeCandidates });
  console.log('[spike] node answer candidates:', nodeCandidates.length);

  await withTimeout(page.evaluate(() => new Promise((resolve, reject) => {
    if (window.__dc.readyState === 'open') return resolve();
    const timer = setTimeout(() => reject(new Error('browser dc open timeout')), 15000);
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
      const timer = setTimeout(() => reject(new Error('echo timeout')), 15000);
      window.__dc.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
    });
    window.__dc.send(data);
    const got = new Uint8Array(await echoed);
    return {
      bytes: got.length,
      ok: got.length === data.length && (await hex(got)) === expected,
      digest: expected,
    };
  });
  console.log('[spike] browser echo result:', JSON.stringify(result));

  const pair = pc.getSelectedCandidatePair();
  console.log('[spike] node selected pair:', pair ? `${pair.local.type} -> ${pair.remote.type}` : 'none');

  if (nodeDc) nodeDc.close();
  pc.close();
  try { ndc.cleanup(); } catch {}
  await browser.close();
  server.close();
  if (!result.ok) throw new Error('SHA-256 mismatch or truncated echo');
  console.log('[spike] PASS');
}

main().catch((err) => {
  console.error('[spike] FAIL:', err);
  try { ndc.cleanup(); } catch {}
  process.exit(1);
});
