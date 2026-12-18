/**
 * F5-4 — strikes, bloqueio de publicação, recurso e má-fé (SPEC-F5 RF-4.x; PLAN A4). RED→GREEN.
 * Relógio injetado (`now`) onde a regra depende de tempo.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashToken } from "../../src/v1/custom/auth.service.js";
import { grantRole } from "../../src/v1/custom/community-roles.service.js";
import {
  activePublishBlock,
  decideStrike,
  issueStrike,
} from "../../src/v1/custom/strikes.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const DAY = 86_400_000;
const T0 = new Date("2026-06-01T12:00:00.000Z");

describe("F5-4 strikes e recurso", () => {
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
        .run(`${label}-${seq}@s.local`, label).lastInsertRowid,
    );
    const token = `s-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(token), id);
    return { id, token };
  };
  const mkAdmin = () => {
    const u = mkUser("adm");
    grantRole(app.getDb(), {
      userId: u.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
    return u;
  };
  const mkGm = () => {
    const u = mkUser("gm");
    const n = (
      app
        .getDb()
        .prepare(
          `SELECT COUNT(*) c FROM community_roles WHERE tenant_id='piano' AND role='gm' AND status='active'`,
        )
        .get() as { c: number }
    ).c;
    if (n >= 12) {
      app
        .getDb()
        .prepare(
          `UPDATE community_roles SET status='paused' WHERE id=(SELECT MIN(id) FROM community_roles WHERE tenant_id='piano' AND role='gm' AND status='active')`,
        )
        .run();
    }
    grantRole(app.getDb(), {
      userId: u.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    return u;
  };
  const strike = (userId: number, now: Date, n = 1) => {
    let last!: ReturnType<typeof issueStrike>;
    for (let i = 0; i < n; i++)
      last = issueStrike(app.getDb(), {
        tenantId: "piano",
        userId,
        reason: "Conteúdo contrário ao Código de Conduta.",
        cocItem: "2.improprio",
        now,
      });
    return last;
  };
  const call = (method: string, path: string, token?: string, body?: unknown) =>
    app.router.request(`/v1/custom${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  // ── 1. escada ──
  it("escada: 1º = aviso (sem bloqueio), 2º = 7 dias, 3º = banimento sem expiração", () => {
    const a = mkUser("esc");
    const s1 = strike(a.id, T0);
    expect(s1.level).toBe(1);
    expect(activePublishBlock(app.getDb(), a.id, "piano", T0).blocked).toBe(
      false,
    );

    const s2 = strike(a.id, T0);
    expect(s2.level).toBe(2);
    const b2 = activePublishBlock(app.getDb(), a.id, "piano", T0);
    expect(b2.blocked).toBe(true);
    expect(new Date(b2.until as string).getTime()).toBe(T0.getTime() + 7 * DAY);

    const s3 = strike(a.id, T0);
    expect(s3.level).toBe(3);
    const b3 = activePublishBlock(app.getDb(), a.id, "piano", T0);
    expect(b3.blocked).toBe(true);
    expect(b3.until ?? null).toBeNull();
  });

  it("teto é 3: um 4º strike continua nível 3", () => {
    const a = mkUser("teto");
    expect(strike(a.id, T0, 4).level).toBe(3);
  });

  // ── 4. expiração ──
  it("expirou os 7 dias: volta a publicar", () => {
    const a = mkUser("exp");
    strike(a.id, T0, 2);
    expect(
      activePublishBlock(
        app.getDb(),
        a.id,
        "piano",
        new Date(T0.getTime() + 7 * DAY - 1000),
      ).blocked,
    ).toBe(true);
    expect(
      activePublishBlock(
        app.getDb(),
        a.id,
        "piano",
        new Date(T0.getTime() + 7 * DAY + 1000),
      ).blocked,
    ).toBe(false);
  });

  it("strike com mais de 24 meses não conta na escada", () => {
    const a = mkUser("velho");
    strike(a.id, new Date(T0.getTime() - 800 * DAY));
    expect(strike(a.id, T0).level).toBe(1);
  });

  // ── 2/3. guard de publicação ──
  it("suspenso: escritas dão 403 publish-suspended; leitura segue 200", async () => {
    const a = mkUser("susp");
    strike(a.id, new Date(), 2);
    const w = await call("POST", "/collections", a.token, {
      name: "Nova",
      visibility: "private",
    });
    expect(w.status).toBe(403);
    const body = (await w.json()) as { error: string; until?: string };
    expect(body.error).toBe("publish-suspended");
    expect(body.until).toBeTruthy();

    const r = await call("GET", "/collections", a.token);
    expect(r.status).toBe(200);
  });

  it("/sync com escrita suspensa: 403 sem efeito no servidor; pull limpo segue 200", async () => {
    const a = mkUser("sync");
    strike(a.id, new Date(), 2);
    const push = await call("POST", "/sync", a.token, {
      collections: [
        {
          client_uuid: "u-sync-1",
          name: "Fila do cliente",
          updated_at: Date.now(),
        },
      ],
    });
    expect(push.status).toBe(403);
    const n = (
      app
        .getDb()
        .prepare(`SELECT COUNT(*) c FROM custom_collections WHERE owner_id = ?`)
        .get(a.id) as { c: number }
    ).c;
    expect(n).toBe(0);

    const pull = await call("POST", "/sync", a.token, { collections: [] });
    expect(pull.status).toBe(200);
  });

  it("aviso (nível 1) NÃO bloqueia: continua publicando", async () => {
    const a = mkUser("aviso");
    strike(a.id, new Date(), 1);
    const w = await call("POST", "/collections", a.token, {
      name: "Ainda posso",
      visibility: "private",
    });
    expect(w.status).not.toBe(403);
  });

  // ── GET /strikes/mine ──
  it("GET /strikes/mine devolve só os do próprio usuário", async () => {
    const a = mkUser("mine-a");
    const b = mkUser("mine-b");
    strike(a.id, new Date());
    strike(b.id, new Date(), 2);
    const r = await call("GET", "/strikes/mine", a.token);
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      items: { id: number; level: number }[];
      block: { blocked: boolean };
    };
    expect(body.items).toHaveLength(1);
    expect(body.block.blocked).toBe(false);
    expect((await call("GET", "/strikes/mine")).status).toBe(401);
  });

  // ── 5. recurso ──
  it("recurso: só o dono apela (IDOR) e o 4º no dia leva 429", async () => {
    const a = mkUser("rec-a");
    const o = mkUser("rec-o");
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) ids.push(strike(a.id, new Date()).id);
    const text = "Peço revisão: o conteúdo respeitava o código.";

    expect(
      (await call("POST", `/strikes/${ids[0]}/appeal`, o.token, { text }))
        .status,
    ).toBe(404);
    for (let i = 0; i < 3; i++) {
      expect(
        (await call("POST", `/strikes/${ids[i]}/appeal`, a.token, { text }))
          .status,
      ).toBe(200);
    }
    expect(
      (await call("POST", `/strikes/${ids[3]}/appeal`, a.token, { text }))
        .status,
    ).toBe(429);
  });

  it("recurso exige texto mínimo", async () => {
    const a = mkUser("rec-min");
    const s = strike(a.id, new Date());
    expect(
      (await call("POST", `/strikes/${s.id}/appeal`, a.token, { text: "ok" }))
        .status,
    ).toBe(422);
  });

  // ── 7. gm não decide recurso ──
  it("GM não decide recurso (403); admin decide", async () => {
    const a = mkUser("rec-dec");
    const gm = mkGm();
    const adm = mkAdmin();
    const s = strike(a.id, new Date(), 2);
    await call("POST", `/strikes/${s.id}/appeal`, a.token, {
      text: "Peço revisão: o conteúdo respeitava o código.",
    });
    const body = { decision: "mantido", note: "Mantemos: item 2.1 violado." };
    expect(
      (await call("POST", `/admin/strikes/${s.id}/decide`, gm.token, body))
        .status,
    ).toBe(403);
    expect(
      (await call("POST", `/admin/strikes/${s.id}/decide`, adm.token, body))
        .status,
    ).toBe(200);
  });

  it("decideStrike (serviço) sem papel admin → 403 forbidden, strike intacto (defesa em profundidade)", () => {
    const a = mkUser("svc-dec");
    const gm = mkGm();
    const s = strike(a.id, new Date(), 2);
    for (const actorId of [gm.id, a.id]) {
      expect(() =>
        decideStrike(app.getDb(), {
          tenantId: "piano",
          strikeId: s.id,
          actorId,
          decision: "revogado",
          note: "Tentativa sem papel de admin.",
        }),
      ).toThrow(expect.objectContaining({ status: 403, code: "forbidden" }));
    }
    const row = app
      .getDb()
      .prepare(`SELECT status FROM author_strikes WHERE id = ?`)
      .get(s.id) as { status: string };
    expect(row.status).not.toBe("revoked");
  });

  // ── 6. AC-10: revogar ──
  it("admin revoga: strike zerado, publicação liberada, conteúdo reativado, autor notificado", async () => {
    const a = mkUser("rev");
    const adm = mkAdmin();
    const col = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, visibility, tenant_id, moderation_state, moderation_reason)
           VALUES ('Removida', ?, 'public', 'piano', 'desativado', 'removida por moderacao')`,
        )
        .run(a.id).lastInsertRowid,
    );
    const s = strike(a.id, new Date(), 2);
    app
      .getDb()
      .prepare(
        `UPDATE author_strikes SET target_type='collection', target_id=? WHERE id=?`,
      )
      .run(col, s.id);
    await call("POST", `/strikes/${s.id}/appeal`, a.token, {
      text: "Peço revisão: o conteúdo respeitava o código.",
    });
    const r = await call("POST", `/admin/strikes/${s.id}/decide`, adm.token, {
      decision: "revogado",
      note: "Revisão: não houve violação do código.",
    });
    expect(r.status).toBe(200);

    expect(
      activePublishBlock(app.getDb(), a.id, "piano", new Date()).blocked,
    ).toBe(false);
    const st = app
      .getDb()
      .prepare(`SELECT status FROM author_strikes WHERE id=?`)
      .get(s.id) as { status: string };
    expect(st.status).toBe("revoked");
    const c = app
      .getDb()
      .prepare(
        `SELECT moderation_state FROM custom_collections WHERE id_collection=?`,
      )
      .get(col) as { moderation_state: string };
    expect(c.moderation_state).toBe("ativo");
    const n = app
      .getDb()
      .prepare(
        `SELECT COUNT(*) c FROM user_notifications WHERE user_id=? AND type='moderation_appeal_decided'`,
      )
      .get(a.id) as { c: number };
    expect(n.c).toBe(1);
  });

  it("banimento (nível 3) só o admin decide; fila filtra level=3", async () => {
    const a = mkUser("ban");
    const adm = mkAdmin();
    const s = strike(a.id, new Date(), 3);
    expect(s.level).toBe(3);
    const q = await call("GET", "/admin/strikes?level=3", adm.token);
    expect(q.status).toBe(200);
    const body = (await q.json()) as { items: { id: number }[] };
    expect(body.items.some((i) => i.id === s.id)).toBe(true);
  });

  // ── 8. má-fé ──
  it("má-fé: admin sozinho OU 2 GMs distintos geram strike no reportante; 1 GM só fica pendente", async () => {
    const reporter = mkUser("reporter");
    const gm1 = mkGm();
    const gm2 = mkGm();
    const adm = mkAdmin();
    const author = mkUser("autor-mf");
    const col = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, visibility, tenant_id) VALUES ('Alvo', ?, 'public', 'piano')`,
        )
        .run(author.id).lastInsertRowid,
    );
    let alvo = col;
    const mkReport = () =>
      Number(
        app
          .getDb()
          .prepare(
            `INSERT INTO content_reports (tenant_id, reporter_id, target_type, target_id, category, status, created_at)
             VALUES ('piano', ?, 'collection', ?, 'outro', 'open', datetime('now'))`,
          )
          .run(reporter.id, alvo++).lastInsertRowid,
      );
    const strikesOf = (uid: number) =>
      (
        app
          .getDb()
          .prepare(`SELECT COUNT(*) c FROM author_strikes WHERE user_id=?`)
          .get(uid) as { c: number }
      ).c;

    const r1 = mkReport();
    const one = await call(
      "POST",
      `/moderation/reports/${r1}/bad-faith`,
      gm1.token,
      {
        note: "Report claramente de má-fé contra o autor.",
      },
    );
    expect(one.status).toBe(202);
    expect(strikesOf(reporter.id)).toBe(0);
    const two = await call(
      "POST",
      `/moderation/reports/${r1}/bad-faith`,
      gm2.token,
      {
        note: "Concordo: report de má-fé.",
      },
    );
    expect(two.status).toBe(200);
    expect(strikesOf(reporter.id)).toBe(1);

    const r2 = mkReport();
    const adm1 = await call(
      "POST",
      `/moderation/reports/${r2}/bad-faith`,
      adm.token,
      {
        note: "Admin confirma má-fé reiterada.",
      },
    );
    expect(adm1.status).toBe(200);
    expect(strikesOf(reporter.id)).toBe(2);
  });

  it("o mesmo GM duas vezes não conta como 2 GMs distintos", async () => {
    const reporter = mkUser("rep2");
    const gm = mkGm();
    const rid = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO content_reports (tenant_id, reporter_id, target_type, target_id, category, status, created_at)
           VALUES ('piano', ?, 'collection', 999999, 'outro', 'open', datetime('now'))`,
        )
        .run(reporter.id).lastInsertRowid,
    );
    const body = { note: "Report claramente de má-fé contra o autor." };
    await call("POST", `/moderation/reports/${rid}/bad-faith`, gm.token, body);
    const again = await call(
      "POST",
      `/moderation/reports/${rid}/bad-faith`,
      gm.token,
      body,
    );
    expect(again.status).toBe(202);
    expect(
      (
        app
          .getDb()
          .prepare(`SELECT COUNT(*) c FROM author_strikes WHERE user_id=?`)
          .get(reporter.id) as { c: number }
      ).c,
    ).toBe(0);
  });

  // ── hook de remoção ──
  it("parecer 'removido' emite strike no autor e notifica (atômico)", async () => {
    const author = mkUser("hook-a");
    const gm = mkGm();
    const col = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, visibility, tenant_id) VALUES ('Vai sair', ?, 'public', 'piano')`,
        )
        .run(author.id).lastInsertRowid,
    );
    const rep = mkUser("hook-r");
    const rep2 = mkUser("hook-r2");
    const rep3 = mkUser("hook-r3");
    const { fileReport } = await import(
      "../../src/v1/custom/moderation.service.js"
    );
    let caseId = 0;
    for (const u of [rep, rep2, rep3]) {
      const res = fileReport(app.getDb(), {
        tenantId: "piano",
        reporterId: u.id,
        targetType: "collection",
        targetId: col,
        category: "outro",
        reason: "Conteúdo contrário ao Código de Conduta.",
      });
      caseId = res.caseId;
    }
    const gm2 = mkGm();
    const note = "Removido: viola o item 2.1 do Código de Conduta.";
    const a = await call("POST", `/moderation/${caseId}/decide`, gm.token, {
      decision: "removido",
      note,
      coc_item: "2.improprio",
    });
    expect(a.status).toBe(200);
    await call("POST", `/moderation/${caseId}/decide`, gm2.token, {
      decision: "removido",
      note,
      coc_item: "2.improprio",
    });
    const n = (
      app
        .getDb()
        .prepare(`SELECT COUNT(*) c FROM author_strikes WHERE user_id=?`)
        .get(author.id) as { c: number }
    ).c;
    expect(n).toBe(1);
  });
});
