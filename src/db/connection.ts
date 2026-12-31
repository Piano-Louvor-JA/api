import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const __dirname = dirname(fileURLToPath(import.meta.url));

let db: Database.Database | null = null;

export function initDb(): void {
  if (db) {
    db.close();
    db = null;
  }
  const dbPath = process.env.DB_PATH ?? "./data/catalog.db";
  // Garantir que o diretorio pai existe (better-sqlite3 nao cria)
  // :memory: DBs nao precisam de diretorio
  if (dbPath !== ":memory:") {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }
  db = new Database(dbPath);
  // WAL nao funciona com :memory: — usar DELETE mode para testes
  if (dbPath !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }
  db.pragma("foreign_keys = ON");

  // Rodar migrations — tentar multiplos caminhos (dev e build)
  const candidates = [
    join(__dirname, "db", "migrations"),
    join(process.cwd(), "src", "db", "migrations"),
    join(process.cwd(), "db", "migrations"),
  ];

  let migrationsDir: string | null = null;
  for (const dir of candidates) {
    if (existsSync(dir)) {
      migrationsDir = dir;
      break;
    }
  }

  if (!migrationsDir) {
    console.log("Sem migrations para aplicar (diretorio nao encontrado)");
    return;
  }

  runMigrations(db, migrationsDir);
}

/** Arquivos anteriores a este prefixo são legado: toleram replay e entram no baseline. */
const LEGACY_BEFORE = "053";
const TOLERATED = [
  "duplicate column name",
  "no such table",
  "no such column",
  "has no column named",
];

function applyFile(
  db: Database.Database,
  migrationsDir: string,
  file: string,
): void {
  const sql = readFileSync(join(migrationsDir, file), "utf-8");
  // Executar instrução por instrução: db.exec() aborta TODO o arquivo no
  // primeiro erro (ex.: "duplicate column name" ignorado abaixo), pulando
  // ALTERs subsequentes do mesmo arquivo — bug real que deixou a 022
  // parcialmente aplicada (owner_id em collections mas não em musics).
  // Parser simples que respeita comentários "--" (um ";" dentro de um
  // comentário não divide statements).
  const statements: string[] = [];
  let current = "";
  for (const rawLine of sql.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("--")) continue; // comentário inteiro fora
    // remove comentário de fim de linha (fora de aspas simples)
    let clean = "";
    let inQuote = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "'") inQuote = !inQuote;
      if (ch === "-" && !inQuote && line[i + 1] === "-") break;
      clean += ch;
    }
    current += (current ? "\n" : "") + clean;
    if (clean.trimEnd().endsWith(";")) {
      const stmt = current.trim().replace(/;\s*$/, "").trim();
      if (stmt.length > 0) statements.push(stmt);
      current = "";
    }
  }
  const tail = current.trim();
  if (tail.length > 0) statements.push(tail);
  for (const stmt of statements) {
    try {
      db.exec(stmt);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (file >= LEGACY_BEFORE || !TOLERATED.some((t) => msg.includes(t))) {
        throw e;
      }
    }
  }
}

