/**
 * POST /v1/custom/sync — batch LWW (gauntlet P3) + diff incremental PG-054.
 * GET /v1/custom/sync/catalog-manifest — manifest de catálogo RF-011 (§5.5).
 *
 * Rotas OpenAPI (@hono/zod-openapi) — PG-054 SPEC §265 exige "OpenAPI
 * regenerado": o contrato vive aqui + docs/openapi.json (antes procedural,
 * revisão t_13c917c5 achado HIGH: rotas fora do contrato /openapi.json).
 * Payload grande continua validado pelo mesmo SyncRequestSchema (B16).
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getDb } from "../../db/connection.js";
import type { TenantEnv } from "../../middleware/tenant.middleware.js";
import type { CustomAuthEnv } from "./auth.middleware.js";
import { publishGuardResponse } from "./moderation.routes.js";
import {
  buildCatalogManifest,
  requireSyncAuth,
  runSync,
  SyncRequestSchema,
} from "./sync.service.js";

// Contrato canônico do sync (B16/A7): validação falha ⇒ 400 "Payload
// inválido" — NÃO o "Parâmetros inválidos" genérico do zodErrorHook
// (byte-compat do cliente v1, testes onda1).
export const syncErrorHook = (
  result: { success: boolean; error?: { issues: unknown[] } },
  c: { json: (body: unknown, status: 400) => unknown },
): unknown => {
  if (result.success) return undefined;
  console.error(
    "[sync] ZodError:",
    JSON.stringify(result.error?.issues ?? [], null, 2),
  );
  return c.json({ error: "Payload inválido" }, 400);
};

export const syncRoutes = new OpenAPIHono<CustomAuthEnv & TenantEnv>({
  defaultHook: syncErrorHook,
});

// JSON malformado chega como HTTPException("Malformed JSON in request body")
// do validador do zod-openapi (upstream do handler) — contrato legado B16
// exige 400 "JSON inválido", não 500.
export function syncOnError(
  err: Error,
  c: { json: (body: unknown, status: 400 | 500) => Response },
): Response {
  if (
    err instanceof Error &&
    err.message.includes("Malformed JSON in request body")
  ) {
    return c.json({ error: "JSON inválido" }, 400);
  }
  console.error("[sync] erro não tratado:", err);
  return c.json({ error: "Erro interno no sync" }, 500);
}

syncRoutes.onError(syncOnError);

// Mesma definição do custom.routes (default "piano") — o teste de OpenAPI
// exige default:"piano" no schema X-Tenant e header documentado em TODA
// operação custom (components.schemas["X-Tenant"] compartilhado).
const tenantHeader = z.string().default("piano").openapi("X-Tenant", {
  description: "Produto LouvorJA; padrão: piano.",
});

const tenantRequest = { headers: z.object({ "X-Tenant": tenantHeader }) };

// Resposta do sync: envelope collections (LWW P3) + operator_state (web#188)
// + server_seq (cursor do diff incremental, PG-054 D6). Itens internos são
// objetos abertos (passthrough) — o contrato canônico completo vive em
// specs/sync-v2/fixtures (docs PR #29, fonte D10).
const SyncResponseSchema = z
  .object({
    collections: z.array(z.object({}).passthrough()),
    operator_state: z.array(z.object({}).passthrough()).optional(),
    server_seq: z.number().optional(),
  })
  .passthrough();

const CatalogManifestSchema = z
  .object({
    server_time: z.number(),
    languages: z.record(
      z.string(),
      z.object({
        albums: z.object({}).passthrough(),
        musics: z.object({}).passthrough(),
        bible_books: z.object({}).passthrough(),
        bible_versions: z.object({}).passthrough(),
      }),
    ),
  })
  .passthrough();

const errorResponse = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
});

const syncRoute = createRoute({
  method: "post",
  path: "/sync",
  tags: ["custom"],
  description:
    "Sync batch LWW (P3) com diff incremental PG-054: `since` = cursor opaco " +
    "(seq server-side por usuário). Ausente ⇒ envelope v1 byte-compatível " +
    "(A7/RF-016); malformado ⇒ 400 (C-04). Sempre autenticado.",
  request: {
    ...tenantRequest,
    body: {
      content: {
        "application/json": { schema: SyncRequestSchema },
      },
    },
  },
  middleware: [requireSyncAuth] as const,
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: {
        "application/json": { schema: SyncResponseSchema },
      },
      description: "Envelope de sincronização",
    },
    400: errorResponse("Payload inválido ou cursor `since` malformado"),
    403: errorResponse(
      "publish-suspended: strike nível 2/3 bloqueia a escrita",
    ),
    500: errorResponse("Erro interno no sync"),
  },
});

syncRoutes.openapi(syncRoute, async (c) => {
  // Body já validado pelo OpenAPI (defaultHook → 400 "Payload inválido").
  // JSON malformado sobe ao onError como "JSON inválido" (B16).
  const body = c.req.valid("json");
  try {
    const user = c.get("user") as { id_user: number };
    // F5-4 (RF-4.2): suspenso NÃO publica pelo outbox. Bloqueia só a ESCRITA
    // (collections com itens); pull puro segue. 403 sem efeito: o app já
    // preserva a fila local quando !res.ok.
    if (body.collections.length > 0) {
      const blocked = publishGuardResponse(
        getDb(),
        user.id_user,
        c.get("tenantId"),
      );
      if (blocked) return c.json(blocked, 403 as never);
    }
    const result = runSync(user.id_user, body, c.get("tenantId"));
    return c.json(result, 200);
  } catch (error) {
    console.error("[sync] erro:", error);
    return c.json({ error: "Erro interno no sync" }, 500);
  }
});

// PG-054 RF-011 (§5.5): manifest de mudanças do catálogo oficial por
// idioma/recurso — cliente compara sha256 por recurso e baixa só o delta
// (nunca full-refetch quando diff basta). Sync é sempre autenticado.
const catalogManifestRoute = createRoute({
  method: "get",
  path: "/sync/catalog-manifest",
  tags: ["custom"],
  description:
    "Manifest do catálogo oficial por idioma/recurso (sha256 por recurso) " +
    "para diff incremental — RF-011 §5.5. Sempre autenticado.",
  request: tenantRequest,
  middleware: [requireSyncAuth] as const,
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: {
        "application/json": { schema: CatalogManifestSchema },
      },
      description: "Manifest do catálogo",
    },
    500: errorResponse("Erro interno no manifest"),
  },
});

syncRoutes.openapi(catalogManifestRoute, (c) => {
  try {
    return c.json(buildCatalogManifest(getDb()), 200);
  } catch (error) {
    console.error("[sync] erro manifest:", error);
    return c.json({ error: "Erro interno no manifest" }, 500);
  }
});
