import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getDb } from "../../db/connection.js";
import type { TenantEnv } from "../../middleware/tenant.middleware.js";
import {
  type CustomAuthEnv,
  optionalAuth,
  requireAuth,
} from "./auth.middleware.js";
import {
  AuthResponseSchema,
  CreateCustomCollectionSchema,
  CreateCustomLyricSchema,
  CreateCustomMusicSchema,
  CustomCollectionSchema,
  CustomCollectionsListResponseSchema,
  CustomLyricSchema,
  CustomLyricsListResponseSchema,
  CustomMusicSchema,
  CustomMusicsListResponseSchema,
  DeleteAccountSchema,
  ForgotPasswordSchema,
  LoginSchema,
  MeResponseSchema,
  // Auth
  RegisterSchema,
  ResetPasswordSchema,
  UpdateCustomCollectionSchema,
  UpdateCustomLyricSchema,
  UpdateCustomMusicSchema,
} from "./custom.schemas.js";
import {
  e2eFixtureBlockedJson,
  isE2EFixtureBlockEnabled,
  whichE2EFixtureField,
} from "./e2e-fixture-guard.js";
import { firebaseAuth } from "./firebase-auth.middleware.js";
import {
  listUnreadNotifications,
  markAllRead,
  promoteMusicToF,
} from "./promotion.service.js";
import {
  checkAnomalyAndFreeze,
  creditPoints,
  evaluateBadges,
  getRanking,
  getUserPosition,
  recordCollectionUse,
} from "./ranking.service.js";
import {
  completeWeeklyTask,
  getWeeklyTasksForUser,
  isoWeekKey,
} from "./weekly-tasks.service.js";

// G1 guardrail E2E — resposta 403 declarada nas rotas de escrita (OpenAPI).
const E2E_FIXTURE_BLOCKED_RESPONSE = {
  description:
    "Fixture de teste E2E bloqueada (guardrail: produção não recebe dados de teste; BLOCK_E2E_FIXTURES=false desativa em staging/local)",
  content: {
    "application/json": {
      schema: z.object({ error: z.string(), message: z.string() }),
    },
  },
} as const;

// lint: row types das tabelas custom (evitam 'as any' nas queries)
type CollectionRow = {
  id_collection: number;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  cover_url: string | null;
  // t_c68a47ac: 1 = cover_url só para o dono (default, LGPD conservador)
  cover_private: number;
  owner_id: number | null;
  author_name: string | null;
  visibility: "public" | "private";
  // F5-3: estado de moderação (migration 049); NULL/'ativo' = visível
  moderation_state?: "ativo" | "desativado" | null;
  client_uuid: string | null;
  deleted_at: number | null;
  updated_at_ms: number | null;
  musics_count?: number;
  is_owner?: number;
};
type MusicRow = {
  id_music: number;
  id_collection: number;
  name: string | null;
  lyric: string | null;
  auxiliary_lyric: string | null;
  id_file_audio: number | null;
  id_file_instrumental: number | null;
  id_file_image: number | null;
  duration: number | null;
  official_music_id: number | null;
  owner_id: number | null;
  created_at: string;
  updated_at: string;
  client_uuid: string | null;
  deleted_at: number | null;
  updated_at_ms: number | null;
};
type LyricRow = {
  id_lyric: number;
  id_music: number;
  lyric: string | null;
  aux_lyric: string | null;
  id_file_image: number | null;
  time: string | null;
  instrumental_time: string | null;
  show_slide: number;
  order: number;
  created_at: string | null;
  updated_at: string | null;
};
type UserRow = {
  id_user: number;
  email: string;
  password_hash: string;
  display_name: string | null;
};
type SessionRow = {
  id_user: number;
  email: string;
  display_name: string | null;
};

const customRoutes = new OpenAPIHono<CustomAuthEnv & TenantEnv>();
const tenantHeader = z.string().default("piano").openapi("X-Tenant", {
  description: "Produto LouvorJA; padrão: piano.",
});

const tenantRequest = { headers: z.object({ "X-Tenant": tenantHeader }) };

/**
 * t_c68a47ac (cover privacy): redige cover_url quando a capa é privada e o
 * viewer não é o dono. Aplica-se a TODA resposta de coletânea (list/detail).
 */
function redactCoverForViewer<
  T extends {
    cover_url?: string | null;
    cover_private?: number;
    owner_id?: number | null;
  },
>(row: T, viewerId?: number): T {
  if (
    row.cover_private === 1 &&
    (viewerId === undefined || row.owner_id !== viewerId)
  ) {
    return { ...row, cover_url: null };
  }
  return row;
}

function withTenantHeader<T extends { request?: Record<string, unknown> }>(
  route: T,
): T {
  return {
    ...route,
    request: { ...route.request, ...tenantRequest },
  };
}

const openapi = customRoutes.openapi.bind(customRoutes);
customRoutes.openapi = ((...args: Parameters<typeof customRoutes.openapi>) => {
  const [route, handler, hook] = args;
  return openapi(withTenantHeader(route), handler, hook);
}) as typeof customRoutes.openapi;

// Rotas públicas (sem auth): health/register/login. Todo o resto valida sessão
// via optionalAuth (leitura aceita anônimo) ou exige owner check na rota.
customRoutes.use("*", optionalAuth);
customRoutes.use("*", firebaseAuth);
// F5-4: strike nível 2/3 bloqueia ESCRITA de publicação. Hono só aplica use() às rotas
// registradas DEPOIS dele — por isso fica aqui, antes de qualquer rota.
customRoutes.use("*", requirePublishAllowed as never);

// ============================================
// Collections
// ============================================

