-- 048_content_reports_moderation.down.sql
-- Rollback F5-1/2/3. Não restaura o CHECK antigo de user_notifications (tipos
-- novos já gravados seriam inválidos; o CHECK ampliado é compatível com o código antigo).
-- collection_reports (legado) nunca foi alterada. DROP COLUMN requer SQLite >= 3.35.
DROP INDEX IF EXISTS idx_content_reports_reporter_day;
DROP INDEX IF EXISTS idx_content_reports_case;
DROP TABLE IF EXISTS moderation_opinions;
DROP TABLE IF EXISTS content_reports;
DROP INDEX IF EXISTS idx_moderation_cases_target;
DROP INDEX IF EXISTS idx_moderation_cases_queue;
DROP INDEX IF EXISTS idx_moderation_cases_active;
DROP TABLE IF EXISTS moderation_cases;
ALTER TABLE custom_collections DROP COLUMN moderation_at;
ALTER TABLE custom_collections DROP COLUMN moderation_by;
ALTER TABLE custom_collections DROP COLUMN moderation_reason;
ALTER TABLE custom_collections DROP COLUMN moderation_state;
ALTER TABLE custom_musics DROP COLUMN moderation_at;
ALTER TABLE custom_musics DROP COLUMN moderation_by;
ALTER TABLE custom_musics DROP COLUMN moderation_reason;
ALTER TABLE custom_musics DROP COLUMN moderation_state;
DELETE FROM schema_migrations WHERE name = '048_content_reports_moderation.sql';
