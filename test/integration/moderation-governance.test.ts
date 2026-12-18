/**
 * F5-5 (parte API) — governança: 12 cadeiras, concessão/pausa/revogação, alertas e
 * transparência pública (SPEC-F5 RF-5.x; PLAN A5). RED→GREEN.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashToken } from "../../src/v1/custom/auth.service.js";
import { grantRole } from "../../src/v1/custom/community-roles.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("F5-5 governança (API)", () => {
  let app: SeededDb;
  let seq = 0;
  let admin: { id: number; token: string };

  const mkUser = (label: string, tenant = "piano") => {
    seq += 1;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, ?, '2020-01-01 00:00:00')`,
        )
        .run(`${label}-${seq}@g.local`, label, tenant).lastInsertRowid,
    );
    const token = `g-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(token), id);
    return { id, token, email: `${label}-${seq}@g.local` };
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
  const activeGms = () =>
    (
      app
        .getDb()
        .prepare(
          `SELECT COUNT(*) c FROM community_roles WHERE tenant_id='piano' AND role='gm' AND status='active'`,
        )
        .get() as { c: number }
    ).c;
  const clearGms = () =>
    app
      .getDb()
      .prepare(
        `UPDATE community_roles SET status='revoked' WHERE tenant_id='piano' AND role='gm' AND status<>'revoked'`,
      )
      .run();

  beforeAll(async () => {
    app = await setupSeededDb();
    admin = mkUser("adm");
    grantRole(app.getDb(), {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
  });
  afterAll(() => app.cleanup());

  it("overview só admin: gm → 403, anônimo → 401", async () => {
    const gm = mkUser("gm-ov");
    grantRole(app.getDb(), {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    expect((await call("GET", "/governance/overview", gm.token)).status).toBe(
      403,
    );
    expect((await call("GET", "/governance/overview")).status).toBe(401);
    expect(
      (await call("GET", "/governance/overview", admin.token)).status,
    ).toBe(200);
  });

  it("overview mostra 12 cadeiras, ocupadas/vagas e carga por GM", async () => {
    clearGms();
    const a = mkUser("gm-a");
    const b = mkUser("gm-b");
    for (const u of [a, b])
      grantRole(app.getDb(), {
        userId: u.id,
        role: "gm",
        via: "nomination",
        actor: admin.id,
      });
    const r = await call("GET", "/governance/overview", admin.token);
    const body = (await r.json()) as {
      seats: { total: number; occupied: number; vacant: number };
      gms: {
        user_id: number;
        decided: number;
        overdue: number;
        divergence_rate: number | null;
      }[];
      alerts: { code: string }[];
    };
    expect(body.seats).toEqual({ total: 12, occupied: 2, vacant: 10 });
    expect(body.gms.map((g) => g.user_id).sort()).toEqual([a.id, b.id].sort());
    expect(body.gms[0]).toHaveProperty("decided");
    expect(body.gms[0]).toHaveProperty("overdue");
  });

  it("alerta quadro<7: com poucos GMs ativos avisa", async () => {
    clearGms();
    const g = mkUser("gm-poucos");
    grantRole(app.getDb(), {
      userId: g.id,
      role: "gm",
      via: "nomination",
      actor: admin.id,
    });
    const body = (await (
      await call("GET", "/governance/overview", admin.token)
    ).json()) as {
      alerts: { code: string }[];
    };
    expect(body.alerts.map((a) => a.code)).toContain("board_below_minimum");
  });

  it("alerta fila>7d: caso vencido aparece", async () => {
    const old = new Date(Date.now() - 9 * 86_400_000).toISOString();
    app
      .getDb()
      .prepare(
        `INSERT INTO moderation_cases (tenant_id, target_type, target_id, priority, status, hidden, opened_at, due_at)
         VALUES ('piano', 'collection', 888001, 'leve', 'open', 0, ?, ?)`,
      )
      .run(old, new Date(Date.now() - 2 * 86_400_000).toISOString());
    const body = (await (
      await call("GET", "/governance/overview", admin.token)
    ).json()) as {
      alerts: { code: string }[];
    };
    expect(body.alerts.map((a) => a.code)).toContain("queue_overdue");
  });

  it("conceder GM por e-mail: notifica com motivo; motivo<10 → 422", async () => {
    clearGms();
    const alvo = mkUser("novo-gm");
    const curto = await call("POST", "/governance/roles", admin.token, {
      email: alvo.email,
      role: "gm",
      action: "grant",
      reason: "curto",
    });
    expect(curto.status).toBe(422);
    const ok = await call("POST", "/governance/roles", admin.token, {
      email: alvo.email,
      role: "gm",
      action: "grant",
      reason: "Indicado por Rafael e Ezequias.",
    });
    expect(ok.status).toBe(200);
    expect(activeGms()).toBe(1);
    const n = app
      .getDb()
      .prepare(
        `SELECT body FROM user_notifications WHERE user_id=? AND type='moderation_role_changed'`,
      )
      .get(alvo.id) as { body: string } | undefined;
    expect(n?.body).toContain("Indicado por Rafael e Ezequias.");
  });

  it("13º GM → 409", async () => {
    clearGms();
    for (let i = 0; i < 12; i++) {
      const u = mkUser(`gm-full-${i}`);
      grantRole(app.getDb(), {
        userId: u.id,
        role: "gm",
        via: "nomination",
        actor: admin.id,
      });
    }
    const extra = mkUser("gm-13");
    const r = await call("POST", "/governance/roles", admin.token, {
      email: extra.email,
      role: "gm",
      action: "grant",
      reason: "Tentando o décimo terceiro GM.",
    });
    expect(r.status).toBe(409);
  });

  it("não concede admin por esta rota (admin só por CLI/outro admin)", async () => {
    const alvo = mkUser("quer-admin");
    const r = await call("POST", "/governance/roles", admin.token, {
      email: alvo.email,
      role: "admin",
      action: "grant",
      reason: "Tentando virar admin pela rota.",
    });
    expect(r.status).toBe(422);
  });

  it("pausar, renovar e revogar; revogação tira o poder no PRÓXIMO request (sem cache)", async () => {
    clearGms();
    const g = mkUser("gm-life");
    grantRole(app.getDb(), {
      userId: g.id,
      role: "gm",
      via: "nomination",
      actor: admin.id,
    });
    expect((await call("GET", "/moderation/queue", g.token)).status).toBe(200);

    const act = (action: string) =>
      call("POST", "/governance/roles", admin.token, {
        email: g.email,
        role: "gm",
        action,
        reason: `Motivo da acao ${action} registrado.`,
      });
    expect((await act("pause")).status).toBe(200);
    expect((await call("GET", "/moderation/queue", g.token)).status).toBe(403);
    expect((await act("renew")).status).toBe(200);
    expect((await call("GET", "/moderation/queue", g.token)).status).toBe(200);
    expect((await act("revoke")).status).toBe(200);
    expect((await call("GET", "/moderation/queue", g.token)).status).toBe(403);
  });

  it("GM não opera a governança (403)", async () => {
    const g = mkUser("gm-sem-poder");
    grantRole(app.getDb(), {
      userId: g.id,
      role: "gm",
      via: "nomination",
      actor: admin.id,
    });
    const r = await call("POST", "/governance/roles", g.token, {
      email: g.email,
      role: "gm",
      action: "revoke",
      reason: "GM tentando se promover sozinho.",
    });
    expect(r.status).toBe(403);
  });

  it("transparência mensal é PÚBLICA, agregada e sem PII", async () => {
    const r = await call("GET", "/transparency/monthly");
    expect(r.status).toBe(200);
    const raw = await r.text();
    const body = JSON.parse(raw) as {
      month: string;
      reports_total: number;
      kept: number;
      removed: number;
      appeals: number;
    };
    expect(body.month).toMatch(/^\d{4}-\d{2}$/);
    for (const k of ["reports_total", "kept", "removed", "appeals"] as const)
      expect(typeof body[k]).toBe("number");
    expect(raw).not.toMatch(/@/);
    expect(raw).not.toMatch(/reporter/i);
  });
});
