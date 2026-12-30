/**
 * Campanhas B1 — rotas (SPEC CC-23/24, ADDENDUM-B1 ADR-01/02).
 *
 *  Público : GET  /campaigns, POST /campaigns/{id}/dismiss, GET /campaigns/assets/{sha256}
 *  Admin   : /admin/campaigns*  e  PUT /admin/flags/{key}
 *            -> TODAS atrás de `campaignsAdminGuard` (ponto único; sem
 *               fallback para adminAuth puro).
 * Montado por UMA linha em custom.routes.ts (herda optionalAuth/firebaseAuth).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getDb } from "../../db/connection.js";
import {
  CAMPAIGNS_FLAG,
  getFlag,
  isFlagKey,
  setFlag,
} from "../../lib/appFlags.js";
import { ASSET_LIMITS, inspectImage } from "../../lib/campaignAsset.js";
import {
  getActiveLocales,
  normalizeLocale,
} from "../../lib/campaignLocales.js";
import { getMediaDir } from "../../lib/mediaDir.js";
import type { TenantEnv } from "../../middleware/tenant.middleware.js";
import type { CustomAuthEnv } from "./auth.middleware.js";
import {
  type CampaignsAdminEnv,
  campaignsAdminGuard,
} from "./campaigns.guard.js";
import {
  approveCampaign,
  CampaignError,
  createCampaign,
  dismiss,
  getCampaign,
  listCampaigns,
  pauseCampaign,
  publishCampaign,
  readPublic,
  rollbackCampaign,
  storeAsset,
  updateCampaign,
  upsertTranslation,
} from "./campaigns.service.js";

type Env = CustomAuthEnv & TenantEnv;

/** Mesma definição do custom.routes (default "piano") — exigida pelo teste OpenAPI. */
const tenantHeader = z.string().default("piano").openapi("X-Tenant", {
  description: "Produto LouvorJA; padrão: piano.",
});
const tenantRequest = { headers: z.object({ "X-Tenant": tenantHeader }) };

const errorBody = z.object({ error: z.string() }).passthrough();
const err = (description: string) => ({
  content: { "application/json": { schema: errorBody } },
  description,
});

export const campaignsRoutes = new OpenAPIHono<Env>({
  // Erros de validação do corpo mantêm o contrato do domínio (400 `{error}`).
  defaultHook: (result, c) => {
    if (result.success) return undefined;
    return c.json({ error: "Payload inválido" }, 400);
  },
});

campaignsRoutes.onError((e, c) => {
  if (e instanceof CampaignError) {
    return c.json({ error: e.message, ...e.extra }, e.status);
  }
  if (
    e instanceof Error &&
    e.message.includes("Malformed JSON in request body")
  ) {
    return c.json({ error: "JSON inválido" }, 400);
  }
  console.error(
    "[campaigns] erro não tratado:",
    e instanceof Error ? e.message : "?",
  );
  return c.json({ error: "Erro interno" }, 500);
});

// ------------------------------------------------------------- schemas
const CtaSchema = z.object({
  type: z.enum(["internal_route", "https_url"]),
  target: z.string().min(1).max(500),
});
const CampaignInputSchema = z.object({
  kind: z.enum(["signup", "recruitment", "newsletter", "share", "news"]),
  placements: z.array(z.string()).min(1).max(10),
  scope: z.enum(["global", "regional"]),
  target_locales: z.array(z.string()).max(64).optional(),
  audience: z.enum(["public", "authenticated"]),
  priority: z.number().int().min(-1000).max(1000).optional(),
  starts_at: z.string(),
  ends_at: z.string(),
  cta: CtaSchema.nullable().optional(),
});
const CampaignPatchSchema = CampaignInputSchema.partial();
const TranslationSchema = z.object({
  title: z.string().optional(),
  subtitle: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  cta_label: z.string().nullable().optional(),
  alt_text: z.string().nullable().optional(),
  asset_ref: z.number().int().nullable().optional(),
  review_status: z.enum(["draft", "machine_draft", "approved"]).optional(),
});
const AnyObj = z.object({}).passthrough();
const idParam = z.object({ id: z.string().regex(/^\d+$/) });