const listCollectionsRoute = createRoute({
  method: "get",
  path: "/collections",
  tags: ["custom"],
  description:
    "Lista coletâneas customizadas (públicas + minhas se autenticado)",
  request: tenantRequest,
  middleware: [optionalAuth] as const,
  responses: {
    200: {
      content: {
        "application/json": { schema: CustomCollectionsListResponseSchema },
      },
      description: "Lista de coletâneas",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(listCollectionsRoute, (c) => {
  try {
    const db = getDb();
    const user = c.get("user") as { id_user: number } | undefined;
    const tenantId = c.get("tenantId");

    // api#82: privada só o dono vê. Deslogado vê apenas públicas.
    // is_owner é FLAG booleano (1/0) — NUNCA o id do usuário (bug achado por
    // E2E do APK 07/10/2026: dono aparecia como não-dono no app).
    const params: unknown[] = [];
    const query = `
      SELECT cc.*, COUNT(cm.id_music) as musics_count,
             cu.display_name as owner_name,
             ${user ? "CASE WHEN cc.owner_id = ? THEN 1 ELSE 0 END" : "0"} as is_owner
      FROM custom_collections cc
      LEFT JOIN custom_musics cm ON cm.id_collection = cc.id_collection
      LEFT JOIN custom_users cu ON cu.id_user = cc.owner_id
      WHERE cc.tenant_id = ?
        AND ${user ? "(cc.visibility = 'public' OR cc.owner_id = ?)" : "cc.visibility = 'public'"}
        AND ${user ? `(${visibleFilter("collection", "cc")} OR cc.owner_id = ?)` : visibleFilter("collection", "cc")}
        ${
          user
            ? `AND NOT EXISTS (
          SELECT 1 FROM custom_user_blocks b
          WHERE b.blocker_id = ? AND b.blocked_id = cc.owner_id
        )`
            : ""
        }
      GROUP BY cc.id_collection ORDER BY cc.updated_at DESC
    `;
    if (user) params.push(user.id_user); // is_owner
    params.push(tenantId);
    if (user) params.push(user.id_user); // filtro de visibilidade
    if (user) params.push(user.id_user); // dono vê a própria coletânea oculta/desativada (F5)
    if (user) params.push(user.id_user); // autores bloqueados (App Store 1.2)

    const collections = db
      .prepare(query)
      .all(...(params as string[])) as CollectionRow[];

    // Paginação (query da Comunidade): page/per_page via query string.
    const page = Math.max(1, Number(c.req.query("page") ?? 1) || 1);
    const perPageRaw = Number(c.req.query("per_page") ?? 24) || 24;
    const perPage = Math.min(100, Math.max(1, perPageRaw));
    const start = (page - 1) * perPage;
    const pageItems = collections.slice(start, start + perPage);

    return c.json(
      {
        data: pageItems.map((r) => redactCoverForViewer(r, user?.id_user)),
        meta: {
          total: collections.length,
          page,
          per_page: perPage,
          last_page: Math.max(1, Math.ceil(collections.length / perPage)),
        },
      },
      200,
    );
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao listar coletâneas" }, 500);
  }
});

const createCollectionRoute = createRoute({
  method: "post",
  path: "/collections",
  tags: ["custom"],
  description: "Cria uma nova coletânea customizada",
  middleware: [optionalAuth] as const,
  request: {
    body: {
      content: { "application/json": { schema: CreateCustomCollectionSchema } },
    },
  },
  responses: {
    201: {
      content: { "application/json": { schema: CustomCollectionSchema } },
      description: "Coletânea criada",
    },
    400: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Dados inválidos",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado (api#82: escrita exige identidade)",
    },
    403: E2E_FIXTURE_BLOCKED_RESPONSE,
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(createCollectionRoute, async (c) => {
  try {
    const body = c.req.valid("json");
    const db = getDb();
    const user = c.get("user") as { id_user: number } | undefined;

    // api#82 hardening: escrita na API exige identidade (sem auth cria
    // local no cliente — a API nunca recebe anônimo).
    if (!user) return c.json({ error: "Não autenticado" }, 401);

    // G1 guardrail E2E: fixture de teste não entra em produção (D4: name).
    if (isE2EFixtureBlockEnabled()) {
      const field = whichE2EFixtureField({ name: body.name });
      if (field) return c.json(e2eFixtureBlockedJson(field), 403);
    }

    const result = db
      .prepare(
        `INSERT INTO custom_collections (name, description, owner_id, author_name, visibility, tenant_id, cover_url, cover_private) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        body.name,
        body.description ?? null,
        user.id_user,
        body.author_name ?? null,
        body.visibility ?? "public",
        c.get("tenantId"),
        body.cover_url ?? null,
        body.cover_private === false ? 0 : 1,
      );

    const collection = db
      .prepare(`SELECT * FROM custom_collections WHERE id_collection = ?`)
      .get(result.lastInsertRowid) as CollectionRow | undefined;
    if (!collection) {
      return c.json({ error: "Erro ao criar coletânea" }, 500);
    }

    // F2: publicar coletânea pública credita +10 (SPEC §2). Privada não pontua.
    if ((body.visibility ?? "public") === "public") {
      creditPoints(db, user.id_user, "publish", Number(result.lastInsertRowid));
      checkAnomalyAndFreeze(db, user.id_user);
      evaluateBadges(db, user.id_user);
    }

    return c.json({ ...collection, musics_count: 0 }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao criar coletânea" }, 500);
  }
});

const getCollectionRoute = createRoute({
  method: "get",
  path: "/collections/{id}",
  tags: ["custom"],
  description: "Detalhe de uma coletânea customizada",
  middleware: [optionalAuth] as const,
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da coletânea", example: "1" }),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: CustomCollectionSchema } },
      description: "Coletânea encontrada",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Coletânea não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(getCollectionRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const db = getDb();
    const user = c.get("user") as { id_user: number } | undefined;

    const collection = db
      .prepare(
        `SELECT cc.*, COUNT(cm.id_music) as musics_count
         FROM custom_collections cc
         LEFT JOIN custom_musics cm ON cm.id_collection = cc.id_collection
         WHERE cc.id_collection = ? AND cc.tenant_id = ?
         GROUP BY cc.id_collection`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as CollectionRow | undefined;

    if (!collection) {
      return c.json({ error: "Coletânea não encontrada" }, 404);
    }

    // api#82: privada só o dono acessa (404, não 403 — não revela existência)
    if (
      collection.visibility === "private" &&
      (!user || collection.owner_id !== user.id_user)
    ) {
      return c.json({ error: "Coletânea não encontrada" }, 404);
    }

    // F5-3/D1: desativada OU oculta por report some do público; só o dono ainda a vê
    if (
      (!user || collection.owner_id !== user.id_user) &&
      !isVisible(db, "collection", collection.id_collection)
    ) {
      return c.json({ error: "Coletânea não encontrada" }, 404);
    }

    return c.json(redactCoverForViewer(collection, user?.id_user), 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao buscar coletânea" }, 500);
  }
});

const updateCollectionRoute = createRoute({
  method: "put",
  path: "/collections/{id}",
  tags: ["custom"],
  description: "Atualiza uma coletânea customizada",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da coletânea", example: "1" }),
    }),
    body: {
      content: { "application/json": { schema: UpdateCustomCollectionSchema } },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: CustomCollectionSchema } },
      description: "Coletânea atualizada",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Coletânea não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(updateCollectionRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb();
    const user = c.get("user") as { id_user: number };

    const collection = db
      .prepare(
        `SELECT * FROM custom_collections WHERE id_collection = ? AND tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as CollectionRow | undefined;

    if (!collection) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_collections WHERE id_collection = ?`)
        .get(parseInt(id, 10));
      return c.json(
        { error: exists ? "Sem permissão" : "Coletânea não encontrada" },
        exists ? 403 : 404,
      );
    }

    // Apenas dono pode editar (coletâneas sem dono permanecem públicas p/ leitura, mas sem edição)
    if (collection.owner_id != null && collection.owner_id !== user.id_user) {
      return c.json({ error: "Sem permissão" }, 403);
    }

    db.prepare(
      `UPDATE custom_collections
       SET name = ?, description = ?, cover_url = ?, visibility = ?, cover_private = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id_collection = ?`,
    ).run(
      body.name ?? collection.name,
      body.description ?? collection.description,
      body.cover_url !== undefined ? body.cover_url : collection.cover_url,
      body.visibility ?? collection.visibility,
      body.cover_private !== undefined
        ? body.cover_private
          ? 1
          : 0
        : collection.cover_private,
      parseInt(id, 10),
    );

    const updated = db
      .prepare(
        `SELECT cc.*, COUNT(cm.id_music) as musics_count
         FROM custom_collections cc
         LEFT JOIN custom_musics cm ON cm.id_collection = cc.id_collection
         WHERE cc.id_collection = ?
         GROUP BY cc.id_collection`,
      )
      .get(parseInt(id, 10)) as CollectionRow | undefined;

    return c.json(updated, 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao atualizar coletânea" }, 500);
  }
});

const deleteCollectionRoute = createRoute({
  method: "delete",
  path: "/collections/{id}",
  tags: ["custom"],
  description: "Remove uma coletânea customizada (cascade em músicas)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da coletânea", example: "1" }),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ success: z.boolean() }) },
      },
      description: "Coletânea removida",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Coletânea não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(deleteCollectionRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const db = getDb();
    const user = c.get("user") as { id_user: number };

    const collection = db
      .prepare(
        `SELECT * FROM custom_collections WHERE id_collection = ? AND tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as CollectionRow | undefined;

    if (!collection) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_collections WHERE id_collection = ?`)
        .get(parseInt(id, 10));
      return c.json(
        { error: exists ? "Sem permissão" : "Coletânea não encontrada" },
        exists ? 403 : 404,
      );
    }

    // Apenas dono pode deletar
    if (collection.owner_id != null && collection.owner_id !== user.id_user) {
      return c.json({ error: "Sem permissão" }, 403);
    }

    db.prepare(
      `DELETE FROM custom_collections WHERE id_collection = ? AND tenant_id = ?`,
    ).run(parseInt(id, 10), c.get("tenantId"));

    return c.json({ success: true }, 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao remover coletânea" }, 500);
  }
});

// ============================================
// Musics
// ============================================

// GET /musics — todas as músicas custom (qualquer coletânea), p/ seletor do editor
const listAllMusicsRoute = createRoute({
  method: "get",
  path: "/musics",
  tags: ["custom"],
  description: "Lista todas as músicas custom (de todas as coletâneas)",
  request: {},
  responses: {
    200: {
      content: {
        "application/json": { schema: CustomMusicsListResponseSchema },
      },
      description: "Lista de músicas",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(listAllMusicsRoute, (c) => {
  try {
    const db = getDb();
    const viewerId =
      (c.get("user") as { id_user: number } | undefined)?.id_user ?? -1;

    const musics = db
      .prepare(
        `SELECT cm.*,
                cc.name as collection_name,
                f_audio.url as audio_url,
                f_inst.url as instrumental_url,
                f_img.url as image_url,
                f_img.image_position as image_position
         FROM custom_musics cm
         INNER JOIN custom_collections cc ON cm.id_collection = cc.id_collection
         LEFT JOIN files f_audio ON cm.id_file_audio = f_audio.id_file
         LEFT JOIN files f_inst ON cm.id_file_instrumental = f_inst.id_file
         LEFT JOIN files f_img ON cm.id_file_image = f_img.id_file
         WHERE cc.tenant_id = ?
           AND (${visibleFilter("music", "cm")} AND ${visibleFilter("collection", "cc")}
                OR cm.owner_id = ?)
         ORDER BY cm.name`,
      )
      .all(c.get("tenantId"), viewerId) as (MusicRow & {
      collection_name: string;
      audio_url: string | null;
      instrumental_url: string | null;
      image_url: string | null;
      image_position: number | null;
    })[];

    return c.json(
      {
        data: musics,
        meta: {
          total: musics.length,
          per_page: musics.length,
          current_page: 1,
          last_page: 1,
        },
      },
      200,
    );
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao listar músicas" }, 500);
  }
});

const listMusicsRoute = createRoute({
  method: "get",
  path: "/collections/{id}/musics",
  tags: ["custom"],
  description: "Lista músicas de uma coletânea customizada",
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da coletânea", example: "1" }),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: CustomMusicsListResponseSchema },
      },
      description: "Lista de músicas",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Coletânea não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(listMusicsRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const db = getDb();
    const collectionId = parseInt(id, 10);
    const viewerId =
      (c.get("user") as { id_user: number } | undefined)?.id_user ?? -1;
    const exists = db
      .prepare(
        `SELECT owner_id FROM custom_collections WHERE id_collection = ? AND tenant_id = ?`,
      )
      .get(collectionId, c.get("tenantId")) as
      | { owner_id: number | null }
      | undefined;
    if (!exists) return c.json({ error: "Coletânea não encontrada" }, 404);
    // D1: coletânea oculta/desativada ⇒ 404 p/ público; dono continua vendo
    if (
      exists.owner_id !== viewerId &&
      !isVisible(db, "collection", collectionId)
    ) {
      return c.json({ error: "Coletânea não encontrada" }, 404);
    }

    const musics = db
      .prepare(
        `SELECT cm.*,
                f_audio.url as audio_url,
                f_inst.url as instrumental_url,
                f_img.url as image_url,
                f_img.image_position as image_position
         FROM custom_musics cm
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         LEFT JOIN files f_audio ON cm.id_file_audio = f_audio.id_file
         LEFT JOIN files f_inst ON cm.id_file_instrumental = f_inst.id_file
         LEFT JOIN files f_img ON cm.id_file_image = f_img.id_file
         WHERE cm.id_collection = ? AND cc.tenant_id = ?
           AND (${visibleFilter("music", "cm")} OR cm.owner_id = ?)
         ORDER BY cm.name`,
      )
      .all(collectionId, c.get("tenantId"), viewerId) as MusicRow[];

    return c.json(
      {
        data: musics,
        meta: {
          total: musics.length,
          per_page: musics.length,
          current_page: 1,
          last_page: 1,
        },
      },
      200,
    );
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao listar músicas" }, 500);
  }
});

// POST /collections/{id}/musics/{musicId}/copy — clona música (com letra/áudio/bg) p/ outra coletânea
const copyMusicRoute = createRoute({
  method: "post",
  path: "/collections/{id}/musics/{musicId}/copy",
  tags: ["custom"],
  description:
    "Copia uma música custom existente para esta coletânea (com letra e mídia)",
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da coletânea destino" }),
      musicId: z.string().openapi({ description: "ID da música de origem" }),
    }),
  },
  responses: {
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    200: {
      content: { "application/json": { schema: CustomMusicSchema } },
      description: "Música já existia na coletânea destino (idempotente)",
    },
    201: {
      content: { "application/json": { schema: CustomMusicSchema } },
      description: "Música copiada",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Música ou coletânea não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(copyMusicRoute, (c) => {
  try {
    const { id, musicId } = c.req.valid("param");
    const db = getDb();

    const src = db
      .prepare(
        `SELECT cm.* FROM custom_musics cm
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         WHERE cm.id_music = ? AND cc.tenant_id = ?`,
      )
      .get(parseInt(musicId, 10), c.get("tenantId")) as MusicRow | undefined;
    if (!src) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_musics WHERE id_music = ?`)
        .get(parseInt(musicId, 10));
      return c.json(
        { error: exists ? "Sem permissão" : "Música de origem não encontrada" },
        exists ? 403 : 404,
      );
    }

    const dest = db
      .prepare(
        `SELECT * FROM custom_collections
         WHERE id_collection = ? AND tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as CollectionRow | undefined;
    if (!dest) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_collections WHERE id_collection = ?`)
        .get(parseInt(id, 10));
      return c.json(
        {
          error: exists ? "Sem permissão" : "Coletânea destino não encontrada",
        },
        exists ? 403 : 404,
      );
    }

    // Evita duplicar na mesma coletânea
    const dup = db
      .prepare(
        "SELECT * FROM custom_musics WHERE id_collection = ? AND name = ?",
      )
      .get(parseInt(id, 10), src.name) as MusicRow | undefined;
    if (dup) return c.json(dup, 200);

    const lyrics = db
      .prepare(
        'SELECT * FROM custom_lyrics WHERE id_music = ? ORDER BY "order", id_lyric',
      )
      .all(src.id_music) as LyricRow[];
    const copyMusic = db.transaction(() => {
      const result = db
        .prepare(
          `INSERT INTO custom_musics (id_collection, name, lyric, auxiliary_lyric, id_file_audio, id_file_instrumental, id_file_image, duration, official_music_id, owner_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          parseInt(id, 10),
          src.name,
          src.lyric,
          src.auxiliary_lyric,
          src.id_file_audio,
          src.id_file_instrumental,
          src.id_file_image,
          src.duration,
          src.official_music_id,
          dest.owner_id,
        );
      const newId = result.lastInsertRowid as number;
      const insertLyric = db.prepare(
        `INSERT INTO custom_lyrics (id_music, lyric, aux_lyric, id_file_image, time, instrumental_time, show_slide, "order")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const l of lyrics) {
        insertLyric.run(
          newId,
          l.lyric,
          l.aux_lyric,
          l.id_file_image,
          l.time,
          l.instrumental_time,
          l.show_slide ?? 1,
          l.order ?? 0,
        );
      }
      return newId;
    });
    const newId = copyMusic();

    const music = db
      .prepare("SELECT * FROM custom_musics WHERE id_music = ?")
      .get(newId) as MusicRow | undefined;
    return c.json(music, 201);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao copiar música" }, 500);
  }
});

const createMusicRoute = createRoute({
  method: "post",
  path: "/collections/{id}/musics",
  tags: ["custom"],
  description: "Cria uma nova música em uma coletânea customizada",
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da coletânea", example: "1" }),
    }),
    body: {
      content: { "application/json": { schema: CreateCustomMusicSchema } },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: CustomMusicSchema } },
      description:
        "Música já existia (dedup por client_uuid) — retorna a existente",
    },
    201: {
      content: { "application/json": { schema: CustomMusicSchema } },
      description: "Música criada",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Coletânea não encontrada",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão ou fixture bloqueada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(createMusicRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");

    // G1 guardrail E2E: fixture de teste não entra em produção (D4: name
    // se não-null — música pode ser só link p/ hino oficial).
    if (isE2EFixtureBlockEnabled()) {
      const field = whichE2EFixtureField({ name: body.name });
      if (field) return c.json(e2eFixtureBlockedJson(field), 403);
    }

    const db = getDb();

    const collection = db
      .prepare(
        `SELECT * FROM custom_collections WHERE id_collection = ? AND tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as CollectionRow | undefined;

    if (!collection) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_collections WHERE id_collection = ?`)
        .get(parseInt(id, 10));
      if (exists) return c.json({ error: "Sem permissão" }, 403);
      return c.json({ error: "Coletânea não encontrada" }, 404);
    }

    // Dedup de imports (app#336 fase 3): mesmo owner + mesmo client_uuid
    // (hash determinístico do conteúdo) → retorna o registro existente
    // sem duplicar (200 em vez de 201).
    if (body.client_uuid) {
      const existing = db
        .prepare(
          `SELECT id_music FROM custom_musics
           WHERE owner_id = ? AND client_uuid = ?`,
        )
        .get(collection.owner_id, body.client_uuid) as
        | { id_music: number }
        | undefined;
      if (existing) {
        const full = db
          .prepare(`SELECT * FROM custom_musics WHERE id_music = ?`)
          .get(existing.id_music) as Record<string, unknown>;
        return c.json(full as never, 200);
      }
    }

    const result = db
      .prepare(
        `INSERT INTO custom_musics (id_collection, name, lyric, auxiliary_lyric, id_file_audio, id_file_instrumental, id_file_image, duration, official_music_id, owner_id, client_uuid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parseInt(id, 10),
        body.name,
        body.lyric ?? null,
        body.auxiliary_lyric ?? null,
        body.id_file_audio ?? null,
        body.id_file_instrumental ?? null,
        body.id_file_image ?? null,
        body.duration ?? null,
        body.official_music_id ?? null,
        collection.owner_id,
        body.client_uuid ?? null,
      );

    // Link p/ hino oficial: herda nome/duração da tabela oficial p/ a lista.
    if (body.official_music_id != null) {
      db.prepare(
        `UPDATE custom_musics
         SET name = COALESCE((SELECT m.name FROM musics m WHERE m.id_music = ?), name),
             duration = COALESCE((SELECT fm.duration FROM musics m JOIN files fm ON m.id_file_music = fm.id_file WHERE m.id_music = ?), duration)
         WHERE id_music = ?`,
      ).run(
        body.official_music_id,
        body.official_music_id,
        result.lastInsertRowid,
      );
    }

    const music = db
      .prepare(`SELECT * FROM custom_musics WHERE id_music = ?`)
      .get(result.lastInsertRowid) as MusicRow | undefined;

    return c.json(music, 201);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao criar música" }, 500);
  }
});

const getMusicRoute = createRoute({
  method: "get",
  path: "/musics/{id}",
  tags: ["custom"],
  description: "Detalhe de uma música customizada com estrofes",
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da música", example: "1" }),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: CustomMusicSchema } },
      description: "Música encontrada",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Música não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(getMusicRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const db = getDb();
    const user = c.get("user") as { id_user: number } | undefined;

    const music = db
      .prepare(
        `SELECT cm.*,
                f_audio.url as audio_url,
                f_inst.url as instrumental_url,
                f_img.url as image_url,
                f_img.image_position as image_position
         FROM custom_musics cm
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         LEFT JOIN files f_audio ON cm.id_file_audio = f_audio.id_file
         LEFT JOIN files f_inst ON cm.id_file_instrumental = f_inst.id_file
         LEFT JOIN files f_img ON cm.id_file_image = f_img.id_file
         WHERE cm.id_music = ? AND cc.tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as
      | (MusicRow & {
          audio_url: string | null;
          instrumental_url: string | null;
          image_url: string | null;
          image_position: number | null;
        })
      | undefined;

    if (!music) {
      return c.json({ error: "Música não encontrada" }, 404);
    }
    if (!canViewMusic(db, music.id_music, user?.id_user)) {
      return c.json({ error: "Música não encontrada" }, 404);
    }

    // Estrofes
    const lyrics = db
      .prepare(
        `SELECT cl.*,
                f_img.url as image_url,
                f_img.image_position as image_position
         FROM custom_lyrics cl
         LEFT JOIN files f_img ON cl.id_file_image = f_img.id_file
         WHERE cl.id_music = ?
         ORDER BY cl."order" ASC`,
      )
      .all(parseInt(id, 10)) as (LyricRow & {
      image_url: string | null;
      image_position: number | null;
    })[];

    return c.json({ ...music, lyrics }, 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao buscar música" }, 500);
  }
});

