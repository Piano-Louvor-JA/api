/**
 * SPEC PG-019 v1.1.0 FROZEN (M2) — Rotas do domínio instituições.
 *
 * Todas sob /v1/institutions (módulo novo — NÃO em custom.routes.ts, hotspot R2).
 * Cadeia de gate idêntica ao geo (M1 §3.3, fora de /v1/custom/*):
 *   optionalAuth → firebaseAuth → adminAuth (ADMIN_EMAILS fail-closed, D5).
 * - Anônimo ⇒ 401; autenticado fora da allowlist ⇒ 403 (RF-011/N01..N03).
 * - X-Tenant NÃO é consumido: nunca autoriza, nunca altera resposta (N09, EM-1).
 * - RF-012: schemas de resposta STRICT — internals (id_institution, parent_id
 *   inteiro, path cru, created_by) e valid_tenants jamais serializados.
 * - Domínio rollbackado (043.down) ⇒ 404 uniforme, sem 500 (§9.4).
 */

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { type AdminEnv, adminAuth } from "../custom/admin.middleware.js";
import { optionalAuth } from "../custom/auth.middleware.js";
import { firebaseAuth } from "../custom/firebase-auth.middleware.js";
import {
  COUNTRY_RE,
  createInstitution,
  createLink,
  createType,
  DomainError,
  getHistory,
  getInstitution,
  getTree,
  INSTITUTION_STATUSES,
  institutionsReady,
  listInstitutions,
  listTypes,
  moveInstitution,
  PUBLIC_ID_RE,
  patchInstitution,
  patchType,
  TYPE_SLUG_RE,
} from "./institutions.service.js";

export const institutionsRoutes = new OpenAPIHono<AdminEnv>();

const errorEnvelope = (description: string) => ({
  content: {
    "application/json": { schema: z.strictObject({ error: z.string() }) },
  },
  description,
});

// RF-012/D8: representação pública — STRICT (rejeita campos extras: N22/N23).
const InstitutionSchema = z.strictObject({
  public_id: z.string().regex(PUBLIC_ID_RE),
  name: z.string(),
  type: z.strictObject({ id: z.string(), label: z.string() }),
  parent_public_id: z.string().regex(PUBLIC_ID_RE).nullable(),
  path_depth: z.number().int().min(1),
  country_code: z.string().regex(COUNTRY_RE).nullable(),
  status: z.enum(INSTITUTION_STATUSES),
  merged_into_public_id: z.string().regex(PUBLIC_ID_RE).nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const PublicIdParam = z
  .string()
  .regex(PUBLIC_ID_RE)
  .openapi({
    param: { name: "publicId", in: "path" },
    description: "Identificador público inst_ + 22 chars base64url",
  });

const paginationMeta = z.strictObject({
  page: z.number().int().min(1),
  page_size: z.number().int().min(1),
  total: z.number().int().min(0),
});

const pageSize = z.coerce.number().int().min(1).max(100).default(20);
const pageNum = z.coerce.number().int().min(1).default(1);

/** Domínio ausente (rollback 043.down) → 404 uniforme, não 500. */
function domainGone(c: {
  json: (body: unknown, status: 404) => Response;
}): Response | undefined {
  if (!institutionsReady()) return c.json({ error: "Not Found" }, 404);
  return undefined;
}

// ── GET /v1/institutions (RF-005) ─────────────────────────────────
const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["institutions"],
  description:
    "Lista instituições (paginado, filtros type/parent/country/status/q). Gate ADMIN_EMAILS fail-closed.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.strictObject({
      type: z.string().optional(),
      parent: z.string().optional(),
      country: z.string().optional(),
      status: z.string().optional(),
      q: z.string().optional(),
      page: pageNum,
      page_size: pageSize,
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.strictObject({
            data: z.array(InstitutionSchema),
            meta: paginationMeta,
          }),
        },
      },
      description: "Lista paginada",
    },
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    400: errorEnvelope("Parâmetros inválidos"),
    404: errorEnvelope("Not Found"),
  },
});

// ── GET /v1/institutions/types (RF-002) ───────────────────────────
const listTypesRoute = createRoute({
  method: "get",
  path: "/types",
  tags: ["institutions"],
  description:
    "Catálogo de tipos + vínculos pai→filho ativos (hierarquia em DADO).",
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.strictObject({
            types: z.array(
              z.strictObject({
                id: z.string(),
                label: z.string(),
                rank_hint: z.number().int().nullable(),
                active: z.number(),
              }),
            ),
            links: z.array(
              z.strictObject({
                parent_type: z.string(),
                child_type: z.string(),
                max_depth: z.number().int().nullable(),
                active: z.number(),
              }),
            ),
          }),
        },
      },
      description: "Tipos e vínculos",
    },
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
  },
});

