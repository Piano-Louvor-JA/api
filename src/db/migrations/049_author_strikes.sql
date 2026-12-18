-- 049_author_strikes.sql
-- F5-4 (SPEC-F5 RF-4.x; PLAN A4): strikes ao autor, recurso e má-fé do reportante.
-- Aditiva e idempotente (o runner reexecuta TODAS as migrations a cada boot):
-- CREATE ... IF NOT EXISTS. Notificações usam tipos que a 048 já aceita
-- (moderation_strike, moderation_appeal_decided) — sem rebuild de user_notifications.

CREATE TABLE IF NOT EXISTS author_strikes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'piano',
  user_id INTEGER NOT NULL REFERENCES custom_users(id_user) ON DELETE CASCADE,
  case_id INTEGER REFERENCES moderation_cases(id),
  content_report_id INTEGER,
  target_type TEXT,
  target_id INTEGER,
  kind TEXT NOT NULL DEFAULT 'content' CHECK (kind IN ('content','bad_faith')),
  level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 3),
  reason TEXT NOT NULL,
  coc_item TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','appealed','revoked','upheld')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  decided_by INTEGER REFERENCES custom_users(id_user),
  decided_at TEXT,
  decision_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_author_strikes_user ON author_strikes(tenant_id, user_id, status);
CREATE INDEX IF NOT EXISTS idx_author_strikes_level ON author_strikes(tenant_id, level, status);

CREATE TABLE IF NOT EXISTS strike_appeals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'piano',
  strike_id INTEGER NOT NULL REFERENCES author_strikes(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES custom_users(id_user) ON DELETE CASCADE,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','decided')),
  decision TEXT CHECK (decision IN ('mantido','revogado')),
  decided_by INTEGER REFERENCES custom_users(id_user),
  decided_at TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_strike_appeals_user_day ON strike_appeals(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_strike_appeals_open ON strike_appeals(tenant_id, status);

-- Má-fé (RF-4.4): cada GM registra a sua proposta; 2 distintos (ou 1 admin) efetivam.
CREATE TABLE IF NOT EXISTS bad_faith_flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'piano',
  report_id INTEGER NOT NULL,
  flagged_by INTEGER NOT NULL REFERENCES custom_users(id_user),
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (report_id, flagged_by)
);
