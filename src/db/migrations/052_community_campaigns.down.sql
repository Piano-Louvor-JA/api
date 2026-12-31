-- 052_community_campaigns.down.sql
-- Rollback do domínio Campanhas. Perde dados do domínio novo (apenas fixtures
-- antes do release). NÃO toca em audit_events (append-only) nem em app_flags.
-- Testar apenas em cópia descartável.
DROP TRIGGER IF EXISTS campaign_revision_no_delete;
DROP TRIGGER IF EXISTS campaign_revision_immutable_snapshot;
DROP TABLE IF EXISTS campaign_dismissal;
DROP TABLE IF EXISTS campaign_revision;
DROP TABLE IF EXISTS campaign_translation;
DROP TABLE IF EXISTS campaign_asset;
DROP INDEX IF EXISTS idx_campaign_tenant_state;
DROP TABLE IF EXISTS campaign;
DELETE FROM schema_migrations WHERE name = '052_community_campaigns.sql';
