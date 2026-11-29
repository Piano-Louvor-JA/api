-- SPEC-B1.2 (frozen 2026-11-28): relatório de diagnóstico no intake público.
-- Idempotente. Diagnóstico sanitizado (JSON) acompanha a solicitação de triagem.
ALTER TABLE triage_requests ADD COLUMN diagnostics TEXT;
