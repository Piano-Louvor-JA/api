/**
 * F5-2 — fila, detalhe, parecer (decide) e "meus pareceres" (SPEC-F5 RF-2.x; PLAN A2).
 * RED→GREEN. Strikes (RF-4.1) são cobertos em moderation-strikes.test.ts (A4);
 * aqui só se afirma a notificação ao autor e o estado do alvo.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashToken } from "../../src/v1/custom/auth.service.js";
import { grantRole } from "../../src/v1/custom/community-roles.service.js";
import { fileReport } from "../../src/v1/custom/moderation.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const NOTE = "Justificativa com mais de vinte caracteres.";

describe("F5-2 fila e parecer", () => {
  let app: SeededDb;
  let seq = 0;

  beforeAll(async () => {
    app = await setupSeededDb();
  });
  afterAll(() => app.cleanup());

  const mkUser = (label: string, tenant = "piano") => {
    seq += 1;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, ?, '2020-01-01 00:00:00')`,
        )
        .run(`${label}-${seq}@q.local`, label, tenant).lastInsertRowid,
    );
    const t = `q-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(t), id);
    return { id, token: t };
  };
  const mkGm = (label = "gm", tenant = "piano") => {
    const u = mkUser(label, tenant);
    // teto de 12 é real: abre vaga pausando o GM mais antigo do tenant (higiene de teste)
    const full = app
      .getDb()
      .prepare(
        `SELECT COUNT(*) c FROM community_roles WHERE tenant_id = ? AND role='gm' AND status='active'`,
      )
      .get(tenant) as { c: number };
    if (full.c >= 12) {
      app
        .getDb()
        .prepare(
          `UPDATE community_roles SET status='paused' WHERE id = (SELECT MIN(id) FROM community_roles WHERE tenant_id = ? AND role='gm' AND status='active')`,
        )
        .run(tenant);
    }
    grantRole(app.getDb(), {
      userId: u.id,
      role: "gm",
      via: "nomination",
      actor: null,
      tenantId: tenant,
    });
    return u;
  };
  const mkAdmin = (label = "adm") => {
    const u = mkUser(label);
    grantRole(app.getDb(), {
      userId: u.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
    return u;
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
  const openCase = (
    category: "spam" | "outro" | "doutrina" | "improprio" | "copyright",
    opts: { reporterId?: number; ownerId?: number } = {},
  ) => {
    const owner = opts.ownerId ?? mkUser("owner").id;
    const reporter = opts.reporterId ?? mkUser("reporter").id;
    const cid = mkCollection(owner);
    const r = fileReport(app.getDb(), {
      tenantId: "piano",
      reporterId: reporter,
      targetType: "collection",
      targetId: cid,
      category,
      reason: category === "outro" ? "motivo suficientemente longo" : null,
    });
    return { caseId: r.caseId, cid, owner, reporter };
  };
  const call = (
    token: string | undefined,
    path: string,
    init: { method?: string; body?: unknown; tenant?: string } = {},
  ) =>
    app.router.request(`/v1/custom${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
        ...(init.tenant ? { "X-Tenant": init.tenant } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  const decide = (
    token: string,
    id: number,
    decision: "mantido" | "removido",
    over: Record<string, unknown> = {},
  ) =>
    call(token, `/moderation/${id}/decide`, {
      method: "POST",
      body: { decision, note: NOTE, coc_item: "2.doutrina", ...over },
    });
  const caseRow = (id: number) =>
    app
      .getDb()
      .prepare(`SELECT status, hidden FROM moderation_cases WHERE id = ?`)
      .get(id) as {
      status: string;
      hidden: number;
    };
  const collState = (cid: number) =>
    (
      app
        .getDb()
        .prepare(
          `SELECT moderation_state s FROM custom_collections WHERE id_collection = ?`,
        )
        .get(cid) as { s: string }
    ).s;

  it("403 sem papel; 401 sem sessão; comum e dono nunca acessam a fila", async () => {
    const plain = mkUser("plain");
    expect((await call(undefined, "/moderation/queue")).status).toBe(401);
    expect((await call(plain.token, "/moderation/queue")).status).toBe(403);
    const k = openCase("spam");
    expect((await call(plain.token, `/moderation/${k.caseId}`)).status).toBe(
      403,
    );
    expect((await decide(plain.token, k.caseId, "mantido")).status).toBe(403);
    expect((await call(`q-tok-${k.owner}`, "/moderation/queue")).status).toBe(
      403,
    );
  });

  it("IDOR: gm de outro tenant não vê nem decide caso do tenant piano", async () => {
    const other = mkGm("gm-ndaad", "ndaad");
    const k = openCase("doutrina");
    const q = await call(other.token, "/moderation/queue", { tenant: "ndaad" });
    expect(q.status).toBe(200);
    expect(((await q.json()) as { items: unknown[] }).items).toHaveLength(0);
    expect(
      (await call(other.token, `/moderation/${k.caseId}`, { tenant: "ndaad" }))
        .status,
    ).toBe(404);
    const d = await call(other.token, `/moderation/${k.caseId}/decide`, {
      method: "POST",
      tenant: "ndaad",
      body: { decision: "mantido", note: NOTE, coc_item: "2.doutrina" },
    });
    expect(d.status).toBe(404);
    expect(caseRow(k.caseId).status).toBe("open");
    // gm do piano usando X-Tenant ndaad também não vê
    const gm = mkGm();
    expect(
      (await call(gm.token, `/moderation/${k.caseId}`, { tenant: "ndaad" }))
        .status,
    ).toBe(403);
  });

  it("fila: prioridade grave > 3 reports > leve, depois idade; vencidos > 7 dias", async () => {
    const gm = mkGm();
    app.getDb().prepare(`DELETE FROM moderation_opinions`).run();
    app.getDb().prepare(`DELETE FROM content_reports`).run();
    app.getDb().prepare(`DELETE FROM moderation_cases`).run();
    const leveOld = openCase("spam");
    const leveNew = openCase("spam");
    const grave = openCase("doutrina");
    // 3 distintos
    const owner = mkUser("o3").id;
    const cid3 = mkCollection(owner);
    let c3 = 0;
    for (let i = 0; i < 3; i++) {
      c3 = fileReport(app.getDb(), {
        tenantId: "piano",
        reporterId: mkUser(`r3-${i}`).id,
        targetType: "collection",
        targetId: cid3,
        category: "spam",
      }).caseId;
    }
    app
      .getDb()
      .prepare(
        `UPDATE moderation_cases SET opened_at = ?, due_at = ? WHERE id = ?`,
      )
      .run(
        "2026-12-01T00:00:00.000Z",
        "2026-12-08T00:00:00.000Z",
        leveOld.caseId,
      );
    const r = await call(gm.token, "/moderation/queue");
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      items: { id: number; priority: string; overdue: boolean }[];
      count: number;
      oldest_age_days: number;
    };
    expect(body.items.map((i) => i.id)).toEqual([
      grave.caseId,
      c3,
      leveOld.caseId,
      leveNew.caseId,
    ]);
    expect(body.items.map((i) => i.priority)).toEqual([
      "grave",
      "tres",
      "leve",
      "leve",
    ]);
    expect(body.items.find((i) => i.id === leveOld.caseId)?.overdue).toBe(true);
    expect(body.items.find((i) => i.id === leveNew.caseId)?.overdue).toBe(
      false,
    );
    expect(body.count).toBe(4);
    expect(body.oldest_age_days).toBeGreaterThanOrEqual(7);
  });

  it("fila: cursor estável e filtros de tipo/categoria", async () => {
    const gm = mkGm();
    app.getDb().prepare(`DELETE FROM moderation_opinions`).run();
    app.getDb().prepare(`DELETE FROM content_reports`).run();
    app.getDb().prepare(`DELETE FROM moderation_cases`).run();
    for (let i = 0; i < 5; i++) openCase("spam");
    openCase("improprio");
    const p1 = (await (
      await call(gm.token, "/moderation/queue?limit=4")
    ).json()) as {
      items: { id: number }[];
      next_cursor: string | null;
    };
    expect(p1.items).toHaveLength(4);
    expect(p1.next_cursor).toBeTruthy();
    const p2 = (await (
      await call(gm.token, `/moderation/queue?limit=4&cursor=${p1.next_cursor}`)
    ).json()) as { items: { id: number }[]; next_cursor: string | null };
    expect(p2.items).toHaveLength(2);
    expect(p2.next_cursor).toBeNull();
    const ids = [...p1.items, ...p2.items].map((i) => i.id);
    expect(new Set(ids).size).toBe(6);
    const f = (await (
      await call(gm.token, "/moderation/queue?category=improprio")
    ).json()) as {
      items: unknown[];
    };
    expect(f.items).toHaveLength(1);
    const none = (await (
      await call(gm.token, "/moderation/queue?type=music")
    ).json()) as {
      items: unknown[];
    };
    expect(none.items).toHaveLength(0);
  });

  it("detalhe: gm/admin veem reportante; payload do autor/comum jamais expõe", async () => {
    const gm = mkGm();
    const k = openCase("spam");
    const d = await call(gm.token, `/moderation/${k.caseId}`);
    expect(d.status).toBe(200);
    const body = (await d.json()) as {
      reports: { reporter_id: number; category: string }[];
      suggested_coc_item: string;
      author_history: { strikes: number };
      target: { type: string; id: number };
    };
    expect(body.reports[0]?.reporter_id).toBe(k.reporter);
    expect(body.suggested_coc_item).toBe("2.spam");
    expect(body.author_history).toBeDefined();
    expect(body.target).toMatchObject({ type: "collection", id: k.cid });
    // autor/reportante/comum: 403, e o corpo não contém o id do reportante
    for (const tok of [`q-tok-${k.owner}`, `q-tok-${k.reporter}`]) {
      const r = await call(tok, `/moderation/${k.caseId}`);
      expect(r.status).toBe(403);
      expect(JSON.stringify(await r.json())).not.toContain(`"reporter_id"`);
    }
  });

  it("decide mantido → hidden=0, caso mantido e reportante notificado", async () => {
    const gm = mkGm();
    const k = openCase("doutrina"); // grave → oculto
    expect(caseRow(k.caseId).hidden).toBe(1);
    const r = await decide(gm.token, k.caseId, "mantido", { coc_item: "1.1" });
    expect(r.status).toBe(200);
    expect(caseRow(k.caseId)).toMatchObject({ status: "mantido", hidden: 0 });
    const n = app
      .getDb()
      .prepare(
        `SELECT type, body FROM user_notifications WHERE user_id = ? ORDER BY id DESC`,
      )
      .get(k.reporter) as { type: string; body: string };
    expect(n.type).toBe("moderation_report_kept");
    expect(n.body).toContain("vinte caracteres");
    const rep = app
      .getDb()
      .prepare(`SELECT status FROM content_reports WHERE case_id = ?`)
      .get(k.caseId) as { status: string };
    expect(rep.status).toBe("mantido");
    // visível de novo
    const list = (await (await call(undefined, "/collections")).json()) as {
      data: { id_collection: number }[];
    };
    expect(list.data.map((c) => c.id_collection)).toContain(k.cid);
  });

  it("decide removido (leve, 1 GM) → alvo desativado + autor notificado com coc_item e como recorrer", async () => {
    const gm = mkGm();
    const k = openCase("spam");
    const r = await decide(gm.token, k.caseId, "removido", {
      coc_item: "2.spam",
    });
    expect(r.status).toBe(200);
    expect(caseRow(k.caseId).status).toBe("removido");
    expect(collState(k.cid)).toBe("desativado");
    // Remoção também emite strike (A4) → 2 notificações ao autor. Busca POR TIPO, não "a última".
    const n = app
      .getDb()
      .prepare(
        `SELECT type, body FROM user_notifications WHERE user_id = ? AND type = 'moderation_content_removed' ORDER BY id DESC`,
      )
      .get(k.owner) as { type: string; body: string };
    expect(n.type).toBe("moderation_content_removed");
    expect(n.body).toContain("2.spam");
    expect(n.body.toLowerCase()).toContain("recorr");
    const strike = app
      .getDb()
      .prepare(
        `SELECT 1 AS ok FROM user_notifications WHERE user_id = ? AND type = 'moderation_strike'`,
      )
      .get(k.owner);
    expect(strike).toBeTruthy();
  });

  it("removido grave: 1º parecer → aguardando_segundo_parecer e continua oculto", async () => {
    const gm1 = mkGm();
    const k = openCase("doutrina");
    const r = await decide(gm1.token, k.caseId, "removido");
    expect(r.status).toBe(200);
    expect(((await r.json()) as { status: string }).status).toBe(
      "aguardando_segundo_parecer",
    );
    expect(caseRow(k.caseId)).toMatchObject({
      status: "aguardando_segundo_parecer",
      hidden: 1,
    });
    expect(collState(k.cid)).toBe("ativo"); // ainda não removido
    const none = app
      .getDb()
      .prepare(
        `SELECT COUNT(*) c FROM user_notifications WHERE user_id = ? AND type = 'moderation_content_removed'`,
      )
      .get(k.owner) as { c: number };
    expect(none.c).toBe(0);
  });

  it("2º GM distinto concorda → removido; mesmo GM 2× → 409", async () => {
    const gm1 = mkGm();
    const gm2 = mkGm();
    const k = openCase("improprio");
    await decide(gm1.token, k.caseId, "removido", { coc_item: "2.improprio" });
    const dup = await decide(gm1.token, k.caseId, "removido", {
      coc_item: "2.improprio",
    });
    expect(dup.status).toBe(409);
    const r = await decide(gm2.token, k.caseId, "removido", {
      coc_item: "2.improprio",
    });
    expect(r.status).toBe(200);
    expect(caseRow(k.caseId).status).toBe("removido");
    expect(collState(k.cid)).toBe("desativado");
  });

  it("pareceres divergentes → escalado_admin; admin decide a final", async () => {
    const gm1 = mkGm();
    const gm2 = mkGm();
    const adm = mkAdmin();
    const k = openCase("copyright");
    await decide(gm1.token, k.caseId, "removido", { coc_item: "2.copyright" });
    const div = await decide(gm2.token, k.caseId, "mantido", {
      coc_item: "2.copyright",
    });
    expect(div.status).toBe(200);
    expect(((await div.json()) as { status: string }).status).toBe(
      "escalado_admin",
    );
    expect(caseRow(k.caseId)).toMatchObject({
      status: "escalado_admin",
      hidden: 1,
    });
    const fin = await decide(adm.token, k.caseId, "removido", {
      coc_item: "2.copyright",
    });
    expect(fin.status).toBe(200);
    expect(caseRow(k.caseId).status).toBe("removido");
  });

  it("GM não registra parecer em caso escalado_admin (403 admin-only, sem opinião extra)", async () => {
    const gm1 = mkGm();
    const gm2 = mkGm();
    const gm3 = mkGm();
    const k = openCase("copyright");
    await decide(gm1.token, k.caseId, "removido", { coc_item: "2.copyright" });
    await decide(gm2.token, k.caseId, "mantido", { coc_item: "2.copyright" });
    expect(caseRow(k.caseId).status).toBe("escalado_admin");
    const r = await decide(gm3.token, k.caseId, "removido", {
      coc_item: "2.copyright",
    });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error?: string }).error).toBe("admin-only");
    const n = (
      app
        .getDb()
        .prepare(`SELECT COUNT(*) c FROM moderation_opinions WHERE case_id = ?`)
        .get(k.caseId) as { c: number }
    ).c;
    expect(n).toBe(2);
    expect(caseRow(k.caseId).status).toBe("escalado_admin");
  });

  it("admin decide sozinho um grave", async () => {
    const adm = mkAdmin();
    const k = openCase("doutrina");
    const r = await decide(adm.token, k.caseId, "removido");
    expect(r.status).toBe(200);
    expect(caseRow(k.caseId).status).toBe("removido");
    expect(collState(k.cid)).toBe("desativado");
  });

  it("impedimento: GM autor ou reportante → 403 conflict-of-interest + audit", async () => {
    const gmAuthor = mkGm("gm-author");
    const gmRep = mkGm("gm-rep");
    const other = mkUser("o");
    const k1 = openCase("spam", { ownerId: gmAuthor.id, reporterId: other.id });
    const k2 = openCase("spam", { ownerId: other.id, reporterId: gmRep.id });
    for (const [tok, k] of [
      [gmAuthor.token, k1],
      [gmRep.token, k2],
    ] as const) {
      const r = await decide(tok, k.caseId, "mantido", { coc_item: "1.1" });
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ error: "conflict-of-interest" });
      expect(caseRow(k.caseId).status).toBe("open");
    }
    const a = app
      .getDb()
      .prepare(
        `SELECT COUNT(*) c FROM audit_events WHERE action = 'moderation.conflict_of_interest'`,
      )
      .get() as { c: number };
    expect(a.c).toBeGreaterThanOrEqual(2);
    // detalhe também recusa o impedido (não vê opiniões/reportantes do próprio caso)
    expect(
      (await call(gmAuthor.token, `/moderation/${k1.caseId}`)).status,
    ).toBe(403);
  });

  it("note < 20 ou coc_item fora da lista → 422", async () => {
    const gm = mkGm();
    const k = openCase("spam");
    expect(
      (await decide(gm.token, k.caseId, "mantido", { note: "curta" })).status,
    ).toBe(422);
    expect(
      (await decide(gm.token, k.caseId, "mantido", { coc_item: "9.9" })).status,
    ).toBe(422);
    expect((await decide(gm.token, k.caseId, "talvez" as never)).status).toBe(
      422,
    );
    expect(caseRow(k.caseId).status).toBe("open");
  });

  it("caso já decidido → 409; inexistente → 404", async () => {
    const gm = mkGm();
    const k = openCase("spam");
    await decide(gm.token, k.caseId, "mantido", { coc_item: "1.1" });
    expect(
      (await decide(gm.token, k.caseId, "mantido", { coc_item: "1.1" })).status,
    ).toBe(409);
    expect(
      (await decide(gm.token, 999999, "mantido", { coc_item: "1.1" })).status,
    ).toBe(404);
  });

  it("atomicidade: falha na notificação reverte decisão, estado do alvo e audit", async () => {
    const gm = mkGm();
    const k = openCase("spam");
    const db = app.getDb();
    // trigger que força falha ao notificar o autor (mesma transação do decide)
    db.exec(
      `CREATE TRIGGER t_fail_notif BEFORE INSERT ON user_notifications WHEN NEW.type = 'moderation_content_removed' BEGIN SELECT RAISE(ABORT, 'falha injetada'); END;`,
    );
    const before = (
      db
        .prepare(
          `SELECT COUNT(*) c FROM audit_events WHERE action LIKE 'moderation.decided%'`,
        )
        .get() as {
        c: number;
      }
    ).c;
    const r = await decide(gm.token, k.caseId, "removido", {
      coc_item: "2.spam",
    });
    db.exec(`DROP TRIGGER t_fail_notif`);
    expect(r.status).toBe(500);
    expect(caseRow(k.caseId).status).toBe("open");
    expect(collState(k.cid)).toBe("ativo");
    const ops = db
      .prepare(`SELECT COUNT(*) c FROM moderation_opinions WHERE case_id = ?`)
      .get(k.caseId) as { c: number };
    expect(ops.c).toBe(0);
    const after = (
      db
        .prepare(
          `SELECT COUNT(*) c FROM audit_events WHERE action LIKE 'moderation.decided%'`,
        )
        .get() as {
        c: number;
      }
    ).c;
    expect(after).toBe(before);
  });

  it("meus pareceres: histórico próprio com a decisão final quando divergiu", async () => {
    const gm1 = mkGm();
    const gm2 = mkGm();
    const adm = mkAdmin();
    const k = openCase("doutrina");
    await decide(gm1.token, k.caseId, "removido");
    await decide(gm2.token, k.caseId, "mantido", { coc_item: "1.1" });
    await decide(adm.token, k.caseId, "mantido", { coc_item: "1.1" });
    const r = await call(gm1.token, "/moderation/mine");
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      items: {
        case_id: number;
        my_decision: string;
        final_status: string;
        diverged: boolean;
      }[];
    };
    const mine = body.items.find((i) => i.case_id === k.caseId);
    expect(mine).toMatchObject({
      my_decision: "removido",
      final_status: "mantido",
      diverged: true,
    });
    expect((await call(mkUser("p").token, "/moderation/mine")).status).toBe(
      403,
    );
  });

  it("auditoria: decisão grava audit_events sem reporter_id", async () => {
    const gm = mkGm();
    const k = openCase("spam");
    await decide(gm.token, k.caseId, "mantido", { coc_item: "1.1" });
    const ev = app
      .getDb()
      .prepare(
        `SELECT actor, after_json FROM audit_events WHERE action = 'moderation.decided' AND target = ?`,
      )
      .get(`case:${k.caseId}`) as { actor: string; after_json: string };
    expect(ev.actor).toBe(`user:${gm.id}`);
    expect(ev.after_json).not.toContain(`"reporter_id"`);
  });
});
