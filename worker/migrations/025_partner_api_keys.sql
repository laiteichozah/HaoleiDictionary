CREATE TABLE IF NOT EXISTS dictionary_api_keys (
 id TEXT PRIMARY KEY, label TEXT NOT NULL, created_by INTEGER NOT NULL,
 created_at TEXT NOT NULL DEFAULT (datetime('now')), revoked_at TEXT, expires_at TEXT NOT NULL
);
