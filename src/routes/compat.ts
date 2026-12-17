import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { getDb } from "../db/connection.js";

/**
 * Normaliza path de arquivo vindo de files.url: SEMPRE com barra inicial.
 * Caso real (05/12/2026): coletâneas personalizadas gravadas com
 * 'covers/dinheiro.jpg' (sem barra) — o app montava '.../filecovers/...'
 * e 404ava capa/áudio. Normalização na emissão blinda qualquer row futura.
 */
export function fileUrl(u: unknown): string | null {
  if (typeof u !== "string" || !u) return u ? String(u) : null;
  if (u.startsWith("/") || /^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return u;
  return `/${u}`;
}

import { resolveBibleCacheDir } from "../lib/bibleCacheDir.js";
import {
  MULTILINGUE_LANGS,
  multilingueLangForVersion,
  readBibleCatalogFile,
  readBibleChapterEntry,
  tarballStamp,
} from "../lib/bibleTarball.js";
import {
  contentEtag,
  isNotModified,
  validatorHeaders,
} from "../lib/fileValidators.js";
import { importMusicById, ON_MISS_ENABLED } from "../lib/importMusicOnMiss.js";
import { getMediaDir } from "../lib/mediaDir.js";
import {
  escapesMediaDir,
  localOnlyMediaPath,
  mirrorablePath,
  NegativeCache,
  Semaphore,
} from "../lib/mirrorGuard.js";
import { fetchUpstream, UpstreamError } from "../lib/upstream.js";
import {
  type CustomAuthEnv,
  optionalAuth,
} from "../v1/custom/auth.middleware.js";
import { firebaseAuth } from "../v1/custom/firebase-auth.middleware.js";

import { isPublicMemberAvatar } from "../v1/custom/members.service.js";

export const compatRoutes = new Hono<CustomAuthEnv>();

compatRoutes.use("/file/custom/*", optionalAuth);
compatRoutes.use("/file/custom/*", firebaseAuth);

const UPSTREAM = process.env.UPSTREAM_API ?? "https://api.louvorja.workers.dev";

// Versões ES do ecossistema LouvorJA (mesmos ids da prod). Usadas como
// fallback quando bible_versions ainda não tem linhas language='es'.
const ES_BIBLE_VERSIONS_FALLBACK = [
  {
    id_bible_version: 12,
    name: "Las Sagradas Escrituras",
    abbreviation: "SEV",
  },
  { id_bible_version: 10, name: "Reina-Valera", abbreviation: "RV" },
  { id_bible_version: 11, name: "Reino-Valera 1989", abbreviation: "RVA" },
];

const VERSION_ABBREVIATION_BY_NAME: Array<{ match: RegExp; abbr: string }> = [
  { match: /nova\s+almeida\s+atualizada/i, abbr: "NAA" },
  { match: /almeida\s+corrigida\s+e\s+revisada\s+fiel/i, abbr: "ACRF" },
  { match: /almeida\s+corrigida\s+e\s+fiel/i, abbr: "ACF" },
  { match: /almeida\s+revisada\s+imprensa/i, abbr: "ARIB" },
  { match: /almeida\s+revista\s+e\s+atualizada/i, abbr: "ARA" },
  { match: /almeida\s+revista\s+e\s+corrigida/i, abbr: "ARC" },
  { match: /king\s+james\s+atualizada/i, abbr: "KJA" },
  { match: /nova\s+vers[aã]o\s+internacional/i, abbr: "NVI" },
  { match: /nova\s+vers[aã]o\s+transformadora/i, abbr: "NVT" },
  {
    match: /nova\s+tradu[cç][aã]o\s+na\s+linguagem\s+de\s+hoje/i,
    abbr: "NTLH",
  },
  { match: /sagradas\s+escrituras/i, abbr: "SEV" },
  { match: /reina[-\s]?valera\s*1989/i, abbr: "RVA" },
  { match: /reina[-\s]?valera/i, abbr: "RV" },
];

function cleanCatalogText(value: unknown): string {
  if (value == null) return "";
  const text = String(value).trim();
  if (
    !text ||
    text.toLowerCase() === "null" ||
    text.toLowerCase() === "undefined"
  ) {
    return "";
  }
  return text;
}

export function resolveVersionAbbreviation(
  abbreviation: unknown,
  name: unknown,
  versionId?: unknown,
): string {
  const fromField = cleanCatalogText(abbreviation);
  if (fromField) return fromField;

  const versionName = cleanCatalogText(name);
  for (const entry of VERSION_ABBREVIATION_BY_NAME) {
    if (entry.match.test(versionName)) return entry.abbr;
  }

  const idText = cleanCatalogText(versionId);
  if (/^[a-z]{2,6}$/i.test(idText)) return idText.toUpperCase();
  return "";
}

function withVersionAbbreviation<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    abbreviation: resolveVersionAbbreviation(
      row.abbreviation,
      row.name,
      row.id_bible_version,
    ),
  };
}

