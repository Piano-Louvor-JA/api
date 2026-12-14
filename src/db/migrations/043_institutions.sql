-- 043_institutions.sql
-- SPEC PG-019 v1.1.0 FROZEN (M2) — Domínio Instituições e Hierarquia Flexível.
-- Faixa atribuída pelo gate de freeze M2 (EM-5): PG-019 = 043–044.
-- Idempotente e replay-safe (lição api#88): CREATE IF NOT EXISTS +
-- INSERT OR IGNORE. ZERO ALTER em tabelas existentes (padrão aditivo 027/036).
-- Hierarquia 100% em DADOS (EM-6): tipos e vínculos são linhas de tabela.
-- Triggers em LINHA ÚNICA (o runner divide statements por ';').

CREATE TABLE IF NOT EXISTS institution_types (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  rank_hint INTEGER NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS institution_type_links (
  parent_type TEXT NOT NULL REFERENCES institution_types(id),
  child_type TEXT NOT NULL REFERENCES institution_types(id),
  max_depth INTEGER NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (parent_type, child_type)
);

-- id_institution INTEGER AUTOINCREMENT é INTERNO e nunca sai da API (D2/D8).
-- public_id = 'inst_' + 22 chars base64url (128 bits, randomBytes) — imutável (D3).
CREATE TABLE IF NOT EXISTS institutions (
  id_institution INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id TEXT NOT NULL UNIQUE,
  type_id TEXT NOT NULL REFERENCES institution_types(id),
  parent_id INTEGER NULL REFERENCES institutions(id_institution),
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  country_code TEXT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','dissolved','merged')),
  merged_into TEXT NULL REFERENCES institutions(public_id),
  created_by TEXT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (parent_id IS NULL OR parent_id <> id_institution)
);

CREATE INDEX IF NOT EXISTS idx_institutions_path ON institutions(path);
CREATE INDEX IF NOT EXISTS idx_institutions_parent ON institutions(parent_id);
CREATE INDEX IF NOT EXISTS idx_institutions_type ON institutions(type_id);
CREATE INDEX IF NOT EXISTS idx_institutions_country ON institutions(country_code);

-- Histórico append-only próprio (D7) — mesmo padrão de triggers da 036.
CREATE TABLE IF NOT EXISTS institution_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id TEXT NOT NULL,
  actor TEXT NULL,
  action TEXT NOT NULL,
  before_json TEXT NULL,
  after_json TEXT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_institution_changes_pid ON institution_changes(public_id, id);

-- Triggers append-only (EM-2/§5.1) — LINHA ÚNICA.
CREATE TRIGGER IF NOT EXISTS institution_changes_no_update BEFORE UPDATE ON institution_changes BEGIN SELECT RAISE(ABORT, 'institution_changes é append-only'); END;
CREATE TRIGGER IF NOT EXISTS institution_changes_no_delete BEFORE DELETE ON institution_changes BEGIN SELECT RAISE(ABORT, 'institution_changes é append-only'); END;

-- D3: imutabilidade de public_id garantida também no banco (app-layer + N17).
CREATE TRIGGER IF NOT EXISTS institutions_public_id_immutable BEFORE UPDATE ON institutions WHEN OLD.public_id IS NOT NEW.public_id BEGIN SELECT RAISE(ABORT, 'public_id é imutável'); END;

-- Seeds (DADO, não código — EM-6): catálogo de tipos IASD + vínculos canônicos
-- + exceção gc→igreja (vínculo direto). NENHUMA instituição real é seedada.
INSERT OR IGNORE INTO institution_types (id, label, rank_hint) VALUES
  ('gc', 'Secretaria da Conferência Geral', 1),
  ('divisao', 'Divisão', 2),
  ('uniao', 'União', 3),
  ('associacao', 'Associação/Missão', 4),
  ('distrito', 'Distrito', 5),
  ('igreja', 'Igreja local', 6),
  ('congregacao', 'Congregação', 7),
  ('grupo', 'Grupo', 8);

INSERT OR IGNORE INTO institution_type_links (parent_type, child_type) VALUES
  ('gc', 'divisao'),
  ('divisao', 'uniao'),
  ('uniao', 'associacao'),
  ('associacao', 'distrito'),
  ('distrito', 'igreja'),
  ('igreja', 'congregacao'),
  ('igreja', 'grupo'),
  ('gc', 'igreja');
