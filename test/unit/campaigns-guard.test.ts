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
const { installF5Roles, addRole } = await import(
  "../helpers/community-roles-fixture.js"
);
const { campaignsAdminGuard } = await import(
  "../../src/v1/custom/campaigns.guard.js"
);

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
    // Com F5 presente a tabela real já existe (migration 047): limpar para isolar cada caso.
    // sem F5 por padrão: a tabela do F5 real (se existir) é renomeada p/ fora
    if (
      getDb()
        .prepare("SELECT 1 FROM sqlite_master WHERE name='community_roles'")
        .get()
    ) {
      getDb().exec("ALTER TABLE community_roles RENAME TO community_roles_off");
    }
  });
  afterEach(() => {
    delete process.env.ADMIN_EMAILS;
    closeDb();
    vi.restoreAllMocks();
  });

  const adm = { id_user: 10, email: "adm@test.local" };

  it("sem sessão => 401", async () => {
    installF5Roles(getDb());
    expect((await call(appFor(undefined))).status).toBe(401);
  });

  it("SEM F5 (sem tabela community_roles): allowlisted também é negado 403", async () => {
    const res = await call(appFor(adm));
    expect(res.status).toBe(403);
  });

  it("com F5: só allowlist (sem papel) => 403", async () => {
    installF5Roles(getDb());
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("com F5: só papel admin (fora da allowlist) => 403", async () => {
    installF5Roles(getDb());
    addRole(getDb(), 11, "admin", { tenant: "piano" });
    expect(
      (await call(appFor({ id_user: 11, email: "x@test.local" }))).status,
    ).toBe(403);
  });

  it("com F5: apenas GM allowlisted => 403", async () => {
    installF5Roles(getDb());
    addRole(getDb(), 10, "gm", { tenant: "piano" });
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("com F5: ambas as metades válidas => passa; revogar e repetir => 403", async () => {
    installF5Roles(getDb());
    addRole(getDb(), 10, "admin", { tenant: "piano" });
    expect((await call(appFor(adm))).status).toBe(200);
    addRole(getDb(), 10, "admin", { status: "revoked" });
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("papel pausado ou vencido => 403", async () => {
    installF5Roles(getDb());
    addRole(getDb(), 10, "admin", { status: "paused" });
    expect((await call(appFor(adm))).status).toBe(403);
    addRole(getDb(), 10, "admin", { termEnd: "2020-01-01T00:00:00.000Z" });
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("papel de outro tenant => 403", async () => {
    installF5Roles(getDb());
    addRole(getDb(), 10, "admin", { tenant: "classic" });
    expect((await call(appFor(adm, "piano"))).status).toBe(403);
  });

  it("papel de OUTRO usuário (mesmo tenant) não vale para a sessão", async () => {
    installF5Roles(getDb());
    addRole(getDb(), 99, "admin", { tenant: "piano" });
    expect((await call(appFor(adm))).status).toBe(403);
  });

  it("ADMIN_EMAILS vazio => 403 mesmo com papel", async () => {
    process.env.ADMIN_EMAILS = "";
    installF5Roles(getDb());
    addRole(getDb(), 10, "admin", { tenant: "piano" });
    expect((await call(appFor(adm))).status).toBe(403);
    delete process.env.ADMIN_EMAILS;
    expect((await call(appFor(adm))).status).toBe(403);
    process.env.ADMIN_EMAILS = "adm@test.local";
  });

  it("falha técnica na consulta nega (nunca 2xx) e não vaza detalhe", async () => {
    installF5Roles(getDb());
    addRole(getDb(), 10, "admin", { tenant: "piano" });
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

  it("countEligibleAdmins: sem F5, allowlist vazia, falha e contagem", async () => {
    const { countEligibleAdmins } = await import(
      "../../src/v1/custom/campaigns.guard.js"
    );
    expect(countEligibleAdmins(getDb(), "piano")).toBeNull();
    installF5Roles(getDb());
    process.env.ADMIN_EMAILS = "";
    expect(countEligibleAdmins(getDb(), "piano")).toBe(0);
    process.env.ADMIN_EMAILS = "adm@test.local";
    getDb()
      .prepare(
        "INSERT INTO custom_users (email, password_hash, display_name) VALUES ('adm@test.local','x','adm')",
      )
      .run();
    const uid = (
      getDb()
        .prepare("SELECT id_user FROM custom_users WHERE email=?")
        .get("adm@test.local") as { id_user: number }
    ).id_user;
    addRole(getDb(), uid, "admin");
    expect(countEligibleAdmins(getDb(), "piano")).toBe(1);
    getDb().exec("DROP TABLE community_roles");
    expect(countEligibleAdmins(getDb(), "piano")).toBeNull();
    installF5Roles(getDb());
    const db = getDb();
    const orig = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (String(sql).includes("COUNT(DISTINCT cr.user_id)"))
        throw new Error("admins");
      return orig(sql);
    }) as never);
    expect(countEligibleAdmins(db, "piano")).toBeNull();
  });

  it("guard: getDb lançando => 403", async () => {
    installF5Roles(getDb());
    addRole(getDb(), 10, "admin", { tenant: "piano" });
    closeDb();
    const res = await call(appFor(adm));
    expect(res.status).toBe(403);
    initDb();
  });

  it("negativas têm corpo uniforme", async () => {
    installF5Roles(getDb());
    const a = await call(appFor(adm));
    const b = await call(appFor({ id_user: 5, email: "z@test.local" }));
    expect(await a.json()).toEqual(await b.json());
  });
});
