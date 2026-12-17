/**
 * F5 — rotas de moderação, registradas no router /v1/custom (herdam
 * optionalAuth/firebaseAuth/tenant). Padrão registerAdminRoutes (evita ciclo).
 * Autorização SEMPRE no servidor (requireCommunityRole); UI é conforto.
 */
import type { OpenAPIHono } from "@hono/zod-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import { getDb } from "../../db/connection.js";
import { requireAuth } from "./auth.middleware.js";
import {
  CATEGORIES,
  type Category,
  fileReport,
  ModerationError,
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
}
