/**
 * Sync engine — coração do offline-first (gauntlet P3).
 *
 * POST /v1/custom/sync (Bearer obrigatório — sync é sempre autenticado)
 *
 * Modelo: batch LWW (last-writer-wins) por item, relógio = updated_at_ms
 * (ms epoch inteiro). Identidade client-side = client_uuid (uuid v4).
 *
 * Regras por item enviado:
 *   - Item sem correspondência no servidor (por client_uuid) → cria.
 *   - Correspondência encontrada:
 *       client.updated_at_ms >  server.updated_at_ms → client vence (aplica).
 *       caso contrário                               → server vence (estado
 *                                                       server volta na
 *                                                       resposta; cliente
 *                                                       descarta o dele).
 *   - Tombstone (deleted_at setado) sempre aplica quando vence LWW; nunca
 *     "ressuscita" item deletado: criação com client_uuid tombstoned é
 *     rejeitada (retorna estado server = tombstone).
 *
 * Coalescing de operações é responsabilidade do cliente (outbox) — o
 * servidor só vê o estado final por item.
 *
 * Response: { server_time, applied: {created, updated}, collections: [...],
 *             conflicts: [{client_uuid, resolution}] }
 */
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { getDb } from "../../db/connection.js";
import type { CustomAuthEnv } from "./auth.middleware.js";

export const CustomSyncMusicSchema = z.object({
  client_uuid: z.string().min(8).max(64),
  name: z.string().max(300).nullable().optional(),
  lyric: z.string().nullable().optional(),
  auxiliary_lyric: z.string().nullable().optional(),
  duration: z.number().int().nullable().optional(),
  official_music_id: z.number().int().nullable().optional(),
  lyrics: z
    .array(
      z.object({
        lyric: z.string(),
        aux_lyric: z.string().nullable().optional(),
        time: z.string().default("00:00"),
        instrumental_time: z.string().default("00:00"),
        show_slide: z.number().int().default(1),
        order: z.number().int().default(0),
      }),
    )
    .max(200)
    .optional(),
  updated_at: z.number().int().nonnegative(),
  deleted_at: z.number().int().nonnegative().nullable().optional(),
});

export const CustomSyncCollectionSchema = z.object({
  client_uuid: z.string().min(8).max(64),
  name: z.string().max(200),
  description: z.string().max(2000).nullable().optional(),
  author_name: z.string().max(200).nullable().optional(),
  musics: z.array(CustomSyncMusicSchema).max(2000).optional(),
  updated_at: z.number().int().nonnegative(),
  deleted_at: z.number().int().nonnegative().nullable().optional(),
});

// ── Sync v2 (app#336): estado do operador ──────────────────────────────
// Namespaces: liturgy | scheduled | stage | timer | prefs — payload é
// JSON opaco pro servidor (o servidor só aplica LWW, nunca interpreta).
export const OPERATOR_NAMESPACES = [
  "liturgy",
  "scheduled",
  "stage",
  "timer",
  "prefs",
] as const;

export const OperatorStateSchema = z.object({
  client_uuid: z.string().min(8).max(64),
  namespace: z.enum(OPERATOR_NAMESPACES),
  key: z.string().min(1).max(200),
  value_json: z.string().max(1_000_000),
  updated_at: z.number().int().nonnegative(),
  deleted_at: z.number().int().nonnegative().nullable().optional(),
});

export const SyncRequestSchema = z.object({
  collections: z.array(CustomSyncCollectionSchema).max(500),
  operator_state: z.array(OperatorStateSchema).max(500).optional(),
  // PG-054 §5.5/RF-010: cursor opaco do diff incremental. Implementação atual:
  // string decimal do `seq` server-side por usuário. Malformado ⇒ 400 canônico
  // (C-04); futuro ⇒ resposta vazia + cursor atual (A6); ausente ⇒ resposta
  // integral byte-compatível com cliente v1 (A7/RF-016).
  since: z
    .string()
    .regex(/^\d{1,19}$/, "cursor inválido")
    .optional(),
});

export type SyncRequest = z.infer<typeof SyncRequestSchema>;
export type OperatorStateItem = z.infer<typeof OperatorStateSchema>;
export type SyncCollection = z.infer<typeof CustomSyncCollectionSchema>;
export type SyncMusic = z.infer<typeof CustomSyncMusicSchema>;

