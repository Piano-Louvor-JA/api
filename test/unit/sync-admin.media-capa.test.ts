/**
 * SPEC sync-fixes v1.1.1 (t_3f8dc39b / builder t_4aa23f3f) — testes T1–T9.
 *  - D17: albums.id_file_image NULL-fill (capa do álbum) — T1, T2, T3
 *  - D18/D19: mirrorMedia origem (absoluta/relativa), destino sem host,
 *    allowlist mirrorablePath, ordem DESC — T5, T6, T8, T9
 *  - D20: SYNC_MEDIA_CAP — T8
 * Fixture HTTP local serve catálogo e mídia; UPSTREAM_FILES aponta a ele (nunca rede real).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60000, hookTimeout: 30000 });

const entries = new Map<string, Buffer>();
let zipBytes: Buffer = Buffer.alloc(0);
let mediaFiles = new Map<string, Buffer>();
let server: Server;
let baseUrl = "";
let mediaPrefix = "";
let mediaRootAbs = "";

function md5(b: Buffer): string {
  return createHash("md5").update(b).digest("hex");
}
function j(obj: unknown): Buffer {
  return Buffer.from(JSON.stringify(obj), "utf8");
}
function buildManifest(): string {
  return JSON.stringify(
    [...entries.entries()].map(([name, data]) => ({
      file: name,
      table: "t",
      path: `/json_db/${name}`,
      hash: md5(data),
    })),
  );
}
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = -1;
  for (let i = 0; i < buf.length; i++)
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function makeZip(files: [string, Buffer][]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(0x5441, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    chunks.push(local, nameBytes, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x5441, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBytes]));
    offset += 30 + nameBytes.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, end]);
}

const ENV_KEYS = [
  "DB_PATH",
  "SYNC_DATA_DIR",
  "SYNC_RAW_DIR",
  "SYNC_STATE_FILE",
  "UPSTREAM_API",
  "UPSTREAM_API_PUBLIC",
  "UPSTREAM_FILES",
  "SYNC_MEDIA_CAP",
  "MIRROR_FETCH_TIMEOUT_MS",
] as const;

/** catálogo mínimo: 1 álbum com capa absoluta (T1) + música com mídia relativa (T6) */
function seedCatalog(opts: { albumImage?: string; musicUrl?: string } = {}) {
  const albumImage =
    opts.albumImage ?? `${baseUrl}/covers/${mediaPrefix}-capa.bmp`;
  const cat = [
    {
      id_category: 1,
      name: "Cat1",
      slug: "cat1",
      order: 0,
      albums: [
        {
          id_album: 1,
          name: "Alb1",
          color: "#000",
          subtitle: null,
          order: 0,
          url_image: albumImage,
        },
      ],
    },
  ];
  const musics = [
    {
      id_music: 1,
      name: "M1",
      lyric: "letra",
      albums: [{ id_album: 1, pivot: { track: 1 } }],
    },
  ];
  const detail = {
    id_music: 1,
    url_music: opts.musicUrl ?? `/musics/${mediaPrefix}/m1.mp3`,
    lyric: [{ id_lyric: 1, lyric: "letra", time: "00:00:00" }],
  };
  entries.clear();
  entries.set("pt_categories.json", j(cat));
  entries.set("pt_musics.json", j(musics));
  entries.set("config.json", j({ version_number: 1 }));
  entries.set("music_1.json", j(detail));
  entries.set("album_1.json", j({ musics: [{ id_music: 1, track: 1 }] }));
  entries.set(
    "_bundle_manifest.json",
    j({ kind: "catalog", schema_version: 1 }),
  );
  zipBytes = makeZip([...entries.entries()]);
}

