import { readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

const dir = join(process.cwd(), "src", "db", "migrations");
const cols = (db: Database.Database) =>
  (db.prepare(`PRAGMA table_info(custom_edits)`).all() as { name: string }[])
    .map((c) => c.name)
    .sort();

describe("migration 046 (custom_edits catálogo)", () => {
  it("é idempotente (2ª execução não falha nem duplica) e .down reverte", () => {
    const db = new Database(":memory:");
    // DB isolado: 032 + 046 com a mesma tolerância a "duplicate column name" do runner.
    const apply = (file: string) => {
      for (const stmt of readFileSync(join(dir, file), "utf8")
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n")
        .split(";")
        .map((x) => x.trim())
        .filter(Boolean)) {
        try {
          db.exec(stmt);
        } catch (e) {
          if (!String(e).includes("duplicate column name")) throw e;
        }
      }
    };
    db.exec(`CREATE TABLE custom_users (id_user INTEGER PRIMARY KEY)`);
    db.exec(`CREATE TABLE schema_migrations (name TEXT PRIMARY KEY)`);
    apply("032_custom_edits.sql");
    apply("046_custom_edits_catalog.sql");
    const after = cols(db);
    for (const c of [
      "promoted_to_catalog",
      "base_hash",
      "merged_by_concilio",
      "submitted_at_ms",
    ])
      expect(after).toContain(c);
    apply("046_custom_edits_catalog.sql"); // 2ª vez
    expect(cols(db)).toEqual(after);
    db.exec(
      readFileSync(join(dir, "046_custom_edits_catalog.down.sql"), "utf8"),
    );
    const down = cols(db);
    expect(down).not.toContain("base_hash");
    expect(down).not.toContain("promoted_to_catalog");
  });
});
