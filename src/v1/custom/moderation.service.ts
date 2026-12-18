/**
 * F5-1/F5-2 — reports, casos e limiar (SPEC-F5 RF-1.x; PLAN A1/A2).
 * `moderation_cases.hidden` é a ÚNICA fonte de ocultação por report;
 * `moderation_state='desativado'` é a ocultação da moderação (admin/parecer).
 */
import type { Database } from "better-sqlite3";
import { isCocItem, SUGGESTED_COC } from "./coc-items.js";
import { actorLabel, auditEvent, hasRole } from "./community-roles.service.js";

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

/** D1: alvo visível ao público (não oculto por report nem desativado). */
export function isVisible(
  db: Database,
  type: "collection" | "music",
  id: number,
): boolean {
  const table = type === "collection" ? "custom_collections" : "custom_musics";
  const pk = type === "collection" ? "id_collection" : "id_music";
  return !!db
    .prepare(
      `SELECT 1 FROM ${table} t WHERE t.${pk} = ? AND ${visibleFilter(type, "t")}`,
    )
    .get(id);
}

/**
 * D1: viewer pode ler a música (detalhe/letras)? Dono da música ou da coletânea
 * sempre; demais só se música E coletânea estão visíveis.
 */
export function canViewMusic(
  db: Database,
  musicId: number,
  viewerId: number | undefined,
): boolean {
  const row = db
    .prepare(
      `SELECT cm.owner_id AS m_owner, cm.id_collection AS col, cc.owner_id AS c_owner
       FROM custom_musics cm
       JOIN custom_collections cc ON cc.id_collection = cm.id_collection
       WHERE cm.id_music = ?`,
    )
    .get(musicId) as
    | { m_owner: number | null; col: number; c_owner: number | null }
    | undefined;
  if (!row) return false;
  if (
    viewerId !== undefined &&
    (row.m_owner === viewerId || row.c_owner === viewerId)
  )
    return true;
  return (
    isVisible(db, "music", musicId) && isVisible(db, "collection", row.col)
  );
}

// ───────────────────────── A2: fila, detalhe, parecer ─────────────────────────

export const MIN_NOTE = 20;

export type Decision = "mantido" | "removido";
export type CaseStatus =
  | "open"
  | "aguardando_segundo_parecer"
  | "escalado_admin"
  | "mantido"
  | "removido";

interface CaseRow {
  id: number;
  tenant_id: string;
  target_type: TargetType;
  target_id: number;
  priority: "grave" | "tres" | "leve";
  status: CaseStatus;
  hidden: number;
  opened_at: string;
  due_at: string;
  decided_at: string | null;
}

const PRIORITY_RANK = `CASE priority WHEN 'grave' THEN 0 WHEN 'tres' THEN 1 ELSE 2 END`;
const ACTIVE = `('open','aguardando_segundo_parecer','escalado_admin')`;

export function getCase(
  db: Database,
  id: number,
  tenantId: string,
): CaseRow | undefined {
  return db
    .prepare(`SELECT * FROM moderation_cases WHERE id = ? AND tenant_id = ?`)
    .get(id, tenantId) as CaseRow | undefined;
}

/** Impedido = autor do alvo ou QUALQUER reportante do caso (§4). */
export function isConflicted(
  db: Database,
  kase: CaseRow,
  userId: number,
): boolean {
  const target = resolveTarget(
    db,
    kase.target_type,
    kase.target_id,
    kase.tenant_id,
  );
  if (target?.ownerId === userId) return true;
  return !!db
    .prepare(
      `SELECT 1 FROM content_reports WHERE case_id = ? AND reporter_id = ? LIMIT 1`,
    )
    .get(kase.id, userId);
}

export interface QueueQuery {
  tenantId: string;
  type?: TargetType;
  category?: Category;
  cursor?: string | null;
  limit?: number;
  now?: Date;
}

/** Cursor opaco = base64(rank|opened_at|id) — estável sob inserções. */
function encodeCursor(rank: number, openedAt: string, id: number): string {
  return Buffer.from(`${rank}|${openedAt}|${id}`).toString("base64url");
}
function decodeCursor(
  c: string,
): { rank: number; openedAt: string; id: number } | null {
  try {
    const [r, o, i] = Buffer.from(c, "base64url").toString().split("|");
    if (r === undefined || o === undefined || i === undefined) return null;
    const rank = Number(r);
    const id = Number(i);
    return Number.isInteger(rank) && Number.isInteger(id)
      ? { rank, openedAt: o, id }
      : null;
  } catch {
    return null;
  }
}

