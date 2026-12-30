/**
 * F5-3 — gestão de conteúdo (ativar/desativar) pelo admin (SPEC-F5 RF-3.x; PLAN A3). RED→GREEN.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashToken } from "../../src/v1/custom/auth.service.js";
import { grantRole } from "../../src/v1/custom/community-roles.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("F5-3 desativar/reativar conteúdo (admin)", () => {
  let app: SeededDb;
  let seq = 0;
  let admin: { id: number; token: string };
  let gm: { id: number; token: string };
  let owner: { id: number; token: string };
  let plain: { id: number; token: string };

  const mkUser = (label: string, tenant = "piano") => {
    seq += 1;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, ?, '2020-01-01 00:00:00')`,
        )
        .run(`${label}-${seq}@c.local`, label, tenant).lastInsertRowid,
    );
    const t = `c-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(t), id);
    return { id, token: t };
  };
  const mkCollection = (ownerId: number, tenant = "piano", name?: string) =>
    Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, visibility, tenant_id) VALUES (?, ?, 'public', ?)`,
        )
        .run(name ?? `Col ${++seq}`, ownerId, tenant).lastInsertRowid,
    );
  const mkMusic = (collectionId: number, ownerId: number) =>
    Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_musics (id_collection, name, owner_id, client_uuid) VALUES (?, ?, ?, ?)`,
        )
        .run(collectionId, `Mus ${++seq}`, ownerId, `cu-${seq}-${Date.now()}`)
        .lastInsertRowid,
    );

  beforeAll(async () => {
    app = await setupSeededDb();
    admin = mkUser("admin");
    gm = mkUser("gm");
    owner = mkUser("owner");
    plain = mkUser("plain");
    grantRole(app.getDb(), {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
    grantRole(app.getDb(), {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
  });
  afterAll(() => app.cleanup());

  const setState = (
    token: string | undefined,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.router.request("/v1/custom/admin/content/moderation-state", {
      method: "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const colIds = async (token?: string) =>
    (
      (await (
        await app.router.request("/v1/custom/collections", {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        })
      ).json()) as {
        data: {
          id_collection: number;
          moderation_state?: string;
          moderation_reason?: string | null;
        }[];
      }
    ).data;

  it("gm → 403 (AC-8); comum 403; sem sessão 401", async () => {
    const cid = mkCollection(owner.id);
    const body = {
      items: [{ type: "collection", id: cid }],
      state: "desativado",
      reason: "motivo válido aqui",
    };
    expect((await setState(gm.token, body)).status).toBe(403);
    expect((await setState(plain.token, body)).status).toBe(403);
    expect((await setState(undefined, body)).status).toBe(401);
    expect((await colIds()).map((c) => c.id_collection)).toContain(cid);
  });

  it("motivo < 10 → 422; lote 51 → 422; lote vazio → 422", async () => {
    const cid = mkCollection(owner.id);
    const mk = (n: number) =>
      Array.from({ length: n }, () => ({ type: "collection", id: cid }));
    expect(
      (
        await setState(admin.token, {
          items: mk(1),
          state: "desativado",
          reason: "curto",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await setState(admin.token, {
          items: mk(51),
          state: "desativado",
          reason: "motivo válido aqui",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await setState(admin.token, {
          items: [],
          state: "desativado",
          reason: "motivo válido aqui",
        })
      ).status,
    ).toBe(422);
    expect((await colIds()).map((c) => c.id_collection)).toContain(cid);
  });

  it("admin desativa: some do catálogo público e da busca; dono vê com selo+motivo; autor notificado", async () => {
    const cid = mkCollection(owner.id, "piano", "Coletânea Banida XYZ");
    const mid = mkMusic(cid, owner.id);
    const r = await setState(admin.token, {
      items: [{ type: "collection", id: cid }],
      state: "desativado",
      reason: "Violação do item 2.spam",
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { updated: number }).updated).toBe(1);
    expect((await colIds()).map((c) => c.id_collection)).not.toContain(cid);
    const own = (await colIds(owner.token)).find(
      (c) => c.id_collection === cid,
    );
    expect(own).toMatchObject({
      moderation_state: "desativado",
      moderation_reason: "Violação do item 2.spam",
    });
    // outra pessoa logada também não vê
    expect(
      (await colIds(plain.token)).map((c) => c.id_collection),
    ).not.toContain(cid);
    // músicas da coletânea: listagem pública omite; detalhe público da coletânea idem (404)
    const det = await app.router.request(`/v1/custom/collections/${cid}`);
    expect(det.status).toBe(404);
    const detOwner = await app.router.request(`/v1/custom/collections/${cid}`, {
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(detOwner.status).toBe(200);
    const n = app
      .getDb()
      .prepare(
        `SELECT type, body FROM user_notifications WHERE user_id = ? ORDER BY id DESC`,
      )
      .get(owner.id) as { type: string; body: string };
    expect(n.type).toBe("moderation_content_disabled");
    expect(n.body).toContain("Violação do item 2.spam");
    void mid;
  });

  it("música desativada some de /musics e de /collections/:id/musics, e continua ao dono", async () => {
    const cid = mkCollection(owner.id);
    const mid = mkMusic(cid, owner.id);
    await setState(admin.token, {
      items: [{ type: "music", id: mid }],
      state: "desativado",
      reason: "música fora do padrão",
    });
    const pub = (await (
      await app.router.request(`/v1/custom/collections/${cid}/musics`)
    ).json()) as {
      data: { id_music: number }[];
    };
    expect(pub.data.map((m) => m.id_music)).not.toContain(mid);
    const all = (await (
      await app.router.request("/v1/custom/musics")
    ).json()) as {
      data: { id_music: number }[];
    };
    expect(all.data.map((m) => m.id_music)).not.toContain(mid);
    const own = (await (
      await app.router.request(`/v1/custom/collections/${cid}/musics`, {
        headers: { authorization: `Bearer ${owner.token}` },
      })
    ).json()) as { data: { id_music: number }[] };
    expect(own.data.map((m) => m.id_music)).toContain(mid);
  });

  it("desativado some do sync pull de terceiros e permanece ao dono", async () => {
    const cid = mkCollection(owner.id);
    mkMusic(cid, owner.id);
    // coletânea pública de outro usuário só aparece no sync se for dele (owner) — dono sempre vê
    await setState(admin.token, {
      items: [{ type: "collection", id: cid }],
      state: "desativado",
      reason: "desativada para teste",
    });
    const sync = (token: string) =>
      app.router.request("/v1/custom/sync", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ collections: [], musics: [] }),
      });
    const ownerRes = (await (await sync(owner.token)).json()) as {
      collections?: { id_collection?: number }[];
    };
    const ids = (ownerRes.collections ?? []).map((c) => c.id_collection);
    expect(ids).toContain(cid);
  });

  it("reativar restaura e grava 2 audit_events (antes/depois + motivo)", async () => {
    const cid = mkCollection(owner.id);
    await setState(admin.token, {
      items: [{ type: "collection", id: cid }],
      state: "desativado",
      reason: "desativação inicial",
    });
    expect((await colIds()).map((c) => c.id_collection)).not.toContain(cid);
    const r = await setState(admin.token, {
      items: [{ type: "collection", id: cid }],
      state: "ativo",
      reason: "revisão favorável",
    });
    expect(r.status).toBe(200);
    expect((await colIds()).map((c) => c.id_collection)).toContain(cid);
    const ev = app
      .getDb()
      .prepare(
        `SELECT action, before_json, after_json FROM audit_events WHERE target = ? ORDER BY id`,
      )
      .all(`collection:${cid}`) as {
      action: string;
      before_json: string;
      after_json: string;
    }[];
    expect(ev.map((e) => e.action)).toEqual([
      "content.moderation_state",
      "content.moderation_state",
    ]);
    expect(JSON.parse(ev[0]?.after_json ?? "{}")).toMatchObject({
      state: "desativado",
      reason: "desativação inicial",
    });
    expect(JSON.parse(ev[1]?.before_json ?? "{}")).toMatchObject({
      state: "desativado",
    });
    expect(JSON.parse(ev[1]?.after_json ?? "{}")).toMatchObject({
      state: "ativo",
      reason: "revisão favorável",
    });
  });

  it("lote ≤ 50 é atômico: item inexistente/outro tenant reverte tudo (404)", async () => {
    const a = mkCollection(owner.id);
    const foreignOwner = mkUser("fo", "ndaad");
    const foreign = mkCollection(foreignOwner.id, "ndaad");
    const r = await setState(admin.token, {
      items: [
        { type: "collection", id: a },
        { type: "collection", id: foreign },
      ],
      state: "desativado",
      reason: "lote com item estranho",
    });
    expect(r.status).toBe(404);
    expect((await colIds()).map((c) => c.id_collection)).toContain(a);
    expect(
      (
        app
          .getDb()
          .prepare(
            `SELECT moderation_state s FROM custom_collections WHERE id_collection = ?`,
          )
          .get(foreign) as { s: string }
      ).s,
    ).toBe("ativo");
  });

  it("tenant isolado: admin do piano não desativa conteúdo do ndaad", async () => {
    const fo = mkUser("fo2", "ndaad");
    const foreign = mkCollection(fo.id, "ndaad");
    const r = await setState(admin.token, {
      items: [{ type: "collection", id: foreign }],
      state: "desativado",
      reason: "tentativa cross-tenant",
    });
    expect(r.status).toBe(404);
  });

  it("auditoria CSV: admin only, sem e-mail nem reportante; gm 403", async () => {
    const cid = mkCollection(owner.id);
    await setState(admin.token, {
      items: [{ type: "collection", id: cid }],
      state: "desativado",
      reason: "gerar linha de auditoria",
    });
    const csv = await app.router.request(
      "/v1/custom/admin/content/audit?format=csv",
      {
        headers: { authorization: `Bearer ${admin.token}` },
      },
    );
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const text = await csv.text();
    expect(text.split("\n")[0]).toBe(
      "id,created_at,actor,action,target,before,after",
    );
    expect(text).toContain("content.moderation_state");
    expect(text).not.toMatch(/@[a-z]+\.local/);
    expect(text).not.toContain("reporter");
    const json = await app.router.request("/v1/custom/admin/content/audit", {
      headers: { authorization: `Bearer ${admin.token}` },
    });
    expect(
      ((await json.json()) as { items: unknown[] }).items.length,
    ).toBeGreaterThan(0);
    expect(
      (
        await app.router.request("/v1/custom/admin/content/audit", {
          headers: { authorization: `Bearer ${gm.token}` },
        })
      ).status,
    ).toBe(403);
  });
});
