import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * CLI set-flag (ADDENDUM ADR-02/ADR-01): "Sem bypass por CLI". O operador
 * precisa de um usuário real (e-mail) que passe por campaignsAdminGuard
 * (allowlist ∩ community_roles.admin ativo). Sem F5, a CLI também nega.
 */
const { initDb, getDb, closeDb } = await import("../../src/db/connection.js");
const { run } = await import("../../src/cli/flag.js");
const { resetFlagCacheForTests, getFlag } = await import(
  "../../src/lib/appFlags.js"
);

const F5 = `CREATE TABLE community_roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL DEFAULT 'piano',
  user_id INTEGER NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
  term_start TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z', term_end TEXT,
  granted_via TEXT NOT NULL DEFAULT 'seed', created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  UNIQUE (tenant_id, user_id, role))`;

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
    getDb().exec(F5);
    const uid = (
      getDb()
        .prepare("SELECT id_user FROM custom_users WHERE email=?")
        .get("op@test.local") as { id_user: number }
    ).id_user;
    getDb()
      .prepare("INSERT INTO community_roles (user_id, role) VALUES (?,'admin')")
      .run(uid);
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
    getDb().exec(F5);
    const gmId = (
      getDb()
        .prepare("SELECT id_user FROM custom_users WHERE email=?")
        .get("op@test.local") as { id_user: number }
    ).id_user;
    getDb()
      .prepare("INSERT INTO community_roles (user_id, role) VALUES (?,'gm')")
      .run(gmId);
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
});
