// Server-side key-value store: Kite session, OAuth state, the F&O universe and login-attempt counters.
// Local: this process's memory. On Vercel, serverless instances don't share memory, so state lives in
// Upstash Redis, reached over its REST API with fetch (no dependencies). Values are stored as JSON.
// Errors never include the store token or stored values.
'use strict';

function memoryStore() {
  const m = new Map(); // key -> { v: JSON string, exp: ms epoch or 0 }
  const live = k => {
    const e = m.get(k);
    if (e && e.exp && e.exp <= Date.now()) { m.delete(k); return null; }
    return e || null;
  };
  const put = (k, v, ttlSec) => m.set(k, { v: JSON.stringify(v), exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 });
  return {
    kind: 'memory',
    async get(k) { const e = live(k); return e ? JSON.parse(e.v) : null; },
    async set(k, v, ttlSec) { put(k, v, ttlSec); },
    async setNx(k, v, ttlSec) { if (live(k)) return false; put(k, v, ttlSec); return true; },
    async del(k) { m.delete(k); },
    async incr(k, ttlSec) {
      const e = live(k), n = (e ? JSON.parse(e.v) : 0) + 1;
      m.set(k, { v: JSON.stringify(n), exp: e ? e.exp : ttlSec ? Date.now() + ttlSec * 1000 : 0 });
      return n;
    },
  };
}

function upstashStore(url, token) {
  async function cmd(...args) {
    const r = await globalThis.fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || j.error) throw new Error(`Session store request failed (HTTP ${r.status})`);
    return j.result;
  }
  const ex = ttlSec => (ttlSec ? ['EX', String(Math.ceil(ttlSec))] : []);
  return {
    kind: 'upstash',
    async get(k) { const v = await cmd('GET', k); return v == null ? null : JSON.parse(v); },
    async set(k, v, ttlSec) { await cmd('SET', k, JSON.stringify(v), ...ex(ttlSec)); },
    async setNx(k, v, ttlSec) { return (await cmd('SET', k, JSON.stringify(v), 'NX', ...ex(ttlSec))) === 'OK'; },
    async del(k) { await cmd('DEL', k); },
    async incr(k, ttlSec) {
      const n = await cmd('INCR', k);
      if (n === 1 && ttlSec) await cmd('EXPIRE', k, String(Math.ceil(ttlSec)));
      return n;
    },
  };
}

// Upstash's own variable names, or the KV_* names that Vercel's Upstash integration injects.
function createStore(env = process.env) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  return url && token ? upstashStore(url.replace(/\/+$/, ''), token) : memoryStore();
}

module.exports = { createStore, memoryStore, upstashStore };
