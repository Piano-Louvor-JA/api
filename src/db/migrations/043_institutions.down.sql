-- 043_institutions.down.sql
-- Rollback do domínio instituições (SPEC PG-019 §9). DROP IF EXISTS na ordem
-- inversa de dependência. Perde dados do domínio novo (aceitável em M2 —
-- nenhum dado institucional real existe); NÃO toca em tenants/
-- tenant_memberships/custom_*/catálogo.

DROP TRIGGER IF EXISTS institutions_public_id_immutable;
DROP TRIGGER IF EXISTS institution_changes_no_delete;
DROP TRIGGER IF EXISTS institution_changes_no_update;
DROP INDEX IF EXISTS idx_institution_changes_pid;
DROP TABLE IF EXISTS institution_changes;
DROP INDEX IF EXISTS idx_institutions_country;
DROP INDEX IF EXISTS idx_institutions_type;
DROP INDEX IF EXISTS idx_institutions_parent;
DROP INDEX IF EXISTS idx_institutions_path;
DROP TABLE IF EXISTS institutions;
DROP TABLE IF EXISTS institution_type_links;
DROP TABLE IF EXISTS institution_types;
DELETE FROM schema_migrations WHERE name = '043_institutions.sql';