// Fallback de es_bible_book: extrai os nomes do próprio upstream da prod
// (1 request, cacheado em bible_cache/es_bible_book.json). Espelha o
// contrato da prod (ids 67-132).
let esBookFallbackCache: unknown = null;
async function serveEsBibleBookFallback(c: any) {
  if (esBookFallbackCache) return c.json(esBookFallbackCache);
  try {
    const res = await fetchUpstream(`${UPSTREAM}/json_db/es_bible_book`);
    const data = JSON.parse(await res.text());
    esBookFallbackCache = data;
    return c.json(data);
  } catch {
    return c.json({ error: "Arquivo nao encontrado!" }, 404);
  }
}

// ==============================================
// GET /json_db — manifest de arquivos disponiveis
// ==============================================
compatRoutes.get("/json_db", (c) => {
  // Servir manifest estatico baseado nos dados que temos
  return c.json([
    {
      file: "config.json",
      table: "config",
      path: "/db/config",
      hash: "static",
    },
    {
      file: "pt_categories.json",
      table: "pt_categories",
      path: "/db/pt_categories",
      hash: "static",
    },
    {
      file: "pt_musics.json",
      table: "pt_musics",
      path: "/db/pt_musics",
      hash: "static",
    },
    {
      file: "pt_hymnal.json",
      table: "pt_hymnal",
      path: "/db/pt_hymnal",
      hash: "static",
    },
    {
      file: "pt_hymnal_1996.json",
      table: "pt_hymnal_1996",
      path: "/db/pt_hymnal_1996",
      hash: "static",
    },
    {
      file: "pt_bible_book.json",
      table: "pt_bible_book",
      path: "/db/pt_bible_book",
      hash: "static",
    },
    {
      file: "pt_bible_version.json",
      table: "pt_bible_version",
      path: "/db/pt_bible_version",
      hash: "static",
    },
    {
      file: "es_bible_book.json",
      table: "es_bible_book",
      path: "/db/es_bible_book",
      hash: "static",
    },
    {
      file: "es_bible_version.json",
      table: "es_bible_version",
      path: "/db/es_bible_version",
      hash: "static",
    },
    ...[
      "en",
      "fr",
      "ru",
      "uk",
      "it",
      "nl",
      "pl",
      "tr",
      "ja",
      "ko",
      "zh",
      "ar",
      "hi",
    ].flatMap((lang) => [
      {
        file: `${lang}_bible_book.json`,
        table: `${lang}_bible_book`,
        path: `/db/${lang}_bible_book`,
        hash: "static",
      },
      {
        file: `${lang}_bible_version.json`,
        table: `${lang}_bible_version`,
        path: `/db/${lang}_bible_version`,
        hash: "static",
      },
    ]),
  ]);
});

// ==============================================
// GET /json_db/:file — router generico que faz parse do filename
// ==============================================
// Idiomas da Bíblia multilíngue (migration 040, ebible-to-piano).
// pt/es têm tratamento legacy (fallbacks do ecossistema); os demais são
// servidos direto do banco após a migration.
const BIBLE_LANGS = "pt|es|en|fr|ru|uk|it|nl|pl|tr|ja|ko|zh|ar|hi";

// Listas do catálogo cujo GET monta um JSON pesado a partir do banco.
const JSON_DB_LIST_RE = new RegExp(
  `^(${BIBLE_LANGS})_(musics|categories|hymnal|hymnal_1996|bible_book|bible_version)$`,
);