let dir = "";
const env: Record<string, string> = {};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "syncmedia-"));
  env.DB_PATH = join(dir, "catalog.db");
  env.SYNC_DATA_DIR = join(dir, "data");
  env.SYNC_RAW_DIR = join(dir, "backups", "raw");
  env.SYNC_STATE_FILE = join(dir, "backups", ".state_catalog.json");
  // mediaRoot = cwd/media (SPEC D19) — isolado num subdir único
  mediaRootAbs = join(process.cwd(), "media");
  mkdirSync(mediaRootAbs, { recursive: true });
  mediaPrefix = `test-sync-${basename(dir)}`;
  mkdirSync(join(mediaRootAbs, mediaPrefix), { recursive: true });

  mediaFiles = new Map<string, Buffer>([
    [`/covers/${mediaPrefix}-capa.bmp`, Buffer.alloc(64, 1)],
    [`/musics/${mediaPrefix}/m1.mp3`, Buffer.alloc(64, 2)],
    [`/covers/${mediaPrefix}-extra.ogg`, Buffer.alloc(64, 3)],
  ]);

  server = createServer((req, res) => {
    const url = req.url ?? "";
    if (url === "/db/manifest") {
      res.setHeader("content-type", "application/json");
      res.end(buildManifest());
    } else if (url === "/db/catalog-bundle") {
      res.setHeader("content-type", "application/zip");
      res.end(zipBytes);
    } else if (mediaFiles.has(url)) {
      res.setHeader("content-type", "application/octet-stream");
      res.end(mediaFiles.get(url));
    } else {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, env);
  process.env.UPSTREAM_API_PUBLIC = baseUrl;
  process.env.UPSTREAM_FILES = baseUrl;
  seedCatalog();
});

afterEach(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  for (const k of ENV_KEYS) delete process.env[k];
  rmSync(join(mediaRootAbs, mediaPrefix), { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

async function runOnce(svc: any): Promise<any> {
  svc._resetLockForTest();
  const r = svc.triggerSyncRun("admin@test.local");
  expect("conflict" in r).toBe(false);
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      const st = svc.getSyncStatus();
      if (st.current && st.current.status !== "running") {
        clearInterval(poll);
        resolve(st.current);
      }
    }, 100);
  });
}

describe("D17 capa do álbum (albums.id_file_image NULL-fill)", () => {
  it("T1: pt_categories url_image vincula id_file_image do file de mesma url", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    const cur = await runOnce(svc);
    expect(cur.status).toBe("completed");
    const db = new Database(env.DB_PATH!, { readonly: true });
    const alb = db
      .prepare(
        "SELECT a.id_file_image, f.url FROM albums a JOIN files f ON f.id_file = a.id_file_image WHERE a.id_album=1",
      )
      .get() as { id_file_image: number; url: string } | undefined;
    db.close();
    expect(alb).toBeDefined();
    expect(alb!.url).toBe(`${baseUrl}/covers/${mediaPrefix}-capa.bmp`);
    expect(cur.result.inserted.albums_image_linked).toBeGreaterThanOrEqual(1);
  });

  it("T3: NÃO sobrescreve id_file_image já preenchido (ADR-11 / RF-S2)", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    // pré-existente: álbum 1 já apontando a OUTRO file (id 1 = seed de migration)
    const seed = new Database(env.DB_PATH!);
    seed.exec("CREATE TABLE IF NOT EXISTS _t(x)"); // garante DB inicializável
    seed.close();
    await runOnce(svc); // cria o DB + catálogo com a capa linkada
    const db = new Database(env.DB_PATH!);
    db.prepare(
      "INSERT INTO files (name, path, type, url, size, dir, file_name) VALUES ('outra','outra','image','https://x.test/outra.bmp',0,'/','outra.bmp')",
    ).run();
    const outra = (
      db
        .prepare(
          "SELECT id_file FROM files WHERE url='https://x.test/outra.bmp'",
        )
        .get() as { id_file: number }
    ).id_file;
    db.prepare("UPDATE albums SET id_file_image=? WHERE id_album=1").run(outra);
    db.close();
    entries.set("config.json", j({ version_number: 2 }));
    zipBytes = makeZip([...entries.entries()]);
    const cur = await runOnce(svc);
    expect(cur.status).toBe("completed");
    expect(cur.result.applied).toBe(true);
    const check = new Database(env.DB_PATH!, { readonly: true });
    const after = (
      check
        .prepare("SELECT id_file_image FROM albums WHERE id_album=1")
        .get() as { id_file_image: number }
    ).id_file_image;
    check.close();
    expect(after).toBe(outra);
    expect(cur.result.inserted.albums_image_linked).toBe(0);
  });
});

