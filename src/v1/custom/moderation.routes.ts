/**
 * F5 — rotas de moderação, registradas no router /v1/custom (herdam
 * optionalAuth/firebaseAuth/tenant). Padrão registerAdminRoutes (evita ciclo).
 * Autorização SEMPRE no servidor (requireCommunityRole); UI é conforto.
 */
import type { OpenAPIHono } from "@hono/zod-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import { getDb } from "../../db/connection.js";
import { requireAuth } from "./auth.middleware.js";
import { requireCommunityRole } from "./community-roles.service.js";
import {
  auditToCsv,
  CATEGORIES,
  type Category,
  caseDetail,
  contentAudit,
  decideCase,
  fileReport,
  getCase,
  isConflicted,
  listQueue,
  ModerationError,
  myOpinions,
  setModerationState,
} from "./moderation.service.js";

type Env = {
  Variables: {
    tenantId: string;
    user: { id_user: number; email: string; display_name: string };
  };
};

const err = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
});

const ReportBody = z.object({
  target_type: z.enum(["collection", "music", "edit"]),
  target_id: z.number().int().positive(),
  category: z.enum(CATEGORIES as unknown as [Category, ...Category[]]),
  reason: z.string().max(500).optional(),
});

/** Converte erro de domínio em resposta uniforme. */
export function moderationErrorResponse(e: unknown) {
  if (e instanceof ModerationError) {
    return { status: e.status, body: { error: e.code } };
  }
  throw e;
}

