-- 047_community_roles.sql
-- F5-0 (SPEC-F5 §4): fonte única de papéis da comunidade (admin | gm).
-- Aditiva e idempotente (o runner reexecuta todas as migrations a cada boot):
-- CREATE ... IF NOT EXISTS + INSERT OR IGNORE. A coluna custom_users.is_gm é
-- MANTIDA (legado); a leitura de poder passa a ser community_roles.

CREATE TABLE IF NOT EXISTS community_roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'piano',
  user_id INTEGER NOT NULL REFERENCES custom_users(id_user) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('admin','gm')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','revoked')),
  term_start TEXT NOT NULL,
  term_end TEXT,
  granted_by INTEGER REFERENCES custom_users(id_user),
  granted_via TEXT NOT NULL CHECK (granted_via IN ('seed','nomination','election')),
  reason TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, user_id, role)
);
CREATE INDEX IF NOT EXISTS idx_community_roles_user ON community_roles(user_id, status);
CREATE INDEX IF NOT EXISTS idx_community_roles_tenant_role ON community_roles(tenant_id, role, status);

-- Migra is_gm=1 → gm/seed, mandato de 1 ano. OR IGNORE: UNIQUE protege reexecução.
INSERT OR IGNORE INTO community_roles (tenant_id, user_id, role, status, term_start, term_end, granted_via, reason, created_at)
SELECT cu.tenant_id, cu.id_user, 'gm', 'active',
       strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 year'),
       'seed', 'migrado de custom_users.is_gm',
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM custom_users cu WHERE cu.is_gm = 1;

-- Compat (SPEC §4: "is_gm passa a ser derivada"): concessão legada por SQL
-- (is_gm = 1 após o boot — runbook v1 e suíte de edits) continua funcionando:
-- o trigger ESPELHA a flag em community_roles; o poder é lido SÓ de community_roles.
-- Linhas únicas: o runner divide statements por ';' de fim de linha.
CREATE TRIGGER IF NOT EXISTS custom_users_is_gm_sync_ins AFTER INSERT ON custom_users WHEN NEW.is_gm = 1 BEGIN INSERT OR IGNORE INTO community_roles (tenant_id, user_id, role, status, term_start, term_end, granted_via, reason, created_at) VALUES (NEW.tenant_id, NEW.id_user, 'gm', 'active', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 year'), 'seed', 'derivado de is_gm', strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
CREATE TRIGGER IF NOT EXISTS custom_users_is_gm_sync_upd AFTER UPDATE OF is_gm ON custom_users WHEN NEW.is_gm = 1 AND OLD.is_gm <> 1 BEGIN INSERT OR IGNORE INTO community_roles (tenant_id, user_id, role, status, term_start, term_end, granted_via, reason, created_at) VALUES (NEW.tenant_id, NEW.id_user, 'gm', 'active', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 year'), 'seed', 'derivado de is_gm', strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
CREATE TRIGGER IF NOT EXISTS custom_users_is_gm_sync_off AFTER UPDATE OF is_gm ON custom_users WHEN NEW.is_gm = 0 AND OLD.is_gm = 1 BEGIN UPDATE community_roles SET status = 'revoked', reason = 'is_gm zerado' WHERE tenant_id = NEW.tenant_id AND user_id = NEW.id_user AND role = 'gm' AND status = 'active'; END;
