// Async KV document stores for the Worker build:
//  - D1Store (Cloudflare D1, table kv from schema.sql)
//  - MemoryStore (tests / local previews)
// Interface: get(k), set(k,v), delete(k), list(prefix), keys(prefix) — all async.

export class MemoryStore {
  constructor() { this.map = new Map(); this.backend = "memory"; }
  async get(k) { const v = this.map.get(k); return v === undefined ? undefined : structuredClone(v); }
  async set(k, v) { this.map.set(k, structuredClone(v)); }
  async delete(k) { this.map.delete(k); }
  async list(prefix) { return [...this.map.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v)); }
  async keys(prefix) { return [...this.map.keys()].filter((k) => k.startsWith(prefix)); }
  close() {}
}

export class D1Store {
  constructor(db) { this.db = db; this.backend = "d1"; }
  async get(k) {
    const row = await this.db.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
    return row ? JSON.parse(row.v) : undefined;
  }
  async set(k, v) {
    await this.db.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .bind(k, JSON.stringify(v)).run();
  }
  async delete(k) {
    await this.db.prepare("DELETE FROM kv WHERE k = ?").bind(k).run();
  }
  async list(prefix) {
    const { results } = await this.db.prepare("SELECT v FROM kv WHERE k LIKE ?").bind(prefix + "%").all();
    return (results ?? []).map((r) => JSON.parse(r.v));
  }
  async keys(prefix) {
    const { results } = await this.db.prepare("SELECT k FROM kv WHERE k LIKE ?").bind(prefix + "%").all();
    return (results ?? []).map((r) => r.k);
  }
  close() {}
}

export function createStoreFromEnv(env) {
  if (env?.DB) return new D1Store(env.DB);
  return new MemoryStore();
}
