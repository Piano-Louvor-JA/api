-- 053_raffles.sql
-- Sorteio online: sessão criada pelo app e inscritos pelo QR Code. Idempotente.
-- O celular completo nunca é gravado: só um HMAC (comparar) e os 4 últimos dígitos.
-- Datas em epoch ms. seq cresce a cada inscrição ou remoção (cursor do app).

CREATE TABLE IF NOT EXISTS raffle_sessions (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  host_hash TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  one_per_device INTEGER NOT NULL DEFAULT 1,
  max_companions INTEGER NOT NULL DEFAULT 5,
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_raffle_sessions_expires ON raffle_sessions(expires_at);

CREATE TABLE IF NOT EXISTS raffle_entries (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL,
  holder_id INTEGER,
  holder_token_hash TEXT,
  phone_hash TEXT,
  phone_last4 TEXT NOT NULL,
  device_hash TEXT,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  removed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_raffle_entries_phone ON raffle_entries(session_id, phone_hash) WHERE phone_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_raffle_entries_device ON raffle_entries(session_id, device_hash) WHERE device_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_raffle_entries_companion ON raffle_entries(holder_id, name_key) WHERE holder_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_raffle_entries_seq ON raffle_entries(session_id, seq);
