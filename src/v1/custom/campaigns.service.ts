/**
 * Campanhas B1 — domínio (SPEC CC-05..27, ADDENDUM-B1 v1.0.1).
 *
 * Modelo: `campaign` guarda a revisão de TRABALHO (`revision`) e a revisão
 * PUBLICADA (`published_revision`). Traduções vivem por (campanha, revisão,
 * locale). A aprovação grava um snapshot IMUTÁVEL em `campaign_revision`; a
 * leitura pública serve apenas o snapshot da revisão publicada. Toda mutação
 * é atômica (transação) junto com `audit_events` — falha de auditoria aborta.
 */
import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import {
  getActiveLocales,
  normalizeLocale,
} from "../../lib/campaignLocales.js";
import { countEligibleAdmins } from "./campaigns.guard.js";

export const MAX_ITEMS_PER_PLACEMENT = 5;
export const PLACEMENTS = ["home", "hub"] as const;
const PLACEMENT_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Allowlist CC-25. Rotas internas = nomes de rota do cliente (kebab/underscore). */
export const CTA_HOSTS = ["pianolouvorja.com.br", "www.pianolouvorja.com.br"];
const ROUTE_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

export class CampaignError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 412 | 413 | 415 | 422 | 428,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type CampaignKind =
  "signup" | "recruitment" | "newsletter" | "share" | "news";
export const KINDS: CampaignKind[] = [
  "signup",
  "recruitment",
  "newsletter",
  "share",
  "news",
];

export interface CampaignInput {
  kind: CampaignKind;
  placements: string[];
  scope: "global" | "regional";
  target_locales?: string[];
  audience: "public" | "authenticated";
  priority?: number;
  starts_at: string;
  ends_at: string;
  cta?: { type: "internal_route" | "https_url"; target: string } | null;
}

export interface TranslationInput {
  title?: string;
  subtitle?: string | null;
  body?: string | null;
  cta_label?: string | null;
  alt_text?: string | null;
  asset_ref?: number | null;
  review_status?: "draft" | "machine_draft" | "approved";
}

type CampaignRow = {
  id: number;
  tenant_id: string;
  kind: CampaignKind;
  placements: string;
  scope: "global" | "regional";
  target_locales: string;
  audience: "public" | "authenticated";
  priority: number;
  starts_at: string;
  ends_at: string;
  cta_type: string | null;
  cta_target: string | null;
  state: string;
  revision: number;
  published_revision: number | null;
  approved_revision: number | null;
  self_approved: number;
  created_by: string;
  created_at: string;
  updated_at: string;
};

