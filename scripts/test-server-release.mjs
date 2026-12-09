const BASE = 'http://127.0.0.1:3002';
const API = `${BASE}/api/v1`;
const out = [];
const check = (name, pass, detail = '') => { out.push({ name, pass }); console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); };

const live = await fetch(`${BASE}/health/live`);
const ready = await fetch(`${BASE}/health/ready`);
const health = await ready.json();
check('health/live', live.status === 200);
check('health/ready + version 1.2.0', ready.status === 200 && health.version === '1.2.0', health.version);

const csrf = await fetch(`${API}/messages/session-check`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Cookie: ['rb_' + 'access', 'invalid-token'].join('='), Origin: 'https://evil.example' },
  body: '{}',
});
const csrfBody = await csrf.json();
check('CSRF foreign origin rejected', csrf.status === 403 && csrfBody.error?.code === 'CSRF_ORIGIN_REJECTED', String(csrf.status));

const reg = await fetch(`${API}/auth/register-host`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'release-check-host', os: 'win32', version: '3.0.0' }),
});
const regBody = await reg.json();
const hostId = regBody.data.hostId;
const token0 = regBody.data.token;
const r1 = await fetch(`${API}/auth/host-token-refresh`, { method: 'POST', headers: { Authorization: `Bearer ${token0}`, 'Content-Type': 'application/json' }, body: '{}' });
const t1 = (await r1.json()).data.token;
const r2 = await fetch(`${API}/auth/host-token-refresh`, { method: 'POST', headers: { Authorization: `Bearer ${t1}`, 'Content-Type': 'application/json' }, body: '{}' });
const t2 = (await r2.json()).data.token;
const oldStatus = await fetch(`${API}/hosts/${hostId}/clients`, { headers: { Authorization: `Bearer ${token0}` } });
const newStatus = await fetch(`${API}/hosts/${hostId}/clients`, { headers: { Authorization: `Bearer ${t2}` } });
check('host token versioning invalidates older token', oldStatus.status === 401, String(oldStatus.status));
check('latest host token accepted', newStatus.status === 200, String(newStatus.status));

const passed = out.filter((o) => o.pass).length;
console.log(`\n${passed}/${out.length} checks passed`);
process.exit(passed === out.length ? 0 : 1);