export function listQueue(db: Database, q: QueueQuery) {
  const now = q.now ?? new Date();
  const limit = Math.min(100, Math.max(1, q.limit ?? 25));
  const where = [`tenant_id = ?`, `status IN ${ACTIVE}`];
  const params: unknown[] = [q.tenantId];
  if (q.type) {
    where.push(`target_type = ?`);
    params.push(q.type);
  }
  if (q.category) {
    where.push(
      `EXISTS (SELECT 1 FROM content_reports r WHERE r.case_id = moderation_cases.id AND r.category = ?)`,
    );
    params.push(q.category);
  }
  const base = where.join(" AND ");
  const total = (
    db
      .prepare(`SELECT COUNT(*) c FROM moderation_cases WHERE ${base}`)
      .get(...params) as {
      c: number;
    }
  ).c;
  const oldest = db
    .prepare(`SELECT MIN(opened_at) o FROM moderation_cases WHERE ${base}`)
    .get(...params) as { o: string | null };

  const cur = q.cursor ? decodeCursor(q.cursor) : null;
  const pageWhere = cur
    ? `${base} AND (${PRIORITY_RANK} > ? OR (${PRIORITY_RANK} = ? AND (opened_at > ? OR (opened_at = ? AND id > ?))))`
    : base;
  const pageParams = cur
    ? [...params, cur.rank, cur.rank, cur.openedAt, cur.openedAt, cur.id]
    : params;
  const rows = db
    .prepare(
      `SELECT *, ${PRIORITY_RANK} AS rank FROM moderation_cases WHERE ${pageWhere}
       ORDER BY rank ASC, opened_at ASC, id ASC LIMIT ?`,
    )
    .all(...pageParams, limit + 1) as (CaseRow & { rank: number })[];
  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      id: r.id,
      target_type: r.target_type,
      target_id: r.target_id,
      priority: r.priority,
      status: r.status,
      hidden: r.hidden === 1,
      opened_at: r.opened_at,
      due_at: r.due_at,
      overdue: Date.parse(r.due_at) < now.getTime(),
      reports_count: (
        db
          .prepare(`SELECT COUNT(*) c FROM content_reports WHERE case_id = ?`)
          .get(r.id) as {
          c: number;
        }
      ).c,
    })),
    count: total,
    oldest_age_days: oldest.o
      ? Math.floor((now.getTime() - Date.parse(oldest.o)) / DAY_MS)
      : 0,
    next_cursor:
      more && last ? encodeCursor(last.rank, last.opened_at, last.id) : null,
  };
}

export function caseDetail(db: Database, kase: CaseRow) {
  const target = resolveTarget(
    db,
    kase.target_type,
    kase.target_id,
    kase.tenant_id,
  );
  const preview = (() => {
    if (kase.target_type === "collection") {
      return db
        .prepare(
          `SELECT id_collection AS id, name, description, author_name, visibility, moderation_state
           FROM custom_collections WHERE id_collection = ?`,
        )
        .get(kase.target_id);
    }
    if (kase.target_type === "music") {
      return db
        .prepare(
          `SELECT id_music AS id, name, lyric, moderation_state FROM custom_musics WHERE id_music = ?`,
        )
        .get(kase.target_id);
    }
    return db
      .prepare(
        `SELECT id, music_id, lyrics, status FROM custom_edits WHERE id = ?`,
      )
      .get(kase.target_id);
  })();
  const reports = db
    .prepare(
      `SELECT reporter_id, category, reason, status, created_at FROM content_reports
       WHERE case_id = ? ORDER BY id`,
    )
    .all(kase.id) as { category: string }[];
  const opinions = db
    .prepare(
      `SELECT gm_user_id, decision, coc_item, note, created_at FROM moderation_opinions
       WHERE case_id = ? ORDER BY id`,
    )
    .all(kase.id);
  const ownerId = target?.ownerId ?? null;
  const strikes =
    ownerId === null
      ? 0
      : tableExists(db, "author_strikes")
        ? (
            db
              .prepare(
                `SELECT COUNT(*) c FROM author_strikes WHERE user_id = ? AND status <> 'revoked'`,
              )
              .get(ownerId) as { c: number }
          ).c
        : 0;
  const removed =
    ownerId === null
      ? 0
      : (
          db
            .prepare(
              `SELECT COUNT(*) c FROM moderation_cases mc
             JOIN custom_collections cc ON mc.target_type='collection' AND cc.id_collection = mc.target_id
             WHERE mc.status = 'removido' AND cc.owner_id = ?`,
            )
            .get(ownerId) as { c: number }
        ).c;
  const firstCategory =
    (reports[0] as { category: string } | undefined)?.category ?? "outro";
  const graveCat = (reports as { category: string }[]).find((r) =>
    isGrave(r.category),
  )?.category;
  return {
    id: kase.id,
    target: { type: kase.target_type, id: kase.target_id, preview },
    priority: kase.priority,
    status: kase.status,
    hidden: kase.hidden === 1,
    opened_at: kase.opened_at,
    due_at: kase.due_at,
    reports,
    opinions,
    author_history: { user_id: ownerId, strikes, removed_items: removed },
    suggested_coc_item: SUGGESTED_COC[graveCat ?? firstCategory] ?? "1.6",
  };
}