const updateMusicRoute = createRoute({
  method: "put",
  path: "/musics/{id}",
  tags: ["custom"],
  description: "Atualiza uma música customizada",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da música", example: "1" }),
    }),
    body: {
      content: { "application/json": { schema: UpdateCustomMusicSchema } },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: CustomMusicSchema } },
      description: "Música atualizada",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Música não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(updateMusicRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb();

    const music = db
      .prepare(
        `SELECT cm.* FROM custom_musics cm
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         WHERE cm.id_music = ? AND cc.tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as MusicRow | undefined;

    if (!music) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_musics WHERE id_music = ?`)
        .get(parseInt(id, 10));
      return c.json(
        { error: exists ? "Sem permissão" : "Música não encontrada" },
        exists ? 403 : 404,
      );
    }

    // Permissão: dono da música OU dono da coletânea pai
    const user = c.get("user") as { id_user: number };
    if (music.owner_id != null && music.owner_id !== user.id_user) {
      return c.json({ error: "Sem permissão para editar esta música" }, 403);
    }

    // SPEC-audio-removal v1.1.0 (RF-02): campo ausente mantém valor atual;
    // campo presente com null LIMPA o vínculo (remoção de áudio/fundo/capa).
    const pickFileRef = (
      key: "id_file_audio" | "id_file_instrumental" | "id_file_image",
    ): number | null =>
      key in body
        ? (body[key] ?? null)
        : ((music[key] ?? null) as number | null);

    db.prepare(
      `UPDATE custom_musics
       SET name = ?, lyric = ?, auxiliary_lyric = ?, id_file_audio = ?, id_file_instrumental = ?, id_file_image = ?, duration = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id_music = ?`,
    ).run(
      body.name ?? music.name,
      body.lyric ?? music.lyric,
      body.auxiliary_lyric ?? music.auxiliary_lyric,
      pickFileRef("id_file_audio"),
      pickFileRef("id_file_instrumental"),
      pickFileRef("id_file_image"),
      body.duration ?? music.duration,
      parseInt(id, 10),
    );

    const updated = db
      .prepare(
        `SELECT cm.*,
                f_audio.url as audio_url,
                f_inst.url as instrumental_url,
                f_img.url as image_url,
                f_img.image_position as image_position
         FROM custom_musics cm
         LEFT JOIN files f_audio ON cm.id_file_audio = f_audio.id_file
         LEFT JOIN files f_inst ON cm.id_file_instrumental = f_inst.id_file
         LEFT JOIN files f_img ON cm.id_file_image = f_img.id_file
         WHERE cm.id_music = ?`,
      )
      .get(parseInt(id, 10)) as
      | (MusicRow & {
          audio_url: string | null;
          instrumental_url: string | null;
          image_url: string | null;
          image_position: number | null;
        })
      | undefined;

    return c.json(updated, 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao atualizar música" }, 500);
  }
});