const createTypeRoute = createRoute({
  method: "post",
  path: "/types",
  tags: ["institutions"],
  description: "Cria tipo de instituição (DADO — slug imutável).",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.strictObject({
            id: z.string().regex(TYPE_SLUG_RE),
            label: z.string().min(1).max(200),
            rank_hint: z.number().int().nullable().optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      content: {
        "application/json": {
          schema: z.strictObject({
            id: z.string(),
            label: z.string(),
            rank_hint: z.number().int().nullable(),
            active: z.number(),
          }),
        },
      },
      description: "Tipo criado",
    },
    400: errorEnvelope("Parâmetros inválidos"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
    409: errorEnvelope("Duplicado"),
  },
});

const patchTypeRoute = createRoute({
  method: "patch",
  path: "/types/:id",
  tags: ["institutions"],
  description: "Altera label/ativo do tipo (slug é imutável).",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.strictObject({ id: z.string().regex(TYPE_SLUG_RE) }),
    body: {
      content: {
        "application/json": {
          schema: z.strictObject({
            label: z.string().min(1).max(200).optional(),
            active: z.number().int().min(0).max(1).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.strictObject({
            id: z.string(),
            label: z.string(),
            rank_hint: z.number().int().nullable(),
            active: z.number(),
          }),
        },
      },
      description: "Tipo atualizado",
    },
    400: errorEnvelope("Parâmetros inválidos"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
  },
});

const createLinkRoute = createRoute({
  method: "post",
  path: "/types/links",
  tags: ["institutions"],
  description:
    "Cria vínculo pai→filho permitido (exceções/vínculos diretos = DADO).",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.strictObject({
            parent_type: z.string().regex(TYPE_SLUG_RE),
            child_type: z.string().regex(TYPE_SLUG_RE),
            max_depth: z.number().int().min(1).nullable().optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      content: {
        "application/json": {
          schema: z.strictObject({
            parent_type: z.string(),
            child_type: z.string(),
            max_depth: z.number().int().nullable(),
            active: z.number(),
          }),
        },
      },
      description: "Vínculo criado",
    },
    400: errorEnvelope("Parâmetros inválidos"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
    409: errorEnvelope("Duplicado"),
  },
});

// ── POST /v1/institutions (RF-004) ────────────────────────────────
const createInstitutionRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["institutions"],
  description:
    "Cria instituição. public_id gerado server-side (128 bits, imutável).",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.strictObject({
            type_id: z.string().regex(TYPE_SLUG_RE),
            parent_public_id: z.string().regex(PUBLIC_ID_RE).nullable(),
            name: z.string().min(1).max(200),
            country_code: z.string().regex(COUNTRY_RE).nullable().optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      content: {
        "application/json": { schema: InstitutionSchema },
      },
      description: "Instituição criada",
    },
    400: errorEnvelope("Parâmetros inválidos"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
  },
});

// ── GET /v1/institutions/:publicId (RF-006) ───────────────────────
const detailRoute = createRoute({
  method: "get",
  path: "/{publicId}",
  tags: ["institutions"],
  description: "Detalhe + ascendência (em public_ids) até a raiz.",
  security: [{ bearerAuth: [] }],
  request: { params: z.strictObject({ publicId: PublicIdParam }) },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.strictObject({
            data: InstitutionSchema,
            ancestry: z.array(
              z.strictObject({
                public_id: z.string(),
                name: z.string(),
                type: z.strictObject({ id: z.string(), label: z.string() }),
              }),
            ),
          }),
        },
      },
      description: "Detalhe com ascendência",
    },
    400: errorEnvelope("Parâmetros inválidos"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
  },
});

const treeRoute = createRoute({
  method: "get",
  path: "/{publicId}/tree",
  tags: ["institutions"],
  description: "Subárvore por prefixo de path (depth default 1, máx 10).",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.strictObject({ publicId: PublicIdParam }),
    query: z.strictObject({
      depth: z.coerce.number().int().min(1).max(10).default(1),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.strictObject({
            root: InstitutionSchema,
            children: z.array(InstitutionSchema),
          }),
        },
      },
      description: "Subárvore",
    },
    400: errorEnvelope("Parâmetros inválidos"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
  },
});