compatRoutes.get("/json_db/:file", async (c) => {
  const file = c.req.param("file");

  // HEAD das listas responde na hora: o teste de conexão dos apps
  // (ApiStatusBanner) faz HEAD /json_db/pt_musics a cada 15 s, e o Hono
  // atende HEAD com este handler — a lista inteira era montada (≈1–2,5 s
  // de SQLite síncrono, travando a API) só para ser descartada.
  if (c.req.method === "HEAD" && JSON_DB_LIST_RE.test(file)) {
    return c.body(null, 200, {
      "Content-Type": "application/json; charset=UTF-8",
    });
  }

  const db = getDb();

  // config
  if (file === "config") {
    return c.json({
      datetime: new Date().toISOString().slice(0, 19).replace("T", " "),
      latest_updated: new Date().toISOString().slice(0, 19).replace("T", " "),
      version: Date.now(),
      version_number: 1,
    });
  }

  // pt_categories ou es_categories
  if (file === "pt_categories" || file === "es_categories") {
    const lang = file.split("_")[0];
    const categories = db
      .prepare(
        `SELECT id_category, name, slug, "order"
         FROM categories
         WHERE type = 'collection' AND id_language = ?
         ORDER BY "order"`,
      )
      .all(lang) as any[];

    const result = categories.map((cat) => {
      const albums = db
        .prepare(
          `SELECT al.id_album, al.name, al.color,
             fi.url as url_image,
             ca.name as subtitle, ca."order"
           FROM albums al
           INNER JOIN categories_albums ca ON ca.id_album = al.id_album
           LEFT JOIN files fi ON al.id_file_image = fi.id_file
           WHERE ca.id_category = ? AND al.id_language = ?
           ORDER BY ca."order"`,
        )
        .all(cat.id_category, lang) as any[];

      return {
        id_category: cat.id_category,
        name: cat.name,
        slug: cat.slug,
        order: cat.order,
        albums: albums.map((a) => ({
          id_album: a.id_album,
          name: a.name,
          color: a.color,
          url_image: fileUrl(a.url_image),
          subtitle: a.subtitle || "",
          order: a.order,
        })),
      };
    });

    return c.json(result);
  }

  // pt_musics ou es_musics
  if (file === "pt_musics" || file === "es_musics") {
    const lang = file.split("_")[0];
    const musics = db
      .prepare(
        `SELECT
          m.id_music, m.name,
          CASE WHEN IFNULL(m.id_file_instrumental_music, 0) > 0 THEN 1 ELSE 0 END as has_instrumental_music,
          fm.duration as duration,
          (SELECT COALESCE(GROUP_CONCAT(COALESCE(l.lyric, ''), ' '), '') FROM lyrics l WHERE l.id_music = m.id_music) as lyric,
          (SELECT GROUP_CONCAT(al.name, '|')
             FROM albums al
             INNER JOIN albums_musics am2 ON am2.id_album = al.id_album
             INNER JOIN categories_albums ca ON ca.id_album = al.id_album
             INNER JOIN categories ct ON ct.id_category = ca.id_category
             WHERE ct.type IN ('hymnal', 'collection')
               AND am2.id_music = m.id_music
             GROUP BY am2.id_music) as albums_names
        FROM musics m
        LEFT JOIN files fm ON m.id_file_music = fm.id_file
        WHERE m.id_language = ?`,
      )
      .all(lang) as any[];

    const result = musics.map((m) => {
      const albums = db
        .prepare(
          `SELECT al.id_album, al.name, MIN(ct."order") as "order", ct.type,
             am.track
           FROM albums_musics am
           INNER JOIN albums al ON al.id_album = am.id_album
           LEFT JOIN categories_albums ca ON ca.id_album = al.id_album
           LEFT JOIN categories ct ON ct.id_category = ca.id_category
           WHERE ct.type IN ('hymnal', 'collection') AND am.id_music = ?
           GROUP BY al.id_album, al.name, am.id_music, am.id_album, am.track, ct.type
           ORDER BY "order"`,
        )
        .all(m.id_music) as any[];

      return {
        id_music: m.id_music,
        name: m.name,
        has_instrumental_music: m.has_instrumental_music,
        duration: m.duration || null,
        lyric: m.lyric,
        albums_names: m.albums_names || null,
        albums: albums.map((a) => ({
          id_album: a.id_album,
          name: a.name,
          order: a.order,
          type: a.type,
          pivot: { id_music: m.id_music, id_album: a.id_album, track: a.track },
        })),
      };
    });

    return c.json(result);
  }

  // pt_hymnal ou es_hymnal
  if (file === "pt_hymnal" || file === "es_hymnal") {
    const lang = file.split("_")[0];
    const musics = db
      .prepare(
        `SELECT m.id_music, m.name, am.track,
           CASE WHEN IFNULL(m.id_file_instrumental_music, 0) > 0 THEN 1 ELSE 0 END as has_instrumental_music,
           fm.duration as duration,
           (SELECT COALESCE(GROUP_CONCAT(COALESCE(l.lyric, ''), ' '), '') FROM lyrics l WHERE l.id_music = m.id_music) as lyric
         FROM musics m
         INNER JOIN albums_musics am ON am.id_music = m.id_music
         INNER JOIN categories_albums ca ON ca.id_album = am.id_album
         INNER JOIN categories ct ON ct.id_category = ca.id_category
         LEFT JOIN files fm ON m.id_file_music = fm.id_file
         WHERE ct.slug = 'hymnal' AND m.id_language = ?
         ORDER BY am.track`,
      )
      .all(lang) as any[];

    return c.json(musics);
  }

  // pt_hymnal_1996
  if (file === "pt_hymnal_1996" || file === "es_hymnal_1996") {
    const lang = file.split("_")[0];
    const musics = db
      .prepare(
        `SELECT m.id_music, m.name, am.track,
           CASE WHEN IFNULL(m.id_file_instrumental_music, 0) > 0 THEN 1 ELSE 0 END as has_instrumental_music,
           fm.duration as duration,
           (SELECT COALESCE(GROUP_CONCAT(COALESCE(l.lyric, ''), ' '), '') FROM lyrics l WHERE l.id_music = m.id_music) as lyric
         FROM musics m
         INNER JOIN albums_musics am ON am.id_music = m.id_music
         INNER JOIN categories_albums ca ON ca.id_album = am.id_album
         INNER JOIN categories ct ON ct.id_category = ca.id_category
         LEFT JOIN files fm ON m.id_file_music = fm.id_file
         WHERE ct.slug = 'hymnal_1996' AND m.id_language = ?
         ORDER BY am.track`,
      )
      .all(lang) as any[];

    return c.json(musics);
  }

  // music_{id}
  const musicMatch = file.match(/^music_(\d+)$/);
  if (musicMatch) {
    const idMusic = parseInt(musicMatch[1], 10);
    // Fetch on-miss: se nao existe local e o upstream tem, importa e serve.
    const exists = db
      .prepare("SELECT 1 FROM musics WHERE id_music = ?")
      .get(idMusic);
    if (!exists && ON_MISS_ENABLED) {
      try {
        const imported = await importMusicById(idMusic, db);
        if (imported) return handleMusicDetail(c, db, idMusic);
      } catch {
        // upstream indisponivel: cai no 404 normal abaixo
      }
    }
    return handleMusicDetail(c, db, idMusic);
  }

  // album_{id}
  const albumMatch = file.match(/^album_(\d+)$/);
  if (albumMatch) {
    const idAlbum = parseInt(albumMatch[1], 10);
    return handleAlbumDetail(c, db, idAlbum);
  }

  // {lang}_bible_book — catálogo por idioma (15 langs, migration 040)
  const bookLangMatch = file.match(new RegExp(`^(${BIBLE_LANGS})_bible_book$`));
  if (bookLangMatch) {
    const lang = bookLangMatch[1];
    // SPEC-v2 §4.2: catálogo multi-versão do arquivo empacotado (v1 em
    // [0], livros concatenados) para os idiomas com 2ª+ versão servidos
    // por tarball. pt/es legados seguem o fluxo DB/fallback (capítulos das
    // novas versões 200/205/206 resolvem pelo MULTI_VERSION_TO_LANG).
    if (lang !== "pt" && lang !== "es") {
      const multi = readBibleCatalogFile(lang, "bible_book");
      if (multi) return c.json(JSON.parse(multi));
    }
    // pt/es legados: só os ranges v1 (id_book < 2000) — SPEC-v2 adiciona
    // livros 2000+ desses idiomas no DB (migration 041), mas a rota legada
    // não muda contrato; capítulos das versões novas resolvem pelo tarball.
    const legacyBookFilter =
      lang === "pt" || lang === "es"
        ? " AND (id_book < 2000 OR id_book > 3399)"
        : "";
    const books = db
      .prepare(
        `SELECT id_book AS id_bible_book, book_number, name, chapters, abbreviation, testament, keywords, color
         FROM bible_books WHERE id_language = ?${legacyBookFilter} ORDER BY book_number`,
      )
      .all(lang);
    // PT: resposta direta do DB (mesmo vazia — contrato do espelho).
    // ES: se o catálogo ainda não estiver populado (migration 027), usa o
    // fallback do ecossistema em vez de devolver [] (issue api#76).
    if (books.length > 0 || lang === "pt") return c.json(books);
    if (lang === "es") return await serveEsBibleBookFallback(c);
    return c.json([]); // idioma novo sem migration aplicada
  }

  // {lang}_bible_version — catálogo por idioma (15 langs, migration 040)
  const versionLangMatch = file.match(
    new RegExp(`^(${BIBLE_LANGS})_bible_version$`),
  );
  if (versionLangMatch) {
    const lang = versionLangMatch[1];
    // SPEC-v2 §4.2: catálogo multi-versão (v1 em [0]). pt/es legados
    // seguem o fluxo DB/fallback.
    if (lang !== "pt" && lang !== "es") {
      const multi = readBibleCatalogFile(lang, "bible_version");
      if (multi) return c.json(JSON.parse(multi));
    }
    // SPEC-v2: exclui apenas os ids novos (200-213) das rotas legadas;
    // ids arbitrários de terceiros (ex. '1234567' em testes) continuam.
    const legacyVerFilter =
      lang === "pt" || lang === "es"
        ? " AND (CAST(id_version AS INTEGER) < 200 OR CAST(id_version AS INTEGER) > 299)"
        : "";
    const versions = db
      .prepare(
        `SELECT id_version AS id_bible_version, name, abbreviation FROM bible_versions WHERE language = ?${legacyVerFilter} ORDER BY name`,
      )
      .all(lang)
      .map((row) => withVersionAbbreviation(row as Record<string, unknown>));
    if (versions.length > 0 || lang === "pt") return c.json(versions);
    if (lang === "es") return c.json(ES_BIBLE_VERSIONS_FALLBACK);
    return c.json([]);
  }

  // bible_{version}_{book}_{chapter} — lazy proxy
  const bibleMatch = file.match(/^bible_(\d+)_(\d+)_(\d+)$/);
  if (bibleMatch) {
    return await handleBibleChapter(c, file, bibleMatch[1]);
  }

  return c.json({ error: "Arquivo nao encontrado!" }, 404);
});

