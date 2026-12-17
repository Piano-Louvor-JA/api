/**
 * F5-1/F5-2 — reports, casos e limiar (SPEC-F5 RF-1.x; PLAN A1/A2).
 * `moderation_cases.hidden` é a ÚNICA fonte de ocultação por report;
 * `moderation_state='desativado'` é a ocultação da moderação (admin/parecer).
 */
import type { Database } from "better-sqlite3";
import { auditEvent } from "./community-roles.service.js";

export type TargetType = "collection" | "music" | "edit";
export type Category =
  | "spam"
  | "outro"
  | "doutrina"
  | "improprio"
  | "copyright";
export const CATEGORIES: readonly Category[] = [
  "spam",
  "outro",
  "doutrina",
  "improprio",
  "copyright",
];
export const GRAVE_CATEGORIES: readonly Category[] = [
  "doutrina",
  "improprio",
  "copyright",
];
export const isGrave = (c: string): boolean =>
  (GRAVE_CATEGORIES as readonly string[]).includes(c);

// ponytail: BD-1 pendente (Rafael) — constantes; mover para env quando mudar.
export const MIN_REPORTER_ACCOUNT_AGE_DAYS = 7;
export const HIDE_THRESHOLD_DISTINCT = 3;
export const REPORTS_PER_DAY = 10;
export const SLA_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export class ModerationError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 422 | 429,
    public code: string,
  ) {
    super(code);
  }
}

export interface TargetInfo {
  ownerId: number | null;
  tenantId: string;
}

/** Resolve dono+tenant do alvo. `null` = não existe (ou outro tenant → mesmo 404). */
export function resolveTarget(
  db: Database,
  type: TargetType,
  id: number,
  tenantId: string,
): TargetInfo | null {
  if (type === "collection") {
    const r = db
      .prepare(
        `SELECT owner_id, tenant_id FROM custom_collections WHERE id_collection = ? AND tenant_id = ?`,
      )
      .get(id, tenantId) as
      | { owner_id: number | null; tenant_id: string }
      | undefined;
    return r ? { ownerId: r.owner_id, tenantId: r.tenant_id } : null;
  }
  if (type === "music") {
    const r = db
      .prepare(
        `SELECT cm.owner_id AS m_owner, cc.owner_id AS c_owner, cc.tenant_id
         FROM custom_musics cm JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         WHERE cm.id_music = ? AND cc.tenant_id = ?`,
      )
      .get(id, tenantId) as
      | { m_owner: number | null; c_owner: number | null; tenant_id: string }
      | undefined;
    return r
      ? { ownerId: r.m_owner ?? r.c_owner, tenantId: r.tenant_id }
      : null;
  }
  const r = db
    .prepare(
      `SELECT author_user_id, tenant_id FROM custom_edits WHERE id = ? AND tenant_id = ?`,
    )
    .get(id, tenantId) as
    | { author_user_id: number; tenant_id: string }
    | undefined;
  return r ? { ownerId: r.author_user_id, tenantId: r.tenant_id } : null;
}

const sqlTs = (d: Date) => d.toISOString();

function accountAgeDays(db: Database, userId: number, now: Date): number {
  const row = db
    .prepare(`SELECT created_at FROM custom_users WHERE id_user = ?`)
    .get(userId) as { created_at: string | null } | undefined;
  if (!row?.created_at) return Number.POSITIVE_INFINITY;
  // SQLite CURRENT_TIMESTAMP = "YYYY-MM-DD HH:MM:SS" (UTC)
  const t = Date.parse(
    `${row.created_at.replace(" ", "T")}${row.created_at.endsWith("Z") ? "" : "Z"}`,
  );
  return Number.isNaN(t)
    ? Number.POSITIVE_INFINITY
    : (now.getTime() - t) / DAY_MS;
}

export interface FileReportInput {
  tenantId: string;
  reporterId: number;
  targetType: TargetType;
  targetId: number;
  category: Category;
  reason?: string | null;
  now?: Date;
  /** Rota antiga (cliente legado) não aplica idade mínima de conta: não quebrar apps antigos. */
  legacy?: boolean;
}

export interface FileReportResult {
  ok: true;
  duplicate: boolean;
  caseId: number;
  hidden: boolean;
}

