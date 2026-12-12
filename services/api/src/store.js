// Document KV store with pluggable backends:
//  - memory  (tests)
//  - json    (zero-dependency file persistence, atomic rename)
//  - sqlite  (better-sqlite3 if installed; single-file data/anyjob.db)
// Keys are prefixed: job:<id>, ledger:<id>, nonce:<wallet>, balance:<wallet>
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

class MemoryStore {
  constructor() { this.map = new Map(); this.backend = "memory"; }
  get(k) { const v = this.map.get(k); return v === undefined ? undefined : structuredClone(v); }
  set(k, v) { this.map.set(k, structuredClone(v)); }
  delete(k) { this.map.delete(k); }
  list(prefix) { return [...this.map.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v)); }
  keys(prefix) { return [...this.map.keys()].filter((k) => k.startsWith(prefix)); }
  close() {}
}

class JsonStore extends MemoryStore {
  constructor(file) { super(); this.file = file; this.backend = "json"; }
  init() {
    mkdirSync(dirname(this.file), { recursive: true });
    if (existsSync(this.file)) {
      try { this.map = new Map(Object.entries(JSON.parse(readFileSync(this.file, "utf8")))); } catch { this.map = new Map(); }
    }
    return this;
  }
  persist() {
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)));
    renameSync(tmp, this.file);
  }
  set(k, v) { super.set(k, v); this.persist(); }
  delete(k) { super.delete(k); this.persist(); }
}

class SqliteStore {
  constructor(file) { this.file = file; this.backend = "sqlite"; }
  init() {
    const require = createRequire(import.meta.url);
    const Database = require("better-sqlite3");
    mkdirSync(dirname(this.file), { recursive: true });
    this.db = new Database(this.file);
    this.db.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.stmtGet = this.db.prepare("SELECT v FROM kv WHERE k = ?");
    this.stmtSet = this.db.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v");
    this.stmtDel = this.db.prepare("DELETE FROM kv WHERE k = ?");
    this.stmtList = this.db.prepare("SELECT v FROM kv WHERE k LIKE ?");
    return this;
  }
  get(k) { const r = this.stmtGet.get(k); return r ? JSON.parse(r.v) : undefined; }
  set(k, v) { this.stmtSet.run(k, JSON.stringify(v)); }
  delete(k) { this.stmtDel.run(k); }
  list(prefix) { return this.stmtList.all(prefix + "%").map((r) => JSON.parse(r.v)); }
  keys(prefix) { return this.db.prepare("SELECT k FROM kv WHERE k LIKE ?").all(prefix + "%").map((r) => r.k); }
  close() { try { this.db.close(); } catch {} }
}

/** backend: "memory" | "json" | "sqlite" | "auto" (sqlite if available else json) */
export async function createStore({ backend = "auto", dataDir = "./data" } = {}) {
  if (backend === "memory") return new MemoryStore().init?.() ?? new MemoryStore();
  if (backend === "json") return new JsonStore(join(dataDir, "db.json")).init();
  if (backend === "sqlite") {
    try { return new SqliteStore(join(dataDir, "anyjob.db")).init(); }
    catch (e) { if (backend === "sqlite") throw e; }
  }
  // auto
  try { return new SqliteStore(join(dataDir, "anyjob.db")).init(); }
  catch { return new JsonStore(join(dataDir, "db.json")).init(); }
}