// ==============================================
// Handler: detalhe de musica
// ==============================================
function handleMusicDetail(c: any, db: any, idMusic: number) {
  const music = db
    .prepare(
      `SELECT m.id_music, m.name,
         fm.duration as duration,
         fi.duration as instrumental_duration,
         fi_img.url as url_image,
         fi_img.image_position as image_position,
         fm.url as url_music,
         fi_inst.url as url_instrumental_music
       FROM musics m
       LEFT JOIN files fi_img ON m.id_file_image = fi_img.id_file
       LEFT JOIN files fm ON m.id_file_music = fm.id_file
       LEFT JOIN files fi_inst ON m.id_file_instrumental_music = fi_inst.id_file
       LEFT JOIN files fi ON m.id_file_instrumental_music = fi.id_file
       WHERE m.id_music = ?`,
    )
    .get(idMusic);

  if (!music) return c.json({ error: "Arquivo nao encontrado!" }, 404);

  const lyrics = db
    .prepare(
      `SELECT l.id_lyric, l.id_music, l.lyric, l.aux_lyric,
         fi.url as url_image, fi.image_position as image_position,
         l.time,
         CASE WHEN l.instrumental_time = '00:00:00' THEN l.time ELSE l.instrumental_time END as instrumental_time,
         l.show_slide, l."order"
       FROM lyrics l
       LEFT JOIN files fi ON l.id_file_image = fi.id_file
       WHERE l.id_music = ?
       ORDER BY l."order" ASC`,
    )
    .all(idMusic);

  const albums = db
    .prepare(
      `SELECT al.id_album, al.name, am.track,
         fi.url as url_image,
         MIN(ct."order") as "order"
       FROM albums al
       INNER JOIN albums_musics am ON am.id_album = al.id_album
       LEFT JOIN files fi ON al.id_file_image = fi.id_file
       LEFT JOIN categories_albums ca ON ca.id_album = al.id_album
       LEFT JOIN categories ct ON ct.id_category = ca.id_category
       WHERE ct.type IN ('hymnal', 'collection') AND am.id_music = ?
       GROUP BY al.id_album, al.name, am.id_music, am.id_album, am.track
       ORDER BY "order"`,
    )
    .all(idMusic);

  return c.json({
    id_music: music.id_music,
    name: music.name,
    duration: music.duration || null,
    instrumental_duration: music.instrumental_duration || null,
    url_image: fileUrl(music.url_image),
    image_position: music.image_position ?? null,
    url_music: fileUrl(music.url_music),
    url_instrumental_music: fileUrl(music.url_instrumental_music),
    lyric: lyrics.map((l: any) => ({
      id_lyric: l.id_lyric,
      id_music: l.id_music,
      lyric: l.lyric,
      aux_lyric: l.aux_lyric,
      url_image: fileUrl(l.url_image),
      image_position: l.image_position ?? null,
      time: l.time,
      instrumental_time: l.instrumental_time,
      show_slide: l.show_slide,
      order: l.order,
    })),
    albums: albums.map((a: any) => ({
      id_album: a.id_album,
      name: a.name,
      track: a.track,
      url_image: fileUrl(a.url_image),
      order: a.order,
    })),
  });
}