describe("D18/D19 mirrorMedia origem/destino/allowlist/ordem", () => {
  it("T5: URL absoluta baixa da própria URL e grava sem host sob getMediaDir()", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    const cur = await runOnce(svc);
    expect(cur.result.media_downloaded).toBeGreaterThanOrEqual(1);
    // path relativo ao mediaRoot = pathname sem host (SPEC D19)
    const host = new URL(baseUrl).host;
    expect(
      existsSync(join(mediaRootAbs, "covers", `${mediaPrefix}-capa.bmp`)),
    ).toBe(true);
    expect(existsSync(join(mediaRootAbs, host))).toBe(false);
  });

  it("T6: URL relativa resolve contra UPSTREAM_FILES (regressão crash new URL)", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    // música com url_music relativa
    seedCatalog({ musicUrl: `/musics/${mediaPrefix}/m1.mp3` });
    // files.url relativa gravada via detail (url_music)
    entries.set(
      "music_1.json",
      j({
        id_music: 1,
        url_music: `/musics/${mediaPrefix}/m1.mp3`,
        lyric: [{ id_lyric: 1, lyric: "letra", time: "00:00:00" }],
      }),
    );
    zipBytes = makeZip([...entries.entries()]);
    const cur = await runOnce(svc);
    expect(cur.result.media_downloaded).toBeGreaterThanOrEqual(1);
    expect(
      existsSync(join(mediaRootAbs, "musics", mediaPrefix, "m1.mp3")),
    ).toBe(true);
  });

  it("T8: SYNC_MEDIA_CAP=1 baixa só 1; bmp espelhada, ogg pulada; cap inválido cai no default", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    process.env.SYNC_MEDIA_CAP = "1";
    const cur = await runOnce(svc);
    expect(cur.result.media_downloaded).toBe(1);
    expect(cur.result.media_checked).toBeGreaterThanOrEqual(1);

    // ogg nunca é espelhada (allowlist mirrorablePath) — fixture ogg fora do catálogo
    process.env.SYNC_MEDIA_CAP = "abc";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cur2 = await runOnce(svc); // não pode crashar
      expect(cur2.status).toBe("completed");
      // cap ainda inválido: segue no default e não repete o aviso
      const cur3 = await runOnce(svc);
      expect(cur3.status).toBe("completed");
      const capWarnings = warn.mock.calls.filter((c) =>
        String(c[0]).includes("SYNC_MEDIA_CAP invalido"),
      );
      expect(capWarnings).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("T9: ORDER DESC — com cap 2, espelha os 2 de id_file maior", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    // 3 pendentes com ids crescentes: insere 3 files manualmente antes do run
    const db = new Database(env.DB_PATH!);
    db.exec("CREATE TABLE IF NOT EXISTS _seed_noop(x)");
    db.close();
    await runOnce(svc); // cria DB/migrations
    const d2 = new Database(env.DB_PATH!);
    const ids: number[] = [];
    for (const n of ["a", "b", "c"]) {
      const url = `${baseUrl}/covers/${mediaPrefix}-${n}.bmp`;
      mediaFiles.set(`/covers/${mediaPrefix}-${n}.bmp`, Buffer.alloc(8, 9));
      const r = d2
        .prepare(
          "INSERT INTO files (name, path, type, url, size, dir, file_name) VALUES (?,?,'image',?,0,'/',?)",
        )
        .run(n, url, url, `${n}.bmp`);
      ids.push(Number(r.lastInsertRowid));
    }
    d2.close();
    process.env.SYNC_MEDIA_CAP = "2";
    const cur = await runOnce(svc);
    expect(cur.result.media_downloaded).toBe(2);
    expect(
      existsSync(join(mediaRootAbs, "covers", `${mediaPrefix}-c.bmp`)),
    ).toBe(true);
    expect(
      existsSync(join(mediaRootAbs, "covers", `${mediaPrefix}-b.bmp`)),
    ).toBe(true);
    expect(
      existsSync(join(mediaRootAbs, "covers", `${mediaPrefix}-a.bmp`)),
    ).toBe(false);
  });
});