/** Grava report e reavalia o caso (limiar). Tudo na mesma transação. */
export function fileReport(
  db: Database,
  input: FileReportInput,
): FileReportResult {
  const now = input.now ?? new Date();
  if (!(CATEGORIES as readonly string[]).includes(input.category)) {
    throw new ModerationError(400, "invalid-category");
  }
  if (
    input.category === "outro" &&
    !input.legacy &&
    (input.reason ?? "").trim().length < 10
  ) {
    throw new ModerationError(400, "reason-required");
  }
  const target = resolveTarget(
    db,
    input.targetType,
    input.targetId,
    input.tenantId,
  );
  if (!target) throw new ModerationError(404, "not-found");
  if (target.ownerId === input.reporterId) {
    throw new ModerationError(403, "own-content");
  }

  const tx = db.transaction((): FileReportResult => {
    const dup = db
      .prepare(
        `SELECT case_id FROM content_reports WHERE target_type = ? AND target_id = ? AND reporter_id = ?`,
      )
      .get(input.targetType, input.targetId, input.reporterId) as
      | { case_id: number | null }
      | undefined;
    if (dup) {
      const c = db
        .prepare(`SELECT id, hidden FROM moderation_cases WHERE id = ?`)
        .get(dup.case_id) as { id: number; hidden: number } | undefined;
      return {
        ok: true,
        duplicate: true,
        caseId: c?.id ?? 0,
        hidden: c?.hidden === 1,
      };
    }

    if (
      !input.legacy &&
      accountAgeDays(db, input.reporterId, now) < MIN_REPORTER_ACCOUNT_AGE_DAYS
    ) {
      throw new ModerationError(403, "account-too-new");
    }
    const since = sqlTs(new Date(now.getTime() - DAY_MS));
    const today = (
      db
        .prepare(
          `SELECT COUNT(*) c FROM content_reports WHERE reporter_id = ? AND created_at > ?`,
        )
        .get(input.reporterId, since) as { c: number }
    ).c;
    if (today >= REPORTS_PER_DAY)
      throw new ModerationError(429, "rate-limited");

    // caso ativo do alvo (ou novo)
    let kase = db
      .prepare(
        `SELECT id, priority, hidden FROM moderation_cases
         WHERE tenant_id = ? AND target_type = ? AND target_id = ?
           AND status NOT IN ('mantido','removido')`,
      )
      .get(input.tenantId, input.targetType, input.targetId) as
      | { id: number; priority: string; hidden: number }
      | undefined;
    if (!kase) {
      const id = Number(
        db
          .prepare(
            `INSERT INTO moderation_cases (tenant_id, target_type, target_id, priority, status, hidden, opened_at, due_at)
             VALUES (?, ?, ?, 'leve', 'open', 0, ?, ?)`,
          )
          .run(
            input.tenantId,
            input.targetType,
            input.targetId,
            sqlTs(now),
            sqlTs(new Date(now.getTime() + SLA_DAYS * DAY_MS)),
          ).lastInsertRowid,
      );
      kase = { id, priority: "leve", hidden: 0 };
    }

    db.prepare(
      `INSERT INTO content_reports (tenant_id, case_id, target_type, target_id, reporter_id, category, reason, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    ).run(
      input.tenantId,
      kase.id,
      input.targetType,
      input.targetId,
      input.reporterId,
      input.category,
      input.reason ?? null,
      sqlTs(now),
    );

    const { priority, hidden } = evaluateCase(db, kase.id);
    // audit NUNCA grava reporter_id (retenção/LGPD): só case/report ids.
    auditEvent(db, {
      tenantId: input.tenantId,
      actor: "system",
      action: "moderation.report_filed",
      target: `case:${kase.id}`,
      after: {
        target: `${input.targetType}:${input.targetId}`,
        category: input.category,
        priority,
        hidden,
      },
    });
    return { ok: true, duplicate: false, caseId: kase.id, hidden };
  });
  return tx();
}

/**
 * Reavalia prioridade/ocultação do caso a partir dos reports abertos.
 * hidden = (≥3 reportantes distintos) OU (≥1 grave). Nunca desoculta aqui:
 * quem desoculta é o parecer (mantido) — legados open mantêm hidden=1.
 */
export function evaluateCase(
  db: Database,
  caseId: number,
): { priority: "grave" | "tres" | "leve"; hidden: boolean } {
  const rows = db
    .prepare(
      `SELECT COUNT(DISTINCT reporter_id) AS distinct_n,
              SUM(CASE WHEN category IN ('doutrina','improprio','copyright') THEN 1 ELSE 0 END) AS grave_n
       FROM content_reports WHERE case_id = ? AND status = 'open'`,
    )
    .get(caseId) as { distinct_n: number; grave_n: number | null };
  const grave = (rows.grave_n ?? 0) > 0;
  const priority = grave
    ? "grave"
    : rows.distinct_n >= HIDE_THRESHOLD_DISTINCT
      ? "tres"
      : "leve";
  const cur = db
    .prepare(`SELECT hidden FROM moderation_cases WHERE id = ?`)
    .get(caseId) as {
    hidden: number;
  };
  const hidden =
    cur.hidden === 1 || grave || rows.distinct_n >= HIDE_THRESHOLD_DISTINCT;
  db.prepare(
    `UPDATE moderation_cases SET priority = ?, hidden = ? WHERE id = ?`,
  ).run(priority, hidden ? 1 : 0, caseId);
  return { priority, hidden };
}

/**
 * Fragmento SQL: alvo NÃO oculto por report nem desativado pela moderação.
 * `alias` = alias da tabela (custom_collections|custom_musics). Dono vê os seus
 * (a rota acrescenta `OR owner = ?`).
 */
export function visibleFilter(
  type: "collection" | "music",
  alias: string,
): string {
  const pk = type === "collection" ? "id_collection" : "id_music";
  return `(${alias}.moderation_state = 'ativo' AND NOT EXISTS (
    SELECT 1 FROM moderation_cases mc
    WHERE mc.target_type = '${type}' AND mc.target_id = ${alias}.${pk}
      AND mc.hidden = 1 AND mc.status NOT IN ('mantido','removido')
  ))`;
}