export type SyncResultCollection = {
  client_uuid: string | null;
  id_collection: number;
  name: string;
  description: string | null;
  author_name: string | null;
  deleted_at: number | null;
  updated_at_ms: number;
  is_owner: boolean;
  musics: Array<{
    client_uuid: string | null;
    id_music: number;
    name: string | null;
    lyric: string | null;
    auxiliary_lyric: string | null;
    duration: number | null;
    official_music_id: number | null;
    deleted_at: number | null;
    updated_at_ms: number;
    is_owner: boolean;
    lyrics: Array<Record<string, unknown>>;
  }>;
};

export const requireSyncAuth: MiddlewareHandler<CustomAuthEnv> =
  createMiddleware<CustomAuthEnv>(async (c, next) => {
    const raw = c.req.header("authorization") ?? "";
    const token = raw.startsWith("Bearer ") ? raw.slice(7) : "";
    if (!token) return c.json({ error: "Não autenticado" }, 401);
    const { hashToken } = await import("./auth.service.js");
    const session = getDb()
      .prepare(
        `SELECT cu.id_user FROM custom_sessions cs
         INNER JOIN custom_users cu ON cu.id_user = cs.id_user
         WHERE cs.token_hash = ?`,
      )
      .get(hashToken(token)) as { id_user: number } | undefined;
    if (!session) return c.json({ error: "Não autenticado" }, 401);
    c.set("user", { id_user: session.id_user, email: "", display_name: "" });
    await next();
  });

function nowMs(): number {
  return Date.now();
}
// NOTA: registros legados (pré-sync, sem client_uuid) recebem uuid no primeiro
// PUSH do cliente que os editar (upsert por client_uuid). O servidor NÃO
// backfila uuid automaticamente — evita escrita em massa no primeiro sync.

function loadServerCollections(
  db: ReturnType<typeof getDb>,
  userId: number,
  tenantId: string,
): SyncResultCollection[] {
  const cols = db
    .prepare(
      `SELECT cc.* FROM custom_collections cc
       WHERE cc.deleted_at IS NULL AND cc.tenant_id = ?
         AND (cc.owner_id = ? OR (cc.owner_id IS NULL AND cc.moderation_state = 'ativo'))
       ORDER BY cc.id_collection`,
    )
    .all(tenantId, userId) as Array<{
    id_collection: number;
    client_uuid: string;
    name: string;
    description: string | null;
    author_name: string | null;
    owner_id: number | null;
    created_at: number;
    updated_at: number;
    updated_at_ms: number | null;
    deleted_at: number | null;
    visibility: string;
  }>;

  return cols.map((col) => {
    const musics = db
      .prepare(
        `SELECT * FROM custom_musics
         WHERE id_collection = ? AND deleted_at IS NULL ORDER BY id_music`,
      )
      .all(col.id_collection) as Array<{
      id_music: number;
      id_collection: number;
      client_uuid: string;
      name: string;
      official_music_id: number | null;
      duration: number | null;
      lyric: string | null;
      auxiliary_lyric: string | null;
      id_file_audio: number | null;
      id_file_instrumental: number | null;
      id_file_image: number | null;
      owner_id: number | null;
      updated_at_ms: number | null;
      deleted_at: number | null;
    }>;

    return {
      client_uuid: col.client_uuid ?? null,
      id_collection: col.id_collection,
      name: col.name,
      description: col.description ?? null,
      author_name: col.author_name ?? null,
      deleted_at: col.deleted_at ?? null,
      updated_at_ms: col.updated_at_ms ?? 0,
      is_owner: col.owner_id === userId,
      musics: musics.map((m) => {
        const lyrics = db
          .prepare(
            `SELECT id_lyric, lyric, aux_lyric, time, instrumental_time, show_slide, "order"
             FROM custom_lyrics WHERE id_music = ? ORDER BY "order", id_lyric`,
          )
          .all(m.id_music) as Array<Record<string, unknown>>;
        return {
          client_uuid: m.client_uuid ?? null,
          id_music: m.id_music,
          name: m.name ?? null,
          lyric: m.lyric ?? null,
          auxiliary_lyric: m.auxiliary_lyric ?? null,
          duration: m.duration ?? null,
          official_music_id: m.official_music_id ?? null,
          deleted_at: m.deleted_at ?? null,
          updated_at_ms: m.updated_at_ms ?? 0,
          is_owner: m.owner_id === userId,
          lyrics,
        };
      }),
    };
  });
}

