-- 053_raffles.down.sql
-- Rollback do sorteio online. Apaga sessões e inscritos (dados temporários).
DROP TABLE IF EXISTS raffle_entries;
DROP TABLE IF EXISTS raffle_sessions;
