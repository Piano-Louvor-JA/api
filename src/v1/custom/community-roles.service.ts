/**
 * F5-0 — papéis da comunidade (SPEC-F5 §4). Fonte única de poder de moderação.
 * Fail-closed: sem linha ativa → sem poder. Nunca inferir papel do cliente.
 */
import type { Database } from "better-sqlite3";
import type { MiddlewareHandler } from "hono";
import { purgeModerationRetention } from "./moderation-retention.service.js";

export const MAX_ACTIVE_GMS = 12;
export type CommunityRole = "admin" | "gm";
export type RoleStatus = "active" | "paused" | "revoked";
export type GrantedVia = "seed" | "nomination" | "election";

const DEFAULT_TENANT = "piano";
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export class RoleLimitError extends Error {
  constructor() {
    super(`teto de ${MAX_ACTIVE_GMS} GMs ativos atingido`);
    this.name = "RoleLimitError";
  }
}

/** audit_events é append-only (trigger 036). `actor` nunca é PII de reportante. */
export function auditEvent(
  db: Database,
  e: {
    tenantId: string | null;
    actor: string;
    action: string;
    target: string;
    before?: unknown;
    after?: unknown;
  },
): void {
  db.prepare(
    `INSERT INTO audit_events (tenant_id, actor, action, target, before_json, after_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    e.tenantId,
    e.actor,
    e.action,
    e.target,
    e.before === undefined ? null : JSON.stringify(e.before),
    e.after === undefined ? null : JSON.stringify(e.after),
  );
}

export const actorLabel = (id: number | null): string =>
  id === null ? "system" : `user:${id}`;

export interface RoleView {
  role: CommunityRole;
  status: "active" | "paused";
  term_end: string | null;
}

/** Papéis visíveis ao próprio usuário (ativos e pausados; revogado omitido). */
export function getActiveRoles(
  db: Database,
  userId: number,
  tenantId: string,
): RoleView[] {
  expireTerms(db); // D2: vencido nunca aparece 'active'
  return db
    .prepare(
      `SELECT role, status, term_end FROM community_roles
       WHERE user_id = ? AND tenant_id = ? AND status IN ('active','paused')
       ORDER BY role`,
    )
    .all(userId, tenantId) as RoleView[];
}

/** Poder efetivo: status='active' e mandato não vencido (fail-closed mesmo sem o job). */
export function hasRole(
  db: Database,
  userId: number,
  tenantId: string,
  ...roles: CommunityRole[]
): boolean {
  if (roles.length === 0) return false;
  const marks = roles.map(() => "?").join(",");
  return !!db
    .prepare(
      `SELECT 1 FROM community_roles
       WHERE user_id = ? AND tenant_id = ? AND status = 'active'
         AND (term_end IS NULL OR term_end >= ?)
         AND role IN (${marks}) LIMIT 1`,
    )
    .get(userId, tenantId, new Date().toISOString(), ...roles);
}

interface RoleRow {
  id: number;
  status: RoleStatus;
  term_end: string | null;
}

function findRole(
  db: Database,
  tenantId: string,
  userId: number,
  role: CommunityRole,
): RoleRow | undefined {
  return db
    .prepare(
      `SELECT id, status, term_end FROM community_roles
       WHERE tenant_id = ? AND user_id = ? AND role = ?`,
    )
    .get(tenantId, userId, role) as RoleRow | undefined;
}

function activeGmCount(db: Database, tenantId: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) c FROM community_roles
         WHERE tenant_id = ? AND role = 'gm' AND status = 'active'`,
      )
      .get(tenantId) as { c: number }
  ).c;
}

export interface GrantInput {
  userId: number;
  role: CommunityRole;
  via: GrantedVia;
  actor: number | null;
  tenantId?: string;
  reason?: string | null;
  now?: Date;
}

/**
 * Concede/reativa papel. Idempotente: já ativo → no-op sem audit duplicado.
 * Teto de 12 GMs ativos por tenant (RoleLimitError → 409). admin não conta.
 */
