import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CLI set-flag (ADDENDUM ADR-02/ADR-01): "Sem bypass por CLI". O operador
 * precisa de um usuário real (e-mail) que passe por campaignsAdminGuard
 * (allowlist ∩ community_roles.admin ativo). Sem F5, a CLI também nega.
 */
const { initDb, getDb, closeDb } = await import("../../src/db/connection.js");
const { installF5Roles, addRole } = await import(
  "../helpers/community-roles-fixture.js"
);
const { run } = await import("../../src/cli/flag.js");
const { resetFlagCacheForTests, getFlag } = await import(
  "../../src/lib/appFlags.js"
);

describe("CLI flag set", () => {
  let dir: string;
  const out: string[] = [];
  const o = (l: string) => out.push(l);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "flag-cli-"));
    process.env.DB_PATH = join(dir, "t.db");
    process.env.ADMIN_EMAILS = "op@test.local";
    initDb();
    resetFlagCacheForTests();
    out.length = 0;
    // Sem F5 o caso base não tem a tabela; com F5 (migration 047) removemos para testar o ramo "sem F5".
    if (
      getDb()
        .prepare("SELECT 1 FROM sqlite_master WHERE name='community_roles'")
        .get()
    ) {
      getDb().exec("ALTER TABLE community_roles RENAME TO community_roles_off");
    }
    getDb()
      .prepare(
        "INSERT INTO custom_users (email, password_hash, display_name) VALUES ('op@test.local','x','op')",
      )
      .run();
  });
  afterEach(() => {
    closeDb();
    delete process.env.ADMIN_EMAILS;
    rmSync(dir, { recursive: true, force: true });
  });

  it("sem F5: nega (exit 1), não altera flag nem audita", () => {
    const code = run(
      [
        "set",
        "community_campaigns_enabled",
        "on",
        "--actor-email",
        "op@test.local",
      ],
      o,
    );
    expect(code).toBe(1);
    expect(getFlag("piano", "community_campaigns_enabled")).toBe(false);
    expect(
      (
        getDb()
          .prepare(
            "SELECT COUNT(*) c FROM audit_events WHERE action='flag.set'",
          )
          .get() as { c: number }
      ).c,
    ).toBe(0);
  });

  it("com F5 + papel admin + allowlist: liga e audita com ator verificável", () => {
    installF5Roles(getDb());
    const uid = (
      getDb()
        .prepare("SELECT id_user FROM custom_users WHERE email=?")
        .get("op@test.local") as { id_user: number }
    ).id_user;
    addRole(getDb(), uid, "admin");
    const rc = run(
      [
        "set",
        "community_campaigns_enabled",
        "on",
        "--actor-email",
        "op@test.local",
      ],
      o,
    );
    expect(rc, out.join(" | ")).toBe(0);
    resetFlagCacheForTests();
    expect(getFlag("piano", "community_campaigns_enabled")).toBe(true);
    const ev = getDb()
      .prepare("SELECT actor FROM audit_events WHERE action='flag.set'")
      .get() as { actor: string };
    expect(ev.actor).toBe(`user:${uid}`);
  });

  it("ator desconhecido, GM, e-mail fora da allowlist, chave fora da allowlist, uso incorreto => exit != 0", () => {
    installF5Roles(getDb());
    const gmId = (
      getDb()
        .prepare("SELECT id_user FROM custom_users WHERE email=?")
        .get("op@test.local") as { id_user: number }
    ).id_user;
    addRole(getDb(), gmId, "gm");
    expect(
      run(
        [
          "set",
          "community_campaigns_enabled",
          "on",
          "--actor-email",
          "op@test.local",
        ],
        o,
      ),
    ).toBe(1);
    expect(
      run(
        [
          "set",
          "community_campaigns_enabled",
          "on",
          "--actor-email",
          "ghost@test.local",
        ],
        o,
      ),
    ).toBe(1);
    expect(
      run(["set", "gm_election", "on", "--actor-email", "op@test.local"], o),
    ).toBe(2);
    expect(run(["set", "community_campaigns_enabled", "on"], o)).toBe(2);
    expect(run([], o)).toBe(2);
    expect(getFlag("piano", "community_campaigns_enabled")).toBe(false);
  });

  it("get mostra estado atual sem exigir ator", () => {
    expect(run(["get", "community_campaigns_enabled"], o)).toBe(0);
    expect(out.join("\n")).toMatch(/off/i);
  });

  it("get ON, set off e falha de persistência", () => {
    installF5Roles(getDb());
    const uid = (
      getDb()
        .prepare("SELECT id_user FROM custom_users WHERE email=?")
        .get("op@test.local") as { id_user: number }
    ).id_user;
    addRole(getDb(), uid, "admin");
    expect(
      run(
        [
          "set",
          "community_campaigns_enabled",
          "on",
          "--actor-email",
          "op@test.local",
        ],
        o,
      ),
    ).toBe(0);
    resetFlagCacheForTests();
    expect(run(["get", "community_campaigns_enabled"], o)).toBe(0);
    expect(out.join("\n")).toMatch(/ON/);
    expect(
      run(
        [
          "set",
          "community_campaigns_enabled",
          "off",
          "--actor-email",
          "op@test.local",
          "--tenant",
          "piano",
        ],
        o,
      ),
    ).toBe(0);
    getDb().exec("DROP TABLE audit_events");
    expect(
      run(
        [
          "set",
          "community_campaigns_enabled",
          "on",
          "--actor-email",
          "op@test.local",
        ],
        o,
      ),
    ).toBe(1);
    expect(out.join("\n")).toMatch(/Falha ao persistir/);
  });
});

describe("CLI flag entrypoint", () => {
  it("roda o bloco principal, imprime e encerra", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flag-entry-"));
    process.env.DB_PATH = join(dir, "t.db");
    const prev = process.argv;
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const flagPath = join(process.cwd(), "src/cli/flag.ts");
    process.argv = [
      process.execPath,
      flagPath,
      "get",
      "community_campaigns_enabled",
    ];
    vi.resetModules();
    try {
      await import("../../src/cli/flag.js");
      expect(exit).toHaveBeenCalled();
      expect(log.mock.calls.flat().join("\n")).toMatch(
        /OFF|ON|community_campaigns/,
      );
    } finally {
      process.argv = prev;
      exit.mockRestore();
      log.mockRestore();
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
