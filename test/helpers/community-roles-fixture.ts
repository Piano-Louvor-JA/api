import type { Database } from "better-sqlite3";

/**
 * Fixture de F5 para testes de Campanhas. Em staging (sem F5) cria o esquema
 * equivalente ao de 047_community_roles; em integ/community-api (F5 real) usa a
 * tabela existente. Sempre insere TODAS as colunas NOT NULL do esquema real.
 */
export function installF5Roles(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS community_roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL DEFAULT 'piano',
    user_id INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','gm')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','revoked')),
    term_start TEXT NOT NULL,
    term_end TEXT,
    granted_by INTEGER,
    granted_via TEXT NOT NULL CHECK (granted_via IN ('seed','nomination','election')),
    reason TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (tenant_id, user_id, role)
  )`);
  db.prepare("DELETE FROM community_roles").run();
}

export function addRole(
  db: Database,
  userId: number,
  role: "admin" | "gm",
  opts: { status?: string; tenant?: string; termEnd?: string | null } = {},
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO community_roles (tenant_id,user_id,role,status,term_start,term_end,granted_via,created_at)
     VALUES (?,?,?,?,?,?, 'seed', ?)
     ON CONFLICT(tenant_id,user_id,role) DO UPDATE SET status=excluded.status, term_end=excluded.term_end`,
  ).run(
    opts.tenant ?? "piano",
    userId,
    role,
    opts.status ?? "active",
    now,
    opts.termEnd ?? null,
    now,
  );
}

/** "Sem F5": a tabela some (rename preserva triggers/FKs do F5 real) e volta no restore. */
export function hideF5(db: Database): () => void {
  db.exec("ALTER TABLE community_roles RENAME TO community_roles_off");
  return () =>
    db.exec("ALTER TABLE community_roles_off RENAME TO community_roles");
}
