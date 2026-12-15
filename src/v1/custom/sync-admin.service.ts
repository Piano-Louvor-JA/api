/**
 * SPEC piano-admin-sync-manual v1.1.0 — job de sync manual do catálogo.
 *
 * D2: job TS in-process, contratos bundle-first (ADR-09/10 do
 * scripts/backup-upstream.sh): manifest digest-gate (SHA-256 do subset
 * canônico), ZIP validado ADR-10 antes de qualquer aplicação.
 * v1.1 (ADR-11): aplicação ADITIVA no DB vivo — aplicar o bundle NUNCA
 *     remove linhas de catálogo existentes; só adiciona itens ausentes
 *     (INSERT OR IGNORE) e preenche campos NULL. Sem risco de apagar o
 *     banco de produção. Rebuild integral = só cold start (import-upstream).
 * D1: assíncrono (202 + run_id), lock tabela+memória, 409 concorrente.
 * D4: mídia fase não-bloqueante (guards SEC-143) — falha de mídia nunca
 *     marca o run failed.
 * D8: órfãos de restart re-classificados no boot.
 */

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { runMigrations as runMigrationsOn } from "../../db/connection.js";
import { getMediaDir } from "../../lib/mediaDir.js";
import { mirrorablePath } from "../../lib/mirrorGuard.js";
import { fetchUpstream } from "../../lib/upstream.js";

function upstreamApi(): string {
  return (
    process.env.UPSTREAM_API_PUBLIC ??
    process.env.UPSTREAM_API ??
    "https://api.louvorja.com.br"
  ).replace(/\/$/, "");
}
const DATA_DIR = () => process.env.SYNC_DATA_DIR ?? "./data";
const DB_PATH = () => process.env.DB_PATH ?? `${DATA_DIR()}/catalog.db`;
const RAW_DIR = () => process.env.SYNC_RAW_DIR ?? "./backups/raw";
const STATE_FILE = () =>
  process.env.SYNC_STATE_FILE ?? "./backups/.state_catalog.json";
const SNAPSHOTS_DIR = "./backups/snapshots";
const MAX_SNAPSHOTS = 4;
/** D20: cap finito de tentativas de mídia por run (default 2000; env SYNC_MEDIA_CAP). Nunca infinito. */
const MEDIA_CAP_DEFAULT = 2000;
let mediaCapWarned = false;
function mediaCap(): number {
  const raw = process.env.SYNC_MEDIA_CAP;
  if (raw === undefined || raw === "") return MEDIA_CAP_DEFAULT;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1) return n;
  if (!mediaCapWarned) {
    mediaCapWarned = true;
    console.warn(
      `[sync] SYNC_MEDIA_CAP invalido (${raw}) — usando ${MEDIA_CAP_DEFAULT}`,
    );
  }
  return MEDIA_CAP_DEFAULT;
}
/** D18: host de files (mídia não vive mais em UPSTREAM_API) */
const UPSTREAM_FILES_DEFAULT = "https://files.louvorja.com.br";
const MIRROR_FETCH_TIMEOUT_MS = (): number =>
  Number(process.env.MIRROR_FETCH_TIMEOUT_MS ?? "10000");
const upstreamFiles = (): string =>
  (process.env.UPSTREAM_FILES ?? UPSTREAM_FILES_DEFAULT).replace(/\/$/, "");

// ============================================
// Lock em memória (a tabela é fonte da verdade; a flag evita insert duplo)
// ============================================
let running = false;

// ============================================
// ADR-09: subset + digest canônico (idêntico ao script)
// ============================================
const CATALOG_KEY =
  /^(?:pt|es)_(?:categories|musics|hymnal|hymnal_\d+|bible_book|bible_version)$|^music_\d+$|^album_\d+$|^config$/;

export type ManifestEntry = {
  file: string;
  table: string;
  path: string;
  hash: string;
};