const PublicItemSchema = z.object({
  id: z.number(),
  revision: z.number(),
  resolved_locale: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  cta: z
    .object({
      type: z.string(),
      target: z.string().nullable(),
      label: z.string().nullable(),
    })
    .nullable(),
  asset: z
    .object({
      id: z.number(),
      sha256: z.string(),
      mime: z.string(),
      width: z.number(),
      height: z.number(),
      alt_text: z.string().nullable(),
      url: z.string(),
    })
    .nullable(),
  expires_at: z.string(),
  dismissible: z.boolean(),
});
export const PublicResponseSchema = z
  .object({
    enabled: z.boolean(),
    server_time: z.string(),
    valid_until: z.string().nullable(),
    placement: z.string(),
    locale: z.string().nullable(),
    items: z.array(PublicItemSchema),
  })
  .openapi("CampaignsPublicResponse");

// ---------------------------------------------------- admin middleware
const sec = [{ bearerAuth: [] }];

const adminCtx = (c: Context<Env>) => {
  const user = c.get("user");
  return { db: getDb(), tenantId: c.get("tenantId"), userId: user.id_user };
};
const ifMatch = (c: Context<Env>) => c.req.header("if-match");

// ===================================================== PUBLIC: list
const listPublicRoute = createRoute({
  method: "get",
  path: "/campaigns",
  tags: ["custom"],
  description:
    "Campanhas elegíveis (CC-23). Flag OFF ⇒ enabled:false e items:[]. Cache privado + ETag por contexto.",
  request: {
    ...tenantRequest,
    query: z.object({
      placement: z.string().optional(),
      locale: z.string().optional(),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: PublicResponseSchema } },
      description: "Lista (pode ser vazia)",
    },
    304: { description: "Não modificado (validador do MESMO contexto)" },
  },
});