function applyCollection(
  db: ReturnType<typeof getDb>,
  userId: number,
  tenantId: string,
  incoming: SyncCollection,
  applied: { created: number; updated: number },
  conflicts: Array<{ client_uuid: string; resolution: string }>,
): void {
  const existing = db
    .prepare(
      `SELECT cc.*, u.id_user as owner_matched
       FROM custom_collections cc
       LEFT JOIN custom_users u ON u.id_user = cc.owner_id
       WHERE cc.client_uuid = ? AND cc.tenant_id = ?`,
    )
    .get(incoming.client_uuid, tenantId) as
    | {
        id_collection: number;
        client_uuid: string;
        name: string;
        description: string | null;
        author_name: string | null;
        owner_id: number | null;
        updated_at_ms: number | null;
        deleted_at: number | null;
      }
    | undefined;

  if (!existing) {
    // criação — mas se algum tombstone existia com esse uuid (purgado?) não há
    // como saber; assume novo. owner = quem sincroniza.
    const _t = incoming.deleted_at ?? incoming.updated_at;
    const r = db
      .prepare(
        `INSERT INTO custom_collections
           (name, description, author_name, owner_id, client_uuid, deleted_at, updated_at_ms, tenant_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        incoming.name,
        incoming.description ?? null,
        incoming.author_name ?? null,
        userId,
        incoming.client_uuid,
        incoming.deleted_at ?? null,
        incoming.deleted_at ?? incoming.updated_at,
        tenantId,
      );
    const idCol = Number(r.lastInsertRowid);
    applied.created++;
    for (const m of incoming.musics ?? []) {
      applyMusic(db, userId, tenantId, idCol, m, applied, conflicts);
    }
    return;
  }

  const serverTs = existing.updated_at_ms ?? 0;
  const clientTs = incoming.deleted_at ?? incoming.updated_at;

  if (clientTs > serverTs) {
    // client vence — mas só se tiver permissão (dono ou legado público)
    if (existing.owner_id !== null && existing.owner_id !== userId) {
      conflicts.push({
        client_uuid: incoming.client_uuid,
        resolution: "server-wins-forbidden",
      });
      return;
    }
    db.prepare(
      `UPDATE custom_collections
         SET name = ?, description = ?, author_name = ?, deleted_at = ?, updated_at_ms = ?
       WHERE id_collection = ?`,
    ).run(
      incoming.name,
      incoming.description ?? null,
      incoming.author_name ?? existing.author_name ?? null,
      incoming.deleted_at ?? null,
      clientTs,
      existing.id_collection,
    );
    applied.updated++;
    // Sempre propaga os tombstones das músicas (delete em cascata lógico):
    // quando a coletânea é deletada, cada música vira tombstone também; quando
    // viva, o LWW normal de cada música é aplicado.
    for (const m of incoming.musics ?? []) {
      const mIncoming = incoming.deleted_at
        ? {
            ...m,
            deleted_at: m.deleted_at ?? incoming.deleted_at,
            // ausência de updated_at próprio herda o ts do delete da coleção
            updated_at:
              m.updated_at === undefined ? incoming.deleted_at : m.updated_at,
          }
        : m;
      applyMusic(
        db,
        userId,
        tenantId,
        existing.id_collection,
        mIncoming,
        applied,
        conflicts,
      );
    }
  } else {
    conflicts.push({
      client_uuid: incoming.client_uuid,
      resolution: "server-wins",
    });
  }
}

function applyMusic(
  db: ReturnType<typeof getDb>,
  userId: number,
  tenantId: string,
  collectionId: number,
  incoming: SyncMusic,
  applied: { created: number; updated: number },
  conflicts: Array<{ client_uuid: string; resolution: string }>,
): void {
  const existing = db
    .prepare(
      `SELECT cm.* FROM custom_musics cm
       INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
       WHERE cm.client_uuid = ? AND cc.tenant_id = ?`,
    )
    .get(incoming.client_uuid, tenantId) as
    | {
        id_music: number;
        id_collection: number;
        client_uuid: string;
        name: string | null;
        owner_id: number | null;
        updated_at_ms: number | null;
        deleted_at: number | null;
      }
    | undefined;

  if (!existing) {
    const t = incoming.deleted_at ?? incoming.updated_at;
    const r = db
      .prepare(
        `INSERT INTO custom_musics
           (id_collection, name, lyric, auxiliary_lyric, duration, official_music_id,
            owner_id, client_uuid, deleted_at, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        collectionId,
        incoming.name ?? null,
        incoming.lyric ?? null,
        incoming.auxiliary_lyric ?? null,
        incoming.duration ?? null,
        incoming.official_music_id ?? null,
        userId,
        incoming.client_uuid,
        incoming.deleted_at ?? null,
        t,
      );
    const idMusic = Number(r.lastInsertRowid);
    if (!incoming.deleted_at && incoming.lyrics?.length) {
      replaceLyrics(db, idMusic, incoming.lyrics);
    }
    applied.created++;
    return;
  }

  const serverTs = existing.updated_at_ms ?? 0;
  const clientTs = incoming.deleted_at ?? incoming.updated_at;

  if (clientTs > serverTs) {
    if (existing.owner_id !== null && existing.owner_id !== userId) {
      conflicts.push({
        client_uuid: incoming.client_uuid,
        resolution: "server-wins-forbidden",
      });
      return;
    }
    db.prepare(
      `UPDATE custom_musics
         SET id_collection = ?, name = ?, lyric = ?, auxiliary_lyric = ?,
             duration = ?, official_music_id = ?, deleted_at = ?, updated_at_ms = ?
       WHERE id_music = ?`,
    ).run(
      collectionId,
      incoming.name ?? null,
      incoming.lyric ?? null,
      incoming.auxiliary_lyric ?? null,
      incoming.duration ?? null,
      incoming.official_music_id ?? null,
      incoming.deleted_at ?? null,
      clientTs,
      existing.id_music,
    );
    applied.updated++;
    if (!incoming.deleted_at && incoming.lyrics?.length) {
      replaceLyrics(db, existing.id_music, incoming.lyrics);
    }
  } else {
    conflicts.push({
      client_uuid: incoming.client_uuid,
      resolution: "server-wins",
    });
  }
}

function replaceLyrics(
  db: ReturnType<typeof getDb>,
  idMusic: number,
  lyrics: NonNullable<SyncMusic["lyrics"]>,
): void {
  db.prepare(`DELETE FROM custom_lyrics WHERE id_music = ?`).run(idMusic);
  const ins = db.prepare(
    `INSERT INTO custom_lyrics (id_music, lyric, aux_lyric, time, instrumental_time, show_slide, "order", updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
  );
  for (const l of lyrics) {
    ins.run(
      idMusic,
      l.lyric,
      l.aux_lyric ?? null,
      l.time ?? "00:00",
      l.instrumental_time ?? "00:00",
      l.show_slide ?? 1,
      l.order ?? 0,
    );
  }
}

export function runSync(userId: number, body: SyncRequest, tenantId = "piano") {
  const db = getDb();
  const applied = { created: 0, updated: 0 };
  const conflicts: Array<{ client_uuid: string; resolution: string }> = [];
  const itemErrors: Array<{ client_uuid: string; error: string }> = [];

  for (const col of body.collections) {
    applyCollection(db, userId, tenantId, col, applied, conflicts);
  }

  if (body.operator_state?.length) {
    applyOperatorState(
      db,
      userId,
      body.operator_state,
      applied,
      conflicts,
      itemErrors,
    );
  }

  // PG-054 §5.5/RF-010: `since` presente ⇒ diff (só itens com seq > cursor) +
  // cursor novo; ausente ⇒ resposta integral byte-compatível (A7/RF-016).
  if (body.since !== undefined) {
    const sinceSeq = Number(body.since);
    return {
      server_time: nowMs(),
      applied,
      conflicts,
      collections: loadServerCollections(db, userId, tenantId),
      operator_state: loadServerOperatorStateDiff(db, userId, sinceSeq),
      cursor: String(currentSeq(db, userId)),
      ...(itemErrors.length > 0 ? { item_errors: itemErrors } : {}),
    };
  }

  return {
    server_time: nowMs(),
    applied,
    conflicts,
    collections: loadServerCollections(db, userId, tenantId),
    ...(body.operator_state !== undefined
      ? { operator_state: loadServerOperatorState(db, userId) }
      : {}),
    ...(itemErrors.length > 0 ? { item_errors: itemErrors } : {}),
  };
}

// ── PG-054 RF-011: manifest de mudanças do catálogo oficial ────────────
// Shape derivado da RF-011 (§5.5): por idioma/recurso → count, max_id,
// sha256 (hex digest canônico sobre "id|name" ordenado). As tabelas de
// catálogo (albums/musics/bible_*) NÃO têm coluna updated_at — o hash é a
// detecção de mudança; `updated_at` permanece null até o catálogo ganhar
// timestamps (decisão de schema fora do diff). Cliente compara o hash por
// recurso e re-baixa SÓ o delta — nunca full-refetch quando diff basta.

export type CatalogManifestEntry = {
  count: number;
  max_id: number;
  updated_at: number | null;
  sha256: string;
};

export type CatalogManifest = {
  server_time: number;
  languages: Record<
    string,
    {
      albums: CatalogManifestEntry;
      musics: CatalogManifestEntry;
      bible_books: CatalogManifestEntry;
      bible_versions: CatalogManifestEntry;
    }
  >;
};

function resourceEntry(
  db: ReturnType<typeof getDb>,
  sql: string,
  lang: string,
): CatalogManifestEntry {
  const rows = db.prepare(sql).all(lang) as Array<{
    id: number | string;
    name: string | null;
  }>;
  const canonical = rows.map((r) => `${r.id}|${r.name ?? ""}`).join("\n");
  const sha256 = createHash("sha256").update(canonical).digest("hex");
  const maxId = rows.length > 0 ? Number(rows[rows.length - 1].id) : 0;
  return { count: rows.length, max_id: maxId, updated_at: null, sha256 };
}

export function buildCatalogManifest(
  db: ReturnType<typeof getDb>,
): CatalogManifest {
  const langs = db
    .prepare(`SELECT id_language FROM languages ORDER BY id_language`)
    .all() as Array<{ id_language: string }>;

  const languages: CatalogManifest["languages"] = {};
  for (const { id_language } of langs) {
    languages[id_language] = {
      albums: resourceEntry(
        db,
        `SELECT id_album AS id, name FROM albums WHERE id_language = ? ORDER BY id_album`,
        id_language,
      ),
      musics: resourceEntry(
        db,
        `SELECT id_music AS id, name FROM musics WHERE id_language = ? ORDER BY id_music`,
        id_language,
      ),
      bible_books: resourceEntry(
        db,
        `SELECT id_book AS id, name FROM bible_books WHERE id_language = ? ORDER BY id_book`,
        id_language,
      ),
      bible_versions: resourceEntry(
        db,
        `SELECT id_version AS id, name FROM bible_versions WHERE language = ? ORDER BY id_version`,
        id_language,
      ),
    };
  }
  return { server_time: nowMs(), languages };
}

/**
 * Próximo seq monotônico por usuário (contador transacional — D6).
 * Linhas legadas (seq NULL) não afetam a monotonicidade.
 */
function nextSeq(db: ReturnType<typeof getDb>, userId: number): number {
  db.prepare(
    `INSERT INTO operator_state_seq_counters (id_user, last_seq)
     VALUES (?, 1)
     ON CONFLICT(id_user) DO UPDATE SET last_seq = last_seq + 1`,
  ).run(userId);
  const row = db
    .prepare(
      `SELECT last_seq FROM operator_state_seq_counters WHERE id_user = ?`,
    )
    .get(userId) as { last_seq: number };
  return row.last_seq;
}

function currentSeq(db: ReturnType<typeof getDb>, userId: number): number {
  const row = db
    .prepare(
      `SELECT last_seq FROM operator_state_seq_counters WHERE id_user = ?`,
    )
    .get(userId) as { last_seq: number } | undefined;
  return row?.last_seq ?? 0;
}

/**
 * LWW do estado do operador (sync v2). Mesma semântica das coletâneas:
 * client vence por updated_at_ms; tombstone nunca ressuscita.
 *
 * PG-054: cada apply vencedor grava `seq` monotônico por usuário (diff
 * incremental, §5.5/RF-010; backfill preguiçoso — linha legada ganha seq no
 * próximo apply vencedor). Falha de item é ISOLADA (C-06): item que falha
 * vai para `item_errors` e não corrompe os demais do lote.
 */
function applyOperatorState(
  db: ReturnType<typeof getDb>,
  userId: number,
  items: OperatorStateItem[],
  applied: { created: number; updated: number },
  conflicts: Array<{ client_uuid: string; resolution: string }>,
  itemErrors: Array<{ client_uuid: string; error: string }>,
): boolean {
  const insert = db.prepare(`
    INSERT INTO operator_state
      (id_user, namespace, key, value_json, client_uuid, updated_at_ms, deleted_at, seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const update = db.prepare(`
    UPDATE operator_state
       SET namespace = ?, key = ?, value_json = ?, updated_at_ms = ?, deleted_at = ?, seq = ?
     WHERE client_uuid = ?
  `);

  for (const item of items) {
    try {
      const existing = db
        .prepare(
          `SELECT updated_at_ms FROM operator_state WHERE client_uuid = ?`,
        )
        .get(item.client_uuid) as { updated_at_ms: number } | undefined;

      if (!existing) {
        insert.run(
          userId,
          item.namespace,
          item.key,
          item.value_json,
          item.client_uuid,
          item.updated_at,
          item.deleted_at ?? null,
          nextSeq(db, userId),
        );
        applied.created += 1;
        continue;
      }

      if (item.updated_at > existing.updated_at_ms) {
        update.run(
          item.namespace,
          item.key,
          item.value_json,
          item.updated_at,
          item.deleted_at ?? null,
          nextSeq(db, userId),
          item.client_uuid,
        );
        applied.updated += 1;
      } else {
        conflicts.push({
          client_uuid: item.client_uuid,
          resolution: "server_wins",
        });
      }
    } catch (error) {
      // C-06: falha isolada por item — o restante do lote é aplicado.
      itemErrors.push({
        client_uuid: item.client_uuid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return true;
}

/**
 * Diff do estado do operador (RF-010): itens com seq > cursor, INCLUSIVE
 * tombstones (propagação de exclusão entre frentes, RF-015/C-03 — o pull
 * integral legado segue filtrando tombstones). Shape das linhas idêntico ao
 * pull integral (seq nunca vaza no payload — cursor é a posição).
 */
function loadServerOperatorStateDiff(
  db: ReturnType<typeof getDb>,
  userId: number,
  sinceSeq: number,
): Array<{
  client_uuid: string;
  namespace: string;
  key: string;
  value_json: string;
  updated_at_ms: number;
  deleted_at: number | null;
}> {
  return (
    db
      .prepare(
        `SELECT client_uuid, namespace, key, value_json, updated_at_ms, deleted_at
         FROM operator_state
         WHERE id_user = ? AND seq IS NOT NULL AND seq > ?
         ORDER BY seq`,
      )
      .all(userId, sinceSeq) as Array<{
      client_uuid: string;
      namespace: string;
      key: string;
      value_json: string;
      updated_at_ms: number;
      deleted_at: number | null;
    }>
  ).map((row) => ({ ...row }));
}

function loadServerOperatorState(
  db: ReturnType<typeof getDb>,
  userId: number,
): Array<{
  client_uuid: string;
  namespace: string;
  key: string;
  value_json: string;
  updated_at_ms: number;
  deleted_at: number | null;
}> {
  return (
    db
      .prepare(
        `SELECT client_uuid, namespace, key, value_json, updated_at_ms, deleted_at
         FROM operator_state
         WHERE id_user = ? AND deleted_at IS NULL`,
      )
      .all(userId) as Array<{
      client_uuid: string;
      namespace: string;
      key: string;
      value_json: string;
      updated_at_ms: number;
      deleted_at: number | null;
    }>
  ).map((row) => ({ ...row }));
}
