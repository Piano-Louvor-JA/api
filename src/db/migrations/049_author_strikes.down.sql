-- 049_author_strikes.down.sql — desfaz a 049 (somente rollback manual).
DROP TABLE IF EXISTS bad_faith_flags;
DROP TABLE IF EXISTS strike_appeals;
DROP TABLE IF EXISTS author_strikes;
DELETE FROM schema_migrations WHERE name = '049_author_strikes.sql';
