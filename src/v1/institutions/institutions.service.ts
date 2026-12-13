/**
 * SPEC PG-019 v1.1.0 FROZEN (M2) — Domínio Instituições e Hierarquia Flexível.
 *
 * Camada de serviço: 4 entidades (institution_types, institution_type_links,
 * institutions, institution_changes) com hierarquia 100% em DADOS (EM-6).
 *
 * Regras implementadas aqui:
 * - RF-010/D2/D3: public_id = 'inst_' + 128 bits base64url gerado server-side,
 *   imutável (app-layer + trigger 043 + teste N17).
 * - RF-003/EM-2: vínculo só é aceito se o par (tipo_pai → tipo_filho) existir
 *   ativo em institution_type_links; anti-ciclo via path materializado.
 * - EM-3: FKs/checks no schema; órfãos impossíveis por construção.
 * - RF-012/D8: serialização pública NUNCA expõe id_institution/parent_id
 *   inteiro/path cru/created_by (contract test N22).
 * - D7/RF-009: histórico append-only (institution_changes, triggers 043).
 */

import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { getDb } from "../../db/connection.js";

export const PUBLIC_ID_RE = /^inst_[A-Za-z0-9_-]{22}$/;
export const TYPE_SLUG_RE = /^[a-z0-9_-]{1,64}$/;
export const COUNTRY_RE = /^[A-Z]{2}$/;

export const INSTITUTION_STATUSES = [
  "active",
  "inactive",
  "dissolved",
  "merged",
] as const;

export type InstitutionStatus = (typeof INSTITUTION_STATUSES)[number];

/** Erro de domínio com status HTTP canônico ({error} no corpo). */
export class DomainError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export interface InstitutionPublic {
  public_id: string;
  name: string;
  type: { id: string; label: string };
  parent_public_id: string | null;
  path_depth: number;
  country_code: string | null;
  status: InstitutionStatus;
  merged_into_public_id: string | null;
  created_at: string;
  updated_at: string;
}

interface InstitutionRow {
  id_institution: number;
  public_id: string;
  type_id: string;
  parent_id: number | null;
  path: string;
  name: string;
  country_code: string | null;
  status: InstitutionStatus;
  merged_into: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface RowWithType extends InstitutionRow {
  type_label: string;
  parent_public_id: string | null;
}

const COLS = `i.id_institution, i.public_id, i.type_id, i.parent_id, i.path, i.name, i.country_code, i.status, i.merged_into, i.created_by, i.created_at, i.updated_at, t.label AS type_label, p.public_id AS parent_public_id`;

/** Falha canônica sem vazar existência (padrão F-08 / N07). */
export const notFound = (): DomainError => new DomainError(404, "Not Found");

/** Guard: domínio rollbackado (043.down) → rotas respondem 404 sem 500. */
export function institutionsReady(): boolean {
  const row = getDb()
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'institutions'",
    )
    .get();
  return row !== undefined;
}

export function generatePublicId(): string {
  return `inst_${randomBytes(16).toString("base64url")}`;
}

function pathDepth(path: string): number {
  return path.split("/").filter(Boolean).length;
}