const historyRoute = createRoute({
  method: "get",
  path: "/{publicId}/history",
  tags: ["institutions"],
  description: "Histórico append-only de mudanças (paginado).",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.strictObject({ publicId: PublicIdParam }),
    query: z.strictObject({ page: pageNum }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.strictObject({
            data: z.array(
              z.strictObject({
                id: z.number().int(),
                public_id: z.string(),
                actor: z.string().nullable(),
                action: z.string(),
                before_json: z.string().nullable(),
                after_json: z.string().nullable(),
                created_at: z.string(),
              }),
            ),
            meta: paginationMeta,
          }),
        },
      },
      description: "Histórico paginado",
    },
    400: errorEnvelope("Parâmetros inválidos"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
  },
});

// ── PATCH /v1/institutions/:publicId (RF-007) ─────────────────────
const patchRoute = createRoute({
  method: "patch",
  path: "/{publicId}",
  tags: ["institutions"],
  description:
    "Edição limitada: name/country_code/status. public_id/type_id/path/id_institution no body ⇒ 400 (imutáveis).",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.strictObject({ publicId: PublicIdParam }),
    body: {
      content: {
        "application/json": {
          schema: z.strictObject({
            name: z.string().min(1).max(200).optional(),
            country_code: z.string().regex(COUNTRY_RE).nullable().optional(),
            status: z.enum(INSTITUTION_STATUSES).optional(),
            merged_into_public_id: z
              .string()
              .regex(PUBLIC_ID_RE)
              .nullable()
              .optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: InstitutionSchema },
      },
      description: "Instituição atualizada",
    },
    400: errorEnvelope("Parâmetros inválidos"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
  },
});

// ── POST /v1/institutions/:publicId/move (RF-008) ─────────────────
const moveRoute = createRoute({
  method: "post",
  path: "/{publicId}/move",
  tags: ["institutions"],
  description:
    "Re-vinculação explícita: valida par de tipos, anti-ciclo, max_depth; recalcula path do nó + descendentes em transação única.",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.strictObject({ publicId: PublicIdParam }),
    body: {
      content: {
        "application/json": {
          schema: z.strictObject({
            parent_public_id: z.string().regex(PUBLIC_ID_RE).nullable(),
            type_id: z.string().regex(TYPE_SLUG_RE).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: InstitutionSchema.extend({
            moved_subtree: z.number().int().min(0),
          }),
        },
      },
      description: "Instituição movida (+tamanho da subárvore movida)",
    },
    400: errorEnvelope("Regra/ciclo/max_depth violado"),
    401: errorEnvelope("Não autenticado"),
    403: errorEnvelope("Sem permissão"),
    404: errorEnvelope("Not Found"),
  },
});

// Cadeia de gate (RF-011): igual geo — fora de /v1/custom/*.
// optionalAuth popula c.var.user; firebaseAuth resolve Bearer JWT;
// adminAuth fail-closed via ADMIN_EMAILS.
institutionsRoutes.use("*", optionalAuth, firebaseAuth, adminAuth);

export function actorEmail(c: {
  get: (k: "user") => { email: string } | undefined;
}): string | null {
  return c.get("user")?.email ?? null;
}

institutionsRoutes.openapi(listRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  const q = c.req.valid("query");
  try {
    return c.json(listInstitutions(q), 200);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(listTypesRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  return c.json(listTypes(), 200);
});

institutionsRoutes.openapi(createTypeRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const body = c.req.valid("json");
    return c.json(createType(body, actorEmail(c)), 201);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(patchTypeRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    return c.json(patchType(id, body), 200);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(createLinkRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const body = c.req.valid("json");
    return c.json(createLink(body), 201);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(createInstitutionRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const body = c.req.valid("json");
    return c.json(createInstitution(body, actorEmail(c)), 201);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(detailRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const { publicId } = c.req.valid("param");
    const { institution, ancestry } = getInstitution(publicId);
    return c.json({ data: institution, ancestry }, 200);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(treeRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const { publicId } = c.req.valid("param");
    const { depth } = c.req.valid("query");
    return c.json(getTree(publicId, depth), 200);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(historyRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const { publicId } = c.req.valid("param");
    const { page } = c.req.valid("query");
    return c.json(getHistory(publicId, page), 200);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(patchRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const { publicId } = c.req.valid("param");
    const body = c.req.valid("json");
    return c.json(patchInstitution(publicId, body, actorEmail(c)), 200);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});

institutionsRoutes.openapi(moveRoute, (c) => {
  const gone = domainGone(c);
  if (gone) return gone as never;
  try {
    const { publicId } = c.req.valid("param");
    const body = c.req.valid("json");
    return c.json(moveInstitution(publicId, body, actorEmail(c)), 200);
  } catch (err) {
    if (err instanceof DomainError)
      return c.json({ error: err.message }, err.status as 400) as never;
    throw err;
  }
});
