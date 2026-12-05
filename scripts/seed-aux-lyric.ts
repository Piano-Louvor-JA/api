/**
 * RF-5 SPEC-repeticao-pausas-vozes-v1.0.0 — seed de aux_lyric (vozes).
 *
 * music 112 já vem populada do upstream (Mayco, 16 rows Homens:/Mulheres:).
 * music 134 "Sou de Jesus" (CD Jovem) não tem divisão no upstream: este seed
 * marca os REFÕES como "TODOS:" (order 16-23, 42-49, 65-72, 74-75) — único
 * mapeamento seguro sem autoria humana; versos ficam null. Refinamento de
 * versos (HOMENS:/MULHERES:) = edição no SEED abaixo por conteúdo.
 *
 * Segurança:
 *  - DRY-RUN DEFAULT: imprime plano e sai sem escrever.
 *  - --apply: backup do valor atual (JSON + SHA256) ANTES de escrever; upsert
 *    idempotente por (id_music, "order") — reexecutar = 0 mudanças.
 *  - --rollback: restaura exatamente o último backup; idempotente.
 *  - PROIBIDO --apply em produção (diretiva Rafael 05/12: staging primeiro).
 *    Guarda: recusa --apply se UPSTREAM real/prod detectado via ALLOW_PROD=1 ausente.
 *
 * Uso: npx tsx scripts/seed-aux-lyric.ts [--apply|--rollback]
 * Env: DB_PATH (default ./data/catalog.db), SEED_BACKUP_DIR (default ./data/seed-backups)
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import Database from "better-sqlite3";

/** id_music → { order: aux_lyric } */
const SEED: Record<number, Record<number, string>> = {
  134: {
    16: "TODOS:",
    17: "TODOS:",
    18: "TODOS:",
    19: "TODOS:",
    20: "TODOS:",
    21: "TODOS:",
    22: "TODOS:",
    23: "TODOS:",
    42: "TODOS:",
    43: "TODOS:",
    44: "TODOS:",
    45: "TODOS:",
    46: "TODOS:",
    47: "TODOS:",
    48: "TODOS:",
    49: "TODOS:",
    65: "TODOS:",
    66: "TODOS:",
    67: "TODOS:",
    68: "TODOS:",
    69: "TODOS:",
    70: "TODOS:",
    71: "TODOS:",
    72: "TODOS:",
    74: "TODOS:",
    75: "TODOS:",
  },
};

const dbPath = process.env.DB_PATH ?? "./data/catalog.db";
const backupDir = process.env.SEED_BACKUP_DIR ?? "./data/seed-backups";
const mode =
  process.argv[2] === "--apply"
    ? "apply"
    : process.argv[2] === "--rollback"
      ? "rollback"
      : "dry-run";

