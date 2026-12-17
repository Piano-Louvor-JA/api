/**
 * Editas da Comunidade — service (SPEC piano-community-edits v1.0).
 * Fila de correções de letra/timing sobre músicas oficiais.
 * GM role: F5-0 trocou a fonte de custom_users.is_gm para community_roles
 * (SPEC-F5 §4) sem tocar endpoints (RF-07).
 */
import type { Database } from "better-sqlite3";
import { hasRole } from "./community-roles.service.js";
import { baseHash, parseSlides, type Slide } from "./edits-validate.js";
import { sendEmail } from "./mail.service.js";
import { notify } from "./promotion.service.js";
import { creditPoints } from "./ranking.service.js";

// ponytail: BD-1 pendente (Rafael) — trocar o valor aqui; reason reusa 'weekly_task' (CHECK de contrib_points).
export const EDIT_APPROVED_POINTS = 20;
export const DEFAULT_OTHERS_REASON = "Outra correção equivalente foi escolhida";
export const MIN_REJECT_REASON = 10;
export const EDIT_DAILY_LIMIT = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export type EditStatus = "published" | "approved" | "rejected";

/** F5-0: fonte de poder = community_roles (gm|admin ativos). is_gm é só legado migrado. */
export function isConcilioMember(
  db: Database,
  userId: number,
  tenantId = "piano",
): boolean {
  return hasRole(db, userId, tenantId, "gm", "admin");
}

export interface EditRow {
  id: number;
  client_uuid: string;
  music_id: number;
  author_user_id: number;
  status: EditStatus;
  lyrics: string | null;
  timing: string | null;
  reason: string | null;
  decided_by: number | null;
  decided_at: string | null;
  created_at: string;
  updated_at_ms: number;
  tenant_id?: string;
  base_hash?: string | null;
  promoted_to_catalog?: number;
  merged_by_concilio?: number;
  submitted_at_ms?: number | null;
}