export function parseManifest(raw: string): ManifestEntry[] {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    throw new Error("manifest invalido: JSON ilegivel");
  }
  if (!Array.isArray(m) || m.length === 0)
    throw new Error("manifest invalido: nao e lista nao-vazia");
  const seen = new Set<string>();
  const out: ManifestEntry[] = [];
  for (const e of m) {
    if (typeof e !== "object" || e === null)
      throw new Error("manifest invalido: entry nao e objeto");
    const { file, hash, table, path } = e as Record<string, unknown>;
    if (typeof file !== "string" || typeof hash !== "string")
      throw new Error("manifest invalido: file/hash nao sao strings");
    if (typeof table !== "string" || typeof path !== "string")
      throw new Error("manifest invalido: table/path nao sao strings");
    if (!file.endsWith(".json"))
      throw new Error(`manifest invalido: file nao termina em .json: ${file}`);
    const hasCtrl = [...file].some((ch) => ch.charCodeAt(0) < 32);
    if (/[\\/]|^\.\./.test(file) || hasCtrl)
      throw new Error(`manifest invalido: file inseguro`);
    if (!/^[a-f0-9]{32}$/.test(hash))
      throw new Error(`manifest invalido: hash nao e md5: ${file}`);
    if (seen.has(file))
      throw new Error(`manifest invalido: file duplicado: ${file}`);
    seen.add(file);
    out.push({ file, hash, table, path });
  }
  return out;
}

export function catalogSubset(
  manifest: ManifestEntry[],
): { file: string; hash: string }[] {
  const subset = manifest
    .filter((e) => CATALOG_KEY.test(e.file.replace(/\.json$/, "")))
    .map((e) => ({ file: e.file, hash: e.hash }));
  if (subset.length === 0)
    throw new Error("manifest invalido: subset catalog vazio");
  return subset;
}

export function manifestDigest(
  subset: { file: string; hash: string }[],
): string {
  const lines = subset
    .slice()
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .map((e) => `${e.file}\t${e.hash}\n`)
    .join("");
  return createHash("sha256").update(lines, "utf8").digest("hex");
}

// ============================================
// Estado schema 2 (idêntico ao script)
// ============================================
function readAppliedDigest(): string | null {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE(), "utf8")) as {
      schema?: number;
      artifact?: string;
      manifestDigest?: string;
    };
    if (s.schema === 2 && s.artifact === "catalog")
      return s.manifestDigest ?? null;
  } catch {}
  return null;
}

function writeState(digest: string, applied: boolean): void {
  const now = Date.now();
  const prev = (() => {
    try {
      return JSON.parse(readFileSync(STATE_FILE(), "utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      return {};
    }
  })();
  const s = {
    ...prev,
    schema: 2,
    artifact: "catalog",
    manifestDigest: digest,
    checkedAtEpochMs: now,
    appliedAtEpochMs: applied ? now : ((prev.appliedAtEpochMs as number) ?? 0),
  };
  mkdirSync(dirname(STATE_FILE()), { recursive: true });
  writeFileSync(`${STATE_FILE()}.tmp`, JSON.stringify(s));
  renameSync(`${STATE_FILE()}.tmp`, STATE_FILE());
}

// ============================================
// ADR-10: validação do ZIP (yauzl) antes de qualquer aplicação
// ============================================
export type BundleEntry = { name: string; data: Buffer };

export async function extractBundle(zipBytes: Buffer): Promise<BundleEntry[]> {
  const { default: yauzl } = await import("yauzl");
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(
      zipBytes,
      { lazyEntries: true, autoClose: true },
      (err: unknown, zipfile: any) => {
        if (err || !zipfile) {
          reject(new Error("zip corrompido/ilegivel"));
          return;
        }
        const entries: BundleEntry[] = [];
        zipfile.readEntry();
        zipfile.on("entry", (entry: any) => {
          if (/\/$/.test(entry.fileName)) {
            zipfile.readEntry();
            return;
          }
          zipfile.openReadStream(entry, (e2: unknown, readStream: any) => {
            if (e2 || !readStream) {
              reject(new Error("entrada zip ilegivel"));
              return;
            }
            const chunks: Buffer[] = [];
            readStream.on("data", (c: Buffer) => chunks.push(c));
            readStream.on("end", () => {
              entries.push({
                name: entry.fileName,
                data: Buffer.concat(chunks),
              });
              zipfile.readEntry();
            });
            readStream.on("error", () =>
              reject(new Error("entrada zip ilegivel")),
            );
          });
        });
        zipfile.on("end", () => resolve(entries));
        zipfile.on("error", () => reject(new Error("zip corrompido")));
      },
    );
  });
}