type Row = {
  id_music: number;
  order: number;
  lyric: string;
  aux_lyric: string | null;
};

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function backupPath(dir: string, dbTag: string): string {
  return join(
    dir,
    `aux-lyric-backup-${dbTag}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
}

export function latestBackup(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.startsWith("aux-lyric-backup-") && f.endsWith(".json"))
    .sort();
  return files.length ? join(dir, files.at(-1)!) : null;
}

/** Lê estado atual das rows afetadas pelo SEED. */
export function readCurrent(db: Database.Database): Row[] {
  const out: Row[] = [];
  for (const idMusic of Object.keys(SEED).map(Number)) {
    const rows = db
      .prepare(
        `SELECT id_music, "order", lyric, aux_lyric FROM lyrics WHERE id_music = ? AND "order" IN (${Object.keys(
          SEED[idMusic]!,
        )
          .map(() => "?")
          .join(",")})`,
      )
      .all(idMusic, ...Object.keys(SEED[idMusic]!)) as Row[];
    out.push(...rows);
  }
  return out;
}

/** Diff: rows cujo aux_lyric difere do SEED. */
export function planChanges(
  current: Row[],
): { id_music: number; order: number; from: string | null; to: string }[] {
  return current
    .map((r) => ({
      id_music: r.id_music,
      order: r.order,
      from: r.aux_lyric,
      to: SEED[r.id_music]?.[r.order] ?? r.aux_lyric,
    }))
    .filter((c) => c.from !== c.to);
}

function applyChanges(
  db: Database.Database,
  changes: { id_music: number; order: number; to: string }[],
): number {
  const stmt = db.prepare(
    `UPDATE lyrics SET aux_lyric = ? WHERE id_music = ? AND "order" = ?`,
  );
  const tx = db.transaction((list: typeof changes) => {
    for (const c of list) stmt.run(c.to, c.id_music, c.order);
  });
  tx(changes);
  return changes.length;
}

function main(): void {
  if (
    mode === "apply" &&
    process.env.ALLOW_PROD !== "1" &&
    dbPath.includes("prod")
  ) {
    console.error(
      "RECUSADO: --apply em produção requer ALLOW_PROD=1 + aprovação explícita do Rafael.",
    );
    process.exit(2);
  }
  const db = new Database(dbPath);
  const current = readCurrent(db);
  const changes = planChanges(current);
  console.log(`DB: ${dbPath} | modo: ${mode}`);
  console.log(
    `Rows no escopo: ${current.length} | mudanças: ${changes.length}`,
  );
  for (const c of changes)
    console.log(
      `  music ${c.id_music} order ${c.order}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`,
    );

  if (mode === "dry-run") {
    console.log("DRY-RUN: nada escrito.");
    return;
  }

  mkdirSync(backupDir, { recursive: true });
  const dbTag = basename(dbPath).replace(/\W+/g, "_");
  const backupFile = backupPath(backupDir, dbTag);

  if (mode === "apply") {
    if (changes.length > 0) {
      const payload = JSON.stringify({ db: dbPath, rows: current }, null, 2);
      writeFileSync(backupFile, payload);
      console.log(
        `Backup: ${backupFile} (sha256 ${sha256(payload).slice(0, 16)}…, ${current.length} rows)`,
      );
    } else {
      // Backup só quando há escrita — senão 2ª apply (no-op) cegaria o rollback
      // apontando o "último backup" para o estado pós-apply.
      console.log(
        "Sem mudanças: nenhum backup novo (o último permanece válido).",
      );
    }
    const n = applyChanges(db, changes);
    console.log(`APLICADO: ${n} updates.`);
    return;
  }

  // rollback
  const last = latestBackup(backupDir);
  if (!last) {
    console.error("ROLLBACK: nenhum backup encontrado.");
    process.exit(2);
  }
  const payload = readFileSync(last, "utf8");
  const parsed = JSON.parse(payload) as { db: string; rows: Row[] };
  if (parsed.db !== dbPath) {
    console.error(
      `ROLLBACK: backup é de outro DB (${parsed.db}); use o backup certo.`,
    );
    process.exit(2);
  }
  const restore = parsed.rows
    .map((r) => ({
      id_music: r.id_music,
      order: r.order,
      from:
        current.find((c) => c.id_music === r.id_music && c.order === r.order)
          ?.aux_lyric ?? null,
      raw: r.aux_lyric,
    }))
    .filter((c) => c.from !== c.raw);
  const stmt = db.prepare(
    `UPDATE lyrics SET aux_lyric = ? WHERE id_music = ? AND "order" = ?`,
  );
  const tx = db.transaction((list: typeof restore) => {
    for (const c of list) stmt.run(c.raw, c.id_music, c.order);
  });
  tx(restore);
  console.log(
    `ROLLBACK: ${restore.length} rows restauradas de ${last} (sha256 ${sha256(payload).slice(0, 16)}…).`,
  );
}

if (process.argv[1]?.endsWith("seed-aux-lyric.ts")) main();
