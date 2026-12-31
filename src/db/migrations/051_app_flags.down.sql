-- 051_app_flags.down.sql
-- Rollback: remove flags. Testar apenas em cópia descartável.
DROP TABLE IF EXISTS app_flags;
DELETE FROM schema_migrations WHERE name = '051_app_flags.sql';
