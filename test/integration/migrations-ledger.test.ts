import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  closeDb,
  getDb,
  initDb,
  runMigrations,
} from "../../src/db/connection.js";

const MIG = join(process.cwd(), "src/db/migrations");
const all = readdirSync(MIG).filter((f) => f.endsWith(".sql"));
const ups = all.filter((f) => !f.endsWith(".down.sql")).sort();
const downs = all.filter((f) => f.endsWith(".down.sql")).sort();
const TABLES = [
  "custom_users",
  "custom_collections",
  "custom_musics",
  "custom_lyrics",
];

const fresh = () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, MIG);
  return db;
};
const ledger = (db: Database.Database) =>
  db
    .prepare("SELECT name FROM schema_migrations ORDER BY name")
    .pluck()
    .all() as string[];
const objects = (db: Database.Database) =>
  db
    .prepare(
      `SELECT type || ':' || name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'
       UNION ALL
       SELECT m.name || '.' || p.name FROM sqlite_master m, pragma_table_info(m.name) p
       WHERE m.type = 'table'
       ORDER BY 1`,
    )
    .pluck()
    .all();
const down = (db: Database.Database, file: string) =>
  db.exec(readFileSync(join(MIG, file), "utf-8"));
const snapshot = () =>
  TABLES.map((t) => getDb().prepare(`SELECT * FROM ${t}`).all());

function withSeededFileDb(run: () => void) {
  const dir = mkdtempSync(join(tmpdir(), "migration-ledger-"));
  const previous = process.env.DB_PATH;
  process.env.DB_PATH = join(dir, "db.sqlite");
  try {
    initDb();
    getDb().exec(`
      INSERT INTO custom_users (id_user,email,password_hash,display_name) VALUES (9001,'t1@x.test','h','T1');
      INSERT INTO custom_collections (id_collection,name,owner_id) VALUES (9001,'c',9001);
      INSERT INTO custom_musics (id_music,id_collection,name,owner_id,client_uuid,deleted_at,moderation_state) VALUES (9001,9001,'m',9001,'uuid-1',5,'desativado');
      INSERT INTO custom_lyrics (id_music,lyric) VALUES (9001,'linha');
    `);
    run();
  } finally {
    closeDb();
    if (previous === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("migration ledger", () => {
  it("T1: segundo boot preserva os dados custom", () => {
    withSeededFileDb(() => {
      const before = snapshot();
      initDb();
      expect(snapshot()).toEqual(before);
    });
  });

  it("T2: banco sem ledger faz baseline sem reaplicar migrations antigas", () => {
    withSeededFileDb(() => {
      const before = snapshot();
      getDb().exec("DROP TABLE IF EXISTS schema_migrations");
      initDb();
      expect(snapshot()).toEqual(before);
      expect(ledger(getDb())).toEqual(ups);
    });
  });

  it("T3: banco novo aplica todos os up uma vez", () => {
    const db = fresh();
    expect(ledger(db)).toEqual(ups);
    const before = objects(db);
    runMigrations(db, MIG);
    expect(ledger(db)).toEqual(ups);
    expect(objects(db)).toEqual(before);
    db.close();
  });

  it("T4: banco parcial é recusado sem registrar nada", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE custom_musics(owner_id INTEGER)");
    expect(() => runMigrations(db, MIG)).toThrow(/sentinela ausente/);
    expect(ledger(db)).toEqual([]);
    db.close();
  });

  // Só as legadas (< 053): elas formam o baseline exigido de um banco sem ledger.
  it.each(downs.filter((f) => f < "053"))(
    "T4b: banco sem ledger após %s é recusado",
    (file) => {
      const db = fresh();
      down(db, file);
      db.exec("DROP TABLE schema_migrations");
      expect(() => runMigrations(db, MIG)).toThrow(/sentinela ausente/);
      expect(ledger(db)).toEqual([]);
      db.close();
    },
  );

  it("T4c: banco da 1.25.0 (sem ledger e sem a 053) recebe só a 053", () => {
    withSeededFileDb(() => {
      const before = snapshot();
      down(getDb(), "053_raffles.down.sql");
      getDb().exec("DROP TABLE schema_migrations");
      initDb();
      expect(snapshot()).toEqual(before);
      expect(ledger(getDb())).toEqual(ups);
      expect(objects(getDb())).toContain("table:raffle_sessions");
    });
  });

  it("T6: erro em migration >= 053 aborta e não registra", () => {
    const dir = mkdtempSync(join(tmpdir(), "migration-ledger-"));
    const db = new Database(":memory:");
    try {
      writeFileSync(
        join(dir, "053_bad.sql"),
        "CREATE TABLE should_rollback(x);\nSELECT * FROM nao_existe;\n",
      );
      expect(() => runMigrations(db, dir)).toThrow(/no such table/);
      expect(ledger(db)).toEqual([]);
      expect(objects(db)).not.toContain("table:should_rollback");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(downs)("T7: %s seguido do runner recria o schema", (file) => {
    const db = fresh();
    const triggers = () =>
      db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name LIKE 'custom_users_is_gm_sync_%' ORDER BY name",
        )
        .pluck()
        .all();
    const before = objects(db);
    const sqlBefore = triggers();
    down(db, file);
    runMigrations(db, MIG);
    expect(objects(db)).toEqual(before);
    expect(triggers()).toEqual(sqlBefore);
    db.close();
  });

  it("T8: import-upstream usa o runner, sem varrer .sql por conta própria", () => {
    const src = readFileSync("scripts/import-upstream.ts", "utf-8");
    expect(src).not.toContain("readdirSync");
    expect(src).toContain("runMigrations(db, migrationsDir)");
  });
});