/** Tabelas, índices, triggers e colunas; SQL só dos triggers que a 050 redefine. */
function schemaObjects(db: Database.Database): string[] {
  const objects = db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%'
         AND name NOT IN ('schema_migrations','_un_guard','_un_stage')`,
    )
    .all() as { type: string; name: string; sql: string | null }[];
  const columns = db.prepare("SELECT name FROM pragma_table_info(?)").pluck();
  return objects.flatMap(({ type, name, sql }) => {
    if (type === "table") {
      const cols = columns.all(name) as string[];
      return [`table:${name}`, ...cols.map((c) => `column:${name}.${c}`)];
    }
    if (/^custom_users_is_gm_sync_(ins|upd)$/.test(name)) {
      return [`${type}:${name}:${sql?.replace(/\s+/g, " ")}`];
    }
    return [`${type}:${name}`];
  });
}

/**
 * Banco existente sem ledger: se contém todo o schema legado, registra os
 * arquivos legados sem executar; se falta algo, recusa (não adivinha).
 * ponytail: comparação estrutural; não prova dados, defaults, CHECKs nem índices.
 */
function baselineExisting(
  db: Database.Database,
  migrationsDir: string,
  files: string[],
  register: Database.Statement,
): void {
  if (db.prepare("SELECT 1 FROM schema_migrations").get()) return;
  const actual = new Set(schemaObjects(db));
  if (actual.size === 0) return; // banco novo
  const legacy = files.filter((f) => f < LEGACY_BEFORE);
  const reference = new Database(":memory:");
  try {
    for (const file of legacy) applyFile(reference, migrationsDir, file);
    finishNotificationsRebuild(reference);
    const missing = schemaObjects(reference).filter((o) => !actual.has(o));
    if (missing.length > 0) {
      throw new Error(
        `baseline recusado, sentinela ausente: ${missing.slice(0, 20).join(", ")} (total ${missing.length})`,
      );
    }
  } finally {
    reference.close();
  }
  for (const file of legacy) register.run(file);
}

/** Aplica migrations SQL (parser que respeita comentários e triggers BEGIN...END) em um Database já aberto. */
export function runMigrations(
  db: Database.Database,
  migrationsDir: string,
): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
  );
  const files = readdirSync(migrationsDir)
    .filter((f: string) => f.endsWith(".sql") && !f.endsWith(".down.sql"))
    .sort();
  const applied = db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?");
  const register = db.prepare(
    "INSERT INTO schema_migrations (name) VALUES (?)",
  );

  // IMMEDIATE: decisão, conferência e registro sob o mesmo lock (CLI concorrente).
  db.transaction(() => {
    baselineExisting(db, migrationsDir, files, register);
  }).immediate();

  let count = 0;
  for (const file of files) {
    db.transaction(() => {
      if (applied.get(file)) return;
      applyFile(db, migrationsDir, file);
      register.run(file);
      count++;
    }).immediate();
  }
  finishNotificationsRebuild(db);
  // Migration 013 pode ser ignorada em DB novo; garantir tabela base.
  db.exec(`
    CREATE TABLE IF NOT EXISTS lyrics (
      id_lyric INTEGER PRIMARY KEY AUTOINCREMENT,
      id_music INTEGER NOT NULL,
      lyric TEXT NOT NULL,
      aux_lyric TEXT,
      id_file_image INTEGER,
      time TEXT DEFAULT '00:00',
      instrumental_time TEXT DEFAULT '00:00',
      show_slide INTEGER DEFAULT 1,
      "order" INTEGER DEFAULT 0,
      id_language TEXT NOT NULL,
      FOREIGN KEY (id_music) REFERENCES musics(id_music),
      FOREIGN KEY (id_language) REFERENCES languages(id_language),
      FOREIGN KEY (id_file_image) REFERENCES files(id_file)
    )
  `);
  console.log(`${count} migrations aplicadas`);
}

/**
 * Conclui o rebuild de user_notifications da migration 048 (CHECK de `type`
 * ampliado). SQL puro não tem DROP condicional: a 048 popula `_un_stage` e
 * `_un_guard` (1 linha ⇔ schema ainda antigo); aqui trocamos a tabela, de forma
 * atômica e idempotente (sem guarda/linha → no-op).
 */
function finishNotificationsRebuild(d: Database.Database): void {
  const guard = d
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('_un_guard','_un_stage')`,
    )
    .all() as { name: string }[];
  if (guard.length < 2) return;
  const need = (
    d.prepare(`SELECT COUNT(*) c FROM _un_guard`).get() as { c: number }
  ).c;
  if (need > 0) {
    d.transaction(() => {
      d.exec(`DROP TABLE user_notifications`);
      d.exec(`ALTER TABLE _un_stage RENAME TO user_notifications`);
      d.exec(
        `CREATE INDEX IF NOT EXISTS idx_notifications_user ON user_notifications(user_id, read_at)`,
      );
    })();
  }
  d.exec(`DROP TABLE IF EXISTS _un_stage; DROP TABLE IF EXISTS _un_guard;`);
}

export function getDb(): Database.Database {
  if (!db) throw new Error("DB nao inicializado. Chame initDb() primeiro.");
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

export function getDbStats() {
  if (!db) return { sizeBytes: 0, tableCount: 0 };
  const result = db
    .prepare("SELECT count(*) as count FROM sqlite_master WHERE type='table'")
    .get() as { count: number };

  const pageSize = db.pragma("page_size", { simple: true }) as number;
  const pageCount = db.pragma("page_count", { simple: true }) as number;

  return {
    sizeBytes: pageSize * pageCount,
    tableCount: result.count,
  };
}