export function grantRole(
  db: Database,
  input: GrantInput,
): { changed: boolean } {
  const tenantId = input.tenantId ?? DEFAULT_TENANT;
  const now = input.now ?? new Date();
  const tx = db.transaction(() => {
    expireTerms(db, now); // D2: vencido não ocupa cadeira
    const existing = findRole(db, tenantId, input.userId, input.role);
    if (existing?.status === "active") return { changed: false };
    if (input.role === "gm" && activeGmCount(db, tenantId) >= MAX_ACTIVE_GMS) {
      throw new RoleLimitError();
    }
    const termStart = now.toISOString();
    const termEnd =
      input.role === "gm"
        ? new Date(now.getTime() + ONE_YEAR_MS).toISOString()
        : null;
    if (existing) {
      db.prepare(
        `UPDATE community_roles SET status='active', term_start=?, term_end=?,
           granted_by=?, granted_via=?, reason=? WHERE id=?`,
      ).run(
        termStart,
        termEnd,
        input.actor,
        input.via,
        input.reason ?? null,
        existing.id,
      );
    } else {
      db.prepare(
        `INSERT INTO community_roles
           (tenant_id, user_id, role, status, term_start, term_end, granted_by, granted_via, reason, created_at)
         VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
      ).run(
        tenantId,
        input.userId,
        input.role,
        termStart,
        termEnd,
        input.actor,
        input.via,
        input.reason ?? null,
        termStart,
      );
    }
    auditEvent(db, {
      tenantId,
      actor: actorLabel(input.actor),
      action: "community_role.granted",
      target: `user:${input.userId}`,
      before: existing ? { status: existing.status } : null,
      after: {
        role: input.role,
        status: "active",
        via: input.via,
        reason: input.reason ?? null,
      },
    });
    return { changed: true };
  });
  return tx();
}

function transition(
  db: Database,
  input: {
    userId: number;
    role: CommunityRole;
    actor: number | null;
    reason?: string | null;
    tenantId?: string;
  },
  to: "paused" | "revoked",
  action: string,
): { changed: boolean } {
  const tenantId = input.tenantId ?? DEFAULT_TENANT;
  const tx = db.transaction(() => {
    const existing = findRole(db, tenantId, input.userId, input.role);
    if (!existing || existing.status === to) return { changed: false };
    db.prepare(
      `UPDATE community_roles SET status = ?, reason = ? WHERE id = ?`,
    ).run(to, input.reason ?? null, existing.id);
    auditEvent(db, {
      tenantId,
      actor: actorLabel(input.actor),
      action,
      target: `user:${input.userId}`,
      before: { role: input.role, status: existing.status },
      after: { role: input.role, status: to, reason: input.reason ?? null },
    });
    return { changed: true };
  });
  return tx();
}

export const pauseRole = (
  db: Database,
  input: Parameters<typeof transition>[1],
) => transition(db, input, "paused", "community_role.paused");

export const revokeRole = (
  db: Database,
  input: Parameters<typeof transition>[1],
) => transition(db, input, "revoked", "community_role.revoked");

/** Renova mandato (+1 ano a partir de agora) e reativa. Respeita o teto. */
export function renewRole(
  db: Database,
  input: {
    userId: number;
    role: "gm";
    actor: number | null;
    reason?: string | null;
    tenantId?: string;
    now?: Date;
  },
): void {
  const tenantId = input.tenantId ?? DEFAULT_TENANT;
  const now = input.now ?? new Date();
  const tx = db.transaction(() => {
    expireTerms(db, now); // D2: vencido não ocupa cadeira
    const existing = findRole(db, tenantId, input.userId, input.role);
    if (!existing || existing.status === "revoked") {
      throw new Error("papel inexistente ou revogado");
    }
    if (
      existing.status === "paused" &&
      activeGmCount(db, tenantId) >= MAX_ACTIVE_GMS
    ) {
      throw new RoleLimitError();
    }
    const termEnd = new Date(now.getTime() + ONE_YEAR_MS).toISOString();
    db.prepare(
      `UPDATE community_roles SET status='active', term_start=?, term_end=?, reason=? WHERE id=?`,
    ).run(now.toISOString(), termEnd, input.reason ?? null, existing.id);
    auditEvent(db, {
      tenantId,
      actor: actorLabel(input.actor),
      action: "community_role.renewed",
      target: `user:${input.userId}`,
      before: { status: existing.status, term_end: existing.term_end },
      after: {
        status: "active",
        term_end: termEnd,
        reason: input.reason ?? null,
      },
    });
  });
  tx();
}

/** Job diário: mandato vencido → paused (admin renova ou deixa vagar). */
export function expireTerms(db: Database, now: Date = new Date()): number {
  const nowIso = now.toISOString();
  const due = db
    .prepare(
      `SELECT id, tenant_id, user_id, role, term_end FROM community_roles
       WHERE status = 'active' AND term_end IS NOT NULL AND term_end < ?`,
    )
    .all(nowIso) as {
    id: number;
    tenant_id: string;
    user_id: number;
    role: string;
    term_end: string;
  }[];
  const tx = db.transaction(() => {
    for (const r of due) {
      db.prepare(`UPDATE community_roles SET status='paused' WHERE id = ?`).run(
        r.id,
      );
      auditEvent(db, {
        tenantId: r.tenant_id,
        actor: "system",
        action: "community_role.expired",
        target: `user:${r.user_id}`,
        before: { role: r.role, status: "active", term_end: r.term_end },
        after: { role: r.role, status: "paused" },
      });
    }
  });
  tx();
  return due.length;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * D2/AC-11: varredura diária de mandatos vencidos (+1 no boot) + purga de retenção
 * LGPD da moderação (R3). Não-fatal.
 * Complementa a expiração preguiçosa (getActiveRoles/grantRole). Retorna stop().
 */
export function startRoleExpiryJob(getDb: () => Database): () => void {
  const sweep = () => {
    try {
      const n = expireTerms(getDb());
      if (n > 0) console.log(`[roles] mandatos vencidos pausados: ${n}`);
      const p = purgeModerationRetention(getDb()).cases; // LGPD: retenção 24m (R3)
      if (p > 0) console.log(`[roles] casos anonimizados por retenção: ${p}`);
    } catch (e) {
      console.error("[roles] varredura de mandatos falhou (não-fatal):", e);
    }
  };
  sweep();
  const timer = setInterval(sweep, DAY_MS);
  timer.unref();
  return () => clearInterval(timer);
}

type RoleGuardEnv = {
  Variables: {
    user?: { id_user: number };
    tenantId: string;
  };
};

/**
 * Guard server-side. Sem sessão → 401; sem papel ativo no tenant → 403.
 * A guarda de UI é conforto; esta é a barreira real.
 */
export function requireCommunityRole(
  getDb: () => Database,
  ...roles: CommunityRole[]
): MiddlewareHandler<RoleGuardEnv> {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "Não autenticado" }, 401);
    if (!hasRole(getDb(), user.id_user, c.get("tenantId"), ...roles)) {
      return c.json({ error: "Sem permissão" }, 403);
    }
    await next();
  };
}