describe("SPEC v1.1.1 complemento (T2/T4/AC-F9)", () => {
  it("T2: capa vinculada pela fonte album_{id}.json quando pt_categories não traz url_image", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    const cat = [
      {
        id_category: 1,
        name: "Cat1",
        slug: "cat1",
        order: 0,
        albums: [{ id_album: 1, name: "Alb1", color: "#000", order: 0 }],
      },
    ];
    entries.set("pt_categories.json", j(cat));
    entries.set(
      "album_1.json",
      j({
        id_album: 1,
        name: "Alb1",
        url_image: `${baseUrl}/covers/${mediaPrefix}-capa.bmp`,
        musics: [{ id_music: 1, track: 1 }],
      }),
    );
    zipBytes = makeZip([...entries.entries()]);
    const cur = await runOnce(svc);
    expect(cur.status).toBe("completed");
    const db = new Database(env.DB_PATH!, { readonly: true });
    const row = db
      .prepare(
        "SELECT f.url FROM albums a JOIN files f ON f.id_file = a.id_file_image WHERE a.id_album=1",
      )
      .get() as { url: string } | undefined;
    db.close();
    expect(row?.url).toBe(`${baseUrl}/covers/${mediaPrefix}-capa.bmp`);
    expect(cur.result.inserted.albums_image_linked).toBeGreaterThanOrEqual(1);
  });

  it("T4: 2ª aplicação do mesmo bundle → inserted.* zerados e contagens idênticas", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    await runOnce(svc);
    entries.set("config.json", j({ version_number: 3 }));
    zipBytes = makeZip([...entries.entries()]);
    const cur1 = await runOnce(svc);
    const db = new Database(env.DB_PATH!, { readonly: true });
    const count = () =>
      db
        .prepare(
          "SELECT (SELECT COUNT(*) FROM albums) a,(SELECT COUNT(*) FROM musics) m,(SELECT COUNT(*) FROM files) f",
        )
        .get();
    const before = count();
    db.close();
    entries.set("config.json", j({ version_number: 4 }));
    zipBytes = makeZip([...entries.entries()]);
    const cur2 = await runOnce(svc);
    const db2 = new Database(env.DB_PATH!, { readonly: true });
    const after = db2
      .prepare(
        "SELECT (SELECT COUNT(*) FROM albums) a,(SELECT COUNT(*) FROM musics) m,(SELECT COUNT(*) FROM files) f",
      )
      .get();
    db2.close();
    expect(cur1.status).toBe("completed");
    expect(cur2.status).toBe("completed");
    expect(after).toEqual(before);
    for (const v of Object.values(cur2.result.inserted)) expect(v).toBe(0);
  });

  it("AC-F9: .ogg não é espelhada (allowlist mirrorablePath) mesmo sem cap", async () => {
    const svc = await import("../../src/v1/custom/sync-admin.service.js");
    const db = new Database(env.DB_PATH!);
    db.exec("CREATE TABLE IF NOT EXISTS _x(x)");
    db.close();
    await runOnce(svc);
    const d2 = new Database(env.DB_PATH!);
    const oggUrl = `${baseUrl}/covers/${mediaPrefix}-extra.ogg`;
    d2.prepare(
      "INSERT INTO files (name, path, type, url, size, dir, file_name) VALUES ('ogg','ogg','audio',?,0,'/','x.ogg')",
    ).run(oggUrl);
    d2.close();
    const cur = await runOnce(svc);
    expect(cur.status).toBe("completed");
    expect(
      existsSync(join(mediaRootAbs, "covers", `${mediaPrefix}-extra.ogg`)),
    ).toBe(false);
  });
});
