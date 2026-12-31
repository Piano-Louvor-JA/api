-- 053_raffles.down.sql
-- Rollback do sorteio online. Apaga sessões e inscritos (dados temporários).
DROP TABLE IF EXISTS raffle_entries;
DROP TABLE IF EXISTS raffle_sessions;
DELETE FROM schema_migrations WHERE name = '053_raffles.sql';
