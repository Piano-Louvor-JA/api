/**
 * F5-3 (lacuna A→C): as listagens admin devolvem moderation_state/moderation_reason.
 * Sem isso o site (/admin/conteudo) mostra tudo "ativo" ao recarregar. RED→GREEN.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashToken } from "../../src/v1/custom/auth.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("F5-3 listagens admin expõem moderation_state", () => {
  let app: SeededDb;
  let token: string;
  let colId: number;
  let musId: number;
  const prevAdmin = process.env.ADMIN_EMAILS;

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "adm-mod@c.local";
    app = await setupSeededDb();
    const db = app.getDb();
    const uid = Number(
      db
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES ('adm-mod@c.local', 'x', 'Adm', 'piano', '2020-01-01 00:00:00')`,
        )
        .run().lastInsertRowid,
    );
    token = "adm-mod-tok";
    db.prepare(
      `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
    ).run(hashToken(token), uid);
    colId = Number(
      db
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, visibility, tenant_id,
             moderation_state, moderation_reason)
           VALUES ('Col mod', ?, 'public', 'piano', 'desativado', 'conteudo improprio ao CoC')`,
        )
        .run(uid).lastInsertRowid,
    );
    musId = Number(
      db
        .prepare(
          `INSERT INTO custom_musics (id_collection, name, owner_id, client_uuid,
             moderation_state, moderation_reason)
           VALUES (?, 'Mus mod', ?, 'cu-mod-1', 'desativado', 'letra com erro grave')`,
        )
        .run(colId, uid).lastInsertRowid,
    );
  });
  afterAll(() => {
    if (prevAdmin === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = prevAdmin;
    return app.cleanup();
  });

  const get = (path: string) =>
    app.router.request(path, { headers: { authorization: `Bearer ${token}` } });

  it("GET /admin/collections traz moderation_state e motivo", async () => {
    const res = await get("/v1/custom/admin/collections");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        id_collection: number;
        moderation_state: string;
        moderation_reason: string | null;
      }[];
    };
    const row = body.data.find((r) => r.id_collection === colId);
    expect(row?.moderation_state).toBe("desativado");
    expect(row?.moderation_reason).toBe("conteudo improprio ao CoC");
  });

  it("GET /admin/musics traz moderation_state e motivo", async () => {
    const res = await get("/v1/custom/admin/musics");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        id_music: number;
        moderation_state: string;
        moderation_reason: string | null;
      }[];
    };
    const row = body.data.find((r) => r.id_music === musId);
    expect(row?.moderation_state).toBe("desativado");
    expect(row?.moderation_reason).toBe("letra com erro grave");
  });

  it("item nunca moderado vem como 'ativo' (nunca null/ausente)", async () => {
    const db = app.getDb();
    const id = Number(
      db
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, visibility, tenant_id)
           VALUES ('Col normal', NULL, 'public', 'piano')`,
        )
        .run().lastInsertRowid,
    );
    const body = (await (await get("/v1/custom/admin/collections")).json()) as {
      data: { id_collection: number; moderation_state: string }[];
    };
    expect(
      body.data.find((r) => r.id_collection === id)?.moderation_state,
    ).toBe("ativo");
  });
});
