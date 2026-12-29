-- 050_is_gm_sync_seat_cap.sql
-- F5 rework D7 (QA t_9fbac13b): o caminho legado `UPDATE custom_users SET is_gm=1`
-- furava o teto de 12 GMs ativos. Recria os triggers de espelhamento (ins/upd) com
-- guarda de teto: com 12 ativos NÃO espelha (is_gm fica só como flag legado; o poder
-- é lido SÓ de community_roles). Idempotente: DROP IF EXISTS + CREATE.
-- Linhas únicas: o runner divide statements por ';' de fim de linha.
DROP TRIGGER IF EXISTS custom_users_is_gm_sync_ins;
DROP TRIGGER IF EXISTS custom_users_is_gm_sync_upd;
CREATE TRIGGER custom_users_is_gm_sync_ins AFTER INSERT ON custom_users WHEN NEW.is_gm = 1 AND (SELECT COUNT(*) FROM community_roles WHERE tenant_id = NEW.tenant_id AND role = 'gm' AND status = 'active') < 12 BEGIN INSERT OR IGNORE INTO community_roles (tenant_id, user_id, role, status, term_start, term_end, granted_via, reason, created_at) VALUES (NEW.tenant_id, NEW.id_user, 'gm', 'active', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 year'), 'seed', 'derivado de is_gm', strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
CREATE TRIGGER custom_users_is_gm_sync_upd AFTER UPDATE OF is_gm ON custom_users WHEN NEW.is_gm = 1 AND OLD.is_gm <> 1 AND (SELECT COUNT(*) FROM community_roles WHERE tenant_id = NEW.tenant_id AND role = 'gm' AND status = 'active') < 12 BEGIN INSERT OR IGNORE INTO community_roles (tenant_id, user_id, role, status, term_start, term_end, granted_via, reason, created_at) VALUES (NEW.tenant_id, NEW.id_user, 'gm', 'active', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 year'), 'seed', 'derivado de is_gm', strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
