-- 046_custom_edits_catalog.sql
-- Editor ↔ Catálogo (PLAN-editor-catalogo §3-A). Aditiva. Sem tabela de
-- controle de migrations: o runner reexecuta tudo no boot e ignora
-- "duplicate column name"; índices usam IF NOT EXISTS (idempotente).
ALTER TABLE custom_edits ADD COLUMN promoted_to_catalog INTEGER NOT NULL DEFAULT 0;
ALTER TABLE custom_edits ADD COLUMN base_hash TEXT;
ALTER TABLE custom_edits ADD COLUMN merged_by_concilio INTEGER NOT NULL DEFAULT 0;
ALTER TABLE custom_edits ADD COLUMN submitted_at_ms INTEGER;
CREATE INDEX IF NOT EXISTS idx_custom_edits_author_submit ON custom_edits(tenant_id, author_user_id, submitted_at_ms);
CREATE INDEX IF NOT EXISTS idx_custom_edits_public ON custom_edits(tenant_id, status, updated_at_ms, id);

-- Log de envios p/ rate-limit (substituição do pendente reutiliza a linha de
-- custom_edits, então COUNT(custom_edits) subconta). 1 linha por envio efetivo.
CREATE TABLE IF NOT EXISTS custom_edit_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  author_user_id INTEGER NOT NULL,
  submitted_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_custom_edit_submissions_author ON custom_edit_submissions(tenant_id, author_user_id, submitted_at_ms);
