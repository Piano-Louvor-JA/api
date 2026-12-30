-- 051_app_flags.sql
-- Campanhas B1 (ADDENDUM-B1 ADR-02 / SPIKE P0c): flags server-side por tenant.
-- Aditiva, idempotente (o runner reexecuta tudo a cada boot). Só booleano
-- (YAGNI). Sem linha = OFF (fail-closed). Allowlist de chaves vive em código.

CREATE TABLE IF NOT EXISTS app_flags (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (tenant_id, key)
);
