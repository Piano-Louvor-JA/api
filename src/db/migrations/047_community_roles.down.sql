-- 047_community_roles.down.sql
-- Rollback F5-0. Não altera a coluna custom_users.is_gm (mantida desde a 032);
-- só remove a tabela nova e os triggers de espelhamento.
DROP TRIGGER IF EXISTS custom_users_is_gm_sync_off;
DROP TRIGGER IF EXISTS custom_users_is_gm_sync_upd;
DROP TRIGGER IF EXISTS custom_users_is_gm_sync_ins;
DROP INDEX IF EXISTS idx_community_roles_tenant_role;
DROP INDEX IF EXISTS idx_community_roles_user;
DROP TABLE IF EXISTS community_roles;
DELETE FROM schema_migrations WHERE name = '047_community_roles.sql';
DELETE FROM schema_migrations WHERE name = '050_is_gm_sync_seat_cap.sql';