const deleteMusicRoute = createRoute({
  method: "delete",
  path: "/musics/{id}",
  tags: ["custom"],
  description: "Remove uma música customizada (cascade em estrofes)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da música", example: "1" }),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ success: z.boolean() }) },
      },
      description: "Música removida",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Música não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(deleteMusicRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const db = getDb();
    const user = c.get("user") as { id_user: number };

    const music = db
      .prepare(
        `SELECT cm.* FROM custom_musics cm
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         WHERE cm.id_music = ? AND cc.tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as MusicRow | undefined;

    if (!music) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_musics WHERE id_music = ?`)
        .get(parseInt(id, 10));
      return c.json(
        { error: exists ? "Sem permissão" : "Música não encontrada" },
        exists ? 403 : 404,
      );
    }

    if (music.owner_id != null && music.owner_id !== user.id_user) {
      return c.json({ error: "Sem permissão para remover esta música" }, 403);
    }

    db.prepare(`DELETE FROM custom_musics WHERE id_music = ?`).run(
      parseInt(id, 10),
    );

    return c.json({ success: true }, 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao remover música" }, 500);
  }
});

// ============================================
// Lyrics (estrofes)
// ============================================

const listLyricsRoute = createRoute({
  method: "get",
  path: "/musics/{id}/lyrics",
  tags: ["custom"],
  description: "Lista estrofes de uma música customizada",
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da música", example: "1" }),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: CustomLyricsListResponseSchema },
      },
      description: "Lista de estrofes",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Música não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(listLyricsRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const db = getDb();
    const user = c.get("user") as { id_user: number } | undefined;

    const lyrics = db
      .prepare(
        `SELECT cl.*,
                f_img.url as image_url,
                f_img.image_position as image_position
         FROM custom_lyrics cl
         INNER JOIN custom_musics cm ON cm.id_music = cl.id_music
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         LEFT JOIN files f_img ON cl.id_file_image = f_img.id_file
         WHERE cl.id_music = ? AND cc.tenant_id = ?
         ORDER BY cl."order" ASC`,
      )
      .all(parseInt(id, 10), c.get("tenantId")) as (LyricRow & {
      image_url: string | null;
      image_position: number | null;
    })[];

    const music = db
      .prepare(
        `SELECT 1
         FROM custom_musics cm
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         WHERE cm.id_music = ? AND cc.tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId"));

    if (!music || !canViewMusic(db, parseInt(id, 10), user?.id_user))
      return c.json({ error: "Música não encontrada" }, 404);

    return c.json({ data: lyrics }, 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao listar estrofes" }, 500);
  }
});

const createLyricRoute = createRoute({
  method: "post",
  path: "/musics/{id}/lyrics",
  tags: ["custom"],
  description: "Cria uma nova estrofe em uma música customizada",
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da música", example: "1" }),
    }),
    body: {
      content: { "application/json": { schema: CreateCustomLyricSchema } },
    },
  },
  responses: {
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    201: {
      content: { "application/json": { schema: CustomLyricSchema } },
      description: "Estrofe criada",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Música não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(createLyricRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb();

    const music = db
      .prepare(
        `SELECT cm.* FROM custom_musics cm
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         WHERE cm.id_music = ? AND cc.tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as MusicRow | undefined;

    if (!music) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_musics WHERE id_music = ?`)
        .get(parseInt(id, 10));
      return c.json(
        { error: exists ? "Sem permissão" : "Música não encontrada" },
        exists ? 403 : 404,
      );
    }

    // Se order não fornecida, pegar próxima
    let order = body.order;
    if (order === undefined) {
      const last = db
        .prepare(
          `SELECT MAX("order") as max_order FROM custom_lyrics WHERE id_music = ?`,
        )
        .get(parseInt(id, 10)) as { max_order: number | null } | undefined;
      order = (last?.max_order || 0) + 1;
    }

    const result = db
      .prepare(
        `INSERT INTO custom_lyrics (id_music, lyric, aux_lyric, id_file_image, time, instrumental_time, show_slide, "order")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parseInt(id, 10),
        body.lyric,
        body.aux_lyric ?? null,
        body.id_file_image ?? null,
        body.time ?? "00:00",
        body.instrumental_time ?? "00:00",
        body.show_slide ?? 1,
        order,
      );

    const lyric = db
      .prepare(`SELECT * FROM custom_lyrics WHERE id_lyric = ?`)
      .get(result.lastInsertRowid) as LyricRow | undefined;

    return c.json(lyric, 201);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao criar estrofe" }, 500);
  }
});

const updateLyricRoute = createRoute({
  method: "put",
  path: "/lyrics/{id}",
  tags: ["custom"],
  description: "Atualiza uma estrofe",
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da estrofe", example: "1" }),
    }),
    body: {
      content: { "application/json": { schema: UpdateCustomLyricSchema } },
    },
  },
  responses: {
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    200: {
      content: { "application/json": { schema: CustomLyricSchema } },
      description: "Estrofe atualizada",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Estrofe não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(updateLyricRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = getDb();

    const lyric = db
      .prepare(
        `SELECT cl.* FROM custom_lyrics cl
         INNER JOIN custom_musics cm ON cm.id_music = cl.id_music
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         WHERE cl.id_lyric = ? AND cc.tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as LyricRow | undefined;

    if (!lyric) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_lyrics WHERE id_lyric = ?`)
        .get(parseInt(id, 10));
      return c.json(
        { error: exists ? "Sem permissão" : "Estrofe não encontrada" },
        exists ? 403 : 404,
      );
    }

    db.prepare(
      `UPDATE custom_lyrics
       SET lyric = ?, aux_lyric = ?, id_file_image = ?, time = ?, instrumental_time = ?, show_slide = ?, "order" = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id_lyric = ?`,
    ).run(
      body.lyric ?? lyric.lyric,
      body.aux_lyric ?? lyric.aux_lyric,
      // null = limpar o background (PUT parcial: null não pode cair no ?? do valor atual)
      "id_file_image" in body ? body.id_file_image : lyric.id_file_image,
      body.time ?? lyric.time,
      body.instrumental_time ?? lyric.instrumental_time,
      body.show_slide ?? lyric.show_slide,
      body.order ?? lyric.order,
      parseInt(id, 10),
    );

    const updated = db
      .prepare(`SELECT * FROM custom_lyrics WHERE id_lyric = ?`)
      .get(parseInt(id, 10)) as LyricRow | undefined;

    return c.json(updated, 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao atualizar estrofe" }, 500);
  }
});

