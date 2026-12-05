/**
 * Testes do seed-aux-lyric (RF-5): upsert idempotente, plano dry-run e
 * backup/rollback — em SQLite :memory:, nunca banco real.
 */

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { planChanges, readCurrent, sha256 } from "../scripts/seed-aux-lyric.js";

function makeDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE lyrics (
      id_lyric INTEGER PRIMARY KEY AUTOINCREMENT,
      id_music INTEGER NOT NULL,
      lyric TEXT NOT NULL,
      aux_lyric TEXT,
      "order" INTEGER DEFAULT 0
    )
  `);
  const ins = db.prepare(
    `INSERT INTO lyrics (id_music, lyric, aux_lyric, "order") VALUES (?, ?, ?, ?)`,
  );
  // music 134: refrão 16-23 + verso 1; ordem espelha o upstream real.
  for (let o = 1; o <= 23; o++) ins.run(134, `linha ${o}`, null, o);
  return db;
}

describe("seed-aux-lyric (RF-5)", () => {
  it("plano dry-run: só os refrões (16-23) mudam null → TODOS:", () => {
    const db = makeDb();
    const changes = planChanges(readCurrent(db));
    expect(changes.map((c) => c.order)).toEqual([
      16, 17, 18, 19, 20, 21, 22, 23,
    ]);
    expect(changes.every((c) => c.from === null && c.to === "TODOS:")).toBe(
      true,
    );
  });

  it("upsert idempotente: 1ª apply muda 8, 2ª apply muda 0", () => {
    const db = makeDb();
    const stmt = db.prepare(
      `UPDATE lyrics SET aux_lyric = ? WHERE id_music = ? AND "order" = ?`,
    );
    const apply = () => {
      const changes = planChanges(readCurrent(db));
      const tx = db.transaction(() => {
        for (const c of changes) stmt.run(c.to, c.id_music, c.order);
      });
      tx();
      return changes.length;
    };
    expect(apply()).toBe(8);
    expect(apply()).toBe(0);
  });

  it("dry-run não escreve: aux_lyric segue null após planChanges", () => {
    const db = makeDb();
    planChanges(readCurrent(db));
    const n = db
      .prepare(`SELECT COUNT(*) n FROM lyrics WHERE aux_lyric IS NOT NULL`)
      .get() as { n: number };
    expect(n.n).toBe(0);
  });

  it("rollback restaura o valor original a partir do backup", () => {
    const db = makeDb();
    const before = readCurrent(db);
    const backup = JSON.stringify({ db: ":memory:", rows: before });
    const stmt = db.prepare(
      `UPDATE lyrics SET aux_lyric = ? WHERE id_music = ? AND "order" = ?`,
    );
    for (const c of planChanges(before)) stmt.run(c.to, c.id_music, c.order);
    const after = readCurrent(db);
    expect(after.filter((r) => r.aux_lyric === "TODOS:")).toHaveLength(8);
    // rollback: restaura raw do backup
    const parsed = JSON.parse(backup) as { rows: typeof before };
    for (const r of parsed.rows) stmt.run(r.aux_lyric, r.id_music, r.order);
    const restored = readCurrent(db);
    expect(restored.every((r) => r.aux_lyric === null)).toBe(true);
    // dry-run depois do rollback: refrões voltam a aparecer como mudança
    expect(planChanges(restored)).toHaveLength(8);
  });

  it("sha256 do backup é determinístico", () => {
    expect(sha256("abc")).toBe(sha256("abc"));
    expect(sha256("abc")).not.toBe(sha256("abd"));
  });
});
