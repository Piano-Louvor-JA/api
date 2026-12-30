/**
 * F5-4 — strikes, bloqueio de publicação, recurso e má-fé (SPEC-F5 RF-4.x; PLAN A4).
 *
 * Escada (RF-4.1): nível = strikes NÃO revogados dos últimos 24 meses + 1, teto 3.
 *   1 = aviso (sem bloqueio) · 2 = suspende publicar por 7 dias · 3 = banimento de publicar.
 * Ban mantém LEITURA/consumo (AC-9). Tudo que decide estado roda em UMA transação.
 */
import type { Database } from "better-sqlite3";
import { actorLabel, auditEvent, hasRole } from "./community-roles.service.js";
import { ModerationError } from "./moderation.service.js";

const DAY_MS = 86_400_000;
export const SUSPENSION_DAYS = 7;
export const LADDER_MONTHS = 24;
export const APPEALS_PER_DAY = 3;
export const MIN_APPEAL_TEXT = 20;
export const MIN_DECISION_NOTE = 20;
const TENANT = "piano";

export type StrikeStatus = "active" | "appealed" | "revoked" | "upheld";

export interface StrikeRow {
  id: number;
  tenant_id: string;
  user_id: number;
  level: 1 | 2 | 3;
  kind: "content" | "bad_faith";
  reason: string;
  coc_item: string | null;
  status: StrikeStatus;
  created_at: string;
  expires_at: string | null;
  target_type: string | null;
  target_id: number | null;
}

export interface IssueStrikeInput {
  tenantId?: string;
  userId: number;
  reason: string;
  cocItem?: string | null;
  caseId?: number | null;
  kind?: "content" | "bad_faith";
  targetType?: string | null;
  targetId?: number | null;
  now?: Date;
}

const iso = (d: Date) => d.toISOString();

/** Strikes que contam na escada: não revogados, dentro da janela de 24 meses. */
function ladderCount(
  db: Database,
  tenantId: string,
  userId: number,
  now: Date,
): number {
  const since = new Date(now);
  since.setUTCMonth(since.getUTCMonth() - LADDER_MONTHS);
  return (
    db
      .prepare(
        `SELECT COUNT(*) c FROM author_strikes
         WHERE tenant_id = ? AND user_id = ? AND status <> 'revoked' AND created_at >= ?`,
      )
      .get(tenantId, userId, iso(since)) as { c: number }
  ).c;
}

function notify(
  db: Database,
  userId: number,
  type: "moderation_strike" | "moderation_appeal_decided",
  title: string,
  body: string,
): void {
  db.prepare(
    `INSERT INTO user_notifications (user_id, type, title, body) VALUES (?, ?, ?, ?)`,
  ).run(userId, type, title, body);
}

const LEVEL_TEXT: Record<1 | 2 | 3, string> = {
  1: "Este é um aviso: nada foi bloqueado.",
  2: `Você ficará sem publicar por ${SUSPENSION_DAYS} dias. Ler e usar continua liberado.`,
  3: "A publicação foi encerrada nesta conta. Ler e usar continua liberado.",
};

