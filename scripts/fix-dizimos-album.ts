/**
 * Fix álbum 9011 "Dízimos e Ofertas" (piano-api catalog).
 *
 * Bug (irmão da igreja, 05/12/2026): hino do álbum toca o áudio certo mas
 * projeta letra errada. Causa: o álbum referencia 13 músicas duplicadas
 * (90155–90167) — mesmo arquivo de áudio dos originais, porém SEM lyrics.
 * Fix: reapontar albums_musics do álbum 9011 para os ids originais (1:1
 * validado por path do arquivo) e remover as duplicatas.
 *
 * Modo: dry-run DEFAULT (imprime plano, não escreve).
 *   --apply    aplica e grava backup JSON+SHA256 antes de escrever
 *   --rollback restaura o último backup (rows completas de musics+albums_musics)
 * Segurança: DB_PATH contendo 'prod' exige ALLOW_PROD=1 (staging primeiro).
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

const DB_PATH = process.env.DB_PATH ?? "data/catalog.db";
const BACKUP_DIR = process.env.SEED_BACKUP_DIR ?? `${dirname(DB_PATH)}/backups`;

/** Duplicata → original (mesmo arquivo de áudio — validado 05/12).
 *
 * 90158→2319 e 90167→2040 corrigidos após QA do release (PR #324): o
 * mapeamento original (855/556) foi derivado do catalog.db LOCAL, que diverge
 * do banco real. Prova sha256 byte-a-byte em staging/prod:
 *   - musics/pt/90158.mp3 (807.813 B, sha256 fa5acec6a7257487…) é cópia
 *     byte-exata de "Hinário Adventista 2022/Ofertório.mp3" = music 2319.
 *   - musics/pt/90167.mp3 (2.503.056 B, sha256 13934c3ea976cb86…) é cópia
 *     byte-exata de "Hinário Adventista 2022/Minha Entrega.mp3" = music 2040.
 * 855/556 são gravações DIFERENTES — remapear p/ elas trocaria o áudio.
 * Detalhe: https://github.com/Piano-Louvor-JA/api/pull/324#issuecomment-7443948083
 */
export const MAPPING: Readonly<Record<number, number>> = {
  90155: 181,
  90156: 29,
  90157: 853,
  90158: 2319, // sha256 fa5acec6a7257487… = Ofertório 2022 (music 2319)
  90159: 1375,
  90160: 1379,
  90161: 1380,
  90162: 1327,
  90163: 1416,
  90164: 1653,
  90165: 1668,
  90166: 1674,
  90167: 2040, // sha256 13934c3ea976cb86… = Minha Entrega 2022 (music 2040)
};
export const ALBUM = 9011;

export type AlbumRow = {
  id_music: number;
  track?: number | null;
  id_language?: string | null;
  id_album?: number;
  [k: string]: unknown;
};
export type Plan = { albumMusics: AlbumRow[]; duplicates: number[] };

/** Lê rows atuais de albums_musics do álbum 9011 (todas as colunas). */
export function readCurrent(db: Database.Database): AlbumRow[] {
  return db
    .prepare(`SELECT * FROM albums_musics WHERE id_album = ?`)
    .all(ALBUM) as AlbumRow[];
}

/** Monta o plano: rows do álbum reapontadas + duplicatas a remover. */
export function planChanges(rows: AlbumRow[]): Plan {
  const albumMusics = rows.map((r) => ({
    ...r,
    id_music: MAPPING[r.id_music] ?? r.id_music,
  }));
  // originais que o álbum (após remapeamento) ainda não contém
  const mapped = new Set(albumMusics.map((r) => r.id_music));
  for (const orig of Object.values(MAPPING)) {
    if (!mapped.has(orig))
      albumMusics.push({
        id_album: ALBUM,
        id_music: orig,
        track: null,
        id_language: null,
      });
  }
  const duplicates = rows.map((r) => r.id_music).filter((id) => id in MAPPING);
  return { albumMusics, duplicates };
}

/** Aplica o plano numa transação: limpa álbum, insere originais, remove dups.
 *
 * Dups no banco real de staging TÊM lyrics (5–42 rows, FK id_music → musics):
 * é preciso deletar as lyrics das dups DENTRO da transação, senão o DELETE de
 * musics viola FK (descoberto no E2E com cópia do DB real de staging — o DB
 * local, sem lyrics nas dups, escondia o bug).
 */
export function applyPlan(db: Database.Database, plan: Plan): number {
  const clearAlbum = db.prepare(`DELETE FROM albums_musics WHERE id_album = ?`);
  const ins = db.prepare(
    `INSERT INTO albums_musics (id_album, id_music, track, id_language) VALUES (?, ?, ?, ?)`,
  );
  const delLyrics = db.prepare(`DELETE FROM lyrics WHERE id_music = ?`);
  const delMusic = db.prepare(`DELETE FROM musics WHERE id_music = ?`);
  const tx = db.transaction(() => {
    clearAlbum.run(ALBUM);
    for (const row of plan.albumMusics) {
      ins.run(
        ALBUM,
        row.id_music,
        (row.track as number | null) ?? null,
        (row.id_language as string | null) ?? null,
      );
    }
    for (const id of plan.duplicates) {
      delLyrics.run(id); // FK: lyrics.id_music → musics.id_music
      delMusic.run(id);
    }
  });
  tx();
  return plan.duplicates.length;
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function latestBackup(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.startsWith("dizimos-album-backup-"))
    .sort();
  return files.length ? `${dir}/${files[files.length - 1]}` : null;
}

