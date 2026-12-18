/**
 * F5-5 (parte API) — governança: visão das 12 cadeiras, operação de papéis e transparência
 * pública (SPEC-F5 RF-5.x; PLAN A5). As primitivas de papel (teto 12, audit, mandato) vivem
 * em community-roles.service; aqui só se resolve o alvo, orquestra, notifica e agrega.
 */
import type { Database } from "better-sqlite3";
import {
  grantRole,
  hasRole,
  MAX_ACTIVE_GMS,
  pauseRole,
  RoleLimitError,
  renewRole,
  revokeRole,
} from "./community-roles.service.js";
import { ModerationError } from "./moderation.service.js";

const TENANT = "piano";
const DAY_MS = 86_400_000;
export const MIN_ROLE_REASON = 10;
export const MIN_ACTIVE_GMS = 7; // alerta "quadro < 7" (PLAN A5)
export const INACTIVE_DAYS = 30;

export type RoleAction = "grant" | "pause" | "revoke" | "renew";

const ACTION_TEXT: Record<RoleAction, string> = {
  grant: "Você foi indicado como Game Master da comunidade PIANO.",
  pause: "Seu mandato de Game Master foi pausado.",
  revoke: "Seu mandato de Game Master foi encerrado.",
  renew: "Seu mandato de Game Master foi renovado.",
};

export function overview(
  db: Database,
  tenantId: string = TENANT,
  now: Date = new Date(),
) {
  const gms = db
    .prepare(
      `SELECT r.user_id, u.display_name, r.status, r.term_start, r.term_end, r.granted_via,
              (SELECT COUNT(*) FROM moderation_opinions o WHERE o.gm_user_id = r.user_id) AS decided,
              (SELECT MAX(o.created_at) FROM moderation_opinions o WHERE o.gm_user_id = r.user_id) AS last_activity
       FROM community_roles r JOIN custom_users u ON u.id_user = r.user_id
       WHERE r.tenant_id = ? AND r.role = 'gm' AND r.status <> 'revoked'
       ORDER BY r.id`,
    )
    .all(tenantId) as {
    user_id: number;
    display_name: string;
    status: string;
    term_start: string;
    term_end: string | null;
    granted_via: string;
    decided: number;
    last_activity: string | null;
  }[];

  const nowIso = now.toISOString();
  const overdue = (
    db
      .prepare(
        `SELECT COUNT(*) c FROM moderation_cases WHERE tenant_id = ? AND status NOT IN ('mantido','removido') AND due_at < ?`,
      )
      .get(tenantId, nowIso) as { c: number }
  ).c;

  const diverged = (gmId: number): number | null => {
    const r = db
      .prepare(
        `SELECT COUNT(*) total,
                SUM(CASE WHEN c.status IN ('mantido','removido') AND c.status <> o.decision THEN 1 ELSE 0 END) div
         FROM moderation_opinions o JOIN moderation_cases c ON c.id = o.case_id
         WHERE o.gm_user_id = ? AND c.status IN ('mantido','removido')`,
      )
      .get(gmId) as { total: number; div: number | null };
    return r.total === 0 ? null : (r.div ?? 0) / r.total;
  };

  const active = gms.filter((g) => g.status === "active");
  const cutoff = new Date(now.getTime() - INACTIVE_DAYS * DAY_MS).toISOString();
  const alerts: { code: string; detail?: unknown }[] = [];
  if (active.length < MIN_ACTIVE_GMS)
    alerts.push({
      code: "board_below_minimum",
      detail: { active: active.length, minimum: MIN_ACTIVE_GMS },
    });
  if (overdue > 0) alerts.push({ code: "queue_overdue", detail: { overdue } });
  for (const g of active) {
    if ((g.last_activity ?? g.term_start) < cutoff)
      alerts.push({ code: "gm_inactive", detail: { user_id: g.user_id } });
  }

  return {
    seats: {
      total: MAX_ACTIVE_GMS,
      occupied: active.length,
      vacant: MAX_ACTIVE_GMS - active.length,
    },
    gms: gms.map((g) => ({
      user_id: g.user_id,
      display_name: g.display_name,
      status: g.status,
      term_end: g.term_end,
      granted_via: g.granted_via,
      decided: g.decided,
      overdue,
      avg_hours: null as number | null,
      divergence_rate: diverged(g.user_id),
    })),
    alerts,
  };
}

export function operateRole(
  db: Database,
  input: {
    tenantId?: string;
    actorId: number;
    email: string;
    role: "gm" | "admin";
    action: RoleAction;
    reason: string;
  },
): { changed: boolean } {
  const tenantId = input.tenantId ?? TENANT;
  if (input.reason.trim().length < MIN_ROLE_REASON)
    throw new ModerationError(422, "reason-too-short");
  // admin só por CLI/outro admin — nunca por esta rota (RF-5.x, sem eleição de admin).
  if (input.role !== "gm") throw new ModerationError(422, "role-not-allowed");

  return db.transaction(() => {
    if (!hasRole(db, input.actorId, tenantId, "admin"))
      throw new ModerationError(403, "forbidden");
    const u = db
      .prepare(
        `SELECT id_user FROM custom_users WHERE lower(email) = lower(?) AND tenant_id = ?`,
      )
      .get(input.email.trim(), tenantId) as { id_user: number } | undefined;
    if (!u) throw new ModerationError(404, "user-not-found");

    const base = {
      userId: u.id_user,
      role: "gm" as const,
      actor: input.actorId,
      reason: input.reason,
      tenantId,
    };
    let res = { changed: true };
    try {
      if (input.action === "grant")
        res = grantRole(db, { ...base, via: "nomination" });
      else if (input.action === "pause") res = pauseRole(db, base);
      else if (input.action === "revoke") res = revokeRole(db, base);
      else renewRole(db, base);
    } catch (e) {
      if (e instanceof RoleLimitError)
        throw new ModerationError(409, "seat-limit");
      if (e instanceof Error && /inexistente|revogado/.test(e.message))
        throw new ModerationError(404, "role-not-found");
      throw e;
    }
    db.prepare(
      `INSERT INTO user_notifications (user_id, type, title, body) VALUES (?, 'moderation_role_changed', ?, ?)`,
    ).run(
      u.id_user,
      "Mudança no seu papel de moderação",
      `${ACTION_TEXT[input.action]} Motivo: ${input.reason.trim()}`,
    );
    return res;
  })();
}

/** Agregado público do mês — SEM e-mail, nome ou reportante. */
export function monthlyTransparency(
  db: Database,
  tenantId: string = TENANT,
  now: Date = new Date(),
) {
  const month = now.toISOString().slice(0, 7);
  const like = `${month}%`;
  const c = (sql: string) =>
    (db.prepare(sql).get(tenantId, like) as { c: number }).c;
  return {
    month,
    reports_total: c(
      `SELECT COUNT(*) c FROM content_reports WHERE tenant_id = ? AND created_at LIKE ?`,
    ),
    kept: c(
      `SELECT COUNT(*) c FROM moderation_cases WHERE tenant_id = ? AND status = 'mantido' AND decided_at LIKE ?`,
    ),
    removed: c(
      `SELECT COUNT(*) c FROM moderation_cases WHERE tenant_id = ? AND status = 'removido' AND decided_at LIKE ?`,
    ),
    appeals: c(
      `SELECT COUNT(*) c FROM strike_appeals WHERE tenant_id = ? AND created_at LIKE ?`,
    ),
  };
}