function tableExists(db: Database, name: string): boolean {
  return !!db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?`)
    .get(name);
}

const MSG = {
  // TODO BD-5: copy provisória (tom final é do Rafael).
  kept: (note: string) =>
    `Analisamos o conteúdo que você reportou e decidimos mantê-lo. Explicação da moderação: ${note}`,
  removed: (coc: string, note: string) =>
    `Seu conteúdo foi removido pela moderação (Código de Conduta, item ${coc}). Motivo: ${note}. Você pode recorrer em "Minha área" → Strikes.`,
};

function notifyTx(
  db: Database,
  userId: number,
  type: string,
  title: string,
  body: string,
): void {
  db.prepare(
    `INSERT INTO user_notifications (user_id, type, title, body) VALUES (?, ?, ?, ?)`,
  ).run(userId, type, title, body);
}

export interface DecideInput {
  tenantId: string;
  caseId: number;
  actorId: number;
  decision: Decision;
  note: string;
  cocItem: string;
  now?: Date;
}

/**
 * Parecer (RF-2.3/2.4). Tudo na MESMA transação: opinião + status do caso +
 * estado do alvo + notificação + audit_events (+ strike via hook de A4).
 * Hook `onRemoved` é injetado por strikes.service (A4) — default no-op.
 */
export type RemovedHook = (
  db: Database,
  args: {
    caseId: number;
    authorId: number;
    cocItem: string;
    note: string;
    now: Date;
  },
) => void;
let onRemoved: RemovedHook = () => {};
export function setRemovedHook(h: RemovedHook): void {
  onRemoved = h;
}

export function decideCase(
  db: Database,
  input: DecideInput,
): { status: CaseStatus } {
  const now = input.now ?? new Date();
  if (input.note.trim().length < MIN_NOTE)
    throw new ModerationError(422, "note-too-short");
  if (!isCocItem(input.cocItem))
    throw new ModerationError(422, "invalid-coc-item");

  const tx = db.transaction((): { status: CaseStatus } => {
    const kase = getCase(db, input.caseId, input.tenantId);
    if (!kase) throw new ModerationError(404, "not-found");
    if (kase.status === "mantido" || kase.status === "removido") {
      throw new ModerationError(409, "already-decided");
    }
    const isAdmin = hasRole(db, input.actorId, input.tenantId, "admin");
    const isGm = hasRole(db, input.actorId, input.tenantId, "gm");
    if (!isAdmin && !isGm) throw new ModerationError(403, "forbidden");

    if (isConflicted(db, kase, input.actorId)) {
      auditEvent(db, {
        tenantId: input.tenantId,
        actor: actorLabel(input.actorId),
        action: "moderation.conflict_of_interest",
        target: `case:${kase.id}`,
      });
      // grava antes de lançar: o throw reverte a tx, então o audit é gravado fora (ver wrapper).
      throw new ConflictOfInterest();
    }
    // escalado ao admin: só admin decide
    if (kase.status === "escalado_admin" && !isAdmin) {
      throw new ModerationError(403, "admin-only");
    }

    const prior = db
      .prepare(
        `SELECT decision FROM moderation_opinions WHERE case_id = ? AND gm_user_id = ?`,
      )
      .get(kase.id, input.actorId);
    if (prior) throw new ModerationError(409, "already-opined");

    db.prepare(
      `INSERT INTO moderation_opinions (case_id, gm_user_id, decision, coc_item, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      kase.id,
      input.actorId,
      input.decision,
      input.cocItem,
      input.note,
      now.toISOString(),
    );

    const grave = hasGraveReport(db, kase.id);
    const opinions = db
      .prepare(
        `SELECT o.decision, o.gm_user_id FROM moderation_opinions o WHERE o.case_id = ? ORDER BY o.id`,
      )
      .all(kase.id) as { decision: Decision; gm_user_id: number }[];

    let final: CaseStatus;
    if (isAdmin) {
      final = input.decision; // admin decide sozinho (inclusive grave e divergência)
    } else if (input.decision === "mantido") {
      // Ressalva 2 do PLAN: 1 GM basta para "mantido"; mas se já há parecer de remoção em caso grave → diverge.
      const removedBefore = opinions.filter(
        (o) => o.decision === "removido" && o.gm_user_id !== input.actorId,
      ).length;
      final = grave && removedBefore > 0 ? "escalado_admin" : "mantido";
    } else if (!grave) {
      final = "removido"; // leve: 1 GM basta
    } else {
      const removedN = new Set(
        opinions
          .filter((o) => o.decision === "removido")
          .map((o) => o.gm_user_id),
      ).size;
      const keptByOther = opinions.some(
        (o) => o.decision === "mantido" && o.gm_user_id !== input.actorId,
      );
      final = keptByOther
        ? "escalado_admin"
        : removedN >= 2
          ? "removido"
          : "aguardando_segundo_parecer";
    }

    const closing = final === "mantido" || final === "removido";
    db.prepare(
      `UPDATE moderation_cases SET status = ?, hidden = ?, decided_at = ? WHERE id = ?`,
    ).run(
      final,
      closing ? (final === "removido" ? 1 : 0) : 1,
      closing ? now.toISOString() : null,
      kase.id,
    );
    // casos pendentes continuam ocultos; leve em avaliação (open) só chega aqui via decide
    if (closing) {
      db.prepare(
        `UPDATE content_reports SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE case_id = ? AND status = 'open'`,
      ).run(final, input.actorId, now.toISOString(), input.note, kase.id);
      applyOutcome(db, kase, final, input, now);
    }

    auditEvent(db, {
      tenantId: input.tenantId,
      actor: actorLabel(input.actorId),
      action: "moderation.decided",
      target: `case:${kase.id}`,
      before: { status: kase.status, hidden: kase.hidden === 1 },
      after: {
        status: final,
        decision: input.decision,
        coc_item: input.cocItem,
        target: `${kase.target_type}:${kase.target_id}`,
      },
    });
    return { status: final };
  });

  try {
    return tx();
  } catch (e) {
    if (e instanceof ConflictOfInterest) {
      // a tx foi revertida; o impedimento precisa ficar auditado → grava fora dela.
      auditEvent(db, {
        tenantId: input.tenantId,
        actor: actorLabel(input.actorId),
        action: "moderation.conflict_of_interest",
        target: `case:${input.caseId}`,
      });
      throw new ModerationError(403, "conflict-of-interest");
    }
    throw e;
  }
}

