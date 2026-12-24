import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ADDENDUM-B1 ADR-01: campaignsAdminGuard = ponto único.
 * Sem F5 (sem community_roles): NEGA toda escrita, mesmo allowlisted.
 * Com F5: adminAuth (allowlist) E community_roles.admin ativo (mesmo usuário e
 * tenant), a cada operação. Sem sessão 401; todo o resto 403 uniforme; falha
 * técnica nega. Nunca token fixo nem papel vindo do cliente.
 */

const { initDb, getDb, closeDb } = await import("../../src/db/connection.js");
const { Hono } = await import("hono");
const { campaignsAdminGuard } = await import(
  "../../src/v1/custom/campaigns.guard.js"
);

const F5_ROLES = `CREATE TABLE community_roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'piano',
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','gm')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','revoked')),
  term_start TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  term_end TEXT,
  granted_via TEXT NOT NULL DEFAULT 'seed',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  UNIQUE (tenant_id, user_id, role)
)`;

function appFor(
  user: { id_user: number; email: string } | undefined,
  tenant = "piano",
) {
  const app = new Hono<{ Variables: { user?: unknown; tenantId: string } }>();
  app.use("*", async (c, next) => {
    if (user) c.set("user", user);
    c.set("tenantId", tenant);
    await next();
  });
  app.post("/w", campaignsAdminGuard, (c) => c.json({ ok: true }));
  return app;
}
const call = (app: ReturnType<typeof appFor>) =>
  app.request("/w", {
    method: "POST",
    // cabeçalhos do cliente NUNCA concedem papel
    headers: { "x-role": "admin", "x-admin": "1" },
  });

describe("campaignsAdminGuard", () => {
  beforeEach(() => {
    process.env.DB_PATH = ":memory:";
    process.env.ADMIN_EMAILS = "adm@test.local";
    initDb();
  });
  afterEach(() => {
    delete process.env.ADMIN_EMAILS;
    closeDb();
    vi.restoreAllMocks();
  });

  const adm = { id_user: 10, email: "adm@test.local" };

  it("sem sessão => 401", async () => {
    getDb().exec(F5_ROLES);
    expect((await call(appFor(undefined))).status).toBe(401);
  });

  it("SEM F5 (sem tabela community_roles): allowlisted também é negado 403", async () => {
    const res = await call(appFor(adm));
    expect(res.status).toBe(403);
  });

  it("com F5: só allowlist (sem papel) => 403", async () => {
    getDb().exec(F5_ROLES);
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("com F5: só papel admin (fora da allowlist) => 403", async () => {
    getDb().exec(F5_ROLES);
    getDb()
      .prepare(
        "INSERT INTO community_roles (tenant_id,user_id,role) VALUES ('piano',11,'admin')",
      )
      .run();
    expect(
      (await call(appFor({ id_user: 11, email: "x@test.local" }))).status,
    ).toBe(403);
  });

  it("com F5: apenas GM allowlisted => 403", async () => {
    getDb().exec(F5_ROLES);
    getDb()
      .prepare(
        "INSERT INTO community_roles (tenant_id,user_id,role) VALUES ('piano',10,'gm')",
      )
      .run();
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("com F5: ambas as metades válidas => passa; revogar e repetir => 403", async () => {
    getDb().exec(F5_ROLES);
    getDb()
      .prepare(
        "INSERT INTO community_roles (tenant_id,user_id,role) VALUES ('piano',10,'admin')",
      )
      .run();
    expect((await call(appFor(adm))).status).toBe(200);
    getDb()
      .prepare("UPDATE community_roles SET status='revoked' WHERE user_id=10")
      .run();
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("papel pausado ou vencido => 403", async () => {
    getDb().exec(F5_ROLES);
    getDb()
      .prepare(
        "INSERT INTO community_roles (tenant_id,user_id,role,status) VALUES ('piano',10,'admin','paused')",
      )
      .run();
    expect((await call(appFor(adm))).status).toBe(403);
    getDb()
      .prepare(
        "UPDATE community_roles SET status='active', term_end='2020-01-01T00:00:00.000Z'",
      )
      .run();
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("papel de outro tenant => 403", async () => {
    getDb().exec(F5_ROLES);
    getDb()
      .prepare(
        "INSERT INTO community_roles (tenant_id,user_id,role) VALUES ('classic',10,'admin')",
      )
      .run();
    expect((await call(appFor(adm, "piano"))).status).toBe(403);
  });

  it("papel de OUTRO usuário (mesmo tenant) não vale para a sessão", async () => {
    getDb().exec(F5_ROLES);
    getDb()
      .prepare(
        "INSERT INTO community_roles (tenant_id,user_id,role) VALUES ('piano',99,'admin')",
      )
      .run();
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("ADMIN_EMAILS vazio => 403 mesmo com papel", async () => {
    process.env.ADMIN_EMAILS = "";
    getDb().exec(F5_ROLES);
    getDb()
      .prepare(
        "INSERT INTO community_roles (tenant_id,user_id,role) VALUES ('piano',10,'admin')",
      )
      .run();
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("falha técnica na consulta nega (nunca 2xx) e não vaza detalhe", async () => {
    getDb().exec(F5_ROLES);
    getDb()
      .prepare(
        "INSERT INTO community_roles (tenant_id,user_id,role) VALUES ('piano',10,'admin')",
      )
      .run();
    const db = getDb();
    const orig = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("FROM community_roles") && sql.includes("term_end"))
        throw new Error("boom: disco");
      return orig(sql);
    }) as never);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(appFor(adm));
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("boom");
  });

  it("negativas têm corpo uniforme", async () => {
    getDb().exec(F5_ROLES);
    const a = await call(appFor(adm));
    const b = await call(appFor({ id_user: 5, email: "z@test.local" }));
    expect(await a.json()).toEqual(await b.json());
  });
});
