/**
 * F5 rework D1 (QA t_9fbac13b): conteúdo oculto por report OU desativado não pode
 * vazar por link direto. SPEC §8: "desativado some de todas as superfícies públicas
 * e continua para o dono". Anônimo/terceiro = 404; dono = 200.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashToken } from "../../src/v1/custom/auth.service.js";
import { fileReport } from "../../src/v1/custom/moderation.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("F5 D1 — link direto respeita moderação", () => {
  let app: SeededDb;
  let seq = 0;

  beforeAll(async () => {
    app = await setupSeededDb();
  });
  afterAll(() => app.cleanup());

  const mkUser = (label: string) => {
    seq += 1;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, 'piano', '2020-01-01 00:00:00')`,
        )
        .run(`${label}-${seq}@d1.local`, label).lastInsertRowid,
    );
    const token = `d1-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(token), id);
    return { id, token };
  };
  const mkCollection = (ownerId: number, state = "ativo") =>
    Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, visibility, tenant_id, moderation_state)
           VALUES (?, ?, 'public', 'piano', ?)`,
        )
        .run(`Col ${++seq}`, ownerId, state).lastInsertRowid,
    );
  const mkMusic = (colId: number, ownerId: number, state = "ativo") => {
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_musics (id_collection, name, owner_id, client_uuid, moderation_state)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(colId, `Mus ${++seq}`, ownerId, `d1-cu-${seq}`, state)
        .lastInsertRowid,
    );
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_lyrics (id_music, lyric, "order") VALUES (?, 'estrofe secreta', 1)`,
      )
      .run(id);
    return id;
  };
  const get = (path: string, token?: string) =>
    app.router.request(`/v1/custom${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  const report = (type: "collection" | "music", targetId: number) =>
    fileReport(app.getDb(), {
      tenantId: "piano",
      reporterId: mkUser("rep").id,
      targetType: type,
      targetId,
      category: "doutrina", // grave ⇒ oculta já com 1 report
      reason: null,
    });

  describe("coletânea desativada pelo admin", () => {
    let owner: { id: number; token: string };
    let other: { id: number; token: string };
    let col: number;
    let mus: number;
    beforeAll(() => {
      owner = mkUser("owner");
      other = mkUser("other");
      col = mkCollection(owner.id, "desativado");
      mus = mkMusic(col, owner.id); // música em si 'ativo', mas a coletânea está desativada
    });

    for (const [name, path] of [
      ["detalhe", () => `/collections/${col}`],
      ["músicas da coletânea", () => `/collections/${col}/musics`],
      ["detalhe da música", () => `/musics/${mus}`],
      ["letras da música", () => `/musics/${mus}/lyrics`],
    ] as const) {
      it(`${name}: anônimo 404`, async () => {
        expect((await get(path())).status).toBe(404);
      });
      it(`${name}: terceiro logado 404`, async () => {
        expect((await get(path(), other.token)).status).toBe(404);
      });
      it(`${name}: dono 200`, async () => {
        expect((await get(path(), owner.token)).status).toBe(200);
      });
    }
  });

  describe("música desativada (coletânea ativa)", () => {
    it("detalhe e letras: anônimo 404, dono 200; irmã ativa segue 200", async () => {
      const owner = mkUser("owner2");
      const col = mkCollection(owner.id);
      const bad = mkMusic(col, owner.id, "desativado");
      const ok = mkMusic(col, owner.id);
      expect((await get(`/musics/${bad}`)).status).toBe(404);
      expect((await get(`/musics/${bad}/lyrics`)).status).toBe(404);
      expect((await get(`/musics/${bad}`, owner.token)).status).toBe(200);
      expect((await get(`/musics/${bad}/lyrics`, owner.token)).status).toBe(
        200,
      );
      expect((await get(`/musics/${ok}`)).status).toBe(200);
      expect((await get(`/musics/${ok}/lyrics`)).status).toBe(200);
      const list = (await (await get(`/collections/${col}/musics`)).json()) as {
        data: { id_music: number }[];
      };
      expect(list.data.map((m) => m.id_music)).toEqual([ok]);
    });
  });

  describe("oculta por report grave", () => {
    it("coletânea: detalhe/músicas/letras 404 anônimo, 200 dono", async () => {
      const owner = mkUser("owner3");
      const col = mkCollection(owner.id);
      const mus = mkMusic(col, owner.id);
      report("collection", col);
      for (const p of [
        `/collections/${col}`,
        `/collections/${col}/musics`,
        `/musics/${mus}`,
        `/musics/${mus}/lyrics`,
      ]) {
        expect((await get(p)).status, `anon ${p}`).toBe(404);
        expect((await get(p, owner.token)).status, `dono ${p}`).toBe(200);
      }
    });

    it("música: detalhe/letras 404 anônimo, 200 dono", async () => {
      const owner = mkUser("owner4");
      const col = mkCollection(owner.id);
      const mus = mkMusic(col, owner.id);
      report("music", mus);
      for (const p of [`/musics/${mus}`, `/musics/${mus}/lyrics`]) {
        expect((await get(p)).status, `anon ${p}`).toBe(404);
        expect((await get(p, owner.token)).status, `dono ${p}`).toBe(200);
      }
      expect((await get(`/collections/${col}`)).status).toBe(200);
    });
  });

  it("conteúdo normal segue 200 anônimo (sem regressão)", async () => {
    const owner = mkUser("owner5");
    const col = mkCollection(owner.id);
    const mus = mkMusic(col, owner.id);
    for (const p of [
      `/collections/${col}`,
      `/collections/${col}/musics`,
      `/musics/${mus}`,
      `/musics/${mus}/lyrics`,
    ]) {
      expect((await get(p)).status, p).toBe(200);
    }
  });
});