const deleteLyricRoute = createRoute({
  method: "delete",
  path: "/lyrics/{id}",
  tags: ["custom"],
  description: "Remove uma estrofe",
  request: {
    params: z.object({
      id: z.string().openapi({ description: "ID da estrofe", example: "1" }),
    }),
  },
  responses: {
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    200: {
      content: {
        "application/json": { schema: z.object({ success: z.boolean() }) },
      },
      description: "Estrofe removida",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Estrofe não encontrada",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(deleteLyricRoute, (c) => {
  try {
    const { id } = c.req.valid("param");
    const db = getDb();

    const lyric = db
      .prepare(
        `SELECT cl.* FROM custom_lyrics cl
         INNER JOIN custom_musics cm ON cm.id_music = cl.id_music
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         WHERE cl.id_lyric = ? AND cc.tenant_id = ?`,
      )
      .get(parseInt(id, 10), c.get("tenantId")) as LyricRow | undefined;

    if (!lyric) {
      const exists = db
        .prepare(`SELECT 1 FROM custom_lyrics WHERE id_lyric = ?`)
        .get(parseInt(id, 10));
      return c.json(
        { error: exists ? "Sem permissão" : "Estrofe não encontrada" },
        exists ? 403 : 404,
      );
    }

    db.prepare(`DELETE FROM custom_lyrics WHERE id_lyric = ?`).run(
      parseInt(id, 10),
    );

    return c.json({ success: true }, 200);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao remover estrofe" }, 500);
  }
});

// ============================================
// Files — upload de mídia custom (áudio/imagens de .slja)
// Salva em media/custom/{audio|imagens}/ e registra na tabela files.
// Servido depois via GET /file/custom/... (compat.ts).
// ============================================

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CUSTOM_MEDIA_DIR = join(process.cwd(), "media", "custom");

const uploadCustomFileRoute = createRoute({
  method: "post",
  path: "/files",
  tags: ["custom"],
  description:
    "Upload de arquivo de mídia custom (áudio ou imagem) para uso em músicas/coletâneas",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "multipart/form-data": {
          schema: z.object({
            file: z.any().describe("Arquivo (mp3, png, jpg, bmp...)"),
            kind: z
              .enum(["audio", "imagens"])
              .optional()
              .describe("Subpasta de destino"),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      content: {
        "application/json": {
          schema: z.object({
            id_file: z.number(),
            url: z.string(),
            name: z.string(),
            size: z.number(),
          }),
        },
      },
      description: "Arquivo salvo e registrado",
    },
    400: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Arquivo ausente ou inválido",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

// biome-ignore lint/suspicious/noExplicitAny: OpenAPI route context omite Variables injetadas por requireAuth.
customRoutes.openapi(uploadCustomFileRoute, async (c: any) => {
  try {
    const formData = await c.req.formData();
    const file = formData.get("file");
    const kindRaw = formData.get("kind") ?? "imagens";
    const kind = kindRaw === "audio" ? "audio" : "imagens";

    if (!(file instanceof File)) {
      return c.json({ error: 'Campo "file" ausente ou inválido' }, 400);
    }

    const user = c.get("user") as { id_user: number };

    // SPEC-audio-removal v1.1.0 (RF-03): allowlist de extensão para kind=audio
    // — mesmos formatos do modo offline (mp3/ogg/m4a/wav/flac/aac).
    const AUDIO_EXT_ALLOWED = new Set([
      "mp3",
      "ogg",
      "m4a",
      "wav",
      "flac",
      "aac",
    ]);
    if (kind === "audio") {
      // split() nunca devolve array vazio para string; evita `??` inalcançável.
      const rawName = file.name.replace(/^.*[/\\]/, "");
      const dot = rawName.lastIndexOf(".");
      const ext = dot > 0 ? rawName.slice(dot + 1).toLowerCase() : "";
      if (!AUDIO_EXT_ALLOWED.has(ext)) {
        return c.json(
          {
            error: "unsupported_audio_format",
            message: `Formato de áudio não suportado. Aceitos: mp3, ogg, m4a, wav, flac, aac.`,
          },
          400,
        );
      }
    }

    const { quotaCheck } = await import("./quota.service.js");
    const quota = quotaCheck(user.id_user, file.size);
    if (!quota.ok) {
      return c.json({ error: "quota_exceeded", message: quota.message }, 413);
    }

    // Sanitiza nome: mantém basename, remove separadores e caracteres perigosos
    const safeName = file.name
      .split(/[/\\]/)
      .pop()!
      .replace(/[^a-zA-Z0-9._\- ()]/g, "_");
    if (!safeName || safeName === ".") {
      return c.json({ error: "Nome de arquivo inválido" }, 400);
    }

    // B11: mídia isolada por id numérico do usuário; nunca e-mail no path.
    const destDir = join(CUSTOM_MEDIA_DIR, String(user.id_user), kind);
    mkdirSync(destDir, { recursive: true });

    // Nome final: id_generator-friendly — prefixa timestamp se já existir
    let finalName = safeName;
    const bytes = Buffer.from(await file.arrayBuffer());
    let path = join(destDir, finalName);
    if (existsSync(path)) {
      const dot = safeName.lastIndexOf(".");
      const stem = dot > 0 ? safeName.slice(0, dot) : safeName;
      const ext = dot > 0 ? safeName.slice(dot) : "";
      finalName = `${stem}_${Date.now()}${ext}`;
      path = join(destDir, finalName);
    }
    writeFileSync(path, bytes);

    const urlPath = `/custom/${user.id_user}/${kind}/${finalName}`;
    const type = kind === "audio" ? "audio" : "image";

    const db = getDb();
    const result = db
      .prepare(
        `INSERT INTO files (name, path, type, url, size) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(safeName, urlPath, type, urlPath, bytes.length);
    const idFile = Number(result.lastInsertRowid);

    return c.json(
      { id_file: idFile, url: urlPath, name: safeName, size: bytes.length },
      201,
    );
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao salvar arquivo" }, 500);
  }
});

// ============================================
// Auth — login simples e-mail + senha
// ============================================

import {
  generateSessionToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from "./auth.service.js";
import {
  sendNewLoginEmail,
  sendResetTokenEmail,
  sendWelcomeEmail,
  smtpConfigured,
} from "./mail.service.js";

const registerRoute = createRoute({
  method: "post",
  path: "/auth/register",
  tags: ["custom"],
  description: "Registra um novo usuário de coletâneas custom",
  request: {
    body: { content: { "application/json": { schema: RegisterSchema } } },
  },
  responses: {
    201: {
      content: { "application/json": { schema: AuthResponseSchema } },
      description: "Usuário criado",
    },
    403: E2E_FIXTURE_BLOCKED_RESPONSE,
    409: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "E-mail já cadastrado",
    },
    422: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Dados inválidos",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(registerRoute, (c) => {
  try {
    const body = c.req.valid("json");

    // G1 guardrail E2E: produção não recebe fixture de teste (403 antes de
    // qualquer write). Leitura por-request (D6) — fora do validateEnv.
    if (isE2EFixtureBlockEnabled()) {
      const field = whichE2EFixtureField({
        email: body.email,
        name: body.displayName,
      });
      if (field) return c.json(e2eFixtureBlockedJson(field), 403);
    }

    const db = getDb();

    const passwordHash = hashPassword(body.password);

    let result: { lastInsertRowid: number | bigint };
    try {
      result = db
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name) VALUES (?, ?, ?)`,
        )
        .run(body.email, passwordHash, body.displayName);
    } catch (e) {
      if (
        typeof e === "object" &&
        e !== null &&
        "code" in e &&
        e.code === "SQLITE_CONSTRAINT_UNIQUE"
      ) {
        return c.json({ error: "E-mail já cadastrado" }, 409);
      }
      throw e;
    }

    const userId = Number(result.lastInsertRowid);
    const token = generateSessionToken();
    db.prepare(
      `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
    ).run(hashToken(token), userId);

    // Boas-vindas: fire-and-forget, nunca bloqueia nem falha o registro
    void sendWelcomeEmail(body.email, body.displayName).catch(() => {});

    return c.json(
      {
        token,
        user: {
          id_user: userId,
          email: body.email,
          displayName: body.displayName,
        },
      },
      201,
    );
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao registrar usuário" }, 500);
  }
});

const loginRoute = createRoute({
  method: "post",
  path: "/auth/login",
  tags: ["custom"],
  description: "Login de usuário de coletâneas custom",
  request: {
    body: { content: { "application/json": { schema: LoginSchema } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: AuthResponseSchema } },
      description: "Login ok",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Credenciais inválidas",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(loginRoute, (c) => {
  try {
    const body = c.req.valid("json");
    const db = getDb();

    const user = db
      .prepare(
        `SELECT id_user, email, display_name, password_hash FROM custom_users WHERE email = ?`,
      )
      .get(body.email) as UserRow | undefined;

    if (!user || !verifyPassword(body.password, user.password_hash)) {
      return c.json({ error: "Credenciais inválidas" }, 401);
    }

    const token = generateSessionToken();
    db.prepare(
      `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
    ).run(hashToken(token), user.id_user);

    // Aviso de novo login: fire-and-forget (data local do servidor, PT-BR)
    void sendNewLoginEmail(
      user.email,
      user.display_name ?? "usuário",
      new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }),
    ).catch(() => {});

    return c.json(
      {
        token,
        user: {
          id_user: user.id_user,
          email: user.email,
          displayName: user.display_name,
        },
      },
      200,
    );
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao fazer login" }, 500);
  }
});

// POST /auth/firebase-session — troca o Firebase ID token (Bearer) por uma
// sessão com id_user real. O middleware firebaseAuth (aplicado em "*" acima)
// já validou o token e fez o upsert em custom_users; aqui só devolvemos.
const firebaseSessionRoute = createRoute({
  method: "post",
  path: "/auth/firebase-session",
  tags: ["custom"],
  description:
    "Valida Firebase ID token (Bearer) e devolve sessão com id_user real",
  responses: {
    200: {
      content: { "application/json": { schema: AuthResponseSchema } },
      description: "Sessão válida",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Token Firebase ausente ou inválido",
    },
  },
});

customRoutes.openapi(firebaseSessionRoute, (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "Não autenticado" }, 401);

  const raw = c.req.header("authorization") ?? "";
  const token = raw.startsWith("Bearer ") ? raw.slice(7) : "";
  return c.json(
    {
      token,
      user: {
        id_user: user.id_user,
        email: user.email,
        displayName: user.display_name,
      },
    },
    200,
  );
});

const logoutRoute = createRoute({
  method: "post",
  path: "/auth/logout",
  tags: ["custom"],
  description: "Logout — invalida token da sessão",
  request: {},
  responses: {
    204: { description: "Logout ok" },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Token inválido",
    },
  },
});

customRoutes.openapi(logoutRoute, (c) => {
  const raw = c.req.header("authorization") ?? "";
  const token = raw.startsWith("Bearer ") ? raw.slice(7) : "";
  if (!token) return c.json({ error: "Token ausente" }, 401);

  const db = getDb();
  db.prepare(`DELETE FROM custom_sessions WHERE token_hash = ?`).run(
    hashToken(token),
  );
  return c.body(null, 204);
});

