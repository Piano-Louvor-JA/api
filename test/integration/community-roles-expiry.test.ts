/**
 * F5 rework D2 (QA t_9fbac13b, AC-11): mandato vencido ⇒ paused automático.
 * Lazy (/auth/me, grantRole) + job diário (startRoleExpiryJob). RED→GREEN.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashToken } from "../../src/v1/custom/auth.service.js";
import {
  grantRole,
  MAX_ACTIVE_GMS,
  RoleLimitError,
  startRoleExpiryJob,
} from "../../src/v1/custom/community-roles.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("F5 D2 — mandato vencido pausa sozinho", () => {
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
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id)
           VALUES (?, 'x', ?, 'piano')`,
        )
        .run(`${label}-${seq}@d2.local`, label).lastInsertRowid,
    );
    const token = `d2-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(token), id);
    return { id, token };
  };
  const expire = (userId: number) =>
    app
      .getDb()
      .prepare(
        `UPDATE community_roles SET term_end = '2020-01-01T00:00:00.000Z' WHERE user_id = ?`,
      )
      .run(userId);
  const me = async (token: string) =>
    (await (
      await app.router.request("/v1/custom/auth/me", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { roles: { role: string; status: string }[] };
  const reset = () => app.getDb().prepare(`DELETE FROM community_roles`).run();

  it("/auth/me: vencido aparece paused (não active) sem rodar CLI", async () => {
    reset();
    const u = mkUser("gm-vencido");
    grantRole(app.getDb(), {
      userId: u.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    expire(u.id);
    const body = await me(u.token);
    expect(body.roles).toEqual([
      expect.objectContaining({ role: "gm", status: "paused" }),
    ]);
    const st = app
      .getDb()
      .prepare(`SELECT status FROM community_roles WHERE user_id = ?`)
      .get(u.id) as { status: string };
    expect(st.status).toBe("paused"); // persistido + auditado, não só mascarado
  });

  it("/auth/me: mandato vigente segue active", async () => {
    reset();
    const u = mkUser("gm-vigente");
    grantRole(app.getDb(), {
      userId: u.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    expect((await me(u.token)).roles[0]?.status).toBe("active");
  });

  it("grantRole: vencido não ocupa cadeira (13º entra com 12 'ativos' sendo 1 vencido)", () => {
    reset();
    const db = app.getDb();
    const ids = Array.from(
      { length: MAX_ACTIVE_GMS },
      (_, i) => mkUser(`g${i}`).id,
    );
    for (const id of ids)
      grantRole(db, { userId: id, role: "gm", via: "nomination", actor: null });
    // cheio: 13º barrado
    expect(() =>
      grantRole(db, {
        userId: mkUser("g13a").id,
        role: "gm",
        via: "nomination",
        actor: null,
      }),
    ).toThrow(RoleLimitError);
    // 1 vence ⇒ vaga abre sem CLI
    expire(ids[0] as number);
    expect(() =>
      grantRole(db, {
        userId: mkUser("g13b").id,
        role: "gm",
        via: "nomination",
        actor: null,
      }),
    ).not.toThrow();
  });

  it("job diário: roda no start, repete a cada 24h e para no stop()", () => {
    vi.useFakeTimers();
    try {
      reset();
      const db = app.getDb();
      const u = mkUser("gm-job");
      grantRole(db, {
        userId: u.id,
        role: "gm",
        via: "nomination",
        actor: null,
      });
      expire(u.id);
      const stop = startRoleExpiryJob(() => db);
      const status = () =>
        (
          db
            .prepare(`SELECT status FROM community_roles WHERE user_id = ?`)
            .get(u.id) as { status: string }
        ).status;
      expect(status()).toBe("paused"); // varredura no boot

      // novo vencido entre ticks: só o intervalo de 24h pausa
      const u2 = mkUser("gm-job2");
      grantRole(db, {
        userId: u2.id,
        role: "gm",
        via: "nomination",
        actor: null,
      });
      expire(u2.id);
      vi.advanceTimersByTime(23 * 3600 * 1000);
      expect(
        (
          db
            .prepare(`SELECT status FROM community_roles WHERE user_id = ?`)
            .get(u2.id) as { status: string }
        ).status,
      ).toBe("active");
      vi.advanceTimersByTime(2 * 3600 * 1000);
      expect(
        (
          db
            .prepare(`SELECT status FROM community_roles WHERE user_id = ?`)
            .get(u2.id) as { status: string }
        ).status,
      ).toBe("paused");

      stop();
      const u3 = mkUser("gm-job3");
      grantRole(db, {
        userId: u3.id,
        role: "gm",
        via: "nomination",
        actor: null,
      });
      expire(u3.id);
      vi.advanceTimersByTime(48 * 3600 * 1000);
      expect(
        (
          db
            .prepare(`SELECT status FROM community_roles WHERE user_id = ?`)
            .get(u3.id) as { status: string }
        ).status,
      ).toBe("active");
    } finally {
      vi.useRealTimers();
    }
  });

  it("job diário também roda a retenção LGPD (purge) de casos decididos há +24m", () => {
    reset();
    const db = app.getDb();
    const rep = mkUser("ret-rep").id;
    const kase = Number(
      db
        .prepare(
          `INSERT INTO moderation_cases (tenant_id, target_type, target_id, status, opened_at, due_at, decided_at)
           VALUES ('piano','collection', 777001, 'mantido', '2019-12-01T00:00:00.000Z', '2019-12-08T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`,
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO content_reports (tenant_id, case_id, target_type, target_id, reporter_id, category, reason, status, created_at)
       VALUES ('piano', ?, 'collection', 777001, ?, 'outro', 'texto livre antigo', 'mantido', '2020-01-01T00:00:00.000Z')`,
    ).run(kase, rep);
    const stop = startRoleExpiryJob(() => db);
    stop();
    const r = db
      .prepare(`SELECT reason FROM content_reports WHERE case_id = ?`)
      .get(kase) as { reason: string | null };
    expect(r.reason).toBeNull();
  });

  it("job: erro na varredura não derruba (não-fatal)", () => {
    vi.useFakeTimers();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const stop = startRoleExpiryJob(() => {
        throw new Error("db fechado");
      });
      expect(err).toHaveBeenCalled();
      stop();
    } finally {
      err.mockRestore();
      vi.useRealTimers();
    }
  });
});
