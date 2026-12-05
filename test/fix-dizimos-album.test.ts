/**
 * Testes do fix-dizimos-album: bug "áudio certo, letra errada" na aba
 * Dízimos e Ofertas — duplicatas 90155–90167 sem lyrics no álbum 9011.
 * Em SQLite :memory:, nunca banco real.
 */

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  ALBUM,
  applyPlan,
  MAPPING,
  planChanges,
  readCurrent,
  sha256,
} from "../scripts/fix-dizimos-album.js";

const DUPS = [
  90155, 90156, 90157, 90158, 90159, 90160, 90161, 90162, 90163, 90164, 90165,
  90166, 90167,
];
const EXPECTED = [
  181, 29, 853, 2319, 1375, 1379, 1380, 1327, 1416, 1653, 1668, 1674, 2040,
];

function makeDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE musics (id_music INTEGER PRIMARY KEY, name TEXT, id_file_music INTEGER);
    CREATE TABLE albums_musics (
      id_album INTEGER NOT NULL, id_music INTEGER NOT NULL, track INTEGER, id_language TEXT
    );
    CREATE TABLE lyrics (
      id_lyric INTEGER PRIMARY KEY, id_music INTEGER NOT NULL, lyric TEXT NOT NULL,
      aux_lyric TEXT, id_file_image INTEGER, time TEXT, instrumental_time TEXT,
      show_slide INTEGER, "order" INTEGER, id_language TEXT NOT NULL
    );
  `);
  const insM = db.prepare(`INSERT INTO musics VALUES (?, ?, ?)`);
  const insA = db.prepare(`INSERT INTO albums_musics VALUES (?, ?, ?, ?)`);
  const insL = db.prepare(
    `INSERT INTO lyrics VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insM.run(181, "Entrega", 1);
  insM.run(29, "Tudo Entregarei", 2);
  for (const d of DUPS) insM.run(d, `dup ${d}`, d);
  DUPS.forEach((d, i) => {
    insA.run(ALBUM, d, i + 1, "pt");
    // dups no banco REAL de staging têm lyrics (FK) — ver comentário applyPlan
    insL.run(
      90000 + i,
      d,
      `linha ${i + 1}`,
      null,
      null,
      `00:00:0${i % 10}`,
      "00:00",
      1,
      i + 1,
      "pt",
    );
  });
  // outro álbum intocado, referencia um original
  insA.run(5, 181, 1, "pt");
  return db;
}

describe("fix-dizimos-album (bug irmão 05/12)", () => {
  it("plano: 13 duplicatas mapeadas 1:1 para originais, ordem preservada", () => {
    const plan = planChanges(readCurrent(makeDb()));
    expect(plan.duplicates).toEqual(DUPS);
    expect(plan.albumMusics.map((r) => r.id_music)).toEqual(EXPECTED);
  });

  it("apply: álbum aponta para originais; duplicatas removidas; outro álbum intacto", () => {
    const db = makeDb();
    const n = applyPlan(db, planChanges(readCurrent(db)));
    expect(n).toBe(13);
    const album = readCurrent(db).map((r) => r.id_music);
    expect(album).toEqual(EXPECTED);
    const other = db
      .prepare(`SELECT id_music FROM albums_musics WHERE id_album = 5`)
      .all() as { id_music: number }[];
    expect(other).toEqual([{ id_music: 181 }]);
    const dups = db
      .prepare(
        `SELECT COUNT(*) n FROM musics WHERE id_music >= 90000 AND id_music < 90000 + 100`,
      )
      .get() as { n: number };
    expect(dups.n).toBe(0);
    // lyrics das dups também removidas (FK id_music → musics)
    const dupLyrics = db
      .prepare(
        `SELECT COUNT(*) n FROM lyrics WHERE id_music >= 90000 AND id_music < 90000 + 100`,
      )
      .get() as { n: number };
    expect(dupLyrics.n).toBe(0);
  });

  it("idempotente: 2ª apply = 0 duplicatas, álbum permanece correto", () => {
    const db = makeDb();
    applyPlan(db, planChanges(readCurrent(db)));
    const plan2 = planChanges(readCurrent(db));
    expect(plan2.duplicates).toHaveLength(0);
    expect(applyPlan(db, plan2)).toBe(0);
    expect(readCurrent(db).map((r) => r.id_music)).toEqual(EXPECTED);
  });

  it("dry-run não escreve: readCurrent+planChanges não alteram rows", () => {
    const db = makeDb();
    planChanges(readCurrent(db));
    const rows = db
      .prepare(`SELECT COUNT(*) n FROM albums_musics WHERE id_album = ?`)
      .get(ALBUM) as { n: number };
    expect(rows.n).toBe(13);
    const dups = db
      .prepare(`SELECT COUNT(*) n FROM musics WHERE id_music >= 90000`)
      .get() as { n: number };
    expect(dups.n).toBe(13);
  });

  it("sha256 determinístico", () => {
    expect(sha256("abc")).toBe(sha256("abc"));
    expect(sha256("abc")).not.toBe(sha256("abd"));
  });

  it("alvos corrigidos por sha256 (PR #324): 90158→2319 e 90167→2040 (não 855/556)", () => {
    // QA do release provou por sha256 byte-a-byte que 855/556 trocariam o
    // áudio em staging/prod — ver issuecomment-7443948083.
    expect(MAPPING[90158]).toBe(2319);
    expect(MAPPING[90167]).toBe(2040);
    expect(MAPPING[90158]).not.toBe(855);
    expect(MAPPING[90167]).not.toBe(556);
  });
});