// ==============================================
// Handler: detalhe de album
// ==============================================
function handleAlbumDetail(c: any, db: any, idAlbum: number) {
  const album = db
    .prepare(
      `SELECT a.id_album, a.name, a.color, fi.url as url_image
       FROM albums a
       LEFT JOIN files fi ON a.id_file_image = fi.id_file
       WHERE a.id_album = ?`,
    )
    .get(idAlbum);

  if (!album) return c.json({ error: "Arquivo nao encontrado!" }, 404);

  const catRow = db
    .prepare(
      `SELECT GROUP_CONCAT(ct.type || '.' || ct.slug, '|') as categories
       FROM categories ct
       INNER JOIN categories_albums ca ON ca.id_category = ct.id_category
       WHERE ca.id_album = ?`,
    )
    .get(idAlbum);

  const categories = catRow.categories ? catRow.categories.split("|") : [];

  const musics = db
    .prepare(
      `SELECT m.id_music, m.name,
         CASE WHEN IFNULL(m.id_file_instrumental_music, 0) > 0 THEN 1 ELSE 0 END as has_instrumental_music,
         CASE WHEN IFNULL(fm.url, '') <> '' THEN 1 ELSE 0 END as has_playback,
         fm.duration as duration, am.track
       FROM musics m
       INNER JOIN albums_musics am ON am.id_music = m.id_music
       LEFT JOIN files fm ON m.id_file_music = fm.id_file
       WHERE am.id_album = ?
       ORDER BY am.track ASC`,
    )
    .all(idAlbum);

  return c.json({
    id_album: album.id_album,
    name: album.name,
    color: album.color,
    url_image: fileUrl(album.url_image),
    categories,
    musics: musics.map((m: any) => ({
      id_music: m.id_music,
      name: m.name,
      has_instrumental_music: m.has_instrumental_music,
      has_playback: !!m.has_playback,
      duration: m.duration || null,
      track: m.track,
    })),
  });
}

/**
 * Limpa ruído da fonte NTLH antes de cachear/servir o capítulo:
 * tags `<J>` (letra vermelha), marcador de fala `  -  ` após quebra de
 * linha e versos vazios. Valores que não são string são omitidos.
 */
