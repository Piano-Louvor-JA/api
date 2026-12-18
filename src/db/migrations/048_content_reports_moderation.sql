-- 048_content_reports_moderation.sql
-- F5-1/F5-2/F5-3 (SPEC-F5 RF-1.1, RF-3.2; PLAN A1). Aditiva e idempotente
-- (o runner reexecuta TODAS as migrations a cada boot): IF NOT EXISTS,
-- INSERT OR IGNORE e ALTER ADD COLUMN (duplicate column ignorado pelo runner).
--
-- MUDANÇA DE COMPORTAMENTO (BREAKING-BEHAVIOR): antes 1 report `open` ocultava
-- a coletânea. Agora só 3 reportantes distintos OU 1 report grave ocultam
-- (moderation_cases.hidden). Reports legados `open` migram com hidden=1 até um
-- GM decidir (não reexibir de uma vez conteúdo possivelmente grave).

-- Um caso por alvo ativo; `hidden` é a ÚNICA fonte de ocultação por report.
CREATE TABLE IF NOT EXISTS moderation_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'piano',
  target_type TEXT NOT NULL CHECK (target_type IN ('collection','music','edit')),
  target_id INTEGER NOT NULL,
  priority TEXT NOT NULL DEFAULT 'leve' CHECK (priority IN ('grave','tres','leve')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','aguardando_segundo_parecer','escalado_admin','mantido','removido')),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0,1)),
  opened_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_moderation_cases_active
  ON moderation_cases(tenant_id, target_type, target_id)
  WHERE status NOT IN ('mantido','removido');
CREATE INDEX IF NOT EXISTS idx_moderation_cases_queue
  ON moderation_cases(tenant_id, status, priority, opened_at);
CREATE INDEX IF NOT EXISTS idx_moderation_cases_target
  ON moderation_cases(target_type, target_id, hidden);

CREATE TABLE IF NOT EXISTS content_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'piano',
  case_id INTEGER REFERENCES moderation_cases(id),
  target_type TEXT NOT NULL CHECK (target_type IN ('collection','music','edit')),
  target_id INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL REFERENCES custom_users(id_user),
  category TEXT NOT NULL CHECK (category IN ('spam','outro','doutrina','improprio','copyright')),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','mantido','removido','ma_fe')),
  created_at TEXT NOT NULL,
  decided_by INTEGER REFERENCES custom_users(id_user),
  decided_at TEXT,
  decision_note TEXT,
  UNIQUE (target_type, target_id, reporter_id)
);
CREATE INDEX IF NOT EXISTS idx_content_reports_case ON content_reports(case_id);
CREATE INDEX IF NOT EXISTS idx_content_reports_reporter_day ON content_reports(reporter_id, created_at);

-- Pareceres dos GMs (2 pareceres distintos p/ remoção grave).
CREATE TABLE IF NOT EXISTS moderation_opinions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id INTEGER NOT NULL REFERENCES moderation_cases(id),
  gm_user_id INTEGER NOT NULL REFERENCES custom_users(id_user),
  decision TEXT NOT NULL CHECK (decision IN ('mantido','removido')),
  coc_item TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (case_id, gm_user_id)
);

-- Migra collection_reports → caso + content_reports (preserva status). A rota
-- antiga continua viva e passa a delegar ao service novo.
-- Legados `open` → caso open COM hidden=1 (transição). Legados kept/removed → caso encerrado.
INSERT OR IGNORE INTO moderation_cases (tenant_id, target_type, target_id, priority, status, hidden, opened_at, due_at)
SELECT cc.tenant_id, 'collection', r.collection_id, 'leve', 'open', 1,
       strftime('%Y-%m-%dT%H:%M:%fZ', MIN(r.created_at)),
       strftime('%Y-%m-%dT%H:%M:%fZ', MIN(r.created_at), '+7 days')
FROM collection_reports r
JOIN custom_collections cc ON cc.id_collection = r.collection_id
WHERE r.status = 'open'
GROUP BY r.collection_id;

INSERT OR IGNORE INTO content_reports (tenant_id, case_id, target_type, target_id, reporter_id, category, reason, status, created_at)
SELECT cc.tenant_id,
       (SELECT mc.id FROM moderation_cases mc WHERE mc.tenant_id = cc.tenant_id AND mc.target_type = 'collection' AND mc.target_id = r.collection_id AND mc.status NOT IN ('mantido','removido')),
       'collection', r.collection_id, r.reporter_id, 'outro', r.reason,
       CASE r.status WHEN 'kept' THEN 'mantido' WHEN 'removed' THEN 'removido' ELSE 'open' END,
       strftime('%Y-%m-%dT%H:%M:%fZ', r.created_at)
FROM collection_reports r
JOIN custom_collections cc ON cc.id_collection = r.collection_id;

-- moderation_state (RF-3.2): moderação ≠ visibility (do autor).
ALTER TABLE custom_collections ADD COLUMN moderation_state TEXT NOT NULL DEFAULT 'ativo' CHECK (moderation_state IN ('ativo','desativado'));
ALTER TABLE custom_collections ADD COLUMN moderation_reason TEXT;
ALTER TABLE custom_collections ADD COLUMN moderation_by INTEGER;
ALTER TABLE custom_collections ADD COLUMN moderation_at TEXT;
ALTER TABLE custom_musics ADD COLUMN moderation_state TEXT NOT NULL DEFAULT 'ativo' CHECK (moderation_state IN ('ativo','desativado'));
ALTER TABLE custom_musics ADD COLUMN moderation_reason TEXT;
ALTER TABLE custom_musics ADD COLUMN moderation_by INTEGER;
ALTER TABLE custom_musics ADD COLUMN moderation_at TEXT;

-- Rebuild de user_notifications: CHECK de `type` é fechado (026) e precisa dos
-- tipos novos. Idempotente via tabela-guarda: _un_guard tem 1 linha SOMENTE se o
-- schema atual ainda não aceita 'moderation_strike'. Staging só é populada nesse
-- caso; o swap (DROP/RENAME) fica em src/db/connection.ts (ensureNotificationsCheck),
-- que consulta a guarda — SQL puro não tem DROP condicional.
DROP TABLE IF EXISTS _un_guard;
CREATE TABLE _un_guard AS SELECT 1 AS need FROM sqlite_master WHERE type = 'table' AND name = 'user_notifications' AND sql NOT LIKE '%moderation_strike%';
DROP TABLE IF EXISTS _un_stage;
CREATE TABLE _un_stage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES custom_users(id_user),
  type TEXT NOT NULL CHECK (type IN ('collection_published','curation_approved','curation_rejected','music_promoted','badge_granted','moderation_report_kept','moderation_content_removed','moderation_content_disabled','moderation_strike','moderation_appeal_decided','moderation_role_changed')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  email_sent INTEGER NOT NULL DEFAULT 0,
  read_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO _un_stage (id, user_id, type, title, body, email_sent, read_at, created_at) SELECT id, user_id, type, title, body, email_sent, read_at, created_at FROM user_notifications WHERE EXISTS (SELECT 1 FROM _un_guard);
