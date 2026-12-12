import worker from './worker.js';

const BOT_TOKEN = '123456:TEST-TOKEN';
const enc = new TextEncoder();

function hex(b) { return Array.from(b).map(x => x.toString(16).padStart(2, '0')).join(''); }
async function hmac(k, m) {
  const key = await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, m));
}

async function initData(user) {
  const p = new URLSearchParams();
  p.set('auth_date', String(Math.floor(Date.now() / 1000)));
  p.set('query_id', 'AAH');
  p.set('user', JSON.stringify(user));
  const dcs = [...p.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => k + '=' + v).join('\n');
  const secret = await hmac(enc.encode('WebAppData'), enc.encode(BOT_TOKEN));
  p.set('hash', hex(await hmac(secret, enc.encode(dcs))));
  return p.toString();
}

const store = new Map();
const KV = {
  async get(k) { return store.has(k) ? store.get(k) : null; },
  async put(k, v) { store.set(k, v); },
  async list({ prefix }) { return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })) }; }
};

globalThis.fetch = async () => new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
const env = { BOT_TOKEN, KV };

const body = JSON.stringify({
  initData: await initData({ id: 42, first_name: 'T' }),
  weekStart: '2026-12-07',
  orderPrice: 45,
  days: [{ key: 'mon', h: 12, o: 10 }]
});

const pre = await worker.fetch(new Request('https://w.test/api/report', { method: 'OPTIONS' }), env);
console.log('OPTIONS ->', pre.status, 'ACAO:', pre.headers.get('Access-Control-Allow-Origin'));

const res = await worker.fetch(new Request('https://w.test/api/report', {
  method: 'POST',
  headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
  body
}), env);
console.log('POST text/plain ->', res.status, 'ACAO:', res.headers.get('Access-Control-Allow-Origin'), 'body:', (await res.text()).slice(0, 80));

const res2 = await worker.fetch(new Request('https://w.test/api/report', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body
}), env);
console.log('POST json ->', res2.status, 'ACAO:', res2.headers.get('Access-Control-Allow-Origin'));