function toPublic(row: RowWithType): InstitutionPublic {
  return {
    public_id: row.public_id,
    name: row.name,
    type: { id: row.type_id, label: row.type_label },
    parent_public_id: row.parent_public_id,
    path_depth: pathDepth(row.path),
    country_code: row.country_code,
    status: row.status,
    merged_into_public_id: row.merged_into,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function getRow(db: Database.Database, publicId: string): RowWithType {
  const row = db
    .prepare(
      `SELECT ${COLS} FROM institutions i JOIN institution_types t ON t.id = i.type_id LEFT JOIN institutions p ON p.id_institution = i.parent_id WHERE i.public_id = ?`,
    )
    .get(publicId) as RowWithType | undefined;
  if (!row) throw notFound();
  return row;
}

function getRowById(db: Database.Database, id: number): RowWithType {
  const row = db
    .prepare(
      `SELECT ${COLS} FROM institutions i JOIN institution_types t ON t.id = i.type_id LEFT JOIN institutions p ON p.id_institution = i.parent_id WHERE i.id_institution = ?`,
    )
    .get(id) as RowWithType | undefined;
  if (!row) throw notFound();
  return row;
}

function requireType(db: Database.Database, id: string): { label: string } {
  const t = db
    .prepare("SELECT label FROM institution_types WHERE id = ?")
    .get(id) as { label: string } | undefined;
  if (!t) throw new DomainError(400, "Tipo de instituição inexistente");
  return t;
}

function requireLink(
  db: Database.Database,
  parentType: string | null,
  childType: string,
): void {
  if (parentType === null) return; // raiz: sem vínculo a validar
  const link = db
    .prepare(
      "SELECT 1 FROM institution_type_links WHERE parent_type = ? AND child_type = ? AND active = 1",
    )
    .get(parentType, childType);
  if (!link)
    throw new DomainError(
      400,
      `Vínculo não permitido: ${parentType}→${childType}`,
    );
}

/**
 * max_depth (SPEC §5.2): limite de repetição do par (parentType→childType)
 * ao longo da cadeia root→…→pai, SOMANDO a aresta nova pai→filho.
 */
function requireMaxDepth(
  db: Database.Database,
  parentId: number,
  parentType: string | null,
  childType: string,
): void {
  if (parentType === null) return;
  const link = db
    .prepare(
      "SELECT max_depth FROM institution_type_links WHERE parent_type = ? AND child_type = ? AND active = 1",
    )
    .get(parentType, childType) as { max_depth: number | null } | undefined;
  if (!link || link.max_depth === null || link.max_depth === undefined) return;
  // Repetições do par na cadeia já existente até o pai...
  let node = getRowById(db, parentId);
  let count = 0;
  while (node.parent_id !== null) {
    const parent = getRowById(db, node.parent_id);
    if (parent.type_id === parentType && node.type_id === childType) count++;
    node = parent;
  }
  // ...+ a aresta nova (pai → filho sendo criado/movido).
  count++;
  if (count > link.max_depth)
    throw new DomainError(
      400,
      `max_depth excedido para o par ${parentType}→${childType}`,
    );
}

function assertNoCycle(
  db: Database.Database,
  childId: number,
  newParentId: number,
): void {
  const child = getRowById(db, childId);
  const parent = getRowById(db, newParentId);
  if (child.id_institution === newParentId)
    throw new DomainError(
      400,
      "Ciclo hierárquico: instituição é pai de si mesma",
    );
  // O novo pai não pode estar na subárvore do nó (EM-2).
  if (`${parent.path}/`.startsWith(`${child.path}/`))
    throw new DomainError(400, "Ciclo hierárquico detectado");
}

function recordChange(
  db: Database.Database,
  publicId: string,
  actor: string | null,
  action: string,
  before: unknown,
  after: unknown,
): void {
  db.prepare(
    "INSERT INTO institution_changes (public_id, actor, action, before_json, after_json) VALUES (?, ?, ?, ?, ?)",
  ).run(
    publicId,
    actor,
    action,
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after),
  );
}

// ── Tipos (RF-002) e vínculos (RF-003) — DADO, sem deploy ──────────

export function listTypes(): {
  types: Array<{
    id: string;
    label: string;
    rank_hint: number | null;
    active: number;
  }>;
  links: Array<{
    parent_type: string;
    child_type: string;
    max_depth: number | null;
    active: number;
  }>;
} {
  const db = getDb();
  const types = db
    .prepare(
      "SELECT id, label, rank_hint, active FROM institution_types ORDER BY COALESCE(rank_hint, 999), id",
    )
    .all() as Array<{
    id: string;
    label: string;
    rank_hint: number | null;
    active: number;
  }>;
  const links = db
    .prepare(
      "SELECT parent_type, child_type, max_depth, active FROM institution_type_links ORDER BY parent_type, child_type",
    )
    .all() as Array<{
    parent_type: string;
    child_type: string;
    max_depth: number | null;
    active: number;
  }>;
  return { types, links };
}

export function createType(
  input: { id: string; label: string; rank_hint?: number | null },
  actor: string | null,
): { id: string; label: string; rank_hint: number | null; active: number } {
  const db = getDb();
  if (!TYPE_SLUG_RE.test(input.id))
    throw new DomainError(400, "Slug de tipo inválido");
  const exists = db
    .prepare("SELECT 1 FROM institution_types WHERE id = ?")
    .get(input.id);
  if (exists) throw new DomainError(409, "Tipo já existe");
  db.prepare(
    "INSERT INTO institution_types (id, label, rank_hint) VALUES (?, ?, ?)",
  ).run(input.id, input.label, input.rank_hint ?? null);
  recordChange(db, `type:${input.id}`, actor, "type_create", null, input);
  return {
    id: input.id,
    label: input.label,
    rank_hint: input.rank_hint ?? null,
    active: 1,
  };
}

export function patchType(
  id: string,
  input: { label?: string; active?: number },
): { id: string; label: string; rank_hint: number | null; active: number } {
  const db = getDb();
  const current = db
    .prepare(
      "SELECT id, label, rank_hint, active FROM institution_types WHERE id = ?",
    )
    .get(id) as
    | { id: string; label: string; rank_hint: number | null; active: number }
    | undefined;
  if (!current) throw notFound();
  const label = input.label ?? current.label;
  const active = input.active ?? current.active;
  db.prepare(
    "UPDATE institution_types SET label = ?, active = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
  ).run(label, active, id);
  return { id, label, rank_hint: current.rank_hint, active };
}

export function createLink(input: {
  parent_type: string;
  child_type: string;
  max_depth?: number | null;
}): {
  parent_type: string;
  child_type: string;
  max_depth: number | null;
  active: number;
} {
  const db = getDb();
  requireType(db, input.parent_type);
  requireType(db, input.child_type);
  const exists = db
    .prepare(
      "SELECT 1 FROM institution_type_links WHERE parent_type = ? AND child_type = ?",
    )
    .get(input.parent_type, input.child_type);
  if (exists) throw new DomainError(409, "Vínculo já existe");
  db.prepare(
    "INSERT INTO institution_type_links (parent_type, child_type, max_depth) VALUES (?, ?, ?)",
  ).run(input.parent_type, input.child_type, input.max_depth ?? null);
  return {
    parent_type: input.parent_type,
    child_type: input.child_type,
    max_depth: input.max_depth ?? null,
    active: 1,
  };
}

// ── Instituições (RF-004..RF-008) ──────────────────────────────────

export function createInstitution(
  input: {
    type_id: string;
    parent_public_id: string | null;
    name: string;
    country_code?: string | null;
  },
  actor: string | null,
): InstitutionPublic {
  const db = getDb();
  requireType(db, input.type_id);

  let parentRow: InstitutionRow | null = null;
  if (input.parent_public_id !== null) {
    const parent = db
      .prepare("SELECT * FROM institutions WHERE public_id = ?")
      .get(input.parent_public_id) as InstitutionRow | undefined;
    if (!parent) throw notFound(); // N12: 404 uniforme, sem vazar existência
    parentRow = parent;
  }

  requireLink(db, parentRow?.type_id ?? null, input.type_id);
  if (parentRow !== null)
    requireMaxDepth(
      db,
      parentRow.id_institution,
      parentRow.type_id,
      input.type_id,
    );

  const publicId = generatePublicId();
  const result = db.transaction(() => {
    const r = db
      .prepare(
        "INSERT INTO institutions (public_id, type_id, parent_id, path, name, country_code, created_by) VALUES (?, ?, ?, '', ?, ?, ?)",
      )
      .run(
        publicId,
        input.type_id,
        parentRow?.id_institution ?? null,
        input.name,
        input.country_code ?? null,
        actor,
      );
    const id = Number(r.lastInsertRowid);
    const path = `${parentRow?.path ?? ""}/${id}`;
    db.prepare("UPDATE institutions SET path = ? WHERE id_institution = ?").run(
      path,
      id,
    );
    const row = getRowById(db, id);
    const pub = toPublic(row);
    recordChange(db, publicId, actor, "create", null, pub);
    return pub;
  })();
  return result;
}

export function listInstitutions(query: {
  type?: string;
  parent?: string;
  country?: string;
  status?: string;
  q?: string;
  page: number;
  page_size: number;
}): {
  data: InstitutionPublic[];
  meta: { page: number; page_size: number; total: number };
} {
  const db = getDb();
  const where: string[] = [];
  const params: Array<string> = [];
  if (query.type) {
    where.push("i.type_id = ?");
    params.push(query.type);
  }
  if (query.parent) {
    const parent = db
      .prepare("SELECT id_institution FROM institutions WHERE public_id = ?")
      .get(query.parent) as { id_institution: number } | undefined;
    if (!parent) throw notFound();
    where.push("i.parent_id = ?");
    params.push(String(parent.id_institution));
  }
  if (query.country) {
    where.push("i.country_code = ?");
    params.push(query.country);
  }
  if (query.status) {
    where.push("i.status = ?");
    params.push(query.status);
  }
  if (query.q) {
    where.push("LOWER(i.name) LIKE ?");
    params.push(`%${query.q.toLowerCase()}%`);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const total = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM institutions i ${whereSql}`)
      .get(...params) as { n: number }
  ).n;
  const rows = db
    .prepare(
      `SELECT ${COLS} FROM institutions i JOIN institution_types t ON t.id = i.type_id LEFT JOIN institutions p ON p.id_institution = i.parent_id ${whereSql} ORDER BY i.path, i.id_institution LIMIT ? OFFSET ?`,
    )
    .all(
      ...params,
      query.page_size,
      (query.page - 1) * query.page_size,
    ) as RowWithType[];
  return {
    data: rows.map(toPublic),
    meta: { page: query.page, page_size: query.page_size, total },
  };
}

export function getInstitution(publicId: string): {
  institution: InstitutionPublic;
  ancestry: Array<{
    public_id: string;
    name: string;
    type: { id: string; label: string };
  }>;
} {
  const db = getDb();
  let row = getRow(db, publicId);
  const ancestry: Array<{
    public_id: string;
    name: string;
    type: { id: string; label: string };
  }> = [];
  while (row.parent_id !== null) {
    const parent = getRowById(db, row.parent_id);
    ancestry.unshift({
      public_id: parent.public_id,
      name: parent.name,
      type: { id: parent.type_id, label: parent.type_label },
    });
    row = parent;
  }
  return { institution: toPublic(getRow(db, publicId)), ancestry };
}

export function getTree(
  publicId: string,
  depth: number,
): { root: InstitutionPublic; children: InstitutionPublic[] } {
  const db = getDb();
  const root = getRow(db, publicId);
  const rootLevel = pathDepth(root.path);
  const maxLevel = rootLevel + depth;
  const rows = db
    .prepare(
      `SELECT ${COLS} FROM institutions i JOIN institution_types t ON t.id = i.type_id LEFT JOIN institutions p ON p.id_institution = i.parent_id WHERE i.path LIKE ? ESCAPE '\\' AND (LENGTH(i.path) - LENGTH(REPLACE(i.path, '/', ''))) <= ? ORDER BY i.path, i.id_institution`,
    )
    .all(`${root.path}/%`, maxLevel) as RowWithType[];
  return { root: toPublic(root), children: rows.map(toPublic) };
}

function assertStatusTransition(
  from: InstitutionStatus,
  to: InstitutionStatus,
): void {
  const ok: Record<InstitutionStatus, InstitutionStatus[]> = {
    active: ["inactive", "dissolved", "merged"],
    inactive: ["active", "dissolved", "merged"],
    dissolved: [],
    merged: [],
  };
  if (!ok[from].includes(to))
    throw new DomainError(400, `Transição de status inválida: ${from}→${to}`);
}

export function patchInstitution(
  publicId: string,
  input: {
    name?: string;
    country_code?: string | null;
    status?: InstitutionStatus;
    merged_into_public_id?: string | null;
  },
  actor: string | null,
): InstitutionPublic {
  const db = getDb();
  const before = getRow(db, publicId);
  if (input.status !== undefined && input.status !== before.status) {
    assertStatusTransition(before.status, input.status);
    if (input.status === "merged" && !input.merged_into_public_id)
      throw new DomainError(400, "Status merged exige merged_into_public_id");
  }
  let mergedInto = before.merged_into;
  if (input.merged_into_public_id !== undefined) {
    if (input.merged_into_public_id === null) {
      mergedInto = null;
    } else {
      const target = db
        .prepare("SELECT public_id FROM institutions WHERE public_id = ?")
        .get(input.merged_into_public_id) as { public_id: string } | undefined;
      if (!target) throw notFound();
      if (target.public_id === publicId)
        throw new DomainError(400, "Fusão para si mesma é inválida");
      mergedInto = target.public_id;
    }
  }
  const name = input.name ?? before.name;
  const countryCode =
    input.country_code === undefined ? before.country_code : input.country_code;
  const status = input.status ?? before.status;
  db.prepare(
    "UPDATE institutions SET name = ?, country_code = ?, status = ?, merged_into = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE public_id = ?",
  ).run(name, countryCode, status, mergedInto, publicId);
  const after = toPublic(getRow(db, publicId));
  recordChange(db, publicId, actor, "patch", toPublic(before), after);
  return after;
}

export function moveInstitution(
  publicId: string,
  input: { parent_public_id: string | null; type_id?: string },
  actor: string | null,
): InstitutionPublic & { moved_subtree: number } {
  const db = getDb();
  const node = getRow(db, publicId);
  const typeId = input.type_id ?? node.type_id;
  if (typeId !== node.type_id) requireType(db, typeId);

  let parentRow: InstitutionRow | null = null;
  if (input.parent_public_id !== null) {
    const parent = db
      .prepare("SELECT * FROM institutions WHERE public_id = ?")
      .get(input.parent_public_id) as InstitutionRow | undefined;
    if (!parent) throw notFound();
    parentRow = parent;
  }

  requireLink(db, parentRow?.type_id ?? null, typeId);
  if (parentRow !== null)
    assertNoCycle(db, node.id_institution, parentRow.id_institution);
  // max_depth: repetições do par na cadeia até o novo pai + aresta nova.
  if (parentRow !== null)
    requireMaxDepth(db, parentRow.id_institution, parentRow.type_id, typeId);

  const newPath = `${parentRow?.path ?? ""}/${node.id_institution}`;
  const oldPrefix = `${node.path}/`;
  const newPrefix = `${newPath}/`;

  const result = db.transaction(() => {
    db.prepare(
      "UPDATE institutions SET type_id = ?, parent_id = ?, path = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id_institution = ?",
    ).run(
      typeId,
      parentRow?.id_institution ?? null,
      newPath,
      node.id_institution,
    );
    const subtree = db
      .prepare(
        "SELECT COUNT(*) AS n FROM institutions WHERE path LIKE ? ESCAPE '\\'",
      )
      .get(`${oldPrefix}%`) as { n: number };
    if (subtree.n > 0) {
      // Reescreve path dos descendentes preservando o sufixo (RF-008).
      const rows = db
        .prepare(
          "SELECT id_institution, path FROM institutions WHERE path LIKE ? ESCAPE '\\'",
        )
        .all(`${oldPrefix}%`) as Array<{
        id_institution: number;
        path: string;
      }>;
      const upd = db.prepare(
        "UPDATE institutions SET path = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id_institution = ?",
      );
      for (const r of rows) {
        upd.run(newPrefix + r.path.slice(oldPrefix.length), r.id_institution);
      }
    }
    const after = toPublic(getRowById(db, node.id_institution));
    recordChange(db, publicId, actor, "move", toPublic(node), {
      ...after,
      new_path_depth: after.path_depth,
    });
    return { ...after, moved_subtree: subtree.n };
  })();
  return result;
}

// ── Histórico (RF-009/D7) ──────────────────────────────────────────

export function getHistory(
  publicId: string,
  page: number,
  pageSize = 20,
): {
  data: Array<{
    id: number;
    public_id: string;
    actor: string | null;
    action: string;
    before_json: string | null;
    after_json: string | null;
    created_at: string;
  }>;
  meta: { page: number; page_size: number; total: number };
} {
  const db = getDb();
  getRow(db, publicId); // 404 uniforme se não existe
  const total = (
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM institution_changes WHERE public_id = ?",
      )
      .get(publicId) as { n: number }
  ).n;
  const data = db
    .prepare(
      "SELECT id, public_id, actor, action, before_json, after_json, created_at FROM institution_changes WHERE public_id = ? ORDER BY id DESC LIMIT ? OFFSET ?",
    )
    .all(publicId, pageSize, (page - 1) * pageSize) as Array<{
    id: number;
    public_id: string;
    actor: string | null;
    action: string;
    before_json: string | null;
    after_json: string | null;
    created_at: string;
  }>;
  return { data, meta: { page, page_size: pageSize, total } };
}
