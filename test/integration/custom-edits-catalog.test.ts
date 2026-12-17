/**
 * Editor ↔ Catálogo (fatia A) — rotas públicas, base_hash, self-decision,
 * auto-rejeição, notificação, pontos, rate-limit, promote.
 * PLAN-editor-catalogo-v1.0.0 §3-A (testes 2..14).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashToken } from "../../src/v1/custom/auth.service.js";
import { baseHash } from "../../src/v1/custom/edits-validate.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const slides = (...texts: string[]) =>
  JSON.stringify(texts.map((lyric, i) => ({ lyric, time: i * 10 })));
const uuid = (n: string) => n.repeat(12).slice(0, 24);

describe("custom edits — catálogo (fatia A)", () => {
  let app: SeededDb;
  const tok: Record<string, string> = {};
  const id: Record<string, number> = {};

  const mk = (label: string, opts: { gm?: boolean; tenant?: string } = {}) => {
    const db = app.getDb();
    const uid = Number(
      db
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, is_gm)
           VALUES (?, 'x', ?, ?, ?)`,
        )
        .run(
          `${label}@secret-mail.local`,
          `Apelido ${label}`,
          opts.tenant ?? "piano",
          opts.gm ? 1 : 0,
        ).lastInsertRowid,
    );
    const t = `cat-${label}-token`;
    db.prepare(
      `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
    ).run(hashToken(t), uid);
    tok[label] = t;
    id[label] = uid;
  };

  const req = (
    label: string | null,
    path: string,
    init: { method?: string; body?: unknown; tenant?: string } = {},
  ) =>
    app.router.request(`/v1/custom${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(label ? { authorization: "Bearer " + tok[label] } : {}),
        ...(init.tenant ? { "x-tenant": init.tenant } : {}),
        "content-type": "application/json",
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  const publish = (label: string, body: Record<string, unknown>) =>
    req(label, "/edits", { method: "POST", body });
  const decide = (label: string, editId: number, body: unknown) =>
    req(label, `/edits/${editId}/decide`, { method: "POST", body });

  beforeAll(async () => {
    app = await setupSeededDb();
    for (const l of ["a1", "a2", "a3", "spam", "plain"]) mk(l);
    mk("gm", { gm: true });
    mk("gm2", { gm: true });
    mk("vauthor", { tenant: "violin" });
  });
  afterAll(() => app.cleanup());

  it("GET /edits/public não vaza e-mail nem lyrics na listagem", async () => {
    const r = await publish("a1", {
      clientUuid: uuid("p"),
      musicId: 1,
      lyrics: slides("Solo ao Deus de Israel", "linha nova"),
    });
    expect(r.status).toBe(201);
    const res = await req(null, "/edits/public");
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain("secret-mail");
    expect(raw).not.toContain("linha nova");
    const body = JSON.parse(raw) as {
      edits: Record<string, unknown>[];
      nextCursor: string | null;
    };
    expect(body.edits).toHaveLength(1);
    expect(Object.keys(body.edits[0]).sort()).toEqual(
      [
        "changedStanzas",
        "createdAt",
        "displayName",
        "id",
        "musicId",
        "stale",
      ].sort(),
    );
    expect(body.edits[0].displayName).toBe("Apelido a1");
    expect(body.nextCursor).toBeNull();
  });

  it("GET /edits/:id/public devolve official+proposed e displayName, sem e-mail", async () => {
    const db = app.getDb();
    const row = db
      .prepare(`SELECT id FROM custom_edits WHERE music_id = 1`)
      .get() as { id: number };
    const res = await req(null, `/edits/${row.id}/public`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain("secret-mail");
    const body = JSON.parse(raw) as {
      displayName: string;
      official: { lyric: string }[];
      proposed: { lyric: string }[];
      status: string;
    };
    expect(body.displayName).toBe("Apelido a1");
    expect(body.status).toBe("published");
    expect(body.official[0].lyric).toBe("Solo ao Deus de Israel");
    expect(body.proposed.map((s) => s.lyric)).toEqual([
      "Solo ao Deus de Israel",
      "linha nova",
    ]);
    expect((await req(null, "/edits/999999/public")).status).toBe(404);
  });

  it("public pagina por cursor e respeita tenant_id", async () => {
    // música 30 recebe 3 edits de autores distintos (a1,a2,a3)
    for (const [n, l] of [
      ["1", "a1"],
      ["2", "a2"],
      ["3", "a3"],
    ] as const) {
      const r = await publish(l, {
        clientUuid: uuid(`m${n}`),
        musicId: 30,
        lyrics: slides(`variante ${n}`),
      });
      expect(r.status).toBe(201);
    }
    const p1 = (await (await req(null, "/edits/public?limit=2")).json()) as {
      edits: { id: number }[];
      nextCursor: string | null;
    };
    expect(p1.edits).toHaveLength(2);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = (await (
      await req(null, `/edits/public?limit=2&cursor=${p1.nextCursor}`)
    ).json()) as { edits: { id: number }[]; nextCursor: string | null };
    expect(p2.edits).toHaveLength(2); // total 4 published (música 1 + 3 da 30)
    expect(p2.nextCursor).toBeNull();
    const ids = [...p1.edits, ...p2.edits].map((e) => e.id);
    expect(new Set(ids).size).toBe(4);
    // filtro por música
    const only = (await (
      await req(null, "/edits/public?musicId=30")
    ).json()) as {
      edits: { musicId: number }[];
    };
    expect(only.edits.every((e) => e.musicId === 30)).toBe(true);
    // tenant isolado
    const v = (await (
      await req(null, "/edits/public", { tenant: "violin" })
    ).json()) as { edits: unknown[] };
    expect(v.edits).toHaveLength(0);
    // cursor lixo → 422
    expect((await req(null, "/edits/public?cursor=@@@")).status).toBe(422);
  });

  it("stale true/false/null conforme base_hash vs letra oficial", async () => {
    const official = ["Solo ao Deus de Israel"]; // música 30
    const fresh = await publish("spam", {
      clientUuid: uuid("s1"),
      musicId: 30,
      lyrics: slides("ok"),
      baseHash: baseHash(official),
    });
    expect(fresh.status).toBe(201);
    const old = await publish("plain", {
      clientUuid: uuid("s2"),
      musicId: 30,
      lyrics: slides("ok2"),
      baseHash: baseHash(["outra letra oficial antiga"]),
    });
    expect(old.status).toBe(201);
    const list = (await (
      await req(null, "/edits/public?musicId=30&limit=50")
    ).json()) as { edits: { id: number; stale: boolean | null }[] };
    const byId = new Map(list.edits.map((e) => [e.id, e.stale]));
    expect(byId.get(((await fresh.json()) as { id: number }).id)).toBe(false);
    expect(byId.get(((await old.json()) as { id: number }).id)).toBe(true);
    // sem base_hash → null (edits a1/a2/a3 da música 30)
    expect(list.edits.filter((e) => e.stale === null)).toHaveLength(3);
    // baseHash malformado → 400/422 do schema
    const bad = await publish("a1", {
      clientUuid: uuid("s3"),
      musicId: 30,
      lyrics: slides("z"),
      baseHash: "nothex",
    });
    expect([400, 422]).toContain(bad.status);
  });

  it("decide por autor → 403 self-decision (merged_by_concilio permite)", async () => {
    const own = await publish("gm", {
      clientUuid: uuid("g1"),
      musicId: 31,
      lyrics: slides("gm propõe"),
    });
    const ownId = ((await own.json()) as { id: number }).id;
    const r = await decide("gm", ownId, { decision: "approved" });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("self-decision");
    const still = app
      .getDb()
      .prepare(`SELECT status FROM custom_edits WHERE id = ?`)
      .get(ownId) as { status: string };
    expect(still.status).toBe("published"); // 403 antes do UPDATE
    // outro GM decide normalmente
    expect((await decide("gm2", ownId, { decision: "approved" })).status).toBe(
      200,
    );
    // fundido pelo concilio: autor GM pode decidir o próprio
    const merged = await publish("gm", {
      clientUuid: uuid("g2"),
      musicId: 1,
      lyrics: slides("fundido"),
      merged: true,
    });
    const mergedId = ((await merged.json()) as { id: number }).id;
    const m = await decide("gm", mergedId, { decision: "approved" });
    expect(m.status).toBe(200);
    // merged de não-GM é ignorado (não vira bypass)
    const fake = await publish("a1", {
      clientUuid: uuid("g3"),
      musicId: 2,
      lyrics: slides("tentativa"),
      merged: true,
    });
    const flag = app
      .getDb()
      .prepare(`SELECT merged_by_concilio AS m FROM custom_edits WHERE id = ?`)
      .get(((await fake.json()) as { id: number }).id) as { m: number };
    expect(flag.m).toBe(0);
  });

  it("aprovar rejeita concorrentes da mesma música com motivo padrão e othersReason", async () => {
    const db = app.getDb();
    const rows = db
      .prepare(
        `SELECT id, author_user_id AS a FROM custom_edits
         WHERE music_id = 30 AND status = 'published' ORDER BY id`,
      )
      .all() as { id: number; a: number }[];
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const target = rows[0];
    const res = await decide("gm", target.id, { decision: "approved" });
    expect(res.status).toBe(200);
    const others = db
      .prepare(
        `SELECT status, reason, decided_by FROM custom_edits
         WHERE music_id = 30 AND id != ? AND tenant_id = 'piano'`,
      )
      .all(target.id) as {
      status: string;
      reason: string | null;
      decided_by: number | null;
    }[];
    expect(others.every((o) => o.status === "rejected")).toBe(true);
    expect(
      others.every(
        (o) => o.reason === "Outra correção equivalente foi escolhida",
      ),
    ).toBe(true);
    expect(others.every((o) => o.decided_by === id.gm)).toBe(true);
    // outras músicas intactas
    const other = db
      .prepare(
        `SELECT COUNT(*) AS n FROM custom_edits WHERE status = 'published' AND music_id != 30`,
      )
      .get() as { n: number };
    expect(other.n).toBeGreaterThan(0);

    // othersReason customizado
    for (const [n, l] of [
      ["x1", "a2"],
      ["x2", "a3"],
    ] as const) {
      await publish(l, {
        clientUuid: uuid(n),
        musicId: 4,
        lyrics: slides(`v-${n}`),
      });
    }
    const q = db
      .prepare(
        `SELECT id FROM custom_edits WHERE music_id = 4 AND status='published' ORDER BY id`,
      )
      .all() as { id: number }[];
    const r2 = await decide("gm", q[0].id, {
      decision: "approved",
      othersReason: "Mesclada na versão aprovada, obrigado!",
    });
    expect(r2.status).toBe(200);
    const rej = db
      .prepare(`SELECT reason FROM custom_edits WHERE id = ?`)
      .get(q[1].id) as { reason: string };
    expect(rej.reason).toBe("Mesclada na versão aprovada, obrigado!");
  });

  it("reject com reason <10 chars → 422; ≥10 passa", async () => {
    const r = await publish("a1", {
      clientUuid: uuid("r1"),
      musicId: 5,
      lyrics: slides("rej"),
    });
    const eid = ((await r.json()) as { id: number }).id;
    expect(
      (await decide("gm", eid, { decision: "rejected", reason: "curto" }))
        .status,
    ).toBe(422);
    expect(
      (await decide("gm", eid, { decision: "rejected", reason: "         " }))
        .status,
    ).toBe(422);
    expect(
      (
        await decide("gm", eid, {
          decision: "rejected",
          reason: "letra diverge da fonte",
        })
      ).status,
    ).toBe(200);
  });

  it("aprovar grava notificação curation_approved + 20 pontos; rejeitar grava curation_rejected", async () => {
    const db = app.getDb();
    const approvedAuthor = db
      .prepare(
        `SELECT author_user_id AS a FROM custom_edits WHERE music_id = 30 AND status='approved'`,
      )
      .get() as { a: number };
    const n = db
      .prepare(
        `SELECT type, body FROM user_notifications WHERE user_id = ? AND type = 'curation_approved'`,
      )
      .all(approvedAuthor.a) as { type: string; body: string }[];
    expect(n).toHaveLength(1);
    expect(n[0].body).toContain("Musica Cheia");
    const pts = db
      .prepare(
        `SELECT points, reason FROM contrib_points WHERE user_id = ? AND reason = 'weekly_task'`,
      )
      .all(approvedAuthor.a) as { points: number }[];
    expect(pts).toHaveLength(1);
    expect(pts[0].points).toBe(20);
    // concorrentes rejeitados automaticamente também são notificados
    const rejected = db
      .prepare(
        `SELECT DISTINCT user_id FROM user_notifications WHERE type = 'curation_rejected'`,
      )
      .all();
    expect(rejected.length).toBeGreaterThanOrEqual(2);
    // rejeição manual do teste anterior notificou a1 com o motivo
    const motive = db
      .prepare(
        `SELECT body FROM user_notifications WHERE type='curation_rejected' AND body LIKE '%letra diverge da fonte%'`,
      )
      .all();
    expect(motive).toHaveLength(1);
    // nenhum e-mail do autor foi exposto em body
    const leak = db
      .prepare(
        `SELECT COUNT(*) AS n FROM user_notifications WHERE body LIKE '%secret-mail%'`,
      )
      .get() as { n: number };
    expect(leak.n).toBe(0);
  });

  it("usuário congelado não ganha pontos, mas a decisão vale", async () => {
    const db = app.getDb();
    db.prepare(
      `INSERT INTO point_freeze (user_id, reason) VALUES (?, 'teste')`,
    ).run(id.a2);
    const r = await publish("a2", {
      clientUuid: uuid("f1"),
      musicId: 2,
      lyrics: slides("cong"),
    });
    const eid = ((await r.json()) as { id: number }).id;
    expect((await decide("gm", eid, { decision: "approved" })).status).toBe(
      200,
    );
    const pts = db
      .prepare(
        `SELECT COUNT(*) AS n FROM contrib_points WHERE user_id = ? AND reason='weekly_task' AND ref_id = ?`,
      )
      .get(id.a2, eid) as { n: number };
    expect(pts.n).toBe(0);
  });

  it("rate-limit: 6º envio em 24h → 429; retry idempotente não conta; substituição conta", async () => {
    mk("rl");
    const send = (n: number, musicId: number, label = "rl") =>
      publish(label, {
        clientUuid: uuid(`rl${n}`),
        musicId,
        lyrics: slides(`rl ${n}`),
      });
    // 5 envios em músicas distintas (substituição do pendente conta no 5º)
    expect((await send(1, 1)).status).toBe(201);
    expect((await send(2, 2)).status).toBe(201);
    expect((await send(3, 3)).status).toBe(201);
    expect((await send(4, 4)).status).toBe(201);
    // retry idempotente (mesmo clientUuid) NÃO conta
    expect((await send(4, 4)).status).toBe(201);
    // substituição do pendente (uuid novo, mesma música) conta como 5º envio
    expect((await send(5, 4)).status).toBe(201);
    const blocked = await send(6, 5);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
    expect(((await blocked.json()) as { error: string }).error).toBe(
      "rate limit",
    );
    // outro autor não é afetado
    expect((await send(7, 5, "plain")).status).toBe(201);
    // fora da janela de 24h libera
    app
      .getDb()
      .prepare(
        `UPDATE custom_edit_submissions SET submitted_at_ms = submitted_at_ms - 90000000 WHERE author_user_id = ?`,
      )
      .run(id.rl);
    expect((await send(8, 5)).status).toBe(201);
  });

  it("musicId inexistente → 422 unknown music; JSON inválido → 422 invalid slides", async () => {
    const unknown = await publish("a1", {
      clientUuid: uuid("u1"),
      musicId: 987654,
      lyrics: slides("x"),
    });
    expect(unknown.status).toBe(422);
    expect(((await unknown.json()) as { error: string }).error).toBe(
      "unknown music",
    );
    const bad = await publish("a1", {
      clientUuid: uuid("u2"),
      musicId: 1,
      lyrics: "{não é json",
    });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: string }).error).toBe(
      "invalid slides",
    );
    const nonMono = await publish("a1", {
      clientUuid: uuid("u3"),
      musicId: 1,
      lyrics: JSON.stringify([
        { lyric: "a", time: 5 },
        { lyric: "b", time: 2 },
      ]),
    });
    expect(nonMono.status).toBe(422);
    const empty = await publish("a1", {
      clientUuid: uuid("u4"),
      musicId: 1,
      lyrics: JSON.stringify([{ lyric: "", time: 0 }]),
    });
    expect(empty.status).toBe(422);
  });

  it("promote marca promoted_to_catalog sem alterar o catálogo oficial (GM|admin)", async () => {
    const db = app.getDb();
    const eid = (
      db
        .prepare(`SELECT id FROM custom_edits WHERE status='approved' LIMIT 1`)
        .get() as { id: number }
    ).id;
    const count = () =>
      db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM musics) m, (SELECT COUNT(*) FROM lyrics) l`,
        )
        .get() as { m: number; l: number };
    const before = count();
    expect(
      (
        await req("plain", `/edits/${eid}/promote`, {
          method: "POST",
          body: { promoted: true },
        })
      ).status,
    ).toBe(403);
    const ok = await req("gm", `/edits/${eid}/promote`, {
      method: "POST",
      body: { promoted: true },
    });
    expect(ok.status).toBe(200);
    const row = db
      .prepare(`SELECT promoted_to_catalog AS p FROM custom_edits WHERE id = ?`)
      .get(eid) as { p: number };
    expect(row.p).toBe(1);
    expect(count()).toEqual(before);
    // desmarcar
    await req("gm", `/edits/${eid}/promote`, {
      method: "POST",
      body: { promoted: false },
    });
    expect(
      (
        db
          .prepare(
            `SELECT promoted_to_catalog AS p FROM custom_edits WHERE id = ?`,
          )
          .get(eid) as { p: number }
      ).p,
    ).toBe(0);
    // inexistente / cross-tenant → 404
    expect(
      (
        await req("gm", "/edits/999999/promote", {
          method: "POST",
          body: { promoted: true },
        })
      ).status,
    ).toBe(404);
  });

  it("fila GM expõe displayName, stale, mergedByConcilio, promotedToCatalog; applied expõe stale", async () => {
    const q = (await (await req("gm", "/edits?status=approved")).json()) as {
      edits: Record<string, unknown>[];
    };
    expect(q.edits.length).toBeGreaterThan(0);
    for (const k of [
      "displayName",
      "stale",
      "mergedByConcilio",
      "promotedToCatalog",
    ])
      expect(k in q.edits[0]).toBe(true);
    const applied = (await (
      await req(null, "/edits/applied?musicIds=30")
    ).json()) as { applied: Record<string, unknown>[] };
    expect(applied.applied).toHaveLength(1);
    expect("stale" in applied.applied[0]).toBe(true);
  });

  it("não-regressão v1.0: contratos de POST/mine/history/applied e 403 sem GM", async () => {
    const legacy = await publish("plain", {
      clientUuid: uuid("v1"),
      musicId: 3,
      lyrics: JSON.stringify([{ text: "legado", timing: 0 }]),
    });
    expect(legacy.status).toBe(201);
    const body = (await legacy.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["id", "status"]);
    const mine = (await (await req("plain", "/edits/mine")).json()) as {
      edits: Record<string, unknown>[];
    };
    expect(Object.keys(mine.edits[0]).sort()).toEqual(
      ["createdAt", "id", "musicId", "status"]
        .concat("reason" in mine.edits[0] ? ["reason"] : [])
        .sort(),
    );
    const hist = await req(null, `/edits/${body.id}/history`);
    expect(Object.keys((await hist.json()) as object)).toEqual(["history"]);
    expect((await req("plain", "/edits?status=published")).status).toBe(403);
    expect(
      (await decide("plain", body.id as number, { decision: "approved" }))
        .status,
    ).toBe(403);
  });

  it("tenant isolado: autor de outro tenant não decide nem aparece; GM de outro tenant → 404", async () => {
    const r = await req("vauthor", "/edits", {
      method: "POST",
      tenant: "violin",
      body: { clientUuid: uuid("t1"), musicId: 1, lyrics: slides("violino") },
    });
    expect(r.status).toBe(201);
    const pub = (await (await req(null, "/edits/public?limit=50")).json()) as {
      edits: { displayName: string }[];
    };
    expect(pub.edits.some((e) => e.displayName === "Apelido vauthor")).toBe(
      false,
    );
    const vid = ((await r.json()) as { id: number }).id;
    // GM do piano não enxerga edit do violin
    expect((await decide("gm", vid, { decision: "approved" })).status).toBe(
      404,
    );
    expect((await req(null, `/edits/${vid}/public`)).status).toBe(404);
  });
});