/** Emite o strike, na transação do chamador (ou na sua própria). */
export function issueStrike(db: Database, i: IssueStrikeInput): StrikeRow {
  const now = i.now ?? new Date();
  const tenantId = i.tenantId ?? TENANT;
  const run = db.transaction((): StrikeRow => {
    const level = Math.min(3, ladderCount(db, tenantId, i.userId, now) + 1) as
      | 1
      | 2
      | 3;
    const expires =
      level === 2
        ? iso(new Date(now.getTime() + SUSPENSION_DAYS * DAY_MS))
        : null;
    const info = db
      .prepare(
        `INSERT INTO author_strikes
           (tenant_id, user_id, case_id, target_type, target_id, kind, level, reason, coc_item, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        i.userId,
        i.caseId ?? null,
        i.targetType ?? null,
        i.targetId ?? null,
        i.kind ?? "content",
        level,
        i.reason,
        i.cocItem ?? null,
        iso(now),
        expires,
      );
    const row = db
      .prepare(`SELECT * FROM author_strikes WHERE id = ?`)
      .get(Number(info.lastInsertRowid)) as StrikeRow;
    notify(
      db,
      i.userId,
      "moderation_strike",
      level === 1 ? "Aviso da moderação" : "Strike aplicado à sua conta",
      `${i.reason} ${LEVEL_TEXT[level]} Você pode recorrer em "Minha área" → Strikes.`,
    );
    auditEvent(db, {
      tenantId,
      actor: "system",
      action: "strike.issued",
      target: `strike:${row.id}`,
      after: { user: i.userId, level, kind: row.kind },
    });
    return row;
  });
  // better-sqlite3 aninha db.transaction() via savepoint: seguro dentro do decideCase.
  return run();
}

export interface PublishBlock {
  blocked: boolean;
  level?: 1 | 2 | 3;
  until?: string | null;
  reason?: string;
}

/**
 * Guard de publicação. Nível 3 bloqueia sem prazo; nível 2 até `expires_at`.
 * Strike revogado/julgado procedente-a-favor-do-autor nunca bloqueia.
 */
export function activePublishBlock(
  db: Database,
  userId: number,
  tenantId: string = TENANT,
  now: Date = new Date(),
): PublishBlock {
  const rows = db
    .prepare(
      `SELECT level, reason, expires_at FROM author_strikes
       WHERE tenant_id = ? AND user_id = ? AND status IN ('active','appealed','upheld')
         AND level >= 2 AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY level DESC, id DESC LIMIT 1`,
    )
    .get(tenantId, userId, iso(now)) as
    | { level: 2 | 3; reason: string; expires_at: string | null }
    | undefined;
  if (!rows) return { blocked: false };
  return {
    blocked: true,
    level: rows.level,
    until: rows.expires_at,
    reason: rows.reason,
  };
}

export function myStrikes(
  db: Database,
  userId: number,
  tenantId: string = TENANT,
  now: Date = new Date(),
) {
  const items = db
    .prepare(
      `SELECT s.id, s.level, s.kind, s.reason, s.coc_item, s.status, s.created_at, s.expires_at,
              (SELECT a.status FROM strike_appeals a WHERE a.strike_id = s.id ORDER BY a.id DESC LIMIT 1) AS appeal_status
       FROM author_strikes s WHERE s.tenant_id = ? AND s.user_id = ? ORDER BY s.id DESC`,
    )
    .all(tenantId, userId);
  return { items, block: activePublishBlock(db, userId, tenantId, now) };
}

// ───────────────────────── Recurso ─────────────────────────

export function appealStrike(
  db: Database,
  input: {
    tenantId?: string;
    strikeId: number;
    userId: number;
    text: string;
    now?: Date;
  },
): { id: number } {
  const now = input.now ?? new Date();
  const tenantId = input.tenantId ?? TENANT;
  if (input.text.trim().length < MIN_APPEAL_TEXT)
    throw new ModerationError(422, "text-too-short");
  return db.transaction(() => {
    // IDOR: strike alheio é "não encontrado", nunca "proibido".
    const s = db
      .prepare(
        `SELECT id, status FROM author_strikes WHERE id = ? AND tenant_id = ? AND user_id = ?`,
      )
      .get(input.strikeId, tenantId, input.userId) as
      | { id: number; status: StrikeStatus }
      | undefined;
    if (!s) throw new ModerationError(404, "not-found");
    if (s.status === "revoked" || s.status === "upheld")
      throw new ModerationError(409, "already-decided");
    const since = new Date(now.getTime() - DAY_MS);
    const used = (
      db
        .prepare(
          `SELECT COUNT(*) c FROM strike_appeals WHERE user_id = ? AND created_at >= ?`,
        )
        .get(input.userId, iso(since)) as { c: number }
    ).c;
    if (used >= APPEALS_PER_DAY)
      throw new ModerationError(429, "appeal-rate-limit");
    const info = db
      .prepare(
        `INSERT INTO strike_appeals (tenant_id, strike_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(tenantId, s.id, input.userId, input.text.trim(), iso(now));
    db.prepare(
      `UPDATE author_strikes SET status = 'appealed' WHERE id = ?`,
    ).run(s.id);
    auditEvent(db, {
      tenantId,
      actor: actorLabel(input.userId),
      action: "strike.appealed",
      target: `strike:${s.id}`,
    });
    return { id: Number(info.lastInsertRowid) };
  })();
}

export function listStrikes(
  db: Database,
  q: { tenantId?: string; level?: number; status?: string },
) {
  const where = ["s.tenant_id = ?"];
  const args: (string | number)[] = [q.tenantId ?? TENANT];
  if (q.level) {
    where.push("s.level = ?");
    args.push(q.level);
  }
  if (q.status) {
    where.push("s.status = ?");
    args.push(q.status);
  }
  return db
    .prepare(
      `SELECT s.id, s.user_id, s.level, s.kind, s.reason, s.coc_item, s.status, s.created_at,
              s.target_type, s.target_id,
              (SELECT a.text FROM strike_appeals a WHERE a.strike_id = s.id ORDER BY a.id DESC LIMIT 1) AS appeal_text,
              CASE WHEN s.level = 3 THEN 'ezequias' ELSE NULL END AS assigned_hint
       FROM author_strikes s WHERE ${where.join(" AND ")}
       ORDER BY (s.status = 'appealed') DESC, s.id DESC LIMIT 200`,
    )
    .all(...args);
}

/** Decisão do recurso — SÓ admin. Revogar restaura o conteúdo e zera o strike. */
export function decideStrike(
  db: Database,
  input: {
    tenantId?: string;
    strikeId: number;
    actorId: number;
    decision: "mantido" | "revogado";
    note: string;
    now?: Date;
  },
): { status: StrikeStatus } {
  const now = input.now ?? new Date();
  const tenantId = input.tenantId ?? TENANT;
  if (input.note.trim().length < MIN_DECISION_NOTE)
    throw new ModerationError(422, "note-too-short");
  return db.transaction(() => {
    if (!hasRole(db, input.actorId, tenantId, "admin"))
      throw new ModerationError(403, "forbidden");
    const s = db
      .prepare(`SELECT * FROM author_strikes WHERE id = ? AND tenant_id = ?`)
      .get(input.strikeId, tenantId) as StrikeRow | undefined;
    if (!s) throw new ModerationError(404, "not-found");
    if (s.status === "revoked" || s.status === "upheld")
      throw new ModerationError(409, "already-decided");

    const status: StrikeStatus =
      input.decision === "revogado" ? "revoked" : "upheld";
    db.prepare(
      `UPDATE author_strikes SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`,
    ).run(status, input.actorId, iso(now), input.note, s.id);
    db.prepare(
      `UPDATE strike_appeals SET status = 'decided', decision = ?, decided_by = ?, decided_at = ?, note = ?
       WHERE strike_id = ? AND status = 'open'`,
    ).run(input.decision, input.actorId, iso(now), input.note, s.id);

    if (status === "revoked" && s.target_type && s.target_id) {
      const table =
        s.target_type === "collection"
          ? "custom_collections"
          : s.target_type === "music"
            ? "custom_musics"
            : null;
      const pk = s.target_type === "collection" ? "id_collection" : "id_music";
      if (table)
        db.prepare(
          `UPDATE ${table} SET moderation_state = 'ativo', moderation_reason = NULL, moderation_by = ?, moderation_at = ? WHERE ${pk} = ?`,
        ).run(input.actorId, iso(now), s.target_id);
    }
    notify(
      db,
      s.user_id,
      "moderation_appeal_decided",
      status === "revoked"
        ? "Seu recurso foi aceito"
        : "Seu recurso foi analisado",
      status === "revoked"
        ? `Revogamos o strike e liberamos a publicação. ${input.note}`
        : `Mantivemos a decisão. ${input.note}`,
    );
    auditEvent(db, {
      tenantId,
      actor: actorLabel(input.actorId),
      action: `strike.${status}`,
      target: `strike:${s.id}`,
      after: { decision: input.decision },
    });
    return { status };
  })();
}

// ───────────────────────── Má-fé (RF-4.4) ─────────────────────────

/** Admin sozinho OU 2 GMs distintos efetivam; 1 GM fica pendente (202). */
export function flagBadFaith(
  db: Database,
  input: {
    tenantId?: string;
    reportId: number;
    actorId: number;
    note: string;
    now?: Date;
  },
): { effective: boolean } {
  const now = input.now ?? new Date();
  const tenantId = input.tenantId ?? TENANT;
  if (input.note.trim().length < MIN_DECISION_NOTE)
    throw new ModerationError(422, "note-too-short");
  return db.transaction(() => {
    const isAdmin = hasRole(db, input.actorId, tenantId, "admin");
    const isGm = hasRole(db, input.actorId, tenantId, "gm");
    if (!isAdmin && !isGm) throw new ModerationError(403, "forbidden");
    const rep = db
      .prepare(
        `SELECT id, reporter_id, status, target_type, target_id FROM content_reports WHERE id = ? AND tenant_id = ?`,
      )
      .get(input.reportId, tenantId) as
      | {
          id: number;
          reporter_id: number;
          status: string;
          target_type: string;
          target_id: number;
        }
      | undefined;
    if (!rep) throw new ModerationError(404, "not-found");
    if (rep.status === "ma_fe")
      throw new ModerationError(409, "already-decided");

    db.prepare(
      `INSERT OR IGNORE INTO bad_faith_flags (tenant_id, report_id, flagged_by, note, created_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(tenantId, rep.id, input.actorId, input.note, iso(now));
    const distinct = (
      db
        .prepare(
          `SELECT COUNT(DISTINCT flagged_by) c FROM bad_faith_flags WHERE report_id = ?`,
        )
        .get(rep.id) as { c: number }
    ).c;
    if (!isAdmin && distinct < 2) return { effective: false };

    db.prepare(
      `UPDATE content_reports SET status = 'ma_fe', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`,
    ).run(input.actorId, iso(now), input.note, rep.id);
    issueStrike(db, {
      tenantId,
      userId: rep.reporter_id,
      kind: "bad_faith",
      reason: "Report considerado de má-fé pela moderação.",
      cocItem: null,
      targetType: rep.target_type,
      targetId: rep.target_id,
      now,
    });
    auditEvent(db, {
      tenantId,
      actor: actorLabel(input.actorId),
      action: "report.bad_faith",
      target: `report:${rep.id}`,
    });
    return { effective: true };
  })();
}
