/**
 * F5-0 — community_roles (SPEC-F5 §4, PLAN A0). RED→GREEN.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as runCli } from "../../src/cli/community-role.js";
import { hashToken } from "../../src/v1/custom/auth.service.js";
import {
  expireTerms,
  getActiveRoles,
  grantRole,
  MAX_ACTIVE_GMS,
  pauseRole,
  RoleLimitError,
  revokeRole,
} from "../../src/v1/custom/community-roles.service.js";
import { isConcilioMember } from "../../src/v1/custom/edits.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("F5-0 community_roles", () => {
  let app: SeededDb;
  let seq = 0;

  beforeAll(async () => {
    app = await setupSeededDb();
  });
  afterAll(() => app.cleanup());

  const mkUser = (label: string, tenant = "piano", isGm = 0) => {
    seq += 1;
    return Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, is_gm)
           VALUES (?, 'x', ?, ?, ?)`,
        )
        .run(`${label}-${seq}@f5.local`, label, tenant, isGm).lastInsertRowid,
    );
  };
  const token = (userId: number) => {
    seq += 1;
    const t = `f5-tok-${userId}-${seq}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(t), userId);
    return t;
  };
  const me = (t?: string) =>
    app.router.request("/v1/custom/auth/me", {
      headers: t ? { authorization: `Bearer ${t}` } : {},
    });

  it("migration 047: is_gm=1 migra para gm/seed e é idempotente (2×)", async () => {
    const db = app.getDb();
    const gm = mkUser("legacy-gm", "piano", 1);
    const migSql = readFileSync(
      join(process.cwd(), "src/db/migrations/047_community_roles.sql"),
      "utf-8",
    );
    // reexecuta o conteúdo inteiro 2× (runner roda tudo a cada boot)
    for (let i = 0; i < 2; i++) {
      for (const stmt of migSql
        .split(/;\s*(?:\r?\n|$)/)
        .map((s) =>
          s
            .split(/\r?\n/)
            .filter((l) => !l.trim().startsWith("--"))
            .join("\n")
            .trim(),
        )
        .filter(Boolean)) {
        db.exec(stmt);
      }
    }
    const rows = db
      .prepare(
        `SELECT role, status, granted_via, term_end FROM community_roles WHERE user_id = ?`,
      )
      .all(gm) as {
      role: string;
      status: string;
      granted_via: string;
      term_end: string | null;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      role: "gm",
      status: "active",
      granted_via: "seed",
    });
    expect(rows[0]?.term_end).toBeTruthy();
  });

  it(".down remove a tabela sem tocar is_gm", () => {
    const db = app.getDb();
    const down = readFileSync(
      join(process.cwd(), "src/db/migrations/047_community_roles.down.sql"),
      "utf-8",
    );
    expect(down).toMatch(/DROP TABLE IF EXISTS community_roles/);
    expect(down).not.toMatch(/ALTER TABLE|DROP COLUMN/i);
    const col = db
      .prepare(
        `SELECT 1 FROM pragma_table_info('custom_users') WHERE name='is_gm'`,
      )
      .get();
    expect(col).toBeTruthy();
  });

  it("/auth/me: contrato aditivo — comum recebe roles [], user idêntico", async () => {
    const id = mkUser("plain");
    const r = await me(token(id));
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      user: { id_user: number; email: string; displayName: string | null };
      roles: unknown[];
    };
    expect(body.user.id_user).toBe(id);
    expect(Object.keys(body.user).sort()).toEqual([
      "displayName",
      "email",
      "id_user",
    ]);
    expect(body.roles).toEqual([]);
  });

  it("/auth/me: devolve admin/gm ativo e pausado; revogado não aparece", async () => {
    const db = app.getDb();
    const id = mkUser("multi");
    grantRole(db, { userId: id, role: "admin", via: "seed", actor: null });
    grantRole(db, { userId: id, role: "gm", via: "nomination", actor: null });
    const body = (await (await me(token(id))).json()) as {
      roles: { role: string; status: string; term_end: string | null }[];
    };
    expect(body.roles.map((r) => r.role).sort()).toEqual(["admin", "gm"]);
    pauseRole(db, {
      userId: id,
      role: "gm",
      actor: null,
      reason: "férias longas",
    });
    const paused = (await (await me(token(id))).json()) as {
      roles: { role: string; status: string }[];
    };
    expect(paused.roles.find((r) => r.role === "gm")?.status).toBe("paused");
    revokeRole(db, {
      userId: id,
      role: "gm",
      actor: null,
      reason: "fim de mandato",
    });
    const after = (await (await me(token(id))).json()) as {
      roles: { role: string }[];
    };
    expect(after.roles.map((r) => r.role)).toEqual(["admin"]);
  });

  it("13º gm ativo → RoleLimitError (409); admin não conta no teto", () => {
    const db = app.getDb();
    db.prepare(`DELETE FROM community_roles`).run();
    for (let i = 0; i < MAX_ACTIVE_GMS; i++) {
      grantRole(db, {
        userId: mkUser(`g${i}`),
        role: "gm",
        via: "nomination",
        actor: null,
      });
    }
    const extra = mkUser("g-extra");
    expect(() =>
      grantRole(db, {
        userId: extra,
        role: "gm",
        via: "nomination",
        actor: null,
      }),
    ).toThrow(RoleLimitError);
    // admin não conta
    expect(() =>
      grantRole(db, { userId: extra, role: "admin", via: "seed", actor: null }),
    ).not.toThrow();
    // regrant do mesmo gm ativo é idempotente (não estoura o teto)
    const first = db
      .prepare(`SELECT user_id FROM community_roles WHERE role='gm' LIMIT 1`)
      .get() as { user_id: number };
    expect(() =>
      grantRole(db, {
        userId: first.user_id,
        role: "gm",
        via: "nomination",
        actor: null,
      }),
    ).not.toThrow();
  });

  it("expireTerms: term_end passado → paused; pausado perde poder (isConcilioMember)", () => {
    const db = app.getDb();
    db.prepare(`DELETE FROM community_roles`).run();
    const id = mkUser("expiring");
    grantRole(db, { userId: id, role: "gm", via: "nomination", actor: null });
    expect(isConcilioMember(db, id)).toBe(true);
    db.prepare(
      `UPDATE community_roles SET term_end = '2020-01-01T00:00:00.000Z' WHERE user_id = ?`,
    ).run(id);
    const n = expireTerms(db, new Date("2026-12-17T00:00:00Z"));
    expect(n).toBe(1);
    expect(getActiveRoles(db, id, "piano").map((r) => r.status)).toEqual([
      "paused",
    ]);
    expect(isConcilioMember(db, id)).toBe(false);
    const audit = db
      .prepare(
        `SELECT COUNT(*) c FROM audit_events WHERE action = 'community_role.expired'`,
      )
      .get() as { c: number };
    expect(audit.c).toBeGreaterThanOrEqual(1);
  });

  it("isConcilioMember lê community_roles; is_gm legado é espelhado, não lido", () => {
    const db = app.getDb();
    db.prepare(`DELETE FROM community_roles`).run();
    // flag legada concedida por SQL manual (runbook v1) → trigger deriva a linha
    const legacy = mkUser("flag-sql", "piano", 1);
    expect(isConcilioMember(db, legacy)).toBe(true);
    // sem linha em community_roles (removida à mão) a flag sozinha NÃO dá poder
    db.prepare(`DELETE FROM community_roles WHERE user_id = ?`).run(legacy);
    expect(isConcilioMember(db, legacy)).toBe(false);
    // UPDATE is_gm 0→1 também espelha; 1→0 revoga
    const upd = mkUser("flag-upd");
    db.prepare(`UPDATE custom_users SET is_gm = 1 WHERE id_user = ?`).run(upd);
    expect(isConcilioMember(db, upd)).toBe(true);
    db.prepare(`UPDATE custom_users SET is_gm = 0 WHERE id_user = ?`).run(upd);
    expect(isConcilioMember(db, upd)).toBe(false);
    const adm = mkUser("adm");
    grantRole(db, { userId: adm, role: "admin", via: "seed", actor: null });
    expect(isConcilioMember(db, adm)).toBe(true);
  });

  it("tenant isolado: gm do tenant X sem poder no Y", () => {
    const db = app.getDb();
    db.prepare(`DELETE FROM community_roles`).run();
    const id = mkUser("tenant-x", "ndaad");
    grantRole(db, {
      userId: id,
      role: "gm",
      via: "nomination",
      actor: null,
      tenantId: "ndaad",
    });
    expect(getActiveRoles(db, id, "ndaad").map((r) => r.role)).toEqual(["gm"]);
    expect(getActiveRoles(db, id, "piano")).toEqual([]);
  });

  it("teto de 12 é por tenant", () => {
    const db = app.getDb();
    db.prepare(`DELETE FROM community_roles`).run();
    for (let i = 0; i < MAX_ACTIVE_GMS; i++) {
      grantRole(db, {
        userId: mkUser(`p${i}`),
        role: "gm",
        via: "nomination",
        actor: null,
      });
    }
    expect(() =>
      grantRole(db, {
        userId: mkUser("n0", "ndaad"),
        role: "gm",
        via: "nomination",
        actor: null,
        tenantId: "ndaad",
      }),
    ).not.toThrow();
  });

  it("CLI grant idempotente, revoke audita", () => {
    const db = app.getDb();
    db.prepare(`DELETE FROM community_roles`).run();
    const id = mkUser("cli");
    const email = (
      db
        .prepare(`SELECT email FROM custom_users WHERE id_user = ?`)
        .get(id) as {
        email: string;
      }
    ).email;
    const out: string[] = [];
    expect(
      runCli(
        ["grant", "--email", email, "--role", "admin"],
        (l) => out.push(l),
        db,
      ),
    ).toBe(0);
    expect(
      runCli(
        ["grant", "--email", email, "--role", "admin"],
        (l) => out.push(l),
        db,
      ),
    ).toBe(0);
    const count = db
      .prepare(
        `SELECT COUNT(*) c FROM community_roles WHERE user_id = ? AND role='admin'`,
      )
      .get(id) as { c: number };
    expect(count.c).toBe(1);
    expect(
      runCli(
        [
          "revoke",
          "--email",
          email,
          "--role",
          "admin",
          "--reason",
          "teste CLI",
        ],
        (l) => out.push(l),
        db,
      ),
    ).toBe(0);
    expect(getActiveRoles(db, id, "piano")).toEqual([]);
    const audits = db
      .prepare(`SELECT action FROM audit_events WHERE target = ? ORDER BY id`)
      .all(`user:${id}`) as { action: string }[];
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        "community_role.granted",
        "community_role.revoked",
      ]),
    );
    expect(
      runCli(
        ["grant", "--email", "nao@existe.x", "--role", "gm"],
        (l) => out.push(l),
        db,
      ),
    ).toBe(1);
    expect(
      runCli(
        ["grant", "--email", email, "--role", "ceo"],
        (l) => out.push(l),
        db,
      ),
    ).toBe(1);
  });

  it("/edits/queue segue autorizando gm via community_roles e 403 sem papel", async () => {
    const db = app.getDb();
    db.prepare(`DELETE FROM community_roles`).run();
    const gm = mkUser("edits-gm");
    const plain = mkUser("edits-plain");
    grantRole(db, { userId: gm, role: "gm", via: "nomination", actor: null });
    const ok = await app.router.request("/v1/custom/edits", {
      headers: { authorization: `Bearer ${token(gm)}` },
    });
    expect(ok.status).toBe(200);
    const no = await app.router.request("/v1/custom/edits", {
      headers: { authorization: `Bearer ${token(plain)}` },
    });
    expect(no.status).toBe(403);
  });
});
