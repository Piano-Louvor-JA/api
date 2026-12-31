/**
 * F5-1 — content_reports + limiar corrigido (SPEC-F5 RF-1.x, PLAN A1). RED→GREEN.
 * MUDANÇA DE COMPORTAMENTO: 1 report leve NÃO oculta mais.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashToken } from "../../src/v1/custom/auth.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("F5-1 reports + limiar", () => {
  let app: SeededDb;
  let seq = 0;
  const OLD = "2020-01-01 00:00:00";

  beforeAll(async () => {
    app = await setupSeededDb();
  });
  afterAll(() => app.cleanup());

  const mkUser = (
    label: string,
    opts: { tenant?: string; created?: string } = {},
  ) => {
    seq += 1;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, ?, ?)`,
        )
        .run(
          `${label}-${seq}@r.local`,
          label,
          opts.tenant ?? "piano",
          opts.created ?? OLD,
        ).lastInsertRowid,
    );
    const t = `rep-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(t), id);
    return { id, token: t };
  };
  const mkCollection = (ownerId: number, tenant = "piano") =>
    Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, visibility, tenant_id)
           VALUES (?, ?, 'public', ?)`,
        )
        .run(`Col ${++seq}`, ownerId, tenant).lastInsertRowid,
    );
  const mkMusic = (collectionId: number, ownerId: number) =>
    Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_musics (id_collection, name, owner_id, client_uuid) VALUES (?, ?, ?, ?)`,
        )
        .run(collectionId, `Mus ${++seq}`, ownerId, `u-${seq}-${Date.now()}`)
        .lastInsertRowid,
    );
  const report = (
    token: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) =>
    app.router.request("/v1/custom/reports", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const listIds = async (token?: string) => {
    const r = await app.router.request("/v1/custom/collections", {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return ((await r.json()) as { data: { id_collection: number }[] }).data.map(
      (c) => c.id_collection,
    );
  };

  it("REGRESSÃO: 1 report leve NÃO oculta a coletânea (antes ocultava)", async () => {
    const owner = mkUser("owner");
    const rep = mkUser("rep");
    const cid = mkCollection(owner.id);
    const r = await report(rep.token, {
      target_type: "collection",
      target_id: cid,
      category: "spam",
    });
    expect(r.status).toBe(200);
    expect(await listIds()).toContain(cid);
    const c = app
      .getDb()
      .prepare(
        `SELECT status, hidden, priority FROM moderation_cases WHERE target_id = ?`,
      )
      .get(cid) as { status: string; hidden: number; priority: string };
    expect(c).toMatchObject({ status: "open", hidden: 0, priority: "leve" });
  });

  it("rota antiga POST /collections/:id/report: 200, cria caso, 1 report NÃO oculta", async () => {
    const owner = mkUser("owner");
    const rep = mkUser("rep", { created: "2026-12-17 00:00:00" }); // conta nova: legado não bloqueia
    const cid = mkCollection(owner.id);
    const r = await app.router.request(`/v1/custom/collections/${cid}/report`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rep.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "abc" }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true });
    expect(await listIds()).toContain(cid);
    const n = app
      .getDb()
      .prepare(
        `SELECT COUNT(*) c FROM content_reports WHERE target_type='collection' AND target_id = ? AND category='outro'`,
      )
      .get(cid) as { c: number };
    expect(n.c).toBe(1);
  });

  it("3 reportantes distintos ocultam; 2 não", async () => {
    const owner = mkUser("owner");
    const cid = mkCollection(owner.id);
    const reps = [mkUser("a"), mkUser("b"), mkUser("c")];
    for (const [i, u] of reps.entries()) {
      const r = await report(u.token, {
        target_type: "collection",
        target_id: cid,
        category: "outro",
        reason: "motivo com mais de dez caracteres",
      });
      expect(r.status).toBe(200);
      if (i < 2) expect(await listIds()).toContain(cid);
    }
    expect(await listIds()).not.toContain(cid);
    expect(await listIds(owner.token)).toContain(cid); // dono continua vendo
    const c = app
      .getDb()
      .prepare(
        `SELECT hidden, priority FROM moderation_cases WHERE target_id = ?`,
      )
      .get(cid) as { hidden: number; priority: string };
    expect(c).toMatchObject({ hidden: 1, priority: "tres" });
  });

  it.each(["doutrina", "improprio", "copyright"])(
    "1 grave (%s) oculta",
    async (category) => {
      const owner = mkUser("owner");
      const rep = mkUser("rep");
      const cid = mkCollection(owner.id);
      const r = await report(rep.token, {
        target_type: "collection",
        target_id: cid,
        category,
      });
      expect(r.status).toBe(200);
      expect(await listIds()).not.toContain(cid);
      const c = app
        .getDb()
        .prepare(
          `SELECT hidden, priority FROM moderation_cases WHERE target_id = ?`,
        )
        .get(cid) as { hidden: number; priority: string };
      expect(c).toMatchObject({ hidden: 1, priority: "grave" });
    },
  );

  it("mesmo reportante 2× não conta 2 (PK) e retorna duplicate", async () => {
    const owner = mkUser("owner");
    const rep = mkUser("rep");
    const cid = mkCollection(owner.id);
    const body = {
      target_type: "collection",
      target_id: cid,
      category: "spam",
    };
    expect(
      (
        (await (await report(rep.token, body)).json()) as {
          duplicate?: boolean;
        }
      ).duplicate,
    ).toBeFalsy();
    const again = await report(rep.token, body);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, duplicate: true });
    const n = app
      .getDb()
      .prepare(`SELECT COUNT(*) c FROM content_reports WHERE target_id = ?`)
      .get(cid) as { c: number };
    expect(n.c).toBe(1);
  });

  it("conta < 7 dias → 403 account-too-new", async () => {
    const owner = mkUser("owner");
    const fresh = mkUser("fresh", {
      created: new Date().toISOString().replace("T", " ").slice(0, 19),
    });
    const cid = mkCollection(owner.id);
    const r = await report(fresh.token, {
      target_type: "collection",
      target_id: cid,
      category: "spam",
    });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: "account-too-new" });
  });

  it("não reporta o próprio conteúdo (403 own-content)", async () => {
    const owner = mkUser("owner");
    const cid = mkCollection(owner.id);
    const r = await report(owner.token, {
      target_type: "collection",
      target_id: cid,
      category: "spam",
    });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: "own-content" });
    // rota antiga idem
    const legacy = await app.router.request(
      `/v1/custom/collections/${cid}/report`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "eu mesmo" }),
      },
    );
    expect(legacy.status).toBe(403);
  });

  it("11º report no dia → 429", async () => {
    const rep = mkUser("spammer");
    const owner = mkUser("owner");
    for (let i = 0; i < 10; i++) {
      const r = await report(rep.token, {
        target_type: "collection",
        target_id: mkCollection(owner.id),
        category: "spam",
      });
      expect(r.status).toBe(200);
    }
    const r = await report(rep.token, {
      target_type: "collection",
      target_id: mkCollection(owner.id),
      category: "spam",
    });
    expect(r.status).toBe(429);
  });

  it("validação: 'outro' exige motivo ≥ 10; categoria inválida → 400", async () => {
    const owner = mkUser("owner");
    const rep = mkUser("rep");
    const cid = mkCollection(owner.id);
    const short = await report(rep.token, {
      target_type: "collection",
      target_id: cid,
      category: "outro",
      reason: "curto",
    });
    expect(short.status).toBe(400);
    const bad = await report(rep.token, {
      target_type: "collection",
      target_id: cid,
      category: "xyz",
    });
    expect(bad.status).toBe(400);
    expect(
      (
        await report("nope", {
          target_type: "collection",
          target_id: cid,
          category: "spam",
        })
      ).status,
    ).toBe(401);
  });

  it("música: 1 grave oculta da listagem /musics; leve não", async () => {
    const owner = mkUser("owner");
    const rep = mkUser("rep");
    const cid = mkCollection(owner.id);
    const m1 = mkMusic(cid, owner.id);
    const m2 = mkMusic(cid, owner.id);
    await report(rep.token, {
      target_type: "music",
      target_id: m1,
      category: "spam",
    });
    await report(rep.token, {
      target_type: "music",
      target_id: m2,
      category: "doutrina",
    });
    const r = await app.router.request("/v1/custom/musics");
    const ids = ((await r.json()) as { data: { id_music: number }[] }).data.map(
      (m) => m.id_music,
    );
    expect(ids).toContain(m1);
    expect(ids).not.toContain(m2);
    const r2 = await app.router.request(`/v1/custom/collections/${cid}/musics`);
    const ids2 = (
      (await r2.json()) as { data: { id_music: number }[] }
    ).data.map((m) => m.id_music);
    expect(ids2).toContain(m1);
    expect(ids2).not.toContain(m2);
  });

  it("cross-tenant: report de alvo de outro tenant → 403 igual ao inexistente (404), sem vazar", async () => {
    const owner = mkUser("owner", { tenant: "ndaad" });
    const rep = mkUser("rep");
    const foreign = mkCollection(owner.id, "ndaad");
    const a = await report(rep.token, {
      target_type: "collection",
      target_id: foreign,
      category: "spam",
    });
    const b = await report(rep.token, {
      target_type: "collection",
      target_id: 999999,
      category: "spam",
    });
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(await a.json()).toEqual(await b.json());
  });

  it("migração 048: reports legados open mantêm hidden=1; legado direto em collection_reports é absorvido", async () => {
    const db = app.getDb();
    const owner = mkUser("owner");
    const rep = mkUser("rep");
    const cid = mkCollection(owner.id);
    db.prepare(
      `INSERT INTO collection_reports (collection_id, reporter_id, reason, status) VALUES (?, ?, 'legado', 'open')`,
    ).run(cid, rep.id);
    const { initDb, getDb: liveDb } = await import(
      "../../src/db/connection.js"
    );
    db.prepare(`DELETE FROM schema_migrations WHERE name = ?`).run(
      "048_content_reports_moderation.sql",
    );
    initDb(); // reexecuta migrations (idempotência) — 048 absorve o legado
    const c = liveDb()
      .prepare(
        `SELECT status, hidden FROM moderation_cases WHERE target_type='collection' AND target_id = ?`,
      )
      .get(cid) as { status: string; hidden: number } | undefined;
    expect(c).toMatchObject({ status: "open", hidden: 1 });
    expect(await listIds()).not.toContain(cid);
    initDb();
    const n = liveDb()
      .prepare(
        `SELECT COUNT(*) c FROM content_reports WHERE target_id = ? AND target_type='collection'`,
      )
      .get(cid) as { c: number };
    expect(n.c).toBe(1);
  });

  it("notificação: tipos novos aceitos pelo CHECK; antigos intactos", () => {
    const db = app.getDb();
    const u = mkUser("notif");
    for (const type of [
      "badge_granted",
      "curation_approved",
      "moderation_report_kept",
      "moderation_content_removed",
      "moderation_content_disabled",
      "moderation_strike",
      "moderation_appeal_decided",
      "moderation_role_changed",
    ]) {
      expect(() =>
        db
          .prepare(
            `INSERT INTO user_notifications (user_id, type, title, body) VALUES (?, ?, 't', 'b')`,
          )
          .run(u.id, type),
      ).not.toThrow();
    }
    expect(() =>
      db
        .prepare(
          `INSERT INTO user_notifications (user_id, type, title, body) VALUES (?, 'bogus', 't', 'b')`,
        )
        .run(u.id),
    ).toThrow();
  });

  it("delete de conta: reanonimiza reporter em content_reports e preserva auditoria", async () => {
    const owner = mkUser("owner");
    const rep = mkUser("leaving");
    const cid = mkCollection(owner.id);
    await report(rep.token, {
      target_type: "collection",
      target_id: cid,
      category: "spam",
    });
    const { deleteAccount, getDeletedAccountUserId } = await import(
      "../../src/v1/custom/account-deletion.service.js"
    );
    deleteAccount(app.getDb(), rep.id);
    const row = app
      .getDb()
      .prepare(
        `SELECT reporter_id FROM content_reports WHERE target_id = ? AND target_type='collection'`,
      )
      .get(cid) as { reporter_id: number };
    // LGPD: o reportante deixa de ser a pessoa e vira uma conta-sentinela ANÔNIMA
    // (uma por reporte, p/ não colidir na UNIQUE nem perder evidência — review R2).
    const anon = app
      .getDb()
      .prepare(`SELECT email, display_name FROM custom_users WHERE id_user = ?`)
      .get(row.reporter_id) as { email: string; display_name: string };
    expect(row.reporter_id).not.toBe(rep.id);
    expect(anon.email).toMatch(/^conta-excluida\+report\d+@sistema\.invalid$/);
    expect(anon.display_name).toBe("Conta excluída");
    expect(getDeletedAccountUserId(app.getDb())).toBeGreaterThan(0);
  });

  it(".down remove tabelas novas e é idempotente", async () => {
    const { readFileSync } = await import("node:fs");
    const down = readFileSync(
      "src/db/migrations/048_content_reports_moderation.down.sql",
      "utf-8",
    );
    expect(down).toMatch(/DROP TABLE IF EXISTS content_reports/);
    expect(down).toMatch(/DROP TABLE IF EXISTS moderation_cases/);
    expect(down).toMatch(/DROP TABLE IF EXISTS moderation_opinions/);
  });
});
