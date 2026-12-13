/**
 * SPEC PG-019 v1.1.0 FROZEN §9 — Testes de migração 043 (+down):
 *  9.1 Forward em DB novo (tabelas criadas; /v1/health ok)
 *  9.2 Replay 2× sem erro (idempotência — AGENTS.md "test the second run")
 *  9.3 Forward em DB com dados: contagens de tenants/memberships/custom
 *      antes/depois idênticas; nenhum objeto existente alterado
 *      (diff de sqlite_master vazio fora das 4 novas tabelas)
 *  9.4 Rollback via 043_institutions.down.sql: 4 tabelas somem, contagens
 *      inalteradas, rotas de instituições respondem 404 sem quebrar o resto.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const UA = "piano-e2e/1.0";

describe("PG-019 §9 — Migração 043 (forward/replay/dados/rollback)", () => {
  let tmpDir: string;
  let dbPath: string;
  const originalDbPath = process.env.DB_PATH;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pg019-mig-"));
    dbPath = join(tmpDir, "mig.db");
    process.env.DB_PATH = dbPath;
    process.env.ADMIN_EMAILS = "adm-mig@test.local";
  });

  afterAll(async () => {
    const { closeDb } = await import("../../src/db/connection.js");
    closeDb();
    process.env.DB_PATH = originalDbPath;
    process.env.ADMIN_EMAILS = "";
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function tableCount(
    db: { prepare: (s: string) => { get: (...a: unknown[]) => unknown } },
    table: string,
  ): number {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
      n: number;
    };
    return row.n;
  }

  function masterObjects(db: {
    prepare: (s: string) => { all: (...a: unknown[]) => unknown[] };
  }): string[] {
    return db
      .prepare(
        "SELECT type || ':' || name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY 1",
      )
      .all() as string[];
  }

  it("9.1 — forward em DB novo: 4 tabelas criadas + /v1/health ok", async () => {
    const { initDb, getDb } = await import("../../src/db/connection.js");
    initDb();
    const db = getDb();
    for (const table of [
      "institution_types",
      "institution_type_links",
      "institutions",
      "institution_changes",
    ]) {
      const row = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table);
      expect(row, `tabela ${table} deve existir`).toBeDefined();
    }
    // Seeds de tipos (DADO): 8 tipos + 8 vínculos, ZERO instituições reais.
    expect(tableCount(db, "institution_types")).toBe(8);
    expect(tableCount(db, "institution_type_links")).toBe(8);
    expect(tableCount(db, "institutions")).toBe(0);

    process.env.PORT = "0";
    const { createApp } = await import("../../src/app.js");
    const app = createApp();
    const health = await app.request("/v1/health", {
      headers: { "user-agent": UA },
    });
    expect(health.status).toBe(200);
    // Rota existente pública fora do domínio continua viva.
    const compat = await app.request("/json_db/languages", {
      headers: { "user-agent": UA },
    });
    expect([200, 404]).toContain(compat.status);
  });

  it("9.2 — replay 2×: segunda execução do runner sem erro, schema idêntico", async () => {
    const { initDb, getDb } = await import("../../src/db/connection.js");
    const db = getDb();
    const before = masterObjects(db);
    const counts = {
      types: tableCount(db, "institution_types"),
      links: tableCount(db, "institution_type_links"),
    };
    // initDb fecha/reabre e replaya TODAS as migrations (comportamento de boot).
    expect(() => initDb()).not.toThrow();
    const db2 = getDb();
    expect(masterObjects(db2)).toEqual(before);
    expect(tableCount(db2, "institution_types")).toBe(counts.types);
    expect(tableCount(db2, "institution_type_links")).toBe(counts.links);
  });

  it("9.3 — forward em DB com dados: contagens de tenants/memberships/custom idênticas; nada existente alterado", async () => {
    const { getDb } = await import("../../src/db/connection.js");
    const db = getDb();
    // Dados sintéticos nas tabelas existentes (preservação).
    db.pragma("foreign_keys = ON");
    db.exec(
      "INSERT OR IGNORE INTO tenants (id, name) VALUES ('tenant-pg019', 'Tenant PG-019')",
    );
    db.prepare(
      "INSERT INTO tenant_memberships (tenant_id, principal_id, role) VALUES ('tenant-pg019', 'uid-pg019', 'member')",
    ).run();
    db.prepare(
      "INSERT INTO institutions (public_id, type_id, parent_id, path, name) VALUES ('inst_migtest000000000000000', 'gc', NULL, '/1', 'GC migração')",
    ).run();

    const before = {
      master: masterObjects(db),
      tenants: tableCount(db, "tenants"),
      memberships: tableCount(db, "tenant_memberships"),
      custom_collections: tableCount(db, "custom_collections"),
      institutions: tableCount(db, "institutions"),
    };

    const { initDb } = await import("../../src/db/connection.js");
    expect(() => initDb()).not.toThrow(); // replay com dados
    const db2 = getDb();

    expect(masterObjects(db2)).toEqual(before.master);
    expect(tableCount(db2, "tenants")).toBe(before.tenants);
    expect(tableCount(db2, "tenant_memberships")).toBe(before.memberships);
    expect(tableCount(db2, "custom_collections")).toBe(
      before.custom_collections,
    );
    expect(tableCount(db2, "institutions")).toBe(before.institutions);
    // A instituição criada sobreviveu ao replay (idempotência não apaga nada).
    const inst = db2
      .prepare(
        "SELECT public_id FROM institutions WHERE public_id = 'inst_migtest000000000000000'",
      )
      .get();
    expect(inst).toBeDefined();
  });

  it("9.4 — rollback (.down.sql): 4 tabelas somem, tenants intactos, rotas respondem 404, resto ok", async () => {
    const { getDb, closeDb } = await import("../../src/db/connection.js");
    let db = getDb();
    const before = {
      tenants: tableCount(db, "tenants"),
      memberships: tableCount(db, "tenant_memberships"),
      custom_collections: tableCount(db, "custom_collections"),
    };

    // Down path manual (cópia controlada do DB, como na SPEC).
    const downSql = readFileSync(
      join(process.cwd(), "src/db/migrations/043_institutions.down.sql"),
      "utf-8",
    );
    db.exec(downSql);

    for (const table of [
      "institution_types",
      "institution_type_links",
      "institutions",
      "institution_changes",
    ]) {
      const row = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table);
      expect(row, `tabela ${table} deve sumir`).toBeUndefined();
    }
    expect(tableCount(db, "tenants")).toBe(before.tenants);
    expect(tableCount(db, "tenant_memberships")).toBe(before.memberships);
    expect(tableCount(db, "custom_collections")).toBe(
      before.custom_collections,
    );

    // API sobe e o domínio responde 404 uniforme (sem 500), sem quebrar o resto.
    const { registerUser } = await import("./helpers/custom-auth-helpers.js");
    const { createApp } = await import("../../src/app.js");
    const app = createApp();
    const adminToken = registerUser("adm-mig@test.local", "SenhaForte1!").token;
    const H = {
      authorization: `Bearer ${adminToken}`,
      "user-agent": UA,
      "content-type": "application/json",
    };
    for (const path of [
      "/v1/institutions",
      "/v1/institutions/types",
      "/v1/institutions/inst_migtest000000000000000",
    ]) {
      const res = await app.request(path, { headers: H });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Not Found" });
    }
    const health = await app.request("/v1/health", {
      headers: { "user-agent": UA },
    });
    expect(health.status).toBe(200);
    void closeDb;
    db = getDb();
  });
});
