-- 046_custom_edits_catalog.down.sql — reverte a 046 (SQLite >= 3.35 p/ DROP COLUMN).
DROP INDEX IF EXISTS idx_custom_edit_submissions_author;
DROP TABLE IF EXISTS custom_edit_submissions;
DROP INDEX IF EXISTS idx_custom_edits_public;
DROP INDEX IF EXISTS idx_custom_edits_author_submit;
ALTER TABLE custom_edits DROP COLUMN submitted_at_ms;
ALTER TABLE custom_edits DROP COLUMN merged_by_concilio;
ALTER TABLE custom_edits DROP COLUMN base_hash;
ALTER TABLE custom_edits DROP COLUMN promoted_to_catalog;
DELETE FROM schema_migrations WHERE name = '046_custom_edits_catalog.sql';