const meRoute = createRoute({
  method: "get",
  path: "/auth/me",
  tags: ["custom"],
  description: "Usuário autenticado atual",
  request: {},
  responses: {
    200: {
      content: { "application/json": { schema: MeResponseSchema } },
      description: "Usuário logado",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
  },
});

customRoutes.openapi(meRoute, (c) => {
  const raw = c.req.header("authorization") ?? "";
  const token = raw.startsWith("Bearer ") ? raw.slice(7) : "";
  if (!token) return c.json({ error: "Não autenticado" }, 401);

  const db = getDb();
  const session = db
    .prepare(
      `SELECT cu.id_user, cu.email, cu.display_name
       FROM custom_sessions cs
       INNER JOIN custom_users cu ON cu.id_user = cs.id_user
       WHERE cs.token_hash = ?`,
    )
    .get(hashToken(token)) as SessionRow | undefined;

  if (!session) return c.json({ error: "Não autenticado" }, 401);

  return c.json(
    {
      user: {
        id_user: session.id_user,
        email: session.email,
        displayName: session.display_name,
      },
      roles: getActiveRoles(db, session.id_user, c.get("tenantId")),
    },
    200,
  );
});

// ============================================
// Auth — exclusão de conta (App Store 5.1.1(v) / LGPD)
// ============================================

import { deleteAccount, hasLocalPassword } from "./account-deletion.service.js";
import { deleteFirebaseUser } from "./firebase-auth.middleware.js";

const deleteMeRoute = createRoute({
  method: "delete",
  path: "/auth/me",
  tags: ["custom"],
  description:
    "Exclui a conta do usuário autenticado. Contas com senha confirmam a senha atual. Coletâneas privadas são apagadas; as públicas ficam na comunidade sem autor.",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: { "application/json": { schema: DeleteAccountSchema } },
      required: false,
    },
  },
  responses: {
    204: { description: "Conta excluída" },
    400: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Senha obrigatória",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Senha incorreta",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

// biome-ignore lint/suspicious/noExplicitAny: OpenAPI route context omite Variables injetadas por requireAuth.
customRoutes.openapi(deleteMeRoute, async (c: any) => {
  try {
    // requireAuth já garantiu usuário e header "Bearer <token>".
    const authed = c.get("user") as { id_user: number };

    let password: string | undefined;
    try {
      const body = (await c.req.json()) as { password?: unknown };
      if (typeof body?.password === "string" && body.password.length > 0) {
        password = body.password;
      }
    } catch {
      // corpo ausente ou inválido = sem senha
    }

    const db = getDb();
    // Sempre devolve uma linha: se a conta já sumiu (exclusão concorrente),
    // a exclusão abaixo vira no-op e o DELETE continua idempotente (204).
    const account = db
      .prepare(
        `SELECT COALESCE((SELECT password_hash FROM custom_users WHERE id_user = ?), '') AS password_hash,
                (SELECT firebase_uid FROM custom_users WHERE id_user = ?) AS firebase_uid`,
      )
      .get(authed.id_user, authed.id_user) as {
      password_hash: string;
      firebase_uid: string | null;
    };

    // Sessão Firebase (ID token JWT já verificado com checkRevoked pelo
    // firebaseAuth): a senha é conferida no cliente via reauthenticate do
    // Firebase — a senha local de conta legado vinculada pode ser outra.
    const viaFirebase =
      String(c.req.header("authorization")).slice(7).split(".").length === 3;

    if (!viaFirebase && hasLocalPassword(account.password_hash)) {
      if (!password) return c.json({ error: "Senha obrigatória" }, 400);
      if (!verifyPassword(password, account.password_hash)) {
        return c.json({ error: "Senha incorreta" }, 403);
      }
    }

    deleteAccount(db, authed.id_user);

    // Firebase: best-effort, nunca falha a exclusão já feita no banco.
    if (account.firebase_uid) {
      void deleteFirebaseUser(account.firebase_uid).catch((e: unknown) => {
        console.warn("[deleteMe] falha ao excluir usuário no Firebase:", e);
      });
    }

    return c.body(null, 204);
  } catch (error) {
    console.error(error);
    return c.json({ error: "Erro ao excluir conta" }, 500);
  }
});

// ============================================
// Auth — reset de senha (sem SMTP)
// ============================================
// Fluxo: usuário pede reset → API gera token opaco de 1h (uso único) → o
// token é ENTREGUE AO USUÁRIO por canal externo (suporte/tela admin do
// operador). Sem SMTP nesta fase: nada é enviado automaticamente.
// forgot-password responde 200 SEMPRE (não revela se o e-mail existe).

const forgotPasswordRoute = createRoute({
  method: "post",
  path: "/auth/forgot-password",
  tags: ["custom"],
  description: "Gera token de reset (uso único, 1h). Resposta sempre 200.",
  request: {
    body: { content: { "application/json": { schema: ForgotPasswordSchema } } },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            ok: z.boolean(),
            /** Presente SOMENTE quando RESET_TOKEN_EXPOSE=1 (dev/self-host sem SMTP). */
            token: z.string().optional(),
          }),
        },
      },
      description: "Token gerado (ou resposta neutra se e-mail inexistente)",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(forgotPasswordRoute, async (c) => {
  try {
    const body = c.req.valid("json");
    const db = getDb();

    const user = db
      .prepare(`SELECT id_user, display_name FROM custom_users WHERE email = ?`)
      .get(body.email) as { id_user: number; display_name: string } | undefined;

    // Sem exposição de existência: resposta idêntica nos dois casos.
    if (!user) return c.json({ ok: true }, 200);

    const token = generateSessionToken();
    const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    db.prepare(
      `UPDATE custom_users SET reset_token_hash = ?, reset_token_expires = ? WHERE id_user = ?`,
    ).run(hashToken(token), expires, user.id_user);

    // 1) SMTP configurado → envia o token por e-mail (fluxo primário).
    if (smtpConfigured()) {
      const sent = await sendResetTokenEmail(
        body.email,
        user.display_name,
        token,
      );
      if (sent) return c.json({ ok: true }, 200);
      // SMTP falhou → cai pro fallback abaixo.
    }

    // 2) Fallback self-host/dev: expõe o token na resposta quando
    // RESET_TOKEN_EXPOSE=1 (não exige canal de suporte).
    if (process.env.RESET_TOKEN_EXPOSE === "1") {
      return c.json({ ok: true, token }, 200);
    }
    return c.json({ ok: true }, 200);
  } catch {
    return c.json({ error: "Erro interno" }, 500);
  }
});

const resetPasswordRoute = createRoute({
  method: "post",
  path: "/auth/reset-password",
  tags: ["custom"],
  description: "Troca a senha usando token de reset (uso único, 1h).",
  request: {
    body: { content: { "application/json": { schema: ResetPasswordSchema } } },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ ok: z.boolean() }) },
      },
      description: "Senha alterada",
    },
    400: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Token inválido ou expirado",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(resetPasswordRoute, (c) => {
  try {
    const body = c.req.valid("json");
    const db = getDb();

    const user = db
      .prepare(
        `SELECT id_user, reset_token_expires FROM custom_users WHERE reset_token_hash = ?`,
      )
      .get(hashToken(body.token)) as
      | { id_user: number; reset_token_expires: string }
      | undefined;

    if (
      !user?.reset_token_expires ||
      new Date(user.reset_token_expires).getTime() < Date.now()
    ) {
      return c.json({ error: "Token inválido ou expirado" }, 400);
    }

    const passwordHash = hashPassword(body.password);
    // Uso único: limpa o token ao trocar a senha. Invalida também todas as
    // sessões abertas (senha vazou — melhor derrubar tudo).
    const sweep = db.transaction(() => {
      db.prepare(
        `UPDATE custom_users SET password_hash = ?, reset_token_hash = NULL, reset_token_expires = NULL WHERE id_user = ?`,
      ).run(passwordHash, user.id_user);
      db.prepare(`DELETE FROM custom_sessions WHERE id_user = ?`).run(
        user.id_user,
      );
    });
    sweep();

    return c.json({ ok: true }, 200);
  } catch {
    return c.json({ error: "Erro interno" }, 500);
  }
});

// ============================================
// Ranking & Gamificação (F1..F2) — SPEC 16/09
// ============================================

const recordUseRoute = createRoute({
  method: "post",
  path: "/collections/{id}/use",
  tags: ["custom"],
  description:
    "Registra uso de coletânea pública (1x por usuário×coletânea; credita +5 ao dono)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ ok: z.boolean(), first_use: z.boolean() }),
        },
      },
      description: "Uso registrado (ou já existente)",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Coletânea não encontrada",
    },
  },
});

customRoutes.openapi(recordUseRoute, (c) => {
  const db = getDb();
  const user = c.get("user") as { id_user: number };
  const collectionId = Number(c.req.valid("param").id);

  const exists = db
    .prepare(
      `SELECT 1 FROM custom_collections
       WHERE id_collection = ? AND visibility = 'public' AND tenant_id = ?`,
    )
    .get(collectionId, c.get("tenantId"));
  if (!exists) return c.json({ error: "Coletânea não encontrada" }, 404);

  const firstUse = recordCollectionUse(
    db,
    user.id_user,
    collectionId,
    c.get("tenantId"),
  );
  if (firstUse) {
    const owner = db
      .prepare(
        `SELECT owner_id FROM custom_collections WHERE id_collection = ?`,
      )
      .get(collectionId) as { owner_id: number | null } | undefined;
    if (owner?.owner_id != null) evaluateBadges(db, owner.owner_id);
  }
  return c.json({ ok: true, first_use: firstUse }, 200);
});

const rankingRoute = createRoute({
  method: "get",
  path: "/ranking",
  tags: ["custom"],
  description:
    "Ranking global de contribuidores (janela week|all; desempate por ponto mais antigo)",
  request: {
    query: z.object({
      window: z.enum(["week", "all"]).optional().default("all"),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            data: z.array(
              z.object({
                position: z.number(),
                user_id: z.number(),
                display_name: z.string().nullable(),
                total: z.number(),
              }),
            ),
          }),
        },
      },
      description: "Ranking global",
    },
  },
});

customRoutes.openapi(rankingRoute, (c) => {
  const db = getDb();
  const window = c.req.valid("query").window;
  const data = getRanking(db, c.get("tenantId"), window);
  return c.json({ data }, 200);
});

const myPositionRoute = createRoute({
  method: "get",
  path: "/ranking/me",
  tags: ["custom"],
  description: "Posição do usuário autenticado no ranking (week|all)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      window: z.enum(["week", "all"]).optional().default("all"),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            position: z.number().nullable(),
            total: z.number().nullable(),
          }),
        },
      },
      description: "Posição no ranking (null se não pontuou)",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
  },
});

customRoutes.openapi(myPositionRoute, (c) => {
  const db = getDb();
  const user = c.get("user") as { id_user: number };
  const window = c.req.valid("query").window;
  const pos = getUserPosition(db, user.id_user, c.get("tenantId"), window);
  return c.json(
    { position: pos?.position ?? null, total: pos?.total ?? null },
    200,
  );
});

// ============================================
// Tarefas semanais (F4)
// ============================================

const weeklyTasksRoute = createRoute({
  method: "get",
  path: "/weekly-tasks",
  tags: ["custom"],
  description:
    "Tarefas semanais do usuário autenticado (3 rotativas, reset domingo 00:00 UTC-3)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            week_key: z.string(),
            data: z.array(
              z.object({
                id: z.string(),
                description: z.string(),
                done: z.boolean(),
                bonus: z.number(),
              }),
            ),
          }),
        },
      },
      description: "Tarefas da semana",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
  },
});

customRoutes.openapi(weeklyTasksRoute, (c) => {
  const db = getDb();
  const user = c.get("user") as { id_user: number };
  const weekKey = isoWeekKey();
  const tasks = getWeeklyTasksForUser(db, user.id_user, weekKey).map((t) => ({
    ...t,
    bonus: 15,
  }));
  return c.json({ week_key: weekKey, data: tasks }, 200);
});

const completeTaskRoute = createRoute({
  method: "post",
  path: "/weekly-tasks/{taskId}/complete",
  tags: ["custom"],
  description:
    "Marca tarefa semanal como concluída (idempotente; +15 na 1a vez da semana)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ taskId: z.string() }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ ok: z.boolean(), credited: z.boolean() }),
        },
      },
      description: "Tarefa marcada",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Tarefa não existe nesta semana",
    },
  },
});

customRoutes.openapi(completeTaskRoute, (c) => {
  const db = getDb();
  const user = c.get("user") as { id_user: number };
  const weekKey = isoWeekKey();
  const taskId = c.req.valid("param").taskId;

  const task = getWeeklyTasksForUser(db, user.id_user, weekKey).find(
    (t) => t.id === taskId,
  );
  if (!task) return c.json({ error: "Tarefa não existe nesta semana" }, 404);

  // Validação mínima do servidor: tarefa done = marcada pelo cliente após
  // cumprir; o servidor garante idempotência e bônus 1x. Validações fortes
  // por tarefa (contagens) entram no F5+ (anti-fraude).
  const credited = completeWeeklyTask(db, user.id_user, task, weekKey);
  if (credited) {
    creditPoints(db, user.id_user, "weekly_task");
  }
  return c.json({ ok: true, credited }, 200);
});

// ============================================
// Moderação (F5) — report esconde até revisão
// ============================================

const reportCollectionRoute = createRoute({
  method: "post",
  path: "/collections/{id}/report",
  tags: ["custom"],
  description:
    "Reporta coletânea (esconde do catálogo público até revisão da curadoria)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({ reason: z.string().min(3).max(500) }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ ok: z.boolean() }) },
      },
      description: "Report registrado",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Coletânea não encontrada",
    },
  },
});

customRoutes.openapi(reportCollectionRoute, (c) => {
  const db = getDb();
  const user = c.get("user") as { id_user: number };
  const collectionId = Number(c.req.valid("param").id);
  const { reason } = c.req.valid("json");
  const tenantId = c.get("tenantId");

  const exists = db
    .prepare(
      `SELECT 1 FROM custom_collections WHERE id_collection = ? AND tenant_id = ?`,
    )
    .get(collectionId, tenantId);
  if (!exists) {
    const anyTenant = db
      .prepare(`SELECT 1 FROM custom_collections WHERE id_collection = ?`)
      .get(collectionId);
    return c.json({ error: "Sem permissão" }, anyTenant ? 403 : 404);
  }

  // F5-1: rota legada delega ao service novo (categoria "outro"; sem idade
  // mínima de conta para não quebrar app antigo). 1 report NÃO oculta mais.
  try {
    fileReport(db, {
      tenantId,
      reporterId: user.id_user,
      targetType: "collection",
      targetId: collectionId,
      category: "outro",
      reason,
      legacy: true,
    });
  } catch (e) {
    const { status, body } = moderationErrorResponse(e);
    if (status === 403) return c.json({ error: "Sem permissão" }, 403);
    if (status === 429) return c.json({ error: body.error }, 403);
    throw e;
  }
  return c.json({ ok: true }, 200);
});

