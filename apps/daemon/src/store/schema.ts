/** Schema version 1. There are no migrations before release; an older database is refused. */
export const SCHEMA_VERSION = "1";

export const SCHEMA_V1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE keystores (name TEXT PRIMARY KEY, path TEXT NOT NULL, address TEXT NOT NULL,
  fork_only INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 0);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, harness TEXT NOT NULL,
  source TEXT NOT NULL, native_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')), text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE tool_records (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, session_id TEXT NOT NULL,
  tool TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, data TEXT, error TEXT,
  started_at INTEGER NOT NULL, finished_at INTEGER);
CREATE TABLE pending_actions (id TEXT PRIMARY KEY, conversation_id TEXT, session_id TEXT, profile_id TEXT NOT NULL,
  account TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ui','cli','agent','autopilot','daemon')),
  action_id TEXT, tx_hash TEXT, usd_out REAL, detail TEXT NOT NULL);
CREATE INDEX activity_at ON activity(at);
`;
