-- 050 down: volta aos triggers sem teto (047).
DROP TRIGGER IF EXISTS custom_users_is_gm_sync_ins;
DROP TRIGGER IF EXISTS custom_users_is_gm_sync_upd;
CREATE TRIGGER custom_users_is_gm_sync_ins AFTER INSERT ON custom_users WHEN NEW.is_gm = 1 BEGIN INSERT OR IGNORE INTO community_roles (tenant_id, user_id, role, status, term_start, term_end, granted_via, reason, created_at) VALUES (NEW.tenant_id, NEW.id_user, 'gm', 'active', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 year'), 'seed', 'derivado de is_gm', strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
CREATE TRIGGER custom_users_is_gm_sync_upd AFTER UPDATE OF is_gm ON custom_users WHEN NEW.is_gm = 1 AND OLD.is_gm <> 1 BEGIN INSERT OR IGNORE INTO community_roles (tenant_id, user_id, role, status, term_start, term_end, granted_via, reason, created_at) VALUES (NEW.tenant_id, NEW.id_user, 'gm', 'active', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 year'), 'seed', 'derivado de is_gm', strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
DELETE FROM schema_migrations WHERE name = '050_is_gm_sync_seat_cap.sql';
