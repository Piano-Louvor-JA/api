-- 052_community_campaigns.sql
-- Campanhas B1 (SPEC CC-05..09, ADDENDUM-B1 v1.0.1). Aditiva e idempotente.
-- 046-050 reservadas ao F5. Triggers em linha única (runner divide por ';').
-- Datas em UTC ISO-8601 'YYYY-MM-DDTHH:MM:SS.sssZ'.

CREATE TABLE IF NOT EXISTS campaign (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('signup','recruitment','newsletter','share','news')),
  placements TEXT NOT NULL DEFAULT '[]',
  scope TEXT NOT NULL CHECK (scope IN ('global','regional')),
  target_locales TEXT NOT NULL DEFAULT '[]',
  audience TEXT NOT NULL DEFAULT 'public' CHECK (audience IN ('public','authenticated')),
  priority INTEGER NOT NULL DEFAULT 0,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  cta_type TEXT CHECK (cta_type IN ('internal_route','https_url')),
  cta_target TEXT,
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','in_review','approved','scheduled','published','paused','expired','archived')),
  revision INTEGER NOT NULL DEFAULT 1,
  published_revision INTEGER,
  approved_revision INTEGER,
  self_approved INTEGER NOT NULL DEFAULT 0 CHECK (self_approved IN (0,1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_campaign_tenant_state ON campaign(tenant_id, state);

CREATE TABLE IF NOT EXISTS campaign_asset (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp')),
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  storage_ref TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (tenant_id, sha256)
);

CREATE TABLE IF NOT EXISTS campaign_translation (
  campaign_id INTEGER NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  locale TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT,
  body TEXT,
  cta_label TEXT,
  alt_text TEXT,
  asset_ref INTEGER REFERENCES campaign_asset(id),
  review_status TEXT NOT NULL DEFAULT 'draft' CHECK (review_status IN ('draft','machine_draft','approved')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (campaign_id, revision, locale)
);

CREATE TABLE IF NOT EXISTS campaign_revision (
  campaign_id INTEGER NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0,1)),
  approved_by TEXT,
  self_approved INTEGER NOT NULL DEFAULT 0 CHECK (self_approved IN (0,1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (campaign_id, revision)
);

CREATE TABLE IF NOT EXISTS campaign_dismissal (
  user_id INTEGER NOT NULL,
  campaign_id INTEGER NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  dismissed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, campaign_id, revision)
);

-- Snapshot publicado é imutável (CC-06): UPDATE/DELETE bloqueados em revisão aprovada.
CREATE TRIGGER IF NOT EXISTS campaign_revision_immutable_snapshot BEFORE UPDATE OF snapshot_json, revision, campaign_id ON campaign_revision BEGIN SELECT RAISE(ABORT, 'campaign_revision snapshot é imutável'); END;
CREATE TRIGGER IF NOT EXISTS campaign_revision_no_delete BEFORE DELETE ON campaign_revision WHEN OLD.approved = 1 BEGIN SELECT RAISE(ABORT, 'campaign_revision aprovada é imutável'); END;