export function validateBundle(
  entries: BundleEntry[],
  subset: { file: string; hash: string }[],
): { idx: Record<string, string | number>; byName: Map<string, Buffer> } {
  const byName = new Map(entries.map((e) => [e.name, e.data]));
  for (const name of byName.keys()) {
    if (
      name.startsWith("/") ||
      name.split("/").includes("..") ||
      name.includes("\\")
    )
      throw new Error("caminho inseguro no zip");
  }
  const idxRaw = byName.get("_bundle_manifest.json");
  if (!idxRaw) throw new Error("_bundle_manifest ausente no zip");
  const idx = JSON.parse(idxRaw.toString("utf8")) as Record<
    string,
    string | number
  >;
  if (idx.kind !== "catalog" || idx.schema_version !== 1)
    throw new Error("_bundle_manifest inesperado");
  for (const [name, data] of byName) {
    if (name === "_bundle_manifest.json") continue;
    if (!name.endsWith(".json"))
      throw new Error(`entrada nao-JSON no zip: ${name}`);
    JSON.parse(data.toString("utf8"));
  }
  for (const f of subset) {
    const data = byName.get(f.file);
    if (!data)
      throw new Error(`bundle incompleto: entry do subset ausente: ${f.file}`);
    const actual = createHash("md5").update(data).digest("hex");
    if (actual !== f.hash)
      throw new Error(`congruencia MD5 falhou para ${f.file}: bundle invalido`);
  }
  for (const k of ["pt_categories.json", "pt_musics.json", "config.json"]) {
    if (!byName.has(k)) throw new Error(`chave essencial ausente: ${k}`);
  }
  return { idx, byName };
}