// ---------------------------------------------------------------- helpers
const nowIso = () => new Date().toISOString();
const iso = (s: string): string | null => {
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
export const actorOf = (userId: number) => `user:${userId}`;

function audit(
  db: Database,
  tenantId: string,
  actor: string,
  action: string,
  campaignId: number,
  before: unknown,
  after: unknown,
): void {
  db.prepare(
    `INSERT INTO audit_events (tenant_id, actor, action, target, before_json, after_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    tenantId,
    actor,
    action,
    `campaign:${campaignId}`,
    before === undefined ? null : JSON.stringify(before),
    after === undefined ? null : JSON.stringify(after),
  );
}

/** Texto puro: sem HTML (CC-05). */
export function assertPlainText(
  label: string,
  v: string | null | undefined,
  max: number,
): void {
  if (v == null) return;
  if (v.length > max)
    throw new CampaignError(400, `${label} excede ${max} caracteres`);
  if (/[<>]/.test(v) || /&#?\w+;/.test(v)) {
    throw new CampaignError(400, `${label} não pode conter HTML`);
  }
}

export function validateCta(
  cta: CampaignInput["cta"],
): { type: string; target: string } | null {
  if (!cta) return null;
  if (cta.type === "internal_route") {
    if (!ROUTE_NAME_RE.test(cta.target))
      throw new CampaignError(400, "CTA interno inválido");
    return { type: cta.type, target: cta.target };
  }
  if (cta.type === "https_url") {
    let u: URL;
    try {
      u = new URL(cta.target);
    } catch {
      throw new CampaignError(400, "CTA https inválido");
    }
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      !CTA_HOSTS.includes(u.hostname.toLowerCase()) ||
      u.port
    ) {
      throw new CampaignError(400, "CTA https fora da allowlist");
    }
    return { type: cta.type, target: u.toString() };
  }
  throw new CampaignError(400, "tipo de CTA inválido");
}

function parseLocales(list: string[] | undefined): string[] {
  const active = getActiveLocales();
  const out: string[] = [];
  for (const l of list ?? []) {
    const n = normalizeLocale(l, active);
    if (!n || n !== l) throw new CampaignError(400, `locale inválido: ${l}`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function validateInput(i: CampaignInput): void {
  if (!KINDS.includes(i.kind)) throw new CampaignError(400, "kind inválido");
  if (
    !Array.isArray(i.placements) ||
    i.placements.length === 0 ||
    i.placements.some((p) => !PLACEMENT_RE.test(p))
  ) {
    throw new CampaignError(400, "placements inválidos");
  }
  const s = iso(i.starts_at);
  const e = iso(i.ends_at);
  if (!s || !e) throw new CampaignError(400, "datas inválidas");
  if (Date.parse(e) <= Date.parse(s))
    throw new CampaignError(400, "ends_at deve ser posterior a starts_at");
  if (i.scope === "regional") {
    if (parseLocales(i.target_locales).length === 0) {
      throw new CampaignError(400, "regional exige target_locales");
    }
  } else if (i.scope !== "global") {
    throw new CampaignError(400, "scope inválido");
  }
  if (i.audience !== "public" && i.audience !== "authenticated")
    throw new CampaignError(400, "audience inválida");
  if (i.priority !== undefined && !Number.isInteger(i.priority))
    throw new CampaignError(400, "priority inválida");
}

const view = (r: CampaignRow) => ({
  id: r.id,
  kind: r.kind,
  placements: JSON.parse(r.placements) as string[],
  scope: r.scope,
  target_locales: JSON.parse(r.target_locales) as string[],
  audience: r.audience,
  priority: r.priority,
  starts_at: r.starts_at,
  ends_at: r.ends_at,
  cta: r.cta_type ? { type: r.cta_type, target: r.cta_target } : null,
  state: r.state,
  revision: r.revision,
  published_revision: r.published_revision,
  approved_revision: r.approved_revision,
  self_approved: r.self_approved === 1,
  created_by: r.created_by,
  created_at: r.created_at,
  updated_at: r.updated_at,
});
export type CampaignView = ReturnType<typeof view>;

function load(db: Database, tenantId: string, id: number): CampaignRow {
  const r = db
    .prepare("SELECT * FROM campaign WHERE id = ? AND tenant_id = ?")
    .get(id, tenantId) as CampaignRow | undefined;
  if (!r) throw new CampaignError(404, "Campanha não encontrada");
  return r;
}

/** If-Match: `"<revision>"` obrigatório (428) e igual à revisão atual (412). */
export function checkIfMatch(
  header: string | undefined,
  row: { revision: number },
): void {
  if (!header) throw new CampaignError(428, "If-Match obrigatório");
  const n = Number(header.replace(/^W\//, "").replace(/"/g, "").trim());
  if (!Number.isInteger(n) || n !== row.revision) {
    throw new CampaignError(412, "Revisão divergente", {
      current_revision: row.revision,
    });
  }
}

// ----------------------------------------------------------------- admin
export function createCampaign(
  db: Database,
  tenantId: string,
  userId: number,
  input: CampaignInput,
): CampaignView {
  validateInput(input);
  const cta = validateCta(input.cta ?? null);
  const actor = actorOf(userId);
  return db.transaction(() => {
    const r = db
      .prepare(
        `INSERT INTO campaign (tenant_id, kind, placements, scope, target_locales, audience, priority,
           starts_at, ends_at, cta_type, cta_target, state, revision, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?, 'draft', 1, ?)`,
      )
      .run(
        tenantId,
        input.kind,
        JSON.stringify(input.placements),
        input.scope,
        JSON.stringify(
          input.scope === "regional" ? parseLocales(input.target_locales) : [],
        ),
        input.audience,
        input.priority ?? 0,
        iso(input.starts_at),
        iso(input.ends_at),
        cta?.type ?? null,
        cta?.target ?? null,
        actor,
      );
    const row = load(db, tenantId, Number(r.lastInsertRowid));
    audit(db, tenantId, actor, "campaign.create", row.id, null, {
      revision: 1,
      kind: row.kind,
      scope: row.scope,
    });
    return view(row);
  })();
}

export function listCampaigns(db: Database, tenantId: string): CampaignView[] {
  return (
    db
      .prepare("SELECT * FROM campaign WHERE tenant_id = ? ORDER BY id DESC")
      .all(tenantId) as CampaignRow[]
  ).map(view);
}

export function getCampaign(db: Database, tenantId: string, id: number) {
  const row = load(db, tenantId, id);
  const translations = db
    .prepare(
      "SELECT * FROM campaign_translation WHERE campaign_id = ? AND revision = ? ORDER BY locale",
    )
    .all(id, row.revision);
  return { ...view(row), translations, gaps: computeGaps(db, row) };
}

/** Se a revisão atual já foi aprovada/publicada, edição abre nova revisão (CC-06). */
function ensureEditableRevision(db: Database, row: CampaignRow): CampaignRow {
  if (row.state === "draft" || row.state === "in_review") return row;
  const next = row.revision + 1;
  db.prepare(
    `INSERT INTO campaign_translation (campaign_id, revision, locale, title, subtitle, body, cta_label, alt_text, asset_ref, review_status)
     SELECT campaign_id, ?, locale, title, subtitle, body, cta_label, alt_text, asset_ref, review_status
     FROM campaign_translation WHERE campaign_id = ? AND revision = ?`,
  ).run(next, row.id, row.revision);
  db.prepare(
    `UPDATE campaign SET revision = ?, state = 'draft', approved_revision = NULL, self_approved = 0,
       updated_at = ? WHERE id = ?`,
  ).run(next, nowIso(), row.id);
  return load(db, row.tenant_id, row.id);
}

export function updateCampaign(
  db: Database,
  tenantId: string,
  userId: number,
  id: number,
  ifMatch: string | undefined,
  patch: Partial<CampaignInput>,
): CampaignView {
  const actor = actorOf(userId);
  return db.transaction(() => {
    let row = load(db, tenantId, id);
    checkIfMatch(ifMatch, row);
    if (row.state === "archived" || row.state === "expired")
      throw new CampaignError(409, "Campanha encerrada");
    const before = view(row);
    row = ensureEditableRevision(db, row);
    const merged: CampaignInput = {
      kind: patch.kind ?? row.kind,
      placements: patch.placements ?? (JSON.parse(row.placements) as string[]),
      scope: patch.scope ?? row.scope,
      target_locales:
        patch.target_locales ?? (JSON.parse(row.target_locales) as string[]),
      audience: patch.audience ?? row.audience,
      priority: patch.priority ?? row.priority,
      starts_at: patch.starts_at ?? row.starts_at,
      ends_at: patch.ends_at ?? row.ends_at,
      cta:
        patch.cta !== undefined
          ? patch.cta
          : row.cta_type
            ? {
                type: row.cta_type as "internal_route",
                target: row.cta_target ?? "",
              }
            : null,
    };
    validateInput(merged);
    const cta = validateCta(merged.cta ?? null);
    db.prepare(
      `UPDATE campaign SET kind=?, placements=?, scope=?, target_locales=?, audience=?, priority=?,
         starts_at=?, ends_at=?, cta_type=?, cta_target=?, updated_at=? WHERE id=?`,
    ).run(
      merged.kind,
      JSON.stringify(merged.placements),
      merged.scope,
      JSON.stringify(
        merged.scope === "regional" ? parseLocales(merged.target_locales) : [],
      ),
      merged.audience,
      merged.priority ?? 0,
      iso(merged.starts_at),
      iso(merged.ends_at),
      cta?.type ?? null,
      cta?.target ?? null,
      nowIso(),
      id,
    );
    const after = load(db, tenantId, id);
    audit(
      db,
      tenantId,
      actor,
      "campaign.update",
      id,
      { revision: before.revision, state: before.state },
      { revision: after.revision, state: after.state },
    );
    return view(after);
  })();
}

export function upsertTranslation(
  db: Database,
  tenantId: string,
  userId: number,
  id: number,
  localeRaw: string,
  t: TranslationInput,
) {
  const actor = actorOf(userId);
  const active = getActiveLocales();
  const locale = normalizeLocale(localeRaw, active);
  if (!locale || locale !== localeRaw)
    throw new CampaignError(400, `locale inválido: ${localeRaw}`);
  assertPlainText("title", t.title, 200);
  assertPlainText("subtitle", t.subtitle, 300);
  assertPlainText("body", t.body, 2000);
  assertPlainText("cta_label", t.cta_label, 80);
  assertPlainText("alt_text", t.alt_text, 300);
  return db.transaction(() => {
    let row = load(db, tenantId, id);
    if (row.state === "archived" || row.state === "expired")
      throw new CampaignError(409, "Campanha encerrada");
    if (
      row.scope === "regional" &&
      !(JSON.parse(row.target_locales) as string[]).includes(locale)
    ) {
      throw new CampaignError(
        400,
        "locale fora dos alvos da campanha regional",
      );
    }
    if (t.asset_ref != null) {
      const a = db
        .prepare("SELECT 1 FROM campaign_asset WHERE id = ? AND tenant_id = ?")
        .get(t.asset_ref, tenantId);
      if (!a) throw new CampaignError(400, "asset inexistente");
    }
    row = ensureEditableRevision(db, row);
    const prev = db
      .prepare(
        "SELECT * FROM campaign_translation WHERE campaign_id=? AND revision=? AND locale=?",
      )
      .get(id, row.revision, locale) as Record<string, unknown> | undefined;
    db.prepare(
      `INSERT INTO campaign_translation (campaign_id, revision, locale, title, subtitle, body, cta_label, alt_text, asset_ref, review_status, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(campaign_id, revision, locale) DO UPDATE SET
         title=excluded.title, subtitle=excluded.subtitle, body=excluded.body, cta_label=excluded.cta_label,
         alt_text=excluded.alt_text, asset_ref=excluded.asset_ref, review_status=excluded.review_status,
         updated_at=excluded.updated_at`,
    ).run(
      id,
      row.revision,
      locale,
      t.title ?? (prev?.title as string | undefined) ?? "",
      t.subtitle ?? null,
      t.body ?? null,
      t.cta_label ?? null,
      t.alt_text ?? null,
      t.asset_ref ?? null,
      t.review_status ?? "draft",
      nowIso(),
    );
    db.prepare("UPDATE campaign SET updated_at = ? WHERE id = ?").run(
      nowIso(),
      id,
    );
    audit(
      db,
      tenantId,
      actor,
      "campaign.translate",
      id,
      prev ? { locale, review_status: prev.review_status } : null,
      {
        locale,
        revision: row.revision,
        review_status: t.review_status ?? "draft",
      },
    );
    return db
      .prepare(
        "SELECT * FROM campaign_translation WHERE campaign_id=? AND revision=? AND locale=?",
      )
      .get(id, row.revision, locale);
  })();
}

// ----------------------------------------------------------- locale gaps
export interface Gap {
  locale: string;
  missing: string[];
}

function requiredLocales(row: CampaignRow): string[] {
  return row.scope === "global"
    ? getActiveLocales()
    : (JSON.parse(row.target_locales) as string[]);
}

/** CC-15: por locale, title + cta_label (se CTA) + body + alt_text (se imagem) + approved. */
export function computeGaps(
  db: Database,
  row: CampaignRow,
  revision = row.revision,
): Gap[] {
  const gaps: Gap[] = [];
  const rows = db
    .prepare(
      "SELECT * FROM campaign_translation WHERE campaign_id = ? AND revision = ?",
    )
    .all(row.id, revision) as Array<{
    locale: string;
    title: string;
    body: string | null;
    cta_label: string | null;
    alt_text: string | null;
    asset_ref: number | null;
    review_status: string;
  }>;
  const byLocale = new Map(rows.map((r) => [r.locale, r]));
  for (const locale of requiredLocales(row)) {
    const t = byLocale.get(locale);
    const missing: string[] = [];
    if (!t) missing.push("translation");
    else {
      if (!t.title.trim()) missing.push("title");
      if (!t.body?.trim()) missing.push("body");
      if (row.cta_type && !t.cta_label?.trim()) missing.push("cta_label");
      if (t.asset_ref != null && !t.alt_text?.trim()) missing.push("alt_text");
      if (t.review_status !== "approved") missing.push("review_status");
    }
    if (missing.length) gaps.push({ locale, missing });
  }
  return gaps;
}

// ------------------------------------------------------------- lifecycle
function snapshot(db: Database, row: CampaignRow) {
  const translations = db
    .prepare(
      "SELECT locale, title, subtitle, body, cta_label, alt_text, asset_ref FROM campaign_translation WHERE campaign_id=? AND revision=? AND review_status='approved' ORDER BY locale",
    )
    .all(row.id, row.revision);
  const assets = db
    .prepare(
      `SELECT a.id, a.sha256, a.mime, a.width, a.height, a.bytes FROM campaign_asset a
       WHERE a.id IN (SELECT asset_ref FROM campaign_translation WHERE campaign_id=? AND revision=? AND asset_ref IS NOT NULL)`,
    )
    .all(row.id, row.revision);
  return {
    kind: row.kind,
    placements: JSON.parse(row.placements),
    scope: row.scope,
    target_locales: JSON.parse(row.target_locales),
    audience: row.audience,
    priority: row.priority,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    cta: row.cta_type ? { type: row.cta_type, target: row.cta_target } : null,
    translations,
    assets,
  };
}

export function approveCampaign(
  db: Database,
  tenantId: string,
  userId: number,
  id: number,
  ifMatch: string | undefined,
) {
  const actor = actorOf(userId);
  return db.transaction(() => {
    const row = load(db, tenantId, id);
    checkIfMatch(ifMatch, row);
    if (row.state !== "draft" && row.state !== "in_review")
      throw new CampaignError(409, "Estado não permite aprovação");
    const gaps = computeGaps(db, row);
    if (gaps.length)
      throw new CampaignError(422, "Lacunas de tradução/revisão", { gaps });
    // Autor ≠ aprovador; autoaprovação só com EXATAMENTE 1 admin elegível confirmado.
    let selfApproved = false;
    if (row.created_by === actor) {
      const n = countEligibleAdmins(db, tenantId);
      if (n !== 1)
        throw new CampaignError(
          403,
          "Autor não pode aprovar a própria campanha",
        );
      selfApproved = true;
    }
    db.prepare(
      `INSERT INTO campaign_revision (campaign_id, revision, snapshot_json, approved, approved_by, self_approved, created_by)
       VALUES (?,?,?,1,?,?,?)
       ON CONFLICT(campaign_id, revision) DO NOTHING`,
    ).run(
      id,
      row.revision,
      JSON.stringify(snapshot(db, row)),
      actor,
      selfApproved ? 1 : 0,
      row.created_by,
    );
    db.prepare(
      `UPDATE campaign SET state='approved', approved_revision=?, self_approved=?, updated_at=? WHERE id=?`,
    ).run(row.revision, selfApproved ? 1 : 0, nowIso(), id);
    audit(
      db,
      tenantId,
      actor,
      "campaign.approve",
      id,
      { state: row.state },
      {
        state: "approved",
        revision: row.revision,
        self_approved: selfApproved,
      },
    );
    return view(load(db, tenantId, id));
  })();
}

export function publishCampaign(
  db: Database,
  tenantId: string,
  userId: number,
  id: number,
  ifMatch: string | undefined,
) {
  const actor = actorOf(userId);
  return db.transaction(() => {
    const row = load(db, tenantId, id);
    checkIfMatch(ifMatch, row);
    if (row.state !== "approved" || row.approved_revision !== row.revision) {
      throw new CampaignError(409, "Revisão não aprovada");
    }
    const gaps = computeGaps(db, row);
    if (gaps.length)
      throw new CampaignError(422, "Lacunas de tradução/revisão", { gaps });
    db.prepare(
      `UPDATE campaign SET state='published', published_revision=?, updated_at=? WHERE id=?`,
    ).run(row.revision, nowIso(), id);
    audit(
      db,
      tenantId,
      actor,
      "campaign.publish",
      id,
      { published_revision: row.published_revision },
      { published_revision: row.revision },
    );
    return view(load(db, tenantId, id));
  })();
}

export function pauseCampaign(
  db: Database,
  tenantId: string,
  userId: number,
  id: number,
  ifMatch: string | undefined,
  reason: string | undefined,
) {
  const actor = actorOf(userId);
  assertPlainText("reason", reason, 300);
  return db.transaction(() => {
    const row = load(db, tenantId, id);
    checkIfMatch(ifMatch, row);
    if (row.state === "archived" || row.state === "expired")
      throw new CampaignError(409, "Campanha encerrada");
    db.prepare(
      `UPDATE campaign SET state='paused', updated_at=? WHERE id=?`,
    ).run(nowIso(), id);
    audit(
      db,
      tenantId,
      actor,
      "campaign.pause",
      id,
      { state: row.state },
      { state: "paused", reason: reason ?? null },
    );
    return view(load(db, tenantId, id));
  })();
}

/** Rollback só para revisão previamente aprovada e ainda elegível (sem lacunas, dentro de validade). */
export function rollbackCampaign(
  db: Database,
  tenantId: string,
  userId: number,
  id: number,
  ifMatch: string | undefined,
  toRevision: number,
) {
  const actor = actorOf(userId);
  return db.transaction(() => {
    const row = load(db, tenantId, id);
    checkIfMatch(ifMatch, row);
    const rev = db
      .prepare(
        "SELECT revision, snapshot_json, approved FROM campaign_revision WHERE campaign_id=? AND revision=?",
      )
      .get(id, toRevision) as
      | { revision: number; snapshot_json: string; approved: number }
      | undefined;
    if (!rev) {
      if (toRevision >= 1 && toRevision <= row.revision) {
        throw new CampaignError(409, "Revisão não aprovada");
      }
      throw new CampaignError(404, "Revisão inexistente");
    }
    if (rev.approved !== 1)
      throw new CampaignError(409, "Revisão não aprovada");
    const snap = JSON.parse(rev.snapshot_json) as { ends_at: string };
    if (Date.parse(snap.ends_at) <= Date.now())
      throw new CampaignError(409, "Revisão não mais elegível");
    if (computeGaps(db, row, toRevision).length)
      throw new CampaignError(409, "Revisão não mais elegível");
    db.prepare(
      `UPDATE campaign SET state='published', published_revision=?, updated_at=? WHERE id=?`,
    ).run(toRevision, nowIso(), id);
    audit(
      db,
      tenantId,
      actor,
      "campaign.rollback",
      id,
      { published_revision: row.published_revision },
      { published_revision: toRevision },
    );
    return view(load(db, tenantId, id));
  })();
}

export function storeAsset(
  db: Database,
  tenantId: string,
  userId: number,
  info: {
    sha256: string;
    mime: string;
    width: number;
    height: number;
    bytes: number;
  },
  storageRef: string,
): { created: boolean; asset: Record<string, unknown> } {
  const actor = actorOf(userId);
  return db.transaction(() => {
    const existing = db
      .prepare("SELECT * FROM campaign_asset WHERE tenant_id=? AND sha256=?")
      .get(tenantId, info.sha256) as Record<string, unknown> | undefined;
    if (existing) return { created: false, asset: existing };
    const r = db
      .prepare(
        `INSERT INTO campaign_asset (tenant_id, sha256, mime, width, height, bytes, storage_ref, created_by)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenantId,
        info.sha256,
        info.mime,
        info.width,
        info.height,
        info.bytes,
        storageRef,
        actor,
      );
    const id = Number(r.lastInsertRowid);
    db.prepare(
      `INSERT INTO audit_events (tenant_id, actor, action, target, after_json) VALUES (?,?,?,?,?)`,
    ).run(
      tenantId,
      actor,
      "campaign.asset",
      `asset:${id}`,
      JSON.stringify({
        sha256: info.sha256,
        mime: info.mime,
        bytes: info.bytes,
      }),
    );
    return {
      created: true,
      asset: db
        .prepare("SELECT * FROM campaign_asset WHERE id=?")
        .get(id) as Record<string, unknown>,
    };
  })();
}

