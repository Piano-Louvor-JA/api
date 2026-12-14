-- 045_operator_state_seq.sql
-- PG-054 sync v2: diff incremental (SPEC-PG054-SYNC-V2 §5.5, RF-010, decisão D6).
--
-- Cursor de diff é SERVER-SIDE: coluna `seq` aditiva monotônica por usuário,
-- gravada no apply (never relógio de cliente — skew quebraria o diff).
-- Backfill preguiçoso: linhas legados ficam seq NULL até o próximo apply
-- vencedor; diff com `since` ausente = full pull para quem não tem cursor.
--
-- Contador por usuário (transacional) garante monotonicidade sem depender de
-- MAX(seq) (linhas legadas NULL não atrapalham).
--
-- Idempotente: ALTER tolerado pelo runner ("duplicate column name" ignorado);
-- CREATE TABLE/INDEX IF NOT EXISTS.

ALTER TABLE operator_state ADD COLUMN seq INTEGER;

CREATE TABLE IF NOT EXISTS operator_state_seq_counters (
  id_user INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_operator_state_user_seq
  ON operator_state(id_user, seq);
