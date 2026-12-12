-- AnyJob Worker key-value document store (D1 / SQLite)
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