// ----------------------------------------------------------- public read
export interface PublicQuery {
  tenantId: string;
  placement: string;
  locale: string | null;
  userId: number | null;
  now?: Date;
}

export interface PublicItem {
  id: number;
  revision: number;
  resolved_locale: string;
  title: string;
  body: string | null;
  cta: { type: string; target: string | null; label: string | null } | null;
  asset: {
    id: number;
    sha256: string;
    mime: string;
    width: number;
    height: number;
    alt_text: string | null;
    url: string;
  } | null;
  expires_at: string;
  dismissible: boolean;
}

export function assetUrl(sha256: string): string {
  return `/v1/custom/campaigns/assets/${sha256}`;
}

/**
 * Elegibilidade pública. `valid_until` = menor entre a próxima transição
 * relevante (abertura/fechamento de janela de qualquer campanha candidata) e
 * +15 min. Sem fallback silencioso de locale (CC-18).
 */
export function readPublic(
  db: Database,
  q: PublicQuery,
): { items: PublicItem[]; valid_until: string; sig: string } {
  const now = q.now ?? new Date();
  const nowMs = now.getTime();
  let nextTransition = nowMs + 15 * 60_000;
  const consider = (ms: number) => {
    if (ms > nowMs && ms < nextTransition) nextTransition = ms;
  };
  if (!q.locale) {
    return {
      items: [],
      valid_until: new Date(nextTransition).toISOString(),
      sig: "nolocale",
    };
  }
  const active = getActiveLocales();
  const rows = db
    .prepare(
      `SELECT * FROM campaign WHERE tenant_id = ? AND state = 'published' AND published_revision IS NOT NULL
         AND (audience = 'public' OR (audience = 'authenticated' AND ? IS NOT NULL))`,
    )
    .all(q.tenantId, q.userId) as CampaignRow[];
  const dismissed = new Set<string>();
  if (q.userId != null) {
    for (const d of db
      .prepare(
        "SELECT campaign_id, revision FROM campaign_dismissal WHERE user_id = ?",
      )
      .all(q.userId) as { campaign_id: number; revision: number }[]) {
      dismissed.add(`${d.campaign_id}:${d.revision}`);
    }
  }
  const items: Array<PublicItem & { _p: number; _s: string }> = [];
  const sigParts: string[] = [];
  for (const row of rows) {
    const placements = JSON.parse(row.placements) as string[];
    if (!placements.includes(q.placement)) continue;
    const s = Date.parse(row.starts_at);
    const e = Date.parse(row.ends_at);
    consider(s);
    consider(e);
    if (!(s <= nowMs && nowMs < e)) continue; // [starts, ends)
    const rev = db
      .prepare(
        "SELECT snapshot_json FROM campaign_revision WHERE campaign_id=? AND revision=? AND approved=1",
      )
      .get(row.id, row.published_revision) as
      | { snapshot_json: string }
      | undefined;
    if (!rev) continue;
    const snap = JSON.parse(rev.snapshot_json) as ReturnType<typeof snapshot>;
    if (
      row.scope === "regional" &&
      !(snap.target_locales as string[]).includes(q.locale)
    )
      continue;
    // CC-17: global só aparece se TODOS os locales ativos (hoje) estão cobertos no snapshot.
    if (row.scope === "global") {
      const have = new Set(
        (snap.translations as { locale: string }[]).map((t) => t.locale),
      );
      if (!active.every((l) => have.has(l))) continue;
    }
    const tr = (
      snap.translations as Array<{
        locale: string;
        title: string;
        body: string | null;
        cta_label: string | null;
        alt_text: string | null;
        asset_ref: number | null;
      }>
    ).find((t) => t.locale === q.locale);
    if (!tr) continue;
    if (dismissed.has(`${row.id}:${row.published_revision}`)) continue;
    const asset =
      tr.asset_ref != null
        ? (
            snap.assets as Array<{
              id: number;
              sha256: string;
              mime: string;
              width: number;
              height: number;
            }>
          ).find((a) => a.id === tr.asset_ref)
        : undefined;
    sigParts.push(`${row.id}.${row.published_revision}`);
    items.push({
      id: row.id,
      revision: row.published_revision as number,
      resolved_locale: tr.locale,
      title: tr.title,
      body: tr.body,
      cta: snap.cta
        ? {
            type: (snap.cta as { type: string }).type,
            target: (snap.cta as { target: string | null }).target,
            label: tr.cta_label,
          }
        : null,
      asset: asset
        ? { ...asset, alt_text: tr.alt_text, url: assetUrl(asset.sha256) }
        : null,
      expires_at: row.ends_at,
      dismissible: true,
      _p: row.priority,
      _s: row.starts_at,
    });
  }
  items.sort(
    (a, b) =>
      b._p - a._p || (a._s < b._s ? 1 : a._s > b._s ? -1 : 0) || a.id - b.id,
  );
  const out = items
    .slice(0, MAX_ITEMS_PER_PLACEMENT)
    .map(({ _p: _a, _s: _b, ...rest }) => rest);
  for (const it of out) consider(Date.parse(it.expires_at));
  return {
    items: out,
    valid_until: new Date(nextTransition).toISOString(),
    sig: createHash("sha256")
      .update(sigParts.sort().join("|"))
      .digest("hex")
      .slice(0, 16),
  };
}

export function dismiss(
  db: Database,
  tenantId: string,
  userId: number,
  campaignId: number,
  revision: number,
): void {
  const row = db
    .prepare(
      "SELECT 1 FROM campaign WHERE id = ? AND tenant_id = ? AND state = 'published' AND published_revision = ?",
    )
    .get(campaignId, tenantId, revision);
  if (!row) throw new CampaignError(404, "Campanha não encontrada");
  db.prepare(
    `INSERT OR IGNORE INTO campaign_dismissal (user_id, campaign_id, revision) VALUES (?,?,?)`,
  ).run(userId, campaignId, revision);
}