class ConflictOfInterest extends Error {}

function hasGraveReport(db: Database, caseId: number): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM content_reports WHERE case_id = ?
       AND category IN ('doutrina','improprio','copyright') LIMIT 1`,
    )
    .get(caseId);
}

function applyOutcome(
  db: Database,
  kase: CaseRow,
  final: "mantido" | "removido" | CaseStatus,
  input: DecideInput,
  now: Date,
): void {
  const target = resolveTarget(
    db,
    kase.target_type,
    kase.target_id,
    kase.tenant_id,
  );
  if (final === "mantido") {
    const reporters = db
      .prepare(
        `SELECT DISTINCT reporter_id FROM content_reports WHERE case_id = ?`,
      )
      .all(kase.id) as { reporter_id: number }[];
    for (const r of reporters) {
      notifyTx(
        db,
        r.reporter_id,
        "moderation_report_kept",
        "Seu report foi analisado",
        MSG.kept(input.note),
      );
    }
    return;
  }
  // removido: alvo desativado (visível ao dono) + notificação + strike (hook A4)
  if (kase.target_type === "collection" || kase.target_type === "music") {
    const t =
      kase.target_type === "collection"
        ? "custom_collections"
        : "custom_musics";
    const pk = kase.target_type === "collection" ? "id_collection" : "id_music";
    db.prepare(
      `UPDATE ${t} SET moderation_state = 'desativado', moderation_reason = ?, moderation_by = ?, moderation_at = ? WHERE ${pk} = ?`,
    ).run(input.note, input.actorId, now.toISOString(), kase.target_id);
  } else {
    db.prepare(
      `UPDATE custom_edits SET status = 'rejected', reason = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'published'`,
    ).run(input.note, input.actorId, now.toISOString(), kase.target_id);
  }
  if (target?.ownerId != null) {
    notifyTx(
      db,
      target.ownerId,
      "moderation_content_removed",
      "Seu conteúdo foi removido",
      MSG.removed(input.cocItem, input.note),
    );
    onRemoved(db, {
      caseId: kase.id,
      authorId: target.ownerId,
      cocItem: input.cocItem,
      note: input.note,
      now,
    });
  }
}

export function myOpinions(db: Database, userId: number, tenantId: string) {
  return (
    db
      .prepare(
        `SELECT o.case_id, o.decision AS my_decision, o.coc_item, o.note, o.created_at,
                c.status AS final_status, c.target_type, c.target_id
         FROM moderation_opinions o JOIN moderation_cases c ON c.id = o.case_id
         WHERE o.gm_user_id = ? AND c.tenant_id = ? ORDER BY o.id DESC LIMIT 100`,
      )
      .all(userId, tenantId) as {
      case_id: number;
      my_decision: Decision;
      final_status: CaseStatus;
      coc_item: string;
      note: string;
      created_at: string;
      target_type: string;
      target_id: number;
    }[]
  ).map((r) => ({
    ...r,
    diverged:
      (r.final_status === "mantido" || r.final_status === "removido") &&
      r.final_status !== r.my_decision,
  }));
}

// ───────────────────────── A3: gestão de conteúdo (admin) ─────────────────────────

export const MAX_BATCH = 50;
export const MIN_STATE_REASON = 10;
export type ModerationState = "ativo" | "desativado";

export interface SetStateInput {
  tenantId: string;
  actorId: number;
  items: { type: "collection" | "music"; id: number }[];
  state: ModerationState;
  reason: string;
  now?: Date;
}

/**
 * Ativa/desativa N itens (≤ 50) numa transação: qualquer item ausente/de outro
 * tenant reverte o lote inteiro (404). Autor notificado; 1 audit_event por item.
 */
export function setModerationState(db: Database, input: SetStateInput): number {
  const now = input.now ?? new Date();
  if (input.items.length === 0 || input.items.length > MAX_BATCH) {
    throw new ModerationError(422, "invalid-batch");
  }
  if (input.reason.trim().length < MIN_STATE_REASON) {
    throw new ModerationError(422, "reason-too-short");
  }
  const tx = db.transaction(() => {
    let updated = 0;
    for (const it of input.items) {
      const target = resolveTarget(db, it.type, it.id, input.tenantId);
      if (!target) throw new ModerationError(404, "not-found");
      const t =
        it.type === "collection" ? "custom_collections" : "custom_musics";
      const pk = it.type === "collection" ? "id_collection" : "id_music";
      const before = db
        .prepare(
          `SELECT moderation_state AS state, moderation_reason AS reason FROM ${t} WHERE ${pk} = ?`,
        )
        .get(it.id) as { state: string; reason: string | null };
      db.prepare(
        `UPDATE ${t} SET moderation_state = ?, moderation_reason = ?, moderation_by = ?, moderation_at = ? WHERE ${pk} = ?`,
      ).run(
        input.state,
        input.state === "desativado" ? input.reason : null,
        input.actorId,
        now.toISOString(),
        it.id,
      );
      auditEvent(db, {
        tenantId: input.tenantId,
        actor: actorLabel(input.actorId),
        action: "content.moderation_state",
        target: `${it.type}:${it.id}`,
        before,
        after: { state: input.state, reason: input.reason },
      });
      if (input.state === "desativado" && target.ownerId != null) {
        notifyTx(
          db,
          target.ownerId,
          "moderation_content_disabled",
          "Seu conteúdo foi desativado pela moderação",
          // TODO BD-5: copy provisória.
          `Seu conteúdo foi desativado pela moderação. Motivo: ${input.reason}. Você ainda o vê na sua área e pode recorrer.`,
        );
      }
      updated += 1;
    }
    return updated;
  });
  return tx();
}

export function contentAudit(
  db: Database,
  tenantId: string,
  opts: { limit?: number } = {},
) {
  return db
    .prepare(
      `SELECT id, created_at, actor, action, target, before_json, after_json FROM audit_events
       WHERE tenant_id = ? AND action IN ('content.moderation_state','moderation.decided','community_role.granted','community_role.revoked','community_role.paused','community_role.renewed','community_role.expired')
       ORDER BY id DESC LIMIT ?`,
    )
    .all(tenantId, Math.min(1000, opts.limit ?? 200)) as {
    id: number;
    created_at: string;
    actor: string;
    action: string;
    target: string;
    before_json: string | null;
    after_json: string | null;
  }[];
}

const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? "" : String(v);
  // neutraliza injeção de fórmula em planilhas (=,+,-,@)
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function auditToCsv(rows: ReturnType<typeof contentAudit>): string {
  const head = "id,created_at,actor,action,target,before,after";
  const body = rows.map((r) =>
    [
      r.id,
      r.created_at,
      r.actor,
      r.action,
      r.target,
      r.before_json,
      r.after_json,
    ]
      .map(csvCell)
      .join(","),
  );
  return [head, ...body].join("\n");
}
