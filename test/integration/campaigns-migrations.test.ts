import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * ADDENDUM-B1 matriz "Banco, auditoria e lifecycle": migrations REAIS em cópia
 * descartável, SEM CREATE manual; up/down/up fechando e reabrindo o DB;
 * snapshots imutáveis; audit_events append-only preservado.
 */
const { initDb, getDb, closeDb } = await import("../../src/db/connection.js");

const MIG = join(process.cwd(), "src/db/migrations");
const TABLES = [
  "app_flags",
  "campaign",
  "campaign_asset",
  "campaign_translation",
  "campaign_revision",
  "campaign_dismissal",
];
const exists = (db: Database.Database, t: string) =>
  !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(t);
const runDown = (db: Database.Database, file: string) => {
  const sql = readFileSync(join(MIG, file), "utf-8")
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");
  for (const stmt of sql
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean))
    db.exec(stmt);
};

describe("migrations 051/052 (campaigns B1)", () => {
  let dir: string;
  let dbPath: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "mig-"));
    dbPath = join(dir, "copy.db");
    process.env.DB_PATH = dbPath;
  });
  afterAll(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  it("numeração ≥051, não colide com 046–050 reservadas ao F5, com .down", () => {
    const files = readdirSync(MIG);
    for (const f of ["051_app_flags", "052_community_campaigns"]) {
      expect(files).toContain(`${f}.sql`);
      expect(files).toContain(`${f}.down.sql`);
    }
    for (const n of ["046", "047", "048", "049", "050"]) {
      expect(
        files.filter(
          (f) => f.startsWith(`${n}_`) && /campaign|app_flags/.test(f),
        ),
      ).toEqual([]);
    }
  });

  it("up real (initDb) cria as tabelas sem CREATE manual; app_flags default OFF", () => {
    initDb();
    const db = getDb();
    for (const t of TABLES) expect(exists(db, t), t).toBe(true);
    expect(db.prepare("SELECT COUNT(*) c FROM app_flags").get()).toEqual({
      c: 0,
    });
    // idempotência: reexecutar o runner não falha nem duplica
    closeDb();
    initDb();
    for (const t of TABLES) expect(exists(getDb(), t), t).toBe(true);
  });

  it("restrições: CHECKs e snapshot imutável; audit_events segue append-only", () => {
    const db = getDb();
    expect(() =>
      db
        .prepare(
          "INSERT INTO app_flags (tenant_id,key,enabled,updated_by) VALUES ('piano','k',2,'x')",
        )
        .run(),
    ).toThrow();
    db.prepare(
      "INSERT INTO campaign (tenant_id,kind,scope,starts_at,ends_at,created_by) VALUES ('piano','news','global','2026-01-01T00:00:00.000Z','2027-01-01T00:00:00.000Z','user:1')",
    ).run();
    expect(() =>
      db
        .prepare(
          "INSERT INTO campaign (tenant_id,kind,scope,starts_at,ends_at,created_by) VALUES ('piano','bad','global','a','b','u')",
        )
        .run(),
    ).toThrow();
    db.prepare(
      "INSERT INTO campaign_revision (campaign_id,revision,snapshot_json,approved,created_by) VALUES (1,1,'{}',1,'user:1')",
    ).run();
    expect(() =>
      db
        .prepare(
          "UPDATE campaign_revision SET snapshot_json='{\"x\":1}' WHERE campaign_id=1",
        )
        .run(),
    ).toThrow(/imutável/);
    expect(() =>
      db.prepare("DELETE FROM campaign_revision WHERE campaign_id=1").run(),
    ).toThrow(/imutável/);
    db.prepare(
      "INSERT INTO audit_events (actor,action) VALUES ('a','x')",
    ).run();
    expect(() => db.prepare("DELETE FROM audit_events").run()).toThrow(
      /append-only/,
    );
  });

  it("down em CÓPIA: remove só o domínio novo; audit_events e dados de terceiros intactos; up de novo", () => {
    closeDb(); // fecha e copia (cópia descartável do DB real recém-migrado)
    const copy = join(dir, "down-copy.db");
    copyFileSync(dbPath, copy);
    const c = new Database(copy);
    const auditBefore = c.prepare("SELECT COUNT(*) c FROM audit_events").get();
    const tenantsBefore = c.prepare("SELECT COUNT(*) c FROM tenants").get();
    runDown(c, "052_community_campaigns.down.sql");
    runDown(c, "051_app_flags.down.sql");
    for (const t of TABLES) expect(exists(c, t), t).toBe(false);
    expect(c.prepare("SELECT COUNT(*) c FROM audit_events").get()).toEqual(
      auditBefore,
    );
    expect(c.prepare("SELECT COUNT(*) c FROM tenants").get()).toEqual(
      tenantsBefore,
    );
    c.close();

    // reabre a cópia pelo caminho real (initDb) => up de novo, sem CREATE manual
    process.env.DB_PATH = copy;
    initDb();
    for (const t of TABLES) expect(exists(getDb(), t), t).toBe(true);
    closeDb();
    // e reabre uma 3ª vez (fecha/reabre)
    initDb();
    for (const t of TABLES) expect(exists(getDb(), t), t).toBe(true);
    process.env.DB_PATH = dbPath;
  });
});