export function registerModerationRoutes(customRoutes: OpenAPIHono<Env>): void {
  const reportRoute = createRoute({
    method: "post",
    path: "/reports",
    tags: ["custom"],
    description:
      "Reporta conteúdo da comunidade (CoC §3.1). 1 report leve só avalia; " +
      "3 reportantes distintos ou 1 grave ocultam do catálogo público.",
    middleware: [requireAuth] as const,
    security: [{ bearerAuth: [] }],
    request: {
      body: { content: { "application/json": { schema: ReportBody } } },
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              ok: z.boolean(),
              duplicate: z.boolean().optional(),
            }),
          },
        },
        description: "Report registrado (ou duplicado)",
      },
      400: err("Categoria/motivo inválido"),
      401: err("Não autenticado"),
      403: err("own-content | account-too-new"),
      404: err("Alvo não encontrado"),
      429: err("Limite diário de reports"),
    },
  });

  customRoutes.openapi(reportRoute, (c) => {
    const user = c.get("user");
    const body = c.req.valid("json");
    try {
      const r = fileReport(getDb(), {
        tenantId: c.get("tenantId"),
        reporterId: user.id_user,
        targetType: body.target_type,
        targetId: body.target_id,
        category: body.category,
        reason: body.reason ?? null,
      });
      return c.json({ ok: true, duplicate: r.duplicate }, 200);
    } catch (e) {
      const { status, body: b } = moderationErrorResponse(e);
      return c.json(b, status as 400 | 403 | 404 | 429);
    }
  });

  // ───────────── A2: fila, detalhe, parecer, meus pareceres ─────────────
  const gmGuard = requireCommunityRole(getDb, "gm", "admin");
  const json = z.any();
  const asStatus = (e: unknown) => {
    const { status, body } = moderationErrorResponse(e);
    return { status: status as 400 | 403 | 404 | 409 | 422 | 429, body };
  };

  const queueRoute = createRoute({
    method: "get",
    path: "/moderation/queue",
    tags: ["custom"],
    description:
      "Fila de moderação (gm|admin): prioridade grave > 3 reports > leve, depois idade; SLA 7 dias.",
    middleware: [requireAuth, gmGuard] as const,
    security: [{ bearerAuth: [] }],
    request: {
      query: z.object({
        type: z.enum(["collection", "music", "edit"]).optional(),
        category: z
          .enum(CATEGORIES as unknown as [Category, ...Category[]])
          .optional(),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: json } },
        description: "Fila paginada por cursor",
      },
      401: err("Não autenticado"),
      403: err("Sem papel gm/admin"),
    },
  });
  customRoutes.openapi(queueRoute, (c) => {
    const q = c.req.valid("query");
    return c.json(
      listQueue(getDb(), {
        tenantId: c.get("tenantId"),
        type: q.type,
        category: q.category,
        cursor: q.cursor,
        limit: q.limit,
      }),
      200,
    );
  });

  const mineRoute = createRoute({
    method: "get",
    path: "/moderation/mine",
    tags: ["custom"],
    description:
      "Meus pareceres (histórico próprio + decisão final quando divergiu).",
    middleware: [requireAuth, gmGuard] as const,
    security: [{ bearerAuth: [] }],
    responses: {
      200: {
        content: { "application/json": { schema: json } },
        description: "Histórico",
      },
      401: err("Não autenticado"),
      403: err("Sem papel gm/admin"),
    },
  });
  customRoutes.openapi(mineRoute, (c) =>
    c.json(
      { items: myOpinions(getDb(), c.get("user").id_user, c.get("tenantId")) },
      200,
    ),
  );

  const detailRoute = createRoute({
    method: "get",
    path: "/moderation/{id}",
    tags: ["custom"],
    description:
      "Detalhe do caso: conteúdo, reports (com reportante — só gm/admin), histórico do autor, item do CoC sugerido.",
    middleware: [requireAuth, gmGuard] as const,
    security: [{ bearerAuth: [] }],
    request: { params: z.object({ id: z.coerce.number().int().positive() }) },
    responses: {
      200: {
        content: { "application/json": { schema: json } },
        description: "Detalhe",
      },
      401: err("Não autenticado"),
      403: err("Sem papel ou impedido"),
      404: err("Caso não encontrado"),
    },
  });
  customRoutes.openapi(detailRoute, (c) => {
    const db = getDb();
    const kase = getCase(db, c.req.valid("param").id, c.get("tenantId"));
    if (!kase) return c.json({ error: "not-found" }, 404);
    // impedido não enxerga reportantes/pareceres do próprio caso
    if (isConflicted(db, kase, c.get("user").id_user)) {
      return c.json({ error: "conflict-of-interest" }, 403);
    }
    return c.json(caseDetail(db, kase), 200);
  });

  const decideRoute = createRoute({
    method: "post",
    path: "/moderation/{id}/decide",
    tags: ["custom"],
    description:
      "Parecer: mantido|removido, justificativa ≥ 20 chars e item do CoC. Grave exige 2 GMs distintos (ou 1 admin); divergência sobe ao admin.",
    middleware: [requireAuth, gmGuard] as const,
    security: [{ bearerAuth: [] }],
    request: {
      params: z.object({ id: z.coerce.number().int().positive() }),
      body: {
        content: {
          "application/json": {
            schema: z.object({
              decision: z.string(),
              note: z.string(),
              coc_item: z.string(),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: { "application/json": { schema: json } },
        description: "Parecer registrado",
      },
      401: err("Não autenticado"),
      403: err("Sem papel | conflict-of-interest | admin-only"),
      404: err("Caso não encontrado"),
      409: err("already-decided | already-opined"),
      422: err("note-too-short | invalid-coc-item | invalid-decision"),
    },
  });
  customRoutes.openapi(decideRoute, (c) => {
    const body = c.req.valid("json");
    if (body.decision !== "mantido" && body.decision !== "removido") {
      return c.json({ error: "invalid-decision" }, 422);
    }
    try {
      const r = decideCase(getDb(), {
        tenantId: c.get("tenantId"),
        caseId: c.req.valid("param").id,
        actorId: c.get("user").id_user,
        decision: body.decision,
        note: body.note,
        cocItem: body.coc_item,
      });
      return c.json({ ok: true, status: r.status }, 200);
    } catch (e) {
      const { status, body: b } = asStatus(e);
      return c.json(b, status as 403 | 404 | 409 | 422);
    }
  });

  // ───────────── A3: gestão de conteúdo (somente admin; gm → 403) ─────────────
  const adminGuard = requireCommunityRole(getDb, "admin");
  const stateRoute = createRoute({
    method: "post",
    path: "/admin/content/moderation-state",
    tags: ["custom"],
    description:
      "Admin: ativa/desativa coletâneas e músicas (lote ≤ 50, motivo ≥ 10). GM só via parecer.",
    middleware: [requireAuth, adminGuard] as const,
    security: [{ bearerAuth: [] }],
    request: {
      body: {
        content: {
          "application/json": {
            schema: z.object({
              items: z.array(
                z.object({
                  type: z.enum(["collection", "music"]),
                  id: z.number().int().positive(),
                }),
              ),
              state: z.enum(["ativo", "desativado"]),
              reason: z.string(),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({ ok: z.boolean(), updated: z.number() }),
          },
        },
        description: "Estado atualizado",
      },
      401: err("Não autenticado"),
      403: err("Somente admin"),
      404: err("Item não encontrado (lote revertido)"),
      422: err("Lote ou motivo inválido"),
    },
  });
  customRoutes.openapi(stateRoute, (c) => {
    const body = c.req.valid("json");
    try {
      const updated = setModerationState(getDb(), {
        tenantId: c.get("tenantId"),
        actorId: c.get("user").id_user,
        items: body.items,
        state: body.state,
        reason: body.reason,
      });
      return c.json({ ok: true, updated }, 200);
    } catch (e) {
      const { status, body: b } = asStatus(e);
      return c.json(b, status as 404 | 422);
    }
  });

  const auditRoute = createRoute({
    method: "get",
    path: "/admin/content/audit",
    tags: ["custom"],
    description:
      "Admin: auditoria de moderação (JSON ou CSV com ?format=csv). Sem PII de reportante.",
    middleware: [requireAuth, adminGuard] as const,
    security: [{ bearerAuth: [] }],
    request: {
      query: z.object({ format: z.enum(["json", "csv"]).optional() }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: json } },
        description: "Auditoria",
      },
      401: err("Não autenticado"),
      403: err("Somente admin"),
    },
  });
  customRoutes.openapi(auditRoute, (c) => {
    const rows = contentAudit(getDb(), c.get("tenantId"));
    if (c.req.valid("query").format === "csv") {
      return c.body(auditToCsv(rows), 200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="moderacao-auditoria.csv"',
      }) as never;
    }
    return c.json({ items: rows }, 200);
  });
}
