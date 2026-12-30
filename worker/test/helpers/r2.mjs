// In-memory stand-in for an R2 bucket binding: just the surface src/snapshot.mjs uses
// (put / get with Range / head / delete / list) plus call counters, so tests can assert how many
// subrequests a cron run makes (Workers Free allows 50 per invocation, D1 and R2 included).
const enc = new TextEncoder();

function parseRange(headers, size) {
  if (headers && headers.offset !== undefined) return { offset: headers.offset, length: headers.length };   // already resolved
  const h = headers && typeof headers.get === 'function' ? headers.get('range') : null;
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m) return null;
  let offset; let end;
  if (m[1] === '') { const n = Number(m[2]); offset = Math.max(0, size - n); end = size - 1; }
  else { offset = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (offset > end || offset >= size) return null;
  return { offset, length: end - offset + 1 };
}

export function fakeR2() {
  const store = new Map();
  const stats = { put: 0, get: 0, head: 0, delete: 0, list: 0 };
  const toBytes = (v) => (typeof v === 'string' ? enc.encode(v) : v instanceof Uint8Array ? new Uint8Array(v) : new Uint8Array(v));
  const objectFor = (key, entry, range) => {
    const slice = range ? entry.bytes.slice(range.offset, range.offset + range.length) : entry.bytes;
    return {
      key, size: entry.bytes.length, range, httpMetadata: entry.opts?.httpMetadata, customMetadata: entry.opts?.customMetadata,
      body: new ReadableStream({ start(c) { c.enqueue(slice); c.close(); } }),
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    };
  };
  return {
    stats, store,
    keys: () => [...store.keys()].sort(),
    async put(key, value, opts) { stats.put++; const bytes = toBytes(value); store.set(key, { bytes, opts }); return { key, size: bytes.length }; },
    async get(key, opts) {
      stats.get++;
      const entry = store.get(key);
      if (!entry) return null;
      return objectFor(key, entry, opts && opts.range ? parseRange(opts.range, entry.bytes.length) : null);
    },
    async head(key) { stats.head++; const e = store.get(key); return e ? { key, size: e.bytes.length } : null; },
    async delete(keys) { stats.delete++; for (const k of [].concat(keys)) store.delete(k); },
    async list({ prefix = '' } = {}) {
      stats.list++;
      const objects = [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, e]) => ({ key, size: e.bytes.length }));
      return { objects, truncated: false };
    },
    resetStats() { for (const k of Object.keys(stats)) stats[k] = 0; },
    total: () => Object.values(stats).reduce((a, b) => a + b, 0),
  };
}

/** Wraps a D1 shim so every executed statement is counted (each one is a subrequest on Workers). */
export function countingDb(db) {
  const counter = { queries: 0 };
  const wrap = (stmt) => new Proxy(stmt, {
    get(target, prop) {
      if (prop === 'bind') return (...a) => wrap(target.bind(...a));
      if (['first', 'all', 'run'].includes(prop)) return (...a) => { counter.queries++; return target[prop](...a); };
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => wrap(target.prepare(sql));
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db: proxy, counter };
}