// ============================================
// Aplicação atômica staging+move (idêntico ao script)
// ============================================
function applyBundleRaw(byName: Map<string, Buffer>): void {
  const ts = new Date()
    .toISOString()
    .replace(/[:T]/g, "-")
    .replace(/\..+/, "")
    .replaceAll("_", "_");
  const stage = join(dirname(RAW_DIR()), `.raw_stage_${ts}`);
  const old = join(dirname(RAW_DIR()), `.raw_old_${ts}`);
  mkdirSync(stage, { recursive: true });
  for (const [name, data] of byName) {
    const dest = join(stage, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  }
  if (existsSync(RAW_DIR())) renameSync(RAW_DIR(), old);
  renameSync(stage, RAW_DIR());
  if (existsSync(old)) rmSync(old, { recursive: true, force: true });
}

// ============================================
// ADR-11 (SPEC v1.1.0): aplicação ADITIVA do bundle no DB vivo.
// ZERO DELETE de linhas de catálogo existentes: INSERT OR IGNORE por chave
// natural + preenchimento de campos NULL. Idempotente (2ª aplicação = 0
// inserts). Rebuild integral fica restrito ao cold start (import-upstream).
// ============================================

export function applyCatalogUpsert(byName: Map<string, Buffer>): {
  categories: number;
  musics: number;
  files: number;
  inserted: {
    categories: number;
    albums: number;
    musics: number;
    albums_musics: number;
    categories_albums: number;
    lyrics: number;
    files: number;
  };
} {
  const load = (name: string): any =>
    JSON.parse((byName.get(name) as Buffer).toString("utf8"));
  const parseFilePath = (p: string) => {
    const i = p.lastIndexOf("/");
    return i === -1
      ? { dir: "/", file_name: p }
      : { dir: p.substring(0, i), file_name: p.substring(i + 1) };
  };
  mkdirSync(dirname(DB_PATH()), { recursive: true });
  // aplicação no DB VIVO (sem tmp+rename): não há window destrutiva, o
  // acréscimo roda em transação e readers continuam servindo o DB atual.
  const db = new Database(DB_PATH());
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const migDir = [
    join(process.cwd(), "src", "db", "migrations"),
    join(process.cwd(), "db", "migrations"),
  ].find((d) => existsSync(d));
  const hasCatalog =
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='musics'",
      )
      .get() !== undefined;
  if (!hasCatalog && migDir) runMigrationsOn(db, migDir);
  const inserted = {
    categories: 0,
    albums: 0,
    albums_image_linked: 0,
    musics: 0,
    albums_musics: 0,
    categories_albums: 0,
    lyrics: 0,
    files: 0,
  };
  try {
    db.exec("BEGIN");
    // D17 (SPEC sync-fixes v1.1.1): NULL-fill — só preenche id_file_image NULL (ADR-11)
    const linkAlbumImage = db.prepare(
      "UPDATE albums SET id_file_image=(SELECT id_file FROM files WHERE url=?) WHERE id_album=? AND id_file_image IS NULL AND (SELECT id_file FROM files WHERE url=?) IS NOT NULL",
    );
    const insertCat = db.prepare(
      `INSERT OR IGNORE INTO categories (id_category, name, slug, "order", type, id_language) VALUES (?,?,?,?,'collection',?)`,
    );
    const insertAlbum = db.prepare(
      "INSERT OR IGNORE INTO albums (id_album, name, id_file_image, color, id_language) VALUES (?,?,NULL,?,?)",
    );
    const insertCatAlbum = db.prepare(
      `INSERT OR IGNORE INTO categories_albums (id_category, id_album, name, "order", id_language) VALUES (?,?,?,?,?)`,
    );
    const insertFile = db.prepare(
      "INSERT OR IGNORE INTO files (name, path, type, url, size, dir, file_name) VALUES (?,?,?, ?,0,?,?)",
    );
    db.prepare(
      "INSERT OR IGNORE INTO languages (id_language, name) VALUES ('pt','Portugues'),('es','Espanol'),('en','English')",
    ).run();
    // categorias + álbuns (pt) — aditivo: seeds locais (ex.: 016 kids) ficam
    const cats: any[] = load("pt_categories.json");
    for (const cat of cats) {
      inserted.categories += insertCat.run(
        cat.id_category,
        cat.name,
        cat.slug ?? null,
        cat.order ?? 0,
        "pt",
      ).changes;
      for (const alb of (cat.albums ?? []) as any[]) {
        if (alb.url_image) {
          const { dir, file_name } = parseFilePath(alb.url_image);
          inserted.files += insertFile.run(
            file_name,
            alb.url_image,
            "image",
            alb.url_image,
            dir,
            file_name,
          ).changes;
        }
        inserted.albums += insertAlbum.run(
          alb.id_album,
          alb.name,
          alb.color ?? "#000000",
          "pt",
        ).changes;
        // D17: NULL-fill da capa do álbum (fonte 1: pt_categories) — ADR-11: nunca sobrescreve
        if (alb.url_image) {
          inserted.albums_image_linked += linkAlbumImage.run(
            alb.url_image,
            alb.id_album,
            alb.url_image,
          ).changes;
        }
        inserted.categories_albums += insertCatAlbum.run(
          cat.id_category,
          alb.id_album,
          alb.subtitle ?? null,
          alb.order ?? 0,
          "pt",
        ).changes;
      }
    }
    // músicas (pt) com letra + albums pivot — aditivo.
    // ADR-11/trap: detail music_{id}.json é AUTORITATIVO sobre lyrics; a
    // letra simples do pt_musics.json só entra se o detail NÃO está no
    // bundle E a música não tem lyrics (senão duplica).
    const detailKeys = [...byName.keys()].filter((k) =>
      /^music_\d+\.json$/.test(k),
    );
    const detailFor = new Set(
      detailKeys.map((k) => Number(k.replace(/^music_|\.json$/g, ""))),
    );
    const musics: any[] = load("pt_musics.json");
    const insertMusic = db.prepare(
      "INSERT OR IGNORE INTO musics (id_music, name, id_file_image, id_file_music, id_file_instrumental_music, id_language) VALUES (?,?,NULL,NULL,NULL,?)",
    );
    const ensureAlbum = db.prepare(
      "INSERT OR IGNORE INTO albums (id_album, name, id_file_image, color, id_language) VALUES (?,?,NULL,'#000000',?)",
    );
    const insertAlbumMusic = db.prepare(
      `INSERT OR IGNORE INTO albums_musics (id_album, id_music, track, id_language) VALUES (?,?,?,?)`,
    );
    const insertLyric = db.prepare(
      `INSERT OR IGNORE INTO lyrics (id_music, lyric, aux_lyric, id_file_image, time, instrumental_time, show_slide, "order", id_language) VALUES (?,?,NULL,NULL,'00:00:00','00:00:00',1,1,?)`,
    );
    const hasLyricFor = db.prepare(
      "SELECT 1 FROM lyrics WHERE id_music=? LIMIT 1",
    );
    for (const m of musics) {
      inserted.musics += insertMusic.run(m.id_music, m.name, "pt").changes;
      for (const alb of (m.albums ?? []) as any[]) {
        const id = typeof alb === "number" ? alb : alb.id_album;
        if (!id) continue;
        inserted.albums += ensureAlbum.run(
          id,
          typeof alb === "number" ? `Album ${id}` : (alb.name ?? `Album ${id}`),
          "pt",
        ).changes;
        inserted.albums_musics += insertAlbumMusic.run(
          id,
          m.id_music,
          alb?.pivot?.track ?? alb?.track ?? null,
          "pt",
        ).changes;
      }
      if (
        m.lyric &&
        !detailFor.has(m.id_music) &&
        !hasLyricFor.get(m.id_music)
      ) {
        inserted.lyrics += insertLyric.run(m.id_music, m.lyric, "pt").changes;
      }
    }
    const insertDetailedLyric = db.prepare(
      `INSERT OR IGNORE INTO lyrics (id_lyric, id_music, lyric, aux_lyric, id_file_image, time, instrumental_time, show_slide, "order", id_language) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    // RF-A5: UPDATE só preenche NULL — nunca sobrescreve dado existente
    const updateMusicFiles = db.prepare(
      "UPDATE musics SET id_file_image=COALESCE(id_file_image,?), id_file_music=COALESCE(id_file_music,?), id_file_instrumental_music=COALESCE(id_file_instrumental_music,?) WHERE id_music=?",
    );
    const updateTrack = db.prepare(
      "UPDATE albums_musics SET track=? WHERE id_album=? AND id_music=? AND track IS NULL",
    );
    const findFile = db.prepare("SELECT id_file FROM files WHERE url=?");
    for (const k of detailKeys) {
      const d = load(k);
      const idMusic = Number(k.replace(/^music_|\.json$/g, ""));
      const ids: (number | null)[] = [null, null, null];
      const mkFile = (
        url: string | undefined,
        type: "image" | "audio",
        duration: number | null,
        i: number,
      ) => {
        if (!url) return;
        const ex = findFile.get(url) as { id_file: number } | undefined;
        if (ex) {
          ids[i] = ex.id_file;
          return;
        }
        const { dir, file_name } = parseFilePath(url);
        const r = db
          .prepare(
            "INSERT OR IGNORE INTO files (name, path, type, url, size, dir, file_name, duration, image_position) VALUES (?,?,?, ?,0,?,?,?,NULL)",
          )
          .run(file_name, url, type, url, dir, file_name, duration);
        // findFile acima garante url inédita (UNIQUE em files.url): o INSERT sempre insere
        ids[i] = Number(r.lastInsertRowid);
        inserted.files += r.changes;
      };
      mkFile(d.url_image, "image", null, 0);
      mkFile(d.url_music, "audio", d.duration ?? null, 1);
      mkFile(
        d.url_instrumental_music,
        "audio",
        d.instrumental_duration ?? null,
        2,
      );
      updateMusicFiles.run(ids[0], ids[1], ids[2], idMusic);
      if (
        Array.isArray(d.lyric) &&
        d.lyric.length > 0 &&
        !hasLyricFor.get(idMusic)
      ) {
        for (const ly of d.lyric) {
          let lfid: number | null = null;
          if (ly.url_image) {
            const ex = findFile.get(ly.url_image) as
              | { id_file: number }
              | undefined;
            if (ex) lfid = ex.id_file;
            else {
              const { dir, file_name } = parseFilePath(ly.url_image);
              const r = insertFile.run(
                file_name,
                ly.url_image,
                "image",
                ly.url_image,
                dir,
                file_name,
              );
              inserted.files += r.changes;
              // findFile acima garante url inédita: o INSERT sempre insere
              lfid = Number(r.lastInsertRowid);
            }
          }
          inserted.lyrics += insertDetailedLyric.run(
            ly.id_lyric ?? null,
            idMusic,
            ly.lyric ?? "",
            ly.aux_lyric ?? null,
            lfid,
            ly.time ?? "00:00:00",
            ly.instrumental_time ?? "00:00:00",
            ly.show_slide ? 1 : 0,
            ly.order ?? 0,
            "pt",
          ).changes;
        }
      }
    }
    const albumKeys = [...byName.keys()].filter((k) =>
      /^album_\d+\.json$/.test(k),
    );
    const ensureAlbumDetail = db.prepare(
      "INSERT OR IGNORE INTO albums (id_album, name, id_file_image, color, id_language) VALUES (?,?,NULL,'#000000','pt')",
    );
    for (const k of albumKeys) {
      const d = load(k);
      const idAlbum = Number(k.replace(/^album_|\.json$/g, ""));
      // D17 fonte 2: capa do detail album_{id}.json (fill-missing); álbum garantido antes do link
      inserted.albums += ensureAlbumDetail.run(
        idAlbum,
        d.name ?? `Album ${idAlbum}`,
      ).changes;
      if (d.url_image) {
        // o file da capa precisa existir antes do link (mesmo insert da fonte 1)
        const { dir, file_name } = parseFilePath(d.url_image);
        inserted.files += insertFile.run(
          file_name,
          d.url_image,
          "image",
          d.url_image,
          dir,
          file_name,
        ).changes;
        inserted.albums_image_linked += linkAlbumImage.run(
          d.url_image,
          idAlbum,
          d.url_image,
        ).changes;
      }
      for (const m of (d.musics ?? []) as any[]) {
        // trap 4: detail album é upsert do pivot, não UPDATE cru — cria o
        // vínculo se o par (album, música) não veio no pt_musics.json
        inserted.albums += ensureAlbumDetail.run(
          idAlbum,
          d.name ?? `Album ${idAlbum}`,
        ).changes;
        inserted.albums_musics += insertAlbumMusic.run(
          idAlbum,
          m.id_music,
          m.track ?? null,
          "pt",
        ).changes;
        updateTrack.run(m.track ?? null, idAlbum, m.id_music);
      }
    }
    db.exec("COMMIT");
    const counts = (t: string) =>
      (db.prepare(`SELECT count(*) c FROM ${t}`).get() as { c: number }).c;
    return {
      categories: counts("categories"),
      musics: counts("musics"),
      files: counts("files"),
      inserted,
    };
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw e;
  } finally {
    db.close();
  }
}

// ============================================
// Fase de mídia (D4: não-bloqueante, guards SEC-143)
// ============================================

export type MediaResult = {
  media_checked: number;
  media_downloaded: number;
  media_skip: number;
  media_fail: number;
  media_ok: boolean;
};

async function mirrorMedia(mediaDir: string): Promise<MediaResult> {
  const res: MediaResult = {
    media_checked: 0,
    media_downloaded: 0,
    media_skip: 0,
    media_fail: 0,
    media_ok: true,
  };
  const cap = mediaCap();
  let db: Database.Database | null = null;
  try {
    db = new Database(DB_PATH(), { readonly: true });
    // D19: novos primeiro (id_file DESC) — o single recém-publicado entra no run que o traz
    const urls = (
      db
        .prepare(
          "SELECT url FROM files WHERE url IS NOT NULL GROUP BY url ORDER BY MAX(id_file) DESC",
        )
        .all() as { url: string }[]
    ).map((r) => r.url);
    mkdirSync(mediaDir, { recursive: true });
    let processed = 0;
    for (const url of urls) {
      if (processed >= cap) break;
      // D19: allowlist única com o /file (mirrorablePath)
      const rel = urlPath(url);
      if (!mirrorablePath(rel)) continue;
      res.media_checked++;
      const dest = join(mediaDir, rel);
      if (existsSync(dest)) {
        res.media_skip++;
        continue;
      }
      processed++;
      try {
        // D18: URL absoluta → própria URL; relativa → UPSTREAM_FILES
        const target = /^https?:\/\//i.test(url)
          ? url
          : `${upstreamFiles()}/${rel}`;
        const rsp = await fetch(target, {
          signal: AbortSignal.timeout(MIRROR_FETCH_TIMEOUT_MS()),
        });
        if (!rsp.ok) throw new Error(`status ${rsp.status}`);
        const buf = Buffer.from(await rsp.arrayBuffer());
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(`${dest}.tmp`, buf);
        renameSync(`${dest}.tmp`, dest);
        res.media_downloaded++;
      } catch {
        res.media_fail++;
        try {
          rmSync(`${dest}.tmp`, { force: true });
        } catch {}
      }
    }
  } catch {
    res.media_ok = false;
  } finally {
    db?.close();
  }
  res.media_ok = res.media_fail === 0;
  return res;
}

/** pathname sem host e sem barras iniciais — layout idêntico ao que o /file grava */
function urlPath(url: string): string {
  if (/^https?:\/\//i.test(url))
    return new URL(url).pathname.replace(/^\/+/, "");
  return url.replace(/^\/+/, "");
}

// ============================================
// Run
// ============================================
export type RunResult = {
  run_id: number;
  trigger: "manual" | "cron";
  status: "running" | "completed" | "failed";
  started_by: string | null;
  started_at: string;
  finished_at?: string;
  phase?: "catalog" | "media";
  manifest_digest?: string | null;
  result?: Record<string, unknown> | null;
  error?: string | null;
};

function sanitizeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/\/[^\s"']*/g, "[path]").slice(0, 500);
}

export function beginSyncRun(
  startedBy: string,
):
  | { runId: number; startedAt: string }
  | { conflict: { runId: number; startedBy: string; startedAt: string } } {
  const db = getDbForRuns();
  try {
    const active = db
      .prepare(
        "SELECT id, started_by, started_at FROM sync_runs WHERE status='running' ORDER BY id DESC LIMIT 1",
      )
      .get() as
      | { id: number; started_by: string; started_at: string }
      | undefined;
    if (active)
      return {
        conflict: {
          runId: active.id,
          startedBy: active.started_by ?? "cron",
          startedAt: active.started_at,
        },
      };
    const startedAt = new Date().toISOString();
    const r = db
      .prepare(
        "INSERT INTO sync_runs (trigger_type, started_by, status, started_at, phase) VALUES ('manual', ?, 'running', ?, 'catalog')",
      )
      .run(startedBy, startedAt);
    return { runId: Number(r.lastInsertRowid), startedAt };
  } finally {
    db.close();
  }
}

function getDbForRuns(): Database.Database {
  mkdirSync(dirname(DB_PATH()), { recursive: true });
  const db = new Database(DB_PATH());
  // migrations são idempotentes mas custam ~1s por chamada (45 arquivos) e o
  // poll de status chama isto a cada 100ms — só aplicar quando sync_runs falta.
  const hasTable =
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sync_runs'",
      )
      .get() !== undefined;
  if (!hasTable) {
    const migDir = [
      join(process.cwd(), "src", "db", "migrations"),
      join(process.cwd(), "db", "migrations"),
    ].find((d) => existsSync(d));
    if (migDir) runMigrationsOn(db, migDir);
  }
  return db;
}

export function isRunning(): boolean {
  const db = getDbForRuns();
  try {
    return (
      db
        .prepare("SELECT 1 FROM sync_runs WHERE status='running' LIMIT 1")
        .get() !== undefined
    );
  } finally {
    db.close();
  }
}

export async function executeSyncRun(
  runId: number,
  fetcher: (url: string) => Promise<Response> = fetchUpstream,
): Promise<RunResult> {
  const db = getDbForRuns();
  const finish = (
    status: "completed" | "failed",
    result: Record<string, unknown>,
    error: string | null,
    digest: string | null,
    phase: "catalog" | "media" | null,
  ) => {
    // ADR-11/trap 6: sem rename do DB vivo não há SQLITE_READONLY_DBMOVED —
    // write direto, sem retry com conexão nova.
    db.prepare(
      "UPDATE sync_runs SET status=?, finished_at=?, result=?, error=?, manifest_digest=?, phase=? WHERE id=?",
    ).run(
      status,
      new Date().toISOString(),
      JSON.stringify(result),
      error,
      digest,
      phase,
      runId,
    );
  };
  let requests = 0;
  let applied = false;
  let digest: string | null = null;
  try {
    // request 1: manifest
    const res = await fetcher(`${upstreamApi()}/db/manifest`);
    requests++;
    if (!res.ok) throw new Error(`manifest indisponivel (${res.status})`);
    const manifest = parseManifest(await res.text());
    const subset = catalogSubset(manifest);
    digest = manifestDigest(subset);
    const appliedDigest = readAppliedDigest();
    if (appliedDigest === digest) {
      writeState(digest, false);
      const media = await mirrorMedia(getMediaDir());
      finish(
        "completed",
        { requests, applied, ...media },
        null,
        digest,
        media.media_ok ? null : "media",
      );
      return {
        run_id: runId,
        trigger: "manual",
        status: "completed",
        started_by: null,
        started_at: "",
        manifest_digest: digest,
        result: { requests, applied, ...media },
      };
    }
    // request 2: bundle
    const zipRes = await fetcher(`${upstreamApi()}/db/catalog-bundle`);
    requests++;
    if (!zipRes.ok)
      throw new Error(`catalog-bundle indisponivel (${zipRes.status})`);
    const entries = await extractBundle(
      Buffer.from(await zipRes.arrayBuffer()),
    );
    const { byName } = validateBundle(entries, subset);
    applyBundleRaw(byName);
    applied = true;
    // ADR-11/trap 5: snapshot PRÉ-aplicação (pós-aplicação é inútil para
    // rollback; pós-BEGIN é tarde) — o DB vivo não é mais trocado por rename.
    if (DB_PATH() !== ":memory:") {
      mkdirSync(SNAPSHOTS_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:T]/g, "");
      if (existsSync(DB_PATH())) {
        copyFileSync(DB_PATH(), join(SNAPSHOTS_DIR, `catalog_${stamp}.db`));
        const snaps = readdirSync(SNAPSHOTS_DIR)
          .filter((f) => f.endsWith(".db"))
          .sort();
        for (const old of snaps.slice(
          0,
          Math.max(0, snaps.length - MAX_SNAPSHOTS),
        ))
          rmSync(join(SNAPSHOTS_DIR, old), { force: true });
      }
    }
    // ADR-11: aplicação aditiva no DB vivo — zero DELETE de catálogo
    const upsert = applyCatalogUpsert(byName);
    writeState(digest, true);
    // fase mídia
    const media = await mirrorMedia(getMediaDir());
    finish(
      "completed",
      { requests, applied, inserted: upsert.inserted, ...media },
      null,
      digest,
      media.media_ok ? null : "media",
    );
    return {
      run_id: runId,
      trigger: "manual",
      status: "completed",
      started_by: null,
      started_at: "",
      manifest_digest: digest,
      result: { requests, applied, inserted: upsert.inserted, ...media },
    };
  } catch (e) {
    finish("failed", { requests, applied }, sanitizeError(e), digest, null);
    return {
      run_id: runId,
      trigger: "manual",
      status: "failed",
      started_by: null,
      started_at: "",
      error: sanitizeError(e),
    };
  } finally {
    db.close();
    running = false;
  }
}

export function triggerSyncRun(
  startedBy: string,
):
  | { runId: number; startedAt: string }
  | { conflict: { runId: number; startedBy: string; startedAt: string } } {
  if (running) {
    const c = beginSyncRun(startedBy);
    if ("conflict" in c) return c;
  }
  const begun = beginSyncRun(startedBy);
  if ("conflict" in begun) return begun;
  running = true;
  void executeSyncRun(begun.runId).catch((e) =>
    console.error("[sync] erro inesperado:", e),
  );
  return { runId: begun.runId, startedAt: begun.startedAt };
}

export function recoverOrphanRuns(): number {
  const db = getDbForRuns();
  try {
    const r = db
      .prepare(
        "UPDATE sync_runs SET status='failed', error='interrompido por restart' WHERE status='running'",
      )
      .run();
    return Number(r.changes);
  } finally {
    db.close();
  }
}

export function getSyncStatus(): {
  current: RunResult | null;
  history: RunResult[];
} {
  const db = getDbForRuns();
  try {
    const rowToRun = (r: any): RunResult => ({
      run_id: r.id,
      trigger: r.trigger_type,
      status: r.status,
      started_by: r.started_by,
      started_at: r.started_at,
      finished_at: r.finished_at ?? undefined,
      phase: r.phase ?? undefined,
      manifest_digest: r.manifest_digest ?? undefined,
      result: r.result ? JSON.parse(r.result) : null,
      error: r.error ?? undefined,
    });
    const history = (
      db
        .prepare("SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 10")
        .all() as any[]
    ).map(rowToRun);
    const current = history[0] ?? null;
    return { current, history: history.slice(0, 10) };
  } finally {
    db.close();
  }
}

export function _resetLockForTest(): void {
  running = false;
}