// ============================================
// Bloqueio de usuários (App Store 1.2 — conteúdo gerado por usuários)
// ============================================
// Quem bloqueia deixa de ver as coletâneas do autor na listagem da
// Comunidade. O bloqueio é pelo dono da coletânea (o cliente não precisa
// conhecer ids de usuário de antemão).

const errorJson = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
});

const BlockedUserSchema = z.object({
  id_user: z.number(),
  displayName: z.string().nullable(),
  created_at: z.string().nullable().optional(),
});

const blockAuthorRoute = createRoute({
  method: "post",
  path: "/collections/{id}/block-author",
  tags: ["custom"],
  description:
    "Bloqueia o autor da coletânea: as coletâneas dele somem da Comunidade para quem bloqueou",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ blocked: BlockedUserSchema }),
        },
      },
      description: "Autor bloqueado",
    },
    400: errorJson("Coletânea sem autor ou do próprio usuário"),
    401: errorJson("Não autenticado"),
    404: errorJson("Coletânea não encontrada"),
  },
});

customRoutes.openapi(blockAuthorRoute, (c) => {
  const db = getDb();
  const user = c.get("user") as { id_user: number };
  const collectionId = Number(c.req.valid("param").id);

  const row = db
    .prepare(
      `SELECT cc.owner_id, cu.display_name
       FROM custom_collections cc
       LEFT JOIN custom_users cu ON cu.id_user = cc.owner_id
       WHERE cc.id_collection = ? AND cc.tenant_id = ?`,
    )
    .get(collectionId, c.get("tenantId")) as
    | { owner_id: number | null; display_name: string | null }
    | undefined;

  if (!row) return c.json({ error: "Coletânea não encontrada" }, 404);
  if (row.owner_id == null) {
    return c.json({ error: "Coletânea sem autor" }, 400);
  }
  if (row.owner_id === user.id_user) {
    return c.json({ error: "Não é possível bloquear a si mesmo" }, 400);
  }

  db.prepare(
    `INSERT OR IGNORE INTO custom_user_blocks (blocker_id, blocked_id) VALUES (?, ?)`,
  ).run(user.id_user, row.owner_id);

  return c.json(
    { blocked: { id_user: row.owner_id, displayName: row.display_name } },
    200,
  );
});

const listBlocksRoute = createRoute({
  method: "get",
  path: "/blocks",
  tags: ["custom"],
  description: "Lista os autores que o usuário bloqueou",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ data: z.array(BlockedUserSchema) }),
        },
      },
      description: "Autores bloqueados",
    },
    401: errorJson("Não autenticado"),
  },
});

customRoutes.openapi(listBlocksRoute, (c) => {
  const user = c.get("user") as { id_user: number };
  const rows = getDb()
    .prepare(
      `SELECT b.blocked_id AS id_user, cu.display_name AS displayName, b.created_at
       FROM custom_user_blocks b
       LEFT JOIN custom_users cu ON cu.id_user = b.blocked_id
       WHERE b.blocker_id = ?
       ORDER BY b.created_at DESC`,
    )
    .all(user.id_user) as {
    id_user: number;
    displayName: string | null;
    created_at: string | null;
  }[];
  return c.json({ data: rows }, 200);
});

const unblockRoute = createRoute({
  method: "delete",
  path: "/blocks/{id}",
  tags: ["custom"],
  description: "Desbloqueia um autor",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.string() }) },
  responses: {
    204: { description: "Desbloqueado" },
    401: errorJson("Não autenticado"),
  },
});

customRoutes.openapi(unblockRoute, (c) => {
  const user = c.get("user") as { id_user: number };
  getDb()
    .prepare(
      `DELETE FROM custom_user_blocks WHERE blocker_id = ? AND blocked_id = ?`,
    )
    .run(user.id_user, Number(c.req.valid("param").id));
  return c.body(null, 204);
});

// ============================================
// F6: promoção ao oficial + notificações
// ============================================

const promoteRoute = createRoute({
  method: "post",
  path: "/admin/promote-music",
  tags: ["custom"],
  description:
    "Promove faixa custom ao acervo oficial (curador; +50 pts, badge Autor Oficial, crédito permanente)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            custom_music_id: z.number(),
            official_music_id: z.number(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            ok: z.boolean(),
            awarded_to: z.number().nullable().optional(),
            points: z.number().optional(),
          }),
        },
      },
      description: "Promovida",
    },
    400: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro de validação",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem permissão",
    },
  },
});

customRoutes.openapi(promoteRoute, (c) => {
  const user = c.get("user") as { id_user: number };

  // Curadores autorizados via env (ids separados por vírgula). Sem env,
  // nenhum usuário tem poder de promoção (fail-closed).
  const curators = (process.env.CURATOR_USER_IDS ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!curators.includes(user.id_user)) {
    return c.json({ error: "Sem permissão" }, 403);
  }

  const db = getDb();
  const { custom_music_id, official_music_id } = c.req.valid("json");
  const result = promoteMusicToF(
    db,
    custom_music_id,
    official_music_id,
    user.id_user,
    (to, subject, _body) => {
      // Injeção do mail real fica no compose da rota (mail.service já existe).
      console.log(`[f6-mail] to=${to} subject=${subject}`);
    },
  );
  if (!result.ok) return c.json({ error: result.error }, 400);
  return c.json(
    { ok: true, awarded_to: result.awardedTo ?? null, points: result.points },
    200,
  );
});

const notificationsRoute = createRoute({
  method: "get",
  path: "/notifications",
  tags: ["custom"],
  description: "Notificações não lidas do usuário autenticado",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            data: z.array(
              z.object({
                id: z.number(),
                type: z.string(),
                title: z.string(),
                body: z.string(),
                created_at: z.string(),
              }),
            ),
          }),
        },
      },
      description: "Notificações não lidas",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
  },
});

customRoutes.openapi(notificationsRoute, (c) => {
  const db = getDb();
  const user = c.get("user") as { id_user: number };
  return c.json({ data: listUnreadNotifications(db, user.id_user) }, 200);
});

const markReadRoute = createRoute({
  method: "post",
  path: "/notifications/read-all",
  tags: ["custom"],
  description: "Marca todas as notificações do usuário como lidas",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ ok: z.boolean() }) },
      },
      description: "Marcadas",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
  },
});

customRoutes.openapi(markReadRoute, (c) => {
  const db = getDb();
  const user = c.get("user") as { id_user: number };
  markAllRead(db, user.id_user);
  return c.json({ ok: true }, 200);
});

// ============================================
// F6: evento sazonal ativo (banner público)
// ============================================

const seasonalEventRoute = createRoute({
  method: "get",
  path: "/seasonal-event",
  tags: ["custom"],
  description:
    "Evento sazonal ativo (multiplicador de pontos) — público, para banner na Comunidade",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            active: z.boolean(),
            name: z.string().optional(),
            description: z.string().optional(),
            multiplier: z.number().optional(),
          }),
        },
      },
      description: "Evento ativo ou active:false",
    },
  },
});