export class EditError extends Error {
  constructor(
    public readonly status: 403 | 404 | 422 | 429,
    message: string,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

/** Legado v1.0: JSON válido de estrofes sem `lyric` (ex.: `[{text,timing}]`) segue aceito. */
function isLegacyLyrics(raw: string): boolean {
  try {
    const d = JSON.parse(raw) as unknown;
    return (
      Array.isArray(d) &&
      d.length > 0 &&
      d.every(
        (i) =>
          typeof i === "object" && i !== null && !("lyric" in (i as object)),
      ) &&
      Buffer.byteLength(raw, "utf8") <= 100_000
    );
  } catch {
    return false;
  }
}

function logSubmission(
  db: Database,
  tenantId: string,
  authorId: number,
  at: number,
): void {
  db.prepare(
    `INSERT INTO custom_edit_submissions (tenant_id, author_user_id, submitted_at_ms) VALUES (?, ?, ?)`,
  ).run(tenantId, authorId, at);
}

export function publishEdit(
  db: Database,
  params: {
    clientUuid: string;
    musicId: number;
    authorId: number;
    tenantId: string;
    lyrics?: string | null;
    timing?: string | null;
    baseHash?: string | null;
    merged?: boolean;
  },
): { id: number; status: EditStatus } {
  const now = Date.now();
  const nowIso = new Date().toISOString();
  const existing = db
    .prepare(
      `SELECT id, client_uuid FROM custom_edits WHERE music_id = ? AND author_user_id = ? AND tenant_id = ? AND status = 'published'`,
    )
    .get(params.musicId, params.authorId, params.tenantId) as
    | { id: number; client_uuid: string }
    | undefined;

  // O hash de conteúdo pode ser igual para autores distintos. Só o retry do
  // mesmo autor no mesmo tenant reutiliza a contribuição já publicada.
  const byUuid = db
    .prepare(
      `SELECT id, status FROM custom_edits WHERE client_uuid = ? AND tenant_id = ? AND author_user_id = ?`,
    )
    .get(params.clientUuid, params.tenantId, params.authorId) as
    | { id: number; status: EditStatus }
    | undefined;
  if (byUuid) return { id: byUuid.id, status: byUuid.status };

  // Validação server-side (RF-8): estrofes, música oficial, rate-limit.
  if (params.lyrics) {
    const parsed = parseSlides(params.lyrics);
    // Legado v1.0 ({text,timing}) continua aceito: só valida o formato novo
    // quando o JSON declara `lyric`; JSON quebrado/estrutura nova inválida → 422.
    if (!parsed.ok && !isLegacyLyrics(params.lyrics))
      throw new EditError(422, "invalid slides");
  }
  const music = db
    .prepare(`SELECT 1 FROM musics WHERE id_music = ?`)
    .get(params.musicId);
  if (!music) throw new EditError(422, "unknown music");
  const recent = db
    .prepare(
      `SELECT MIN(submitted_at_ms) AS oldest, COUNT(*) AS n FROM custom_edit_submissions
       WHERE tenant_id = ? AND author_user_id = ? AND submitted_at_ms > ?`,
    )
    .get(params.tenantId, params.authorId, now - DAY_MS) as {
    oldest: number | null;
    n: number;
  };
  if (recent.n >= EDIT_DAILY_LIMIT) {
    const wait = Math.ceil(((recent.oldest ?? now) + DAY_MS - now) / 1000);
    throw new EditError(429, "rate limit", Math.max(wait, 1));
  }
  const merged =
    params.merged && isConcilioMember(db, params.authorId, params.tenantId)
      ? 1
      : 0;

  if (existing) {
    // RF-04: novo publish do mesmo autor/música substitui o pending anterior.
    db.prepare(
      `UPDATE custom_edits SET client_uuid = ?, lyrics = ?, timing = ?, base_hash = ?, merged_by_concilio = ?, submitted_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
    ).run(
      params.clientUuid,
      params.lyrics ?? null,
      params.timing ?? null,
      params.baseHash ?? null,
      merged,
      now,
      now,
      existing.id,
    );
    logSubmission(db, params.tenantId, params.authorId, now);
    return { id: existing.id, status: "published" };
  }

  const res = db
    .prepare(
      `INSERT INTO custom_edits (client_uuid, music_id, author_user_id, tenant_id, status, lyrics, timing, base_hash, merged_by_concilio, submitted_at_ms, created_at, updated_at_ms)
       VALUES (?, ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.clientUuid,
      params.musicId,
      params.authorId,
      params.tenantId,
      params.lyrics ?? null,
      params.timing ?? null,
      params.baseHash ?? null,
      merged,
      now,
      nowIso,
      now,
    );
  logSubmission(db, params.tenantId, params.authorId, now);
  return { id: Number(res.lastInsertRowid), status: "published" };
}

export function decideEdit(
  db: Database,
  params: {
    editId: number;
    gmId: number;
    tenantId: string;
    decision: "approved" | "rejected";
    reason?: string;
    othersReason?: string;
  },
): EditRow | null {
  const reason = params.reason?.trim();
  if (
    params.decision === "rejected" &&
    (reason?.length ?? 0) < MIN_REJECT_REASON
  ) {
    throw new EditError(
      422,
      `reject requires a public reason (min ${MIN_REJECT_REASON} chars)`,
    );
  }
  const target = db
    .prepare(
      `SELECT * FROM custom_edits WHERE id = ? AND tenant_id = ? AND status = 'published'`,
    )
    .get(params.editId, params.tenantId) as EditRow | undefined;
  if (!target) return null;
  // Autor ≠ decisor, salvo edit fundido pelo concilio (403 antes de qualquer UPDATE).
  if (target.author_user_id === params.gmId && !target.merged_by_concilio)
    throw new EditError(403, "self-decision");

  const nowIso = new Date().toISOString();
  const othersReason = params.othersReason?.trim() || DEFAULT_OTHERS_REASON;
  const autoRejected: number[] = [];
  const tx = db.transaction(() => {
    const res = db
      .prepare(
        `UPDATE custom_edits SET status = ?, reason = ?, decided_by = ?, decided_at = ?, updated_at_ms = ?
         WHERE id = ? AND tenant_id = ? AND status = 'published'`,
      )
      .run(
        params.decision,
        params.reason ?? null,
        params.gmId,
        nowIso,
        Date.now(),
        params.editId,
        params.tenantId,
      );
    if (!res.changes) return false;
    if (params.decision === "approved") {
      const others = db
        .prepare(
          `SELECT id, author_user_id FROM custom_edits
           WHERE tenant_id = ? AND music_id = ? AND status = 'published' AND id != ?`,
        )
        .all(params.tenantId, target.music_id, params.editId) as {
        id: number;
        author_user_id: number;
      }[];
      const rej = db.prepare(
        `UPDATE custom_edits SET status = 'rejected', reason = ?, decided_by = ?, decided_at = ?, updated_at_ms = ? WHERE id = ?`,
      );
      for (const o of others) {
        rej.run(othersReason, params.gmId, nowIso, Date.now(), o.id);
        autoRejected.push(o.author_user_id);
      }
    }
    return true;
  });
  if (!tx()) return null;

  afterDecision(
    db,
    target,
    params.decision,
    params.reason,
    othersReason,
    autoRejected,
  );
  return db
    .prepare(`SELECT * FROM custom_edits WHERE id = ?`)
    .get(params.editId) as EditRow;
}

/** Efeitos best-effort pós-decisão: nunca derrubam a decisão já gravada. */
function afterDecision(
  db: Database,
  target: EditRow,
  decision: "approved" | "rejected",
  reason: string | undefined,
  othersReason: string,
  autoRejectedAuthors: number[],
): void {
  const mail = (to: string, subject: string, body: string) => {
    void sendEmail(to, subject, body, body).catch(() => undefined);
  };
  try {
    const music = db
      .prepare(`SELECT name FROM musics WHERE id_music = ?`)
      .get(target.music_id) as { name: string } | undefined;
    const name = music?.name ?? `#${target.music_id}`;
    const emailOf = (uid: number) =>
      (
        db
          .prepare(`SELECT email FROM custom_users WHERE id_user = ?`)
          .get(uid) as { email: string } | undefined
      )?.email ?? null;
    if (decision === "approved") {
      notify(
        db,
        target.author_user_id,
        "curation_approved",
        "Sua correção foi aprovada!",
        `Sua correção de "${name}" foi aprovada pelo concilio e já vale para a comunidade.`,
        emailOf(target.author_user_id),
        mail,
      );
      creditPoints(
        db,
        target.author_user_id,
        "weekly_task",
        target.id,
        1,
        EDIT_APPROVED_POINTS,
      );
      for (const uid of new Set(autoRejectedAuthors))
        notify(
          db,
          uid,
          "curation_rejected",
          "Sua correção não foi escolhida",
          `Sua correção de "${name}" não foi usada: ${othersReason}`,
          emailOf(uid),
          mail,
        );
    } else {
      notify(
        db,
        target.author_user_id,
        "curation_rejected",
        "Sua correção foi recusada",
        `Sua correção de "${name}" foi recusada: ${reason}`,
        emailOf(target.author_user_id),
        mail,
      );
    }
  } catch {
    // notificação/pontos são best-effort (PLAN §4): a decisão já vale.
  }
}

/** RF-05: histórico auditável — registra decisão numa linha append-only derivada do próprio registro. */
export function editHistory(
  db: Database,
  editId: number,
): { status: string; at: string; by: number | null }[] {
  const row = db
    .prepare(`SELECT * FROM custom_edits WHERE id = ?`)
    .get(editId) as EditRow | undefined;
  if (!row) return [];
  const history: { status: string; at: string; by: number | null }[] = [
    { status: "published", at: row.created_at, by: row.author_user_id },
  ];
  if (row.status !== "published" && row.decided_at) {
    history.push({
      status: row.status,
      at: row.decided_at,
      by: row.decided_by,
    });
  }
  return history;
}

/** RF-08: edits aprovados aplicáveis por cima do catálogo oficial. */
export function appliedEdits(
  db: Database,
  tenantId: string,
  musicIds: number[],
): {
  musicId: number;
  lyrics: string | null;
  timing: string | null;
  stale: boolean | null;
}[] {
  if (musicIds.length === 0) return [];
  const placeholders = musicIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT music_id, lyrics, timing, base_hash FROM custom_edits
       WHERE tenant_id = ? AND status = 'approved' AND music_id IN (${placeholders})
       ORDER BY updated_at_ms DESC`,
    )
    .all(tenantId, ...musicIds) as {
    music_id: number;
    lyrics: string | null;
    timing: string | null;
    base_hash: string | null;
  }[];
  // Um edit aplicado por música (o mais recente aprovado vence).
  const seen = new Set<number>();
  return rows
    .filter((r) =>
      seen.has(r.music_id) ? false : (seen.add(r.music_id), true),
    )
    .map((r) => ({
      musicId: r.music_id,
      lyrics: r.lyrics,
      timing: r.timing,
      stale: staleOf(db, r.music_id, r.base_hash),
    }));
}

// ── Catálogo: leitura pública, stale e promote (PLAN §3-A) ───────────────────

/** Estrofes da letra oficial (ordem) ou [] se a música não tem letra. */
function officialSlides(db: Database, musicId: number): Slide[] {
  const rows = db
    .prepare(
      `SELECT lyric, time FROM lyrics WHERE id_music = ? ORDER BY "order", id_lyric`,
    )
    .all(musicId) as { lyric: string; time: string | null }[];
  return rows.map((r, i) => ({
    lyric: r.lyric,
    time: timeToSeconds(r.time) ?? i,
  }));
}

function timeToSeconds(t: string | null): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$|^(\d{1,2}):(\d{2})$/.exec(
    (t ?? "").trim(),
  );
  if (!m) return null;
  if (m[4] !== undefined) return Number(m[4]) * 60 + Number(m[5]);
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** R1: base_hash ≠ hash atual da letra oficial; null se sem base_hash ou sem letra. */
export function staleOf(
  db: Database,
  musicId: number,
  storedHash: string | null | undefined,
): boolean | null {
  if (!storedHash) return null;
  const off = officialSlides(db, musicId);
  if (off.length === 0) return null;
  return baseHash(off.map((s) => s.lyric)) !== storedHash;
}

function proposedSlides(raw: string | null): Slide[] {
  if (!raw) return [];
  const p = parseSlides(raw);
  return p.ok ? p.slides : [];
}

function changedStanzas(official: Slide[], proposed: Slide[]): number {
  const n = Math.max(official.length, proposed.length);
  let diff = 0;
  for (let i = 0; i < n; i++)
    if (
      official[i]?.lyric.trim() !== proposed[i]?.lyric.trim() ||
      official[i]?.time !== proposed[i]?.time
    )
      diff++;
  return diff;
}

export function encodeCursor(updatedAtMs: number, id: number): string {
  return Buffer.from(`${updatedAtMs}:${id}`).toString("base64url");
}

export function decodeCursor(c: string): { ms: number; id: number } | null {
  const m = /^(\d+):(\d+)$/.exec(Buffer.from(c, "base64url").toString("utf8"));
  return m ? { ms: Number(m[1]), id: Number(m[2]) } : null;
}

export interface PublicEditItem {
  id: number;
  musicId: number;
  displayName: string;
  createdAt: string;
  changedStanzas: number;
  stale: boolean | null;
}

/** Lista pública (sem auth): só `published`, sem lyrics/timing completos nem e-mail. */
export function listPublicEdits(
  db: Database,
  p: {
    tenantId: string;
    limit: number;
    cursor?: { ms: number; id: number };
    musicId?: number;
  },
): { edits: PublicEditItem[]; nextCursor: string | null } {
  const rows = db
    .prepare(
      `SELECT e.id, e.music_id, e.lyrics, e.base_hash, e.created_at, e.updated_at_ms,
              COALESCE(NULLIF(TRIM(u.display_name), ''), 'Anônimo') AS display_name
       FROM custom_edits e LEFT JOIN custom_users u ON u.id_user = e.author_user_id
       WHERE e.tenant_id = @tenant AND e.status = 'published'
         AND (@music IS NULL OR e.music_id = @music)
         AND (@cms IS NULL OR e.updated_at_ms > @cms OR (e.updated_at_ms = @cms AND e.id > @cid))
       ORDER BY e.updated_at_ms ASC, e.id ASC LIMIT @lim`,
    )
    .all({
      tenant: p.tenantId,
      music: p.musicId ?? null,
      cms: p.cursor?.ms ?? null,
      cid: p.cursor?.id ?? null,
      lim: p.limit + 1,
    }) as {
    id: number;
    music_id: number;
    lyrics: string | null;
    base_hash: string | null;
    created_at: string;
    updated_at_ms: number;
    display_name: string;
  }[];
  const page = rows.slice(0, p.limit);
  const last = page[page.length - 1];
  return {
    edits: page.map((r) => ({
      id: r.id,
      musicId: r.music_id,
      displayName: r.display_name,
      createdAt: r.created_at,
      changedStanzas: changedStanzas(
        officialSlides(db, r.music_id),
        proposedSlides(r.lyrics),
      ),
      stale: staleOf(db, r.music_id, r.base_hash),
    })),
    nextCursor:
      rows.length > p.limit && last
        ? encodeCursor(last.updated_at_ms, last.id)
        : null,
  };
}

/** Detalhe público p/ diff: oficial × proposto; nunca e-mail. */
export function getPublicEdit(db: Database, tenantId: string, id: number) {
  const r = db
    .prepare(
      `SELECT e.*, COALESCE(NULLIF(TRIM(u.display_name), ''), 'Anônimo') AS display_name
       FROM custom_edits e LEFT JOIN custom_users u ON u.id_user = e.author_user_id
       WHERE e.id = ? AND e.tenant_id = ?`,
    )
    .get(id, tenantId) as (EditRow & { display_name: string }) | undefined;
  if (!r) return null;
  return {
    id: r.id,
    musicId: r.music_id,
    displayName: r.display_name,
    createdAt: r.created_at,
    status: r.status,
    reason: r.reason ?? undefined,
    stale: staleOf(db, r.music_id, r.base_hash),
    official: officialSlides(db, r.music_id),
    proposed: proposedSlides(r.lyrics),
  };
}

/** Marca/desmarca promoção ao catálogo. Não toca musics/lyrics (só flag). */
export function promoteEdit(
  db: Database,
  tenantId: string,
  id: number,
  promoted: boolean,
): boolean {
  return (
    db
      .prepare(
        `UPDATE custom_edits SET promoted_to_catalog = ? WHERE id = ? AND tenant_id = ?`,
      )
      .run(promoted ? 1 : 0, id, tenantId).changes > 0
  );
}