// ── CLI (só quando executado diretamente; importado por testes = no-op) ─
const isMain = process.argv[1]?.includes("fix-dizimos-album");
const mode = !isMain
  ? "noop"
  : process.argv[2] === "--apply"
    ? "apply"
    : process.argv[2] === "--rollback"
      ? "rollback"
      : "dry-run";

if (isMain && DB_PATH.includes("prod") && process.env.ALLOW_PROD !== "1") {
  console.error(
    "Recusado: DB parece ser PROD. Staging primeiro (diretiva Rafael 05/12).",
  );
  process.exit(2);
}

if (isMain) {
  const db = new Database(DB_PATH);
  const current = readCurrent(db);
  const plan = planChanges(current);

  if (mode === "dry-run") {
    console.log(`DRY-RUN álbum ${ALBUM} — ${current.length} rows atuais:`);
    for (const r of current) {
      const orig = MAPPING[r.id_music as number];
      console.log(
        orig
          ? `  music ${r.id_music} → ${orig} (track ${r.track ?? "-"}) [REMOVE duplicata]`
          : `  music ${r.id_music} mantém (track ${r.track ?? "-"})`,
      );
    }
    console.log(
      `Plano: ${plan.duplicates.length} duplicatas removidas, ${plan.albumMusics.length} rows finais.`,
    );
    process.exit(0);
  }

  if (mode === "apply") {
    if (plan.duplicates.length > 0) {
      mkdirSync(BACKUP_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const dbFile = DB_PATH.split("/").pop() ?? "db";
      const backupFile = `${BACKUP_DIR}/dizimos-album-backup-${dbFile}-${stamp}.json`;
      // backup completo: rows do álbum E as musics/lyrics duplicadas inteiras
      const dupsFull = db
        .prepare(
          `SELECT * FROM musics WHERE id_music IN (${plan.duplicates.map(() => "?").join(",")})`,
        )
        .all(...plan.duplicates);
      const dupsLyrics = db
        .prepare(
          `SELECT * FROM lyrics WHERE id_music IN (${plan.duplicates.map(() => "?").join(",")})`,
        )
        .all(...plan.duplicates);
      const payload = JSON.stringify(
        { db: DB_PATH, album: ALBUM, rows: current, dupsFull, dupsLyrics },
        null,
        2,
      );
      writeFileSync(backupFile, payload);
      console.log(
        `Backup: ${backupFile} (sha256 ${sha256(payload).slice(0, 16)}…, ${current.length} rows álbum + ${dupsFull.length} musics + ${dupsLyrics.length} lyrics)`,
      );
    } else {
      // Backup só quando há escrita — no-op não cega o rollback.
      console.log(
        "Sem mudanças: nenhum backup novo (o último permanece válido).",
      );
    }
    const n = applyPlan(db, plan);
    console.log(
      `APLICADO: ${n} duplicatas removidas; álbum ${ALBUM} agora aponta para ${plan.albumMusics.length} originais.`,
    );
    process.exit(0);
  }

  // rollback
  const last = latestBackup(BACKUP_DIR);
  if (!last) {
    console.error("ROLLBACK: nenhum backup encontrado.");
    process.exit(2);
  }
  const payload = readFileSync(last, "utf8");
  const parsed = JSON.parse(payload) as {
    db: string;
    album: number;
    rows: AlbumRow[];
    dupsFull: Record<string, unknown>[];
    dupsLyrics?: Record<string, unknown>[];
  };
  if (parsed.db !== DB_PATH) {
    console.error(
      `ROLLBACK: backup é de outro DB (${parsed.db}); use o backup certo.`,
    );
    process.exit(2);
  }
  const cols = Object.keys(parsed.dupsFull[0] ?? {});
  const restoreMusic = db.prepare(
    `INSERT INTO musics (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
  );
  const lyricCols = Object.keys(parsed.dupsLyrics?.[0] ?? {});
  const restoreLyric = lyricCols.length
    ? db.prepare(
        `INSERT INTO lyrics (${lyricCols.map((c) => `"${c}"`).join(",")}) VALUES (${lyricCols.map(() => "?").join(",")})`,
      )
    : null;
  const clearAlbum = db.prepare(`DELETE FROM albums_musics WHERE id_album = ?`);
  const ins = db.prepare(
    `INSERT INTO albums_musics (id_album, id_music, track, id_language) VALUES (?, ?, ?, ?)`,
  );
  const tx = db.transaction(() => {
    clearAlbum.run(parsed.album);
    for (const m of parsed.dupsFull) restoreMusic.run(...cols.map((c) => m[c]));
    for (const l of parsed.dupsLyrics ?? [])
      restoreLyric?.run(...lyricCols.map((c) => l[c]));
    for (const r of parsed.rows)
      ins.run(
        parsed.album,
        r.id_music,
        (r.track as number | null) ?? null,
        (r.id_language as string | null) ?? null,
      );
  });
  tx();
  console.log(
    `ROLLBACK: ${parsed.rows.length} rows do álbum ${parsed.album} + ${parsed.dupsFull.length} musics + ${parsed.dupsLyrics?.length ?? 0} lyrics restauradas de ${last} (sha256 ${sha256(payload).slice(0, 16)}…).`,
  );
}