campaignsRoutes.openapi(listPublicRoute, (c) => {
  const db = getDb();
  const tenantId = c.get("tenantId");
  const user = c.get("user") as { id_user: number } | undefined;
  const q = c.req.valid("query");
  const placement = /^[a-z][a-z0-9_-]{0,31}$/.test(q.placement ?? "")
    ? (q.placement as string)
    : "home";
  const active = getActiveLocales();
  const locale = q.locale ? normalizeLocale(q.locale, active) : null;
  const now = new Date();

  // Flag lida a CADA resposta (getFlag: TTL <= 5 s, fail-closed). Sem override do cliente.
  const enabled = getFlag(tenantId, CAMPAIGNS_FLAG);
  const result = enabled
    ? readPublic(db, {
        tenantId,
        placement,
        locale,
        userId: user?.id_user ?? null,
        now,
      })
    : {
        items: [],
        valid_until: new Date(now.getTime() + 5_000).toISOString(),
        sig: "off",
      };

  // ETag opaco por contexto — NÃO expõe token nem PII (hash sobre componentes).
  const ctx = [
    "v1",
    tenantId,
    user ? `u:${user.id_user}` : "anon",
    placement,
    locale ?? "∅",
    enabled ? "on" : "off",
    getActiveLocales().join(","),
    result.sig,
  ].join("\u0000");
  const etag = `"${createHash("sha256").update(ctx).digest("base64url").slice(0, 27)}"`;
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-cache, must-revalidate",
    // Resposta depende de identidade/locale/tenant: nenhuma CDN/proxy compartilhada.
    Vary: "Authorization, X-Tenant",
    ETag: etag,
  };
  const inm = c.req.header("if-none-match");
  // Flag/sessão/janela/elegibilidade JÁ reavaliados acima; 304 só se o contexto (incl. ON/OFF) coincide.
  if (
    enabled &&
    inm &&
    inm
      .split(",")
      .map((s) => s.trim().replace(/^W\//, ""))
      .includes(etag)
  ) {
    return new Response(null, { status: 304, headers });
  }
  for (const [k, v] of Object.entries(headers)) c.header(k, v);
  return c.json(
    {
      enabled,
      server_time: now.toISOString(),
      valid_until: result.valid_until,
      placement,
      locale,
      items: result.items,
    },
    200,
  );
});

// ===================================================== PUBLIC: dismiss
const dismissRoute = createRoute({
  method: "post",
  path: "/campaigns/{id}/dismiss",
  tags: ["custom"],
  description: "Dispensa a campanha (por usuário + revisão). Exige sessão.",
  request: {
    ...tenantRequest,
    params: idParam,
    body: {
      content: {
        "application/json": {
          schema: z.object({ revision: z.number().int().positive() }),
        },
      },
    },
  },
  security: sec,
  responses: {
    204: { description: "Dispensada" },
    401: err("Não autenticado"),
    404: err("Campanha não encontrada"),
  },
});
campaignsRoutes.openapi(dismissRoute, (c) => {
  const user = c.get("user") as { id_user: number } | undefined;
  if (!user) return c.json({ error: "Não autenticado" }, 401);
  const { id } = c.req.valid("param");
  const { revision } = c.req.valid("json");
  dismiss(getDb(), c.get("tenantId"), user.id_user, Number(id), revision);
  return c.body(null, 204);
});

// ===================================================== PUBLIC: asset bytes
const assetServeRoute = createRoute({
  method: "get",
  path: "/campaigns/assets/{sha256}",
  tags: ["custom"],
  description:
    "Bytes de um asset de campanha PUBLICADO (por sha256; imutável).",
  request: {
    ...tenantRequest,
    params: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
  },
  responses: { 200: { description: "Imagem" }, 404: err("Não encontrado") },
});
campaignsRoutes.openapi(assetServeRoute, (c) => {
  const { sha256 } = c.req.valid("param");
  const db = getDb();
  // Só serve asset referenciado por campanha PUBLICADA do tenant (sem enumeração de rascunhos).
  const row = db
    .prepare(
      `SELECT a.mime, a.storage_ref FROM campaign_asset a
       WHERE a.tenant_id = ? AND a.sha256 = ?
         AND EXISTS (SELECT 1 FROM campaign ca JOIN campaign_translation t
                       ON t.campaign_id = ca.id AND t.revision = ca.published_revision
                     WHERE ca.tenant_id = a.tenant_id AND ca.state = 'published' AND t.asset_ref = a.id)`,
    )
    .get(c.get("tenantId"), sha256) as
    | { mime: string; storage_ref: string }
    | undefined;
  if (!row) return c.json({ error: "Não encontrado" }, 404);
  const buf = readFileSync(join(getMediaDir(), row.storage_ref));
  return new Response(buf, {
    status: 200,
    headers: {
      "Content-Type": row.mime,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
});

// ========================================================== ADMIN
const adminResp = (description: string) => ({
  200: { content: { "application/json": { schema: AnyObj } }, description },
  401: err("Não autenticado"),
  403: err("Sem permissão"),
});

const adminList = createRoute({
  method: "get",
  path: "/admin/campaigns",
  tags: ["custom"],
  description: "Admin: lista campanhas do tenant.",
  request: tenantRequest,
  middleware: [campaignsAdminGuard] as const,
  security: sec,
  responses: adminResp("Lista"),
});
campaignsRoutes.openapi(adminList, (c) => {
  const { db, tenantId } = adminCtx(c);
  return c.json({ data: listCampaigns(db, tenantId) }, 200);
});

const adminGet = createRoute({
  method: "get",
  path: "/admin/campaigns/{id}",
  tags: ["custom"],
  description: "Admin: detalhe com traduções da revisão atual e lacunas.",
  request: { ...tenantRequest, params: idParam },
  middleware: [campaignsAdminGuard] as const,
  security: sec,
  responses: { ...adminResp("Detalhe"), 404: err("Não encontrada") },
});
campaignsRoutes.openapi(adminGet, (c) => {
  const { db, tenantId } = adminCtx(c);
  const r = getCampaign(db, tenantId, Number(c.req.valid("param").id));
  return c.json(r as Record<string, unknown>, 200);
});

const adminCreate = createRoute({
  method: "post",
  path: "/admin/campaigns",
  tags: ["custom"],
  description:
    "Admin: cria campanha (draft, revisão 1). Estado/revisão do cliente são ignorados.",
  request: {
    ...tenantRequest,
    body: { content: { "application/json": { schema: CampaignInputSchema } } },
  },
  middleware: [campaignsAdminGuard] as const,
  security: sec,
  responses: {
    201: {
      content: { "application/json": { schema: AnyObj } },
      description: "Criada",
    },
    400: err("Payload inválido"),
    401: err("Não autenticado"),
    403: err("Sem permissão"),
  },
});
campaignsRoutes.openapi(adminCreate, (c) => {
  const { db, tenantId, userId } = adminCtx(c);
  return c.json(
    createCampaign(db, tenantId, userId, c.req.valid("json")) as Record<
      string,
      unknown
    >,
    201,
  );
});

const adminUpdate = createRoute({
  method: "put",
  path: "/admin/campaigns/{id}",
  tags: ["custom"],
  description:
    "Admin: edita (If-Match obrigatório). Revisão aprovada/publicada ⇒ nova revisão.",
  request: {
    ...tenantRequest,
    params: idParam,
    body: { content: { "application/json": { schema: CampaignPatchSchema } } },
  },
  middleware: [campaignsAdminGuard] as const,
  security: sec,
  responses: {
    ...adminResp("Atualizada"),
    404: err("Não encontrada"),
    412: err("Revisão divergente"),
    428: err("If-Match obrigatório"),
  },
});
campaignsRoutes.openapi(adminUpdate, (c) => {
  const { db, tenantId, userId } = adminCtx(c);
  const r = updateCampaign(
    db,
    tenantId,
    userId,
    Number(c.req.valid("param").id),
    ifMatch(c),
    c.req.valid("json"),
  );
  return c.json(r as Record<string, unknown>, 200);
});

const adminTranslate = createRoute({
  method: "put",
  path: "/admin/campaigns/{id}/translations/{locale}",
  tags: ["custom"],
  description: "Admin: grava a tradução de um locale ativo (texto sem HTML).",
  request: {
    ...tenantRequest,
    params: z.object({
      id: z.string().regex(/^\d+$/),
      locale: z.string().min(2).max(12),
    }),
    body: { content: { "application/json": { schema: TranslationSchema } } },
  },
  middleware: [campaignsAdminGuard] as const,
  security: sec,
  responses: {
    ...adminResp("Tradução gravada"),
    400: err("Inválida"),
    404: err("Não encontrada"),
  },
});
campaignsRoutes.openapi(adminTranslate, (c) => {
  const { db, tenantId, userId } = adminCtx(c);
  const { id, locale } = c.req.valid("param");
  return c.json(
    upsertTranslation(
      db,
      tenantId,
      userId,
      Number(id),
      locale,
      c.req.valid("json"),
    ) as Record<string, unknown>,
    200,
  );
});

const transition = (
  path: string,
  description: string,
  bodySchema?: z.ZodTypeAny,
) =>
  createRoute({
    method: "post",
    path,
    tags: ["custom"],
    description,
    request: {
      ...tenantRequest,
      params: idParam,
      ...(bodySchema
        ? {
            body: {
              content: { "application/json": { schema: bodySchema } },
              required: false as const,
            },
          }
        : {}),
    },
    middleware: [campaignsAdminGuard] as const,
    security: sec,
    responses: {
      ...adminResp("Transição aplicada"),
      404: err("Não encontrada"),
      409: err("Estado não permite"),
      412: err("Revisão divergente"),
      422: err("Lacunas de tradução/revisão"),
      428: err("If-Match obrigatório"),
    },
  });

campaignsRoutes.openapi(
  transition(
    "/admin/campaigns/{id}/approve",
    "Admin: aprova a revisão atual (autor≠aprovador; self_approved com 1 admin elegível).",
  ),
  (c) => {
    const { db, tenantId, userId } = adminCtx(c);
    return c.json(
      approveCampaign(
        db,
        tenantId,
        userId,
        Number(c.req.valid("param").id),
        ifMatch(c),
      ) as Record<string, unknown>,
      200,
    );
  },
);
campaignsRoutes.openapi(
  transition(
    "/admin/campaigns/{id}/publish",
    "Admin: publica a revisão aprovada (atômico; global exige 100% dos locales).",
  ),
  (c) => {
    const { db, tenantId, userId } = adminCtx(c);
    return c.json(
      publishCampaign(
        db,
        tenantId,
        userId,
        Number(c.req.valid("param").id),
        ifMatch(c),
      ) as Record<string, unknown>,
      200,
    );
  },
);
campaignsRoutes.openapi(
  transition(
    "/admin/campaigns/{id}/pause",
    "Admin: pausa (kill switch por campanha; precede qualquer janela).",
    z.object({ reason: z.string().max(300).optional() }),
  ),
  async (c) => {
    const { db, tenantId, userId } = adminCtx(c);
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    return c.json(
      pauseCampaign(
        db,
        tenantId,
        userId,
        Number(c.req.valid("param").id),
        ifMatch(c),
        body.reason,
      ) as Record<string, unknown>,
      200,
    );
  },
);
campaignsRoutes.openapi(
  transition(
    "/admin/campaigns/{id}/rollback",
    "Admin: volta a publicar uma revisão previamente aprovada e ainda elegível.",
    z.object({ to_revision: z.number().int().positive() }),
  ),
  async (c) => {
    const { db, tenantId, userId } = adminCtx(c);
    const body = (await c.req.json().catch(() => ({}))) as {
      to_revision?: number;
    };
    if (!Number.isInteger(body.to_revision))
      throw new CampaignError(400, "to_revision obrigatório");
    return c.json(
      rollbackCampaign(
        db,
        tenantId,
        userId,
        Number(c.req.valid("param").id),
        ifMatch(c),
        body.to_revision as number,
      ) as Record<string, unknown>,
      200,
    );
  },
);

// ------------------------------------------------------------ assets
const assetUploadRoute = createRoute({
  method: "post",
  path: "/admin/campaigns/{id}/assets",
  tags: ["custom"],
  description:
    "Admin: upload de imagem (corpo binário). MIME REAL por magic bytes, limites de bytes/dimensões, sha256, sem SVG.",
  request: { ...tenantRequest, params: idParam },
  middleware: [campaignsAdminGuard] as const,
  security: sec,
  responses: {
    ...adminResp("Asset já existente (idempotente por sha256)"),
    201: {
      content: { "application/json": { schema: AnyObj } },
      description: "Criado",
    },
    404: err("Campanha não encontrada"),
    413: err("Acima do limite de bytes"),
    415: err("Tipo não suportado"),
    422: err("Dimensões inválidas"),
  },
});
campaignsRoutes.openapi(assetUploadRoute, async (c) => {
  const { db, tenantId, userId } = adminCtx(c);
  const id = Number(c.req.valid("param").id);
  getCampaign(db, tenantId, id); // 404 se não é do tenant
  const declared = Number(c.req.header("content-length") ?? "0");
  if (declared > ASSET_LIMITS.maxBytes)
    throw new CampaignError(413, "Arquivo acima do limite");
  const buf = Buffer.from(await c.req.arrayBuffer());
  const r = inspectImage(buf);
  if (!r.ok) {
    const map = {
      too_large: 413,
      unsupported_type: 415,
      empty: 415,
      corrupt: 415,
      bad_dimensions: 422,
    } as const;
    throw new CampaignError(map[r.reason], `Asset rejeitado: ${r.reason}`);
  }
  const ext =
    r.mime === "image/png" ? "png" : r.mime === "image/jpeg" ? "jpg" : "webp";
  const storageRef = join("campaigns", tenantId, `${r.sha256}.${ext}`);
  const abs = join(getMediaDir(), storageRef);
  mkdirSync(dirname(abs), { recursive: true });
  const res = storeAsset(db, tenantId, userId, r, storageRef);
  if (res.created) writeFileSync(abs, buf);
  const { storage_ref: _s, ...pub } = res.asset as Record<string, unknown>;
  return c.json(pub, res.created ? 201 : 200);
});

// -------------------------------------------------------------- flags
const setFlagRoute = createRoute({
  method: "put",
  path: "/admin/flags/{key}",
  tags: ["custom"],
  description:
    "Admin: liga/desliga uma flag da allowlist (auditado em audit_events).",
  request: {
    ...tenantRequest,
    params: z.object({ key: z.string().min(1).max(64) }),
    body: {
      content: {
        "application/json": { schema: z.object({ enabled: z.boolean() }) },
      },
    },
  },
  middleware: [campaignsAdminGuard] as const,
  security: sec,
  responses: {
    ...adminResp("Flag atualizada"),
    422: err("Chave fora da allowlist"),
  },
});
campaignsRoutes.openapi(setFlagRoute, (c) => {
  const { tenantId, userId } = adminCtx(c);
  const { key } = c.req.valid("param");
  if (!isFlagKey(key)) return c.json({ error: "Chave fora da allowlist" }, 422);
  const { enabled } = c.req.valid("json");
  setFlag({ tenantId, key, enabled, actor: `user:${userId}` });
  return c.json({ key, enabled }, 200);
});

export type { CampaignsAdminEnv };