export function sanitizeBibleChapter(
  chapter: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [verse, raw] of Object.entries(chapter)) {
    if (typeof raw !== "string") continue;
    const text = raw
      // anotações Strong da fonte v1 (WEB en 100 / es 101):
      // `palavra|strong="H1234"*` ou `palavra|strong="H1234"` — preserva a
      // palavra e qualquer outro uso legítimo de `|` (repro 29/11/2026)
      .replace(/\|strong="[^"]*"\*?/g, "")
      .replace(/<\/?J>/g, "")
      .replace(/\n {2}- {2}/g, "\n")
      .trim();
    if (!text) continue;
    out[verse] = text;
  }
  return out;
}

function chapterForCache(data: string): unknown {
  const parsed: unknown = JSON.parse(data);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return parsed;
  }
  return sanitizeBibleChapter(parsed as Record<string, string>);
}

// ==============================================
// Handler: bible chapter (lazy proxy com cache)
// HOTFIX t_b3824cb7: versões multilíngues (100-112) são servidas do tarball
// local — SEM upstream (o worker só tem pt). Chave com versão desconhecida
// devolve 404 sem tocar o upstream (padrão SEC-143 do mirror).
// ==============================================
const bibleNegativeCache = new NegativeCache(5 * 60_000, 10_000);

function multilingueLang(_c: any, version: string): string | null {
  // Mapa estático (migration 040) primeiro; DB como autoridade se povoado.
  const lang = multilingueLangForVersion(version);
  if (lang) return lang;
  // Versões v1 (ids < 100: pt 1–13, es 10–12) vêm do upstream, nunca do
  // tarball — mesmo com idioma que ganhou tarball na v2 (es 205/206). Sem
  // isso o capítulo dava 404 e o cache já baixado era apagado, deixando o
  // bundle da SEV (12) incompleto.
  const id = Number(version);
  if (Number.isFinite(id) && id < 100) return null;
  try {
    const row = getDb()
      .prepare("SELECT language FROM bible_versions WHERE id_version = ?")
      .get(version) as { language: string } | undefined;
    // Só vale se for idioma com tarball (ex.: 'tt' de teste cai fora)
    if (row && MULTILINGUE_LANGS.has(row.language)) return row.language;
  } catch {
    // DB indisponível: segue com o mapa estático (lang já é null aqui)
  }
  return null;
}

async function handleBibleChapter(c: any, cacheKey: string, version: string) {
  const cacheDir = resolveBibleCacheDir();
  mkdirSync(cacheDir, { recursive: true });
  const cacheFile = join(cacheDir, `${cacheKey}.json`);
  const tarLang = multilingueLang(c, version);

  // Cache de disco multilíngue: carimbo do tarball valida o arquivo velho.
  // Trocar o tarball (deploy de blobs novos) invalida o cache de disco.
  const stampFile = tarLang ? join(cacheDir, `${cacheKey}.tarstamp`) : null;
  if (tarLang && stampFile && existsSync(cacheFile)) {
    const stamp = tarballStamp(tarLang);
    // stamp ausente no disco = cache de versão antiga → invalida
    if (
      !stamp ||
      !existsSync(stampFile) ||
      readFileSync(stampFile, "utf-8") !== stamp
    ) {
      rmSync(cacheFile, { force: true });
      rmSync(stampFile, { force: true });
    } else {
      const cached = readFileSync(cacheFile, "utf-8");
      return c.json(JSON.parse(cached));
    }
  } else if (existsSync(cacheFile)) {
    // Serve from local cache if available (fluxo pt/upstream)
    const cached = readFileSync(cacheFile, "utf-8");
    return c.json(JSON.parse(cached));
  }

  // Cache negativo: 404 conhecido não re-martela a fonte (upstream ou tarball)
  if (bibleNegativeCache.has(cacheKey)) {
    return c.json({ error: "Arquivo nao encontrado!" }, 404);
  }

  // Versões multilíngues: tarball local, sem upstream
  if (tarLang) {
    const raw = readBibleChapterEntry(tarLang, `${cacheKey}.json`);
    if (raw !== null) {
      const body = chapterForCache(raw);
      writeFileSync(cacheFile, JSON.stringify(body), "utf-8");
      const stamp = tarballStamp(tarLang);
      if (stamp && stampFile) writeFileSync(stampFile, stamp, "utf-8");
      return c.json(body);
    }
    // tarball existe mas o capítulo não — 404 definitivo (sem upstream)
    bibleNegativeCache.set(cacheKey);
    return c.json({ error: "Arquivo nao encontrado!" }, 404);
  }

  // Fetch from upstream (rate-limited, com retry em 429/5xx) e cacheia
  try {
    const upstreamUrl = `${UPSTREAM}/json_db/${cacheKey}`;
    const res = await fetchUpstream(upstreamUrl);
    if (res.status === 404) {
      // Versão/capítulo não existe no upstream — espelha o 404 em vez de 502
      bibleNegativeCache.set(cacheKey);
      return c.json({ error: "Arquivo nao encontrado!" }, 404);
    }
    const data = await res.text();
    const body = chapterForCache(data);
    writeFileSync(cacheFile, JSON.stringify(body), "utf-8");
    return c.json(body);
  } catch (e: unknown) {
    if (e instanceof UpstreamError && e.status === 404) {
      // Versão/capítulo não existe no upstream — espelha o 404 em vez de 502
      bibleNegativeCache.set(cacheKey);
      return c.json({ error: "Arquivo nao encontrado!" }, 404);
    }
    return c.json({ error: "Failed to fetch chapter from upstream" }, 502);
  }
}