customRoutes.openapi(seasonalEventRoute, (c) => {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT name, description, multiplier FROM seasonal_events
       WHERE active = 1 AND tenant_id = ? AND datetime('now') BETWEEN starts_at AND ends_at
       ORDER BY multiplier DESC LIMIT 1`,
    )
    .get(c.get("tenantId")) as
    | { name: string; description: string | null; multiplier: number }
    | undefined;
  if (!row) return c.json({ active: false }, 200);
  return c.json(
    {
      active: true,
      name: row.name,
      description: row.description ?? undefined,
      multiplier: row.multiplier,
    },
    200,
  );
});

import { getActiveRoles } from "./community-roles.service.js";
import {
  appliedEdits,
  decideEdit,
  decodeCursor,
  EditError,
  editHistory,
  getPublicEdit,
  isConcilioMember,
  listPublicEdits,
  promoteEdit,
  publishEdit,
  staleOf,
} from "./edits.service.js";
import {
  moderationErrorResponse,
  requirePublishAllowed,
} from "./moderation.routes.js";
import {
  canViewMusic,
  fileReport,
  isVisible,
  visibleFilter,
} from "./moderation.service.js";

// ── Editas da Comunidade (SPEC piano-community-edits v1.0) ──────────────────
const editsPublishRoute = createRoute({
  method: "post",
  path: "/edits",
  tags: ["custom"],
  description:
    "Publica correção de letra/timing sobre música oficial (fila do concilio)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            clientUuid: z.string().min(8).max(64),
            musicId: z.number().int().positive(),
            lyrics: z.string().max(100_000).optional(),
            timing: z.string().max(100_000).optional(),
            baseHash: z
              .string()
              .regex(/^[0-9a-f]{64}$/)
              .optional(),
            merged: z.boolean().optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      content: {
        "application/json": {
          schema: z.object({ id: z.number(), status: z.string() }),
        },
      },
      description: "Publicado na fila",
    },
    429: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Limite diário de envios (Retry-After)",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    422: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem lyrics nem timing",
    },
  },
});

customRoutes.openapi(editsPublishRoute, (c) => {
  const user = c.get("user") as { id_user: number };
  const { clientUuid, musicId, lyrics, timing, baseHash, merged } =
    c.req.valid("json");
  if (!lyrics && !timing)
    return c.json({ error: "edit must change lyrics or timing" }, 422);
  const db = getDb();
  try {
    const result = publishEdit(db, {
      clientUuid,
      musicId,
      authorId: user.id_user,
      tenantId: c.get("tenantId"),
      lyrics: lyrics ?? null,
      timing: timing ?? null,
      baseHash: baseHash ?? null,
      merged,
    });
    return c.json(result, 201);
  } catch (e) {
    if (e instanceof EditError) {
      if (e.status === 429)
        return c.json({ error: e.message }, 429, {
          "Retry-After": String(e.retryAfterSec ?? 3600),
        });
      return c.json({ error: e.message }, 422);
    }
    throw e;
  }
});

// Rotas públicas do catálogo (declaradas antes de /edits/:id/* para /edits/public não casar :id).
const editsPublicListRoute = createRoute({
  method: "get",
  path: "/edits/public",
  tags: ["custom"],
  description:
    "Correções em avaliação (published): sem auth, sem lyrics/timing completos, só displayName",
  request: {
    query: z.object({
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(50).default(20),
      musicId: z.coerce.number().int().positive().optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            edits: z.array(
              z.object({
                id: z.number(),
                musicId: z.number(),
                displayName: z.string(),
                createdAt: z.string(),
                changedStanzas: z.number(),
                stale: z.boolean().nullable(),
              }),
            ),
            nextCursor: z.string().nullable(),
          }),
        },
      },
      description: "Página",
    },
    422: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Cursor inválido",
    },
  },
});

customRoutes.openapi(editsPublicListRoute, (c) => {
  const { cursor, limit, musicId } = c.req.valid("query");
  let decoded: { ms: number; id: number } | undefined;
  if (cursor !== undefined) {
    const d = decodeCursor(cursor);
    if (!d) return c.json({ error: "invalid cursor" }, 422);
    decoded = d;
  }
  return c.json(
    listPublicEdits(getDb(), {
      tenantId: c.get("tenantId"),
      limit,
      cursor: decoded,
      musicId,
    }),
    200,
  );
});

const slideSchema = z.object({
  lyric: z.string(),
  time: z.number(),
  timeEnd: z.number().optional(),
});

const editsPublicDetailRoute = createRoute({
  method: "get",
  path: "/edits/{id}/public",
  tags: ["custom"],
  description: "Detalhe público de um edit: estrofes oficial × proposta (diff)",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            id: z.number(),
            musicId: z.number(),
            displayName: z.string(),
            createdAt: z.string(),
            status: z.string(),
            reason: z.string().optional(),
            stale: z.boolean().nullable(),
            official: z.array(slideSchema),
            proposed: z.array(slideSchema),
          }),
        },
      },
      description: "Detalhe",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Inexistente",
    },
  },
});

customRoutes.openapi(editsPublicDetailRoute, (c) => {
  const id = Number(c.req.valid("param").id);
  const row = Number.isInteger(id)
    ? getPublicEdit(getDb(), c.get("tenantId"), id)
    : null;
  if (!row) return c.json({ error: "not found" }, 404);
  return c.json(row, 200);
});

const editsPromoteRoute = createRoute({
  method: "post",
  path: "/edits/{id}/promote",
  tags: ["custom"],
  description:
    "Marca/desmarca edit como promovido ao catálogo (GM). Só flag: não altera o catálogo-base",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": { schema: z.object({ promoted: z.boolean() }) },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ ok: z.boolean() }) },
      },
      description: "Marcado",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem GM role",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Edit inexistente",
    },
  },
});

customRoutes.openapi(editsPromoteRoute, (c) => {
  const user = c.get("user") as { id_user: number };
  const db = getDb();
  if (!isConcilioMember(db, user.id_user, c.get("tenantId")))
    return c.json({ error: "concilio membership required" }, 403);
  const id = Number(c.req.valid("param").id);
  const { promoted } = c.req.valid("json");
  if (!promoteEdit(db, c.get("tenantId"), id, promoted))
    return c.json({ error: "not found" }, 404);
  return c.json({ ok: true }, 200);
});

const editsQueueRoute = createRoute({
  method: "get",
  path: "/edits",
  tags: ["custom"],
  description: "Fila do concilio (GM role obrigatório)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      status: z.enum(["published", "approved", "rejected"]).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            edits: z.array(
              z.object({
                id: z.number(),
                musicId: z.number(),
                authorId: z.number(),
                status: z.string(),
                lyrics: z.string().optional(),
                timing: z.string().optional(),
                createdAt: z.string(),
                displayName: z.string(),
                stale: z.boolean().nullable(),
                baseHash: z.string().optional(),
                mergedByConcilio: z.boolean(),
                promotedToCatalog: z.boolean(),
              }),
            ),
          }),
        },
      },
      description: "Fila",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem GM role",
    },
  },
});

customRoutes.openapi(editsQueueRoute, (c) => {
  const user = c.get("user") as { id_user: number };
  const db = getDb();
  if (!isConcilioMember(db, user.id_user, c.get("tenantId")))
    return c.json({ error: "concilio membership required" }, 403);
  const status = (c.req.query("status") ?? "published") as
    | "published"
    | "approved"
    | "rejected";
  type QueueRow = {
    id: number;
    musicId: number;
    authorId: number;
    status: string;
    lyrics: string | null;
    timing: string | null;
    createdAt: string;
    displayName: string | null;
    baseHash: string | null;
    merged: number;
    promoted: number;
  };
  const rows = (
    db
      .prepare(
        `SELECT e.id, e.music_id AS musicId, e.author_user_id AS authorId, e.status, e.lyrics, e.timing, e.created_at AS createdAt,
                u.display_name AS displayName, e.base_hash AS baseHash,
                e.merged_by_concilio AS merged, e.promoted_to_catalog AS promoted
       FROM custom_edits e LEFT JOIN custom_users u ON u.id_user = e.author_user_id
       WHERE e.tenant_id = ? AND e.status = ? ORDER BY e.updated_at_ms ASC`,
      )
      .all(c.get("tenantId"), status) as QueueRow[]
  ).map((r) => ({
    id: r.id,
    musicId: r.musicId,
    authorId: r.authorId,
    status: r.status,
    lyrics: r.lyrics ?? undefined,
    timing: r.timing ?? undefined,
    createdAt: r.createdAt,
    displayName: r.displayName?.trim() || "Anônimo",
    stale: staleOf(db, r.musicId, r.baseHash),
    baseHash: r.baseHash ?? undefined,
    mergedByConcilio: r.merged === 1,
    promotedToCatalog: r.promoted === 1,
  }));
  return c.json({ edits: rows }, 200);
});

const editsMineRoute = createRoute({
  method: "get",
  path: "/edits/mine",
  tags: ["custom"],
  description: "Edits do autor autenticado",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            edits: z.array(
              z.object({
                id: z.number(),
                musicId: z.number(),
                status: z.string(),
                reason: z.string().optional(),
                createdAt: z.string(),
              }),
            ),
          }),
        },
      },
      description: "Meus edits",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
  },
});

customRoutes.openapi(editsMineRoute, (c) => {
  const user = c.get("user") as { id_user: number };
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, music_id AS musicId, status, reason, created_at AS createdAt FROM custom_edits
       WHERE author_user_id = ? AND tenant_id = ? ORDER BY updated_at_ms DESC`,
    )
    .all(user.id_user, c.get("tenantId")) as {
    id: number;
    musicId: number;
    status: string;
    reason: string | null;
    createdAt: string;
  }[];
  return c.json(
    { edits: rows.map((r) => ({ ...r, reason: r.reason ?? undefined })) },
    200,
  );
});

const editsDecideRoute = createRoute({
  method: "post",
  path: "/edits/:id/decide",
  tags: ["custom"],
  description:
    "Decisão do concilio: approve/reject (reject exige reason público)",
  middleware: [requireAuth] as const,
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            decision: z.enum(["approved", "rejected"]),
            reason: z.string().max(2000).optional(),
            othersReason: z.string().max(2000).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ ok: z.boolean() }) },
      },
      description: "Decidido",
    },
    401: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Não autenticado",
    },
    403: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Sem GM role",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Edit inexistente/já decidido",
    },
    422: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Reject sem reason",
    },
    500: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Erro interno",
    },
  },
});

customRoutes.openapi(editsDecideRoute, (c) => {
  const user = c.get("user") as { id_user: number };
  const db = getDb();
  if (!isConcilioMember(db, user.id_user, c.get("tenantId")))
    return c.json({ error: "concilio membership required" }, 403);
  const editId = Number(c.req.valid("param").id);
  const { decision, reason, othersReason } = c.req.valid("json");
  try {
    const row = decideEdit(db, {
      editId,
      gmId: user.id_user,
      tenantId: c.get("tenantId"),
      decision,
      reason,
      othersReason,
    });
    if (!row)
      return c.json({ error: "edit not found or already decided" }, 404);
    return c.json({ ok: true }, 200);
  } catch (e) {
    if (e instanceof EditError)
      return c.json({ error: e.message }, e.status === 403 ? 403 : 422);
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("reason")) return c.json({ error: msg }, 422);
    return c.json({ error: "internal error" }, 500);
  }
});

const editsHistoryRoute = createRoute({
  method: "get",
  path: "/edits/:id/history",
  tags: ["custom"],
  description: "Histórico auditável do edit (RF-05, público)",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            history: z.array(
              z.object({
                status: z.string(),
                at: z.string(),
                by: z.number().nullable(),
              }),
            ),
          }),
        },
      },
      description: "Histórico",
    },
    404: {
      content: {
        "application/json": { schema: z.object({ error: z.string() }) },
      },
      description: "Inexistente",
    },
  },
});

customRoutes.openapi(editsHistoryRoute, (c) => {
  const db = getDb();
  const editId = Number(c.req.valid("param").id);
  const history = editHistory(db, editId);
  if (history.length === 0) return c.json({ error: "not found" }, 404);
  return c.json({ history }, 200);
});

const editsAppliedRoute = createRoute({
  method: "get",
  path: "/edits/applied",
  tags: ["custom"],
  description:
    "Edits aprovados aplicáveis por cima do catálogo oficial (RF-08)",
  request: { query: z.object({ musicIds: z.string().optional() }) },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            applied: z.array(
              z.object({
                musicId: z.number(),
                lyrics: z.string().nullable(),
                timing: z.string().nullable(),
                stale: z.boolean().nullable(),
              }),
            ),
          }),
        },
      },
      description: "Applied",
    },
  },
});

customRoutes.openapi(editsAppliedRoute, (c) => {
  const db = getDb();
  const raw = c.req.query("musicIds") ?? "";
  const ids = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return c.json({ applied: appliedEdits(db, c.get("tenantId"), ids) }, 200);
});

// Painel admin (SPEC piano-admin-panel v1.1.0): rotas de gestão montadas
// dentro do mesmo router (herdam optionalAuth + tenant via * middlewares).
// Registro explícito no fim — evita import circular.
import { registerAdminRoutes } from "./admin.routes.js";

registerAdminRoutes(
  customRoutes as unknown as Parameters<typeof registerAdminRoutes>[0],
);

// F5 (SPEC-F5): reports, fila e parecer, gestão de conteúdo, strikes.
import { registerModerationRoutes } from "./moderation.routes.js";

registerModerationRoutes(
  customRoutes as unknown as Parameters<typeof registerModerationRoutes>[0],
);

export { customRoutes };
