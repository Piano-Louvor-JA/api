-- SPEC piano-admin-sync-manual v1.0.0 (D6/D8/D9):
-- histórico persistente de runs de sync do catálogo (manual + cron futuro).
-- Sobrevive a restart; órfãos 'running' são re-classificados como 'failed' no boot.
CREATE TABLE IF NOT EXISTS sync_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_type TEXT NOT NULL DEFAULT 'manual' CHECK(trigger_type IN ('manual','cron')),
  started_by  TEXT,
  status      TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  phase       TEXT CHECK(phase IN ('catalog','media')),
  manifest_digest TEXT,
  result      TEXT,
  error       TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_started_at
  ON sync_runs (started_at DESC);