// ==============================================
// GET /file/:path* — serve midias LOCAIS (media/) com mirror on-demand.
// Ordem: 1) arquivo local existe -> serve do disco
//        2) nao existe -> baixa do upstream, salva em media/ e serve (cache transparente)
//        3) upstream falhou -> 302 redirect (fallback) ou 502
// ==============================================
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const MEDIA_DIR = getMediaDir();
const MIRROR_ENABLED = process.env.MEDIA_MIRROR !== "off";
/**
 * Timeout por host no mirror on-demand (RED TEAM 2026-09-30): fetch sem
 * timeout pendurava a request pra sempre quando o host upstream estava
 * fora — cada tentativa tem prazo curto; falhou, pula pro próximo.
 */
const MIRROR_FETCH_TIMEOUT_MS = Number(
  process.env.MIRROR_FETCH_TIMEOUT_MS ?? "10000",
);
// SEC-143: guardas do mirror — cache negativo (404 não remartela upstream)
// e cap de downloads concorrentes (flood não satura egress/disco)
const negativeCache = new NegativeCache(5 * 60_000, 10_000);
const mirrorSlots = new Semaphore(8);
const CLASSIC_MEDIA_HOST = "https://api.louvorja.com.br";

function parseMediaHosts(raw: string): string[] {
  return raw
    .split(",")
    .map((h) => h.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

/**
 * Ordem de tentativa do mirror /file (diretriz do Rafael 2026-09-30):
 * hosts estáveis primeiro, api.louvorja.com.br por último. Sem duplicados.
 * Exportado só para testes.
 */
export function mediaHostsForTest(
  upstream: string,
  fallbackEnv?: string,
): string[] {
  const fallbacks = parseMediaHosts(
    fallbackEnv ?? "https://api.louvorja.workers.dev",
  );
  return [...new Set([...fallbacks, upstream.replace(/\/$/, "")])];
}
export const MIRROR_FETCH_TIMEOUT_MS_FOR_TEST = MIRROR_FETCH_TIMEOUT_MS;

/**
 * Fila real do /file. UPSTREAM da staging já é o Workers; o fallback
 * (default: host clássico, lista separada por vírgula) vem depois.
 * Assim o Workers continua na frente e o clássico no fim.
 */
function mirrorMediaHosts(): string[] {
  const primary = UPSTREAM.replace(/\/$/, "");
  const rest = parseMediaHosts(
    process.env.UPSTREAM_FALLBACK_API ?? CLASSIC_MEDIA_HOST,
  );
  return [...new Set([primary, ...rest])];
}

compatRoutes.get("/file/:path{.*}", async (c) => {
  const path = c.req.param("path");
  // RF-06 + SEC-143: bloqueio explícito de path traversal, paths absolutos
  // e allowlist de extensão — mirror só de mídia conhecida do catálogo
  // Vídeos de módulos (mp4) só do disco local — nunca via mirror.
  const localOnly = localOnlyMediaPath(path);
  if (!mirrorablePath(path) && !localOnly) {
    return c.json({ error: "Invalid path" }, 400);
  }

  // t_c68a47ac (cover privacy): mídia custom (media/custom/<uid>/...) é
  // privada por padrão. Pública SOMENTE se for cover de coletânea com
  // cover_private=0; senão exige dono (token de sessão). 404, não 403 —
  // não revela existência de mídia alheia.
  if (path.startsWith("custom/")) {
    const db = getDb();
    const uidMatch = path.match(/^custom\/(\d+)\//);
    const ownerId = uidMatch ? Number(uidMatch[1]) : undefined;
    // Só o dono do arquivo pode torná-lo público através de sua coletânea.
    const isPublicCover =
      ownerId !== undefined &&
      db
        .prepare(
          `SELECT 1 FROM custom_collections
         WHERE cover_url IN (?, ?) AND cover_private = 0 AND deleted_at IS NULL
           AND owner_id = ?`,
        )
        .get(path, `/${path}`, ownerId);
    // A privacidade da capa não remove mídia publicada pelo dono em músicas.
    // Referências de terceiros não tornam um arquivo privado público.
    const isPublicMusicMedia =
      ownerId !== undefined &&
      db
        .prepare(
          `SELECT 1 FROM custom_musics cm
         INNER JOIN custom_collections cc ON cc.id_collection = cm.id_collection
         INNER JOIN files f ON f.id_file IN (cm.id_file_audio, cm.id_file_instrumental, cm.id_file_image)
           OR f.id_file IN (SELECT cl.id_file_image FROM custom_lyrics cl WHERE cl.id_music = cm.id_music)
         WHERE f.url IN (?, ?) AND cc.visibility = 'public'
           AND cc.deleted_at IS NULL AND cm.deleted_at IS NULL
           AND COALESCE(cm.owner_id, cc.owner_id) = ? LIMIT 1`,
        )
        .get(path, `/${path}`, ownerId);
    const viewer = c.get("user");
    const isMemberAvatar = /^custom\/\d+\/membros\//.test(path);
    let isPublicAvatar = false;
    if (
      isMemberAvatar &&
      ownerId !== undefined &&
      viewer?.id_user !== ownerId
    ) {
      const owner = db
        .prepare("SELECT email FROM custom_users WHERE id_user = ?")
        .get(ownerId) as { email: string } | undefined;
      if (owner) isPublicAvatar = await isPublicMemberAvatar(owner.email, path);
    }
    // Referenciar avatar em coletânea/música não contorna a aprovação do membro.
    if (
      !(isMemberAvatar ? isPublicAvatar : isPublicCover || isPublicMusicMedia)
    ) {
      if (!viewer || ownerId === undefined || ownerId !== viewer.id_user) {
        return c.json({ error: "Not found" }, 404);
      }
    }
  }
  const localPath = join(MEDIA_DIR, path);
  // SEC-143 defesa em profundidade: caminho resolvido tem que continuar
  // dentro de MEDIA_DIR (cobre encode duplo / normalização estranha)
  if (escapesMediaDir(MEDIA_DIR, localPath)) {
    return c.json({ error: "Invalid path" }, 400);
  }
  // SEC-143 cache negativo: 404 conhecido não re-martela o upstream
  if (negativeCache.has(path)) {
    return c.json({ error: "Not found" }, 404);
  }
  const upstreamUrl = `${UPSTREAM}/file/${path}`;

  // 1. Serve do disco se ja existe no mirror
  if (existsSync(localPath)) {
    // mirrorablePath/localOnlyMediaPath já restringiram as extensões.
    const ext = localPath.split(".").pop()!.toLowerCase();
    const mime = (
      {
        mp3: "audio/mpeg",
        bmp: "image/bmp",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        webp: "image/webp",
        mp4: "video/mp4",
      } as Record<string, string>
    )[ext]!;
    const fileStat = await fsStat(localPath);
    const content = await fsReadFile(localPath);
    const validators = validatorHeaders(
      contentEtag(path, fileStat.mtimeMs, fileStat.size, content),
      fileStat.mtime,
    );
    if (/^custom\/\d+\/membros\//.test(path)) {
      validators["Cache-Control"] = "private, no-store";
    }
    if (
      isNotModified(
        c.req.header("if-none-match"),
        c.req.header("if-modified-since"),
        validators.ETag!,
        fileStat.mtime,
      )
    ) {
      return c.body(null, 304, validators);
    }
    // Range requests (seek de audio)
    const range = c.req.header("range");
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : fileStat.size - 1;
        const chunk = content.subarray(start, end + 1);
        return c.body(chunk, 206, {
          ...validators,
          "Content-Type": mime,
          "Content-Range": `bytes ${start}-${end}/${fileStat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(chunk.length),
        });
      }
    }
    return c.body(content, 200, {
      ...validators,
      "Content-Type": mime,
      "Content-Length": String(fileStat.size),
      "Accept-Ranges": "bytes",
    });
  }

  // Vídeo de módulo ausente no disco: não existe no upstream.
  if (localOnly) {
    return c.json({ error: "Not found" }, 404);
  }

  // 2. Mirror on-demand: baixa, salva e serve.
  // Workers (UPSTREAM) primeiro; fallbacks depois, clássico no fim da fila.
  if (MIRROR_ENABLED) {
    // SEC-143: cap de downloads concorrentes — flood de misses não satura
    if (!mirrorSlots.tryAcquire()) {
      return c.json({ error: "Mirror ocupado, tente novamente" }, 503);
    }
    try {
      const mediaUrls = mirrorMediaHosts().map((h) => `${h}/file/${path}`);
      for (const mediaUrl of mediaUrls) {
        try {
          const res = await fetch(mediaUrl, {
            signal: AbortSignal.timeout(MIRROR_FETCH_TIMEOUT_MS),
          });
          if (res.ok && res.body) {
            mkdirSync(dirname(localPath), { recursive: true });
            const tmp = `${localPath}.tmp`;
            await pipeline(
              Readable.fromWeb(res.body as any),
              createWriteStream(tmp),
            );
            renameSync(tmp, localPath);
            const buf = await fsReadFile(localPath);
            const saved = await fsStat(localPath);
            return c.body(buf, 200, {
              ...validatorHeaders(
                contentEtag(path, saved.mtimeMs, saved.size, buf),
                saved.mtime,
              ),
              "Content-Type":
                res.headers.get("content-type") ?? "application/octet-stream",
              "Content-Length": String(buf.length),
              "Accept-Ranges": "bytes",
            });
          }
        } catch {
          // tenta próximo host (timeout, rede ou host fora)
        }
      }
      // SEC-143: todos os hosts falharam → cacheia miss (não remartelar)
      negativeCache.set(path);
    } finally {
      mirrorSlots.release();
    }
  }

  // 3. Fallback final: redirect pro host primário (Workers)
  return c.redirect(upstreamUrl, 302);
});
