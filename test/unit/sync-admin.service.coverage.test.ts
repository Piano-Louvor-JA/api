/**
 * Cobertura complementar de sync-admin.service: ramos de erro/borda do
 * manifest (ADR-09), do ZIP (ADR-10), do upsert aditivo (ADR-11), da fase de
 * mídia (D4) e do lock/órfãos. Todo o upstream é simulado em memória
 * (fetchUpstream mockado + fetch global stubado) — sem rede, sem servidor.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60000, hookTimeout: 30000 });

const upstreamMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/upstream.js", () => ({
  fetchUpstream: (url: string) => upstreamMock(url),
}));

import * as svc from "../../src/v1/custom/sync-admin.service.js";

const REPO_CWD = process.cwd();
const MIGRATIONS = join(REPO_CWD, "src", "db", "migrations");

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function md5(b: Buffer): string {
  return createHash("md5").update(b).digest("hex");
}
function j(obj: unknown): Buffer {
  return Buffer.from(JSON.stringify(obj), "utf8");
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

type ZipOpts = {
  /** método de compressão gravado no diretório central, por nome */
  method?: Record<string, number>;
  /** corrompe a assinatura da 1a entrada do diretório central */
  corruptCentralSig?: boolean;
};

function makeZip(files: [string, Buffer][], opts: ZipOpts = {}): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    chunks.push(local, nameBytes, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(opts.method?.[name] ?? 0, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBytes]));
    offset += 30 + nameBytes.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  if (opts.corruptCentralSig) cdBuf.writeUInt32LE(0xdeadbeef, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, end]);
}

function baseEntries(): Map<string, Buffer> {
  const m = new Map<string, Buffer>();
  m.set(
    "pt_categories.json",
    j([
      {
        id_category: 1,
        name: "Cat1",
        slug: "cat1",
        order: 0,
        albums: [{ id_album: 1, name: "Alb1", color: "#000" }],
      },
    ]),
  );
  m.set(
    "pt_musics.json",
    j([
      {
        id_music: 1,
        name: "M1",
        lyric: "letra",
        albums: [{ id_album: 1, pivot: { track: 1 } }],
      },
    ]),
  );
  m.set("config.json", j({ version_number: 1 }));
  m.set(
    "music_1.json",
    j({
      url_image: "/musics/img1.png",
      url_music: "/musics/m1.mp3",
      lyric: [{ id_lyric: 1, lyric: "letra", time: "00:00:00" }],
    }),
  );
  m.set("album_1.json", j({ musics: [{ id_music: 1, track: 1 }] }));
  m.set("_bundle_manifest.json", j({ kind: "catalog", schema_version: 1 }));
  return m;
}

function manifestOf(entries: Map<string, Buffer>): string {
  return JSON.stringify(
    [...entries.entries()].map(([name, data]) => ({
      file: name,
      table: "t",
      path: `/json_db/${name}`,
      hash: md5(data),
    })),
  );
}

function fixtureFetcher(
  entries: Map<string, Buffer>,
  seen: string[] = [],
): (url: string) => Promise<Response> {
  const manifest = manifestOf(entries);
  const zip = makeZip([...entries.entries()]);
  return async (url: string) => {
    seen.push(url);
    if (url.endsWith("/db/manifest")) return new Response(manifest);
    return new Response(zip);
  };
}

function digestOf(entries: Map<string, Buffer>): string {
  return svc.manifestDigest(
    svc.catalogSubset(svc.parseManifest(manifestOf(entries))),
  );
}

const env = {
  DB_PATH: "",
  SYNC_DATA_DIR: "",
  SYNC_RAW_DIR: "",
  SYNC_STATE_FILE: "",
};
let tmpRoot = "";
const ENV_KEYS = [
  ...Object.keys(env),
  "UPSTREAM_API",
  "UPSTREAM_API_PUBLIC",
  "UPSTREAM_FILES",
  "SYNC_MEDIA_CAP",
] as const;
const savedEnv: Record<string, string | undefined> = {};

function writeStateFile(obj: unknown): void {
  mkdirSync(join(tmpRoot, "backups"), { recursive: true });
  writeFileSync(env.SYNC_STATE_FILE, JSON.stringify(obj));
}

/** cwd isolado (data/, backups/ relativos) com migrations acessíveis */
function enterTmpCwd(withMigrations: boolean): string {
  const cwd = join(tmpRoot, "cwd");
  mkdirSync(join(cwd, "db"), { recursive: true });
  if (withMigrations) symlinkSync(MIGRATIONS, join(cwd, "db", "migrations"));
  process.chdir(cwd);
  return cwd;
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpRoot = mkdtempSync(join(tmpdir(), "syncjob-cov-"));
  env.DB_PATH = join(tmpRoot, "catalog.db");
  env.SYNC_DATA_DIR = join(tmpRoot, "data");
  env.SYNC_RAW_DIR = join(tmpRoot, "backups", "raw");
  env.SYNC_STATE_FILE = join(tmpRoot, "backups", ".state_catalog.json");
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  process.env.UPSTREAM_API_PUBLIC = "http://upstream.test";
  delete process.env.UPSTREAM_API;
  upstreamMock.mockReset();
  svc._resetLockForTest();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(Buffer.from("media"))),
  );
});

afterEach(() => {
  process.chdir(REPO_CWD);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  svc._resetLockForTest();
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// ADR-09
// ---------------------------------------------------------------------------
describe("parseManifest / catalogSubset / manifestDigest (bordas)", () => {
  const ok = {
    file: "config.json",
    hash: "a".repeat(32),
    table: "t",
    path: "p",
  };
  const bad = (entry: unknown) => () =>
    svc.parseManifest(JSON.stringify([entry]));

  it("rejeita entry que não é objeto", () => {
    expect(bad(1)).toThrow("entry nao e objeto");
    expect(bad(null)).toThrow("entry nao e objeto");
  });

  it("rejeita file/hash que não são strings", () => {
    expect(bad({ ...ok, file: 5 })).toThrow("file/hash nao sao strings");
    expect(bad({ ...ok, hash: 5 })).toThrow("file/hash nao sao strings");
  });

  it("rejeita table/path que não são strings", () => {
    expect(bad({ ...ok, table: 1 })).toThrow("table/path nao sao strings");
    expect(bad({ ...ok, path: null })).toThrow("table/path nao sao strings");
  });

  it("rejeita file inseguro (separador, '..', caractere de controle)", () => {
    expect(bad({ ...ok, file: "a/b.json" })).toThrow("file inseguro");
    expect(bad({ ...ok, file: "..x.json" })).toThrow("file inseguro");
    expect(bad({ ...ok, file: "a\u0001b.json" })).toThrow("file inseguro");
  });

  it("rejeita hash que não é md5", () => {
    expect(bad({ ...ok, hash: "xyz" })).toThrow("hash nao e md5");
  });

  it("rejeita file duplicado", () => {
    expect(() => svc.parseManifest(JSON.stringify([ok, ok]))).toThrow(
      "file duplicado",
    );
  });

  it("catalogSubset falha quando nada do manifest é catálogo", () => {
    expect(() =>
      svc.catalogSubset([{ ...ok, file: "outra_coisa.json" }]),
    ).toThrow("subset catalog vazio");
  });

  it("manifestDigest ordena por file (desc, asc e empate) de forma estável", () => {
    const a = { file: "a.json", hash: "1" };
    const b = { file: "b.json", hash: "2" };
    const asc = svc.manifestDigest([a, b, { ...a }]);
    const desc = svc.manifestDigest([{ ...a }, b, a]);
    expect(asc).toMatch(/^[a-f0-9]{64}$/);
    expect(desc).toBe(asc);
    expect(svc.manifestDigest([b, a])).toBe(svc.manifestDigest([a, b]));
  });
});

// ---------------------------------------------------------------------------
// ADR-10
// ---------------------------------------------------------------------------
describe("extractBundle (ZIP)", () => {
  it("ignora entradas de diretório e devolve só os arquivos", async () => {
    const zip = makeZip([
      ["dir/", Buffer.alloc(0)],
      ["dir/a.json", j({ a: 1 })],
    ]);
    const out = await svc.extractBundle(zip);
    expect(out.map((e) => e.name)).toEqual(["dir/a.json"]);
    expect(JSON.parse(out[0].data.toString("utf8"))).toEqual({ a: 1 });
  });

  it("método de compressão não suportado → entrada zip ilegivel", async () => {
    const zip = makeZip([["a.json", j({ a: 1 })]], {
      method: { "a.json": 99 },
    });
    await expect(svc.extractBundle(zip)).rejects.toThrow(
      "entrada zip ilegivel",
    );
  });

  it("stream deflate corrompido → entrada zip ilegivel", async () => {
    const zip = makeZip([["a.json", Buffer.from("not a deflate stream!!")]], {
      method: { "a.json": 8 },
    });
    await expect(svc.extractBundle(zip)).rejects.toThrow(
      "entrada zip ilegivel",
    );
  });

  it("diretório central corrompido → zip corrompido", async () => {
    const zip = makeZip([["a.json", j({ a: 1 })]], { corruptCentralSig: true });
    await expect(svc.extractBundle(zip)).rejects.toThrow("zip corrompido");
  });
});

describe("validateBundle (erros)", () => {
  const goodEntries = () => [...baseEntries().entries()];
  const asBundle = (list: [string, Buffer][]) =>
    list.map(([name, data]) => ({ name, data }));
  const subsetOf = (list: [string, Buffer][]) =>
    list
      .filter(([n]) => n !== "_bundle_manifest.json")
      .map(([file, data]) => ({ file, hash: md5(data) }));

  it("aceita bundle íntegro", () => {
    const list = goodEntries();
    const { idx, byName } = svc.validateBundle(asBundle(list), subsetOf(list));
    expect(idx.kind).toBe("catalog");
    expect(byName.has("pt_musics.json")).toBe(true);
  });

  it.each([["/abs.json"], ["a/../b.json"], ["a\\b.json"]])(
    "rejeita caminho inseguro %s",
    (name) => {
      const list = [...goodEntries(), [name, j({})] as [string, Buffer]];
      expect(() => svc.validateBundle(asBundle(list), [])).toThrow(
        "caminho inseguro no zip",
      );
    },
  );

  it("exige _bundle_manifest.json", () => {
    const list = goodEntries().filter(([n]) => n !== "_bundle_manifest.json");
    expect(() => svc.validateBundle(asBundle(list), [])).toThrow(
      "_bundle_manifest ausente",
    );
  });

  it("rejeita _bundle_manifest com kind/schema inesperado", () => {
    const list = goodEntries().map(([n, d]) =>
      n === "_bundle_manifest.json"
        ? ([n, j({ kind: "catalog", schema_version: 2 })] as [string, Buffer])
        : ([n, d] as [string, Buffer]),
    );
    expect(() => svc.validateBundle(asBundle(list), [])).toThrow(
      "_bundle_manifest inesperado",
    );
  });

  it("rejeita entrada que não é .json", () => {
    const list = [
      ...goodEntries(),
      ["leia.txt", Buffer.from("x")] as [string, Buffer],
    ];
    expect(() => svc.validateBundle(asBundle(list), [])).toThrow(
      "entrada nao-JSON no zip: leia.txt",
    );
  });

  it("rejeita entry do subset ausente no bundle", () => {
    const list = goodEntries();
    expect(() =>
      svc.validateBundle(asBundle(list), [
        { file: "es_musics.json", hash: "0" },
      ]),
    ).toThrow("entry do subset ausente: es_musics.json");
  });

  it("rejeita MD5 divergente", () => {
    const list = goodEntries();
    expect(() =>
      svc.validateBundle(asBundle(list), [
        { file: "config.json", hash: "0".repeat(32) },
      ]),
    ).toThrow("congruencia MD5 falhou para config.json");
  });

  it("rejeita bundle sem chave essencial", () => {
    const list = goodEntries().filter(([n]) => n !== "config.json");
    expect(() => svc.validateBundle(asBundle(list), [])).toThrow(
      "chave essencial ausente: config.json",
    );
  });
});

// ---------------------------------------------------------------------------
// ADR-11
// ---------------------------------------------------------------------------
describe("applyCatalogUpsert (variações de dados)", () => {
  function richEntries(): Map<string, Buffer> {
    const m = baseEntries();
    m.delete("music_1.json");
    m.delete("album_1.json");
    m.set(
      "pt_categories.json",
      j([
        { id_category: 10, name: "C10" },
        {
          id_category: 11,
          name: "C11",
          slug: "c11",
          order: 3,
          albums: [
            { id_album: 20, name: "A20", url_image: "cover.png" },
            {
              id_album: 21,
              name: "A21",
              url_image: "/img/a21.png",
              color: "#fff",
              order: 2,
              subtitle: "sub",
            },
          ],
        },
      ]),
    );
    m.set(
      "pt_musics.json",
      j([
        { id_music: 30, name: "M30" },
        {
          id_music: 31,
          name: "M31",
          albums: [
            0,
            {},
            20,
            { id_album: 21, name: "Named", track: 5 },
            { id_album: 22 },
          ],
        },
        {
          id_music: 32,
          name: "M32",
          lyric: "simples",
          albums: [{ id_album: 20, pivot: { track: 2 } }],
        },
        { id_music: 34, name: "M34", lyric: "so-simples" },
      ]),
    );
    m.set(
      "music_31.json",
      j({
        url_image: "/m/i31.png",
        url_music: "/m/a31.mp3",
        duration: "12",
        url_instrumental_music: "/m/i31-inst.mp3",
        instrumental_duration: "10",
        lyric: [
          {
            id_lyric: 100,
            lyric: "L1",
            aux_lyric: "aux",
            url_image: "/m/ly1.png",
            time: "00:00:01",
            instrumental_time: "00:00:02",
            show_slide: true,
            order: 4,
          },
          { url_image: "/m/i31.png" },
          {},
        ],
      }),
    );
    m.set("music_32.json", j({ lyric: [] }));
    m.set("music_33.json", j({ url_music: "/m/a31.mp3" }));
    m.set(
      "album_20.json",
      j({
        name: "A20 detail",
        musics: [{ id_music: 30, track: 7 }, { id_music: 31 }],
      }),
    );
    m.set("album_21.json", j({}));
    return m;
  }

  it("aplica categorias, álbuns, pivôs, arquivos e letras com todos os defaults", () => {
    const out = svc.applyCatalogUpsert(richEntries());
    expect(out.inserted.categories).toBe(2);
    expect(out.inserted.musics).toBe(4);
    // cover.png (sem barra), a21.png, i31.png, a31.mp3, i31-inst.mp3, ly1.png
    expect(out.inserted.files).toBe(6);
    // detail autoritativo (3 letras de music_31) + letra simples só de music_34
    expect(out.inserted.lyrics).toBe(4);

    const db = new Database(env.DB_PATH, { readonly: true });
    const one = (sql: string) => db.prepare(sql).get() as any;

    const c10 = one(
      'SELECT slug, "order" o FROM categories WHERE id_category=10',
    );
    expect(c10).toEqual({ slug: null, o: 0 });
    const c11 = one(
      'SELECT slug, "order" o FROM categories WHERE id_category=11',
    );
    expect(c11).toEqual({ slug: "c11", o: 3 });

    expect(one("SELECT color FROM albums WHERE id_album=20").color).toBe(
      "#000000",
    );
    expect(one("SELECT color FROM albums WHERE id_album=21").color).toBe(
      "#fff",
    );
    expect(one("SELECT name FROM albums WHERE id_album=22").name).toBe(
      "Album 22",
    );
    expect(one("SELECT name FROM albums WHERE id_album=21").name).toBe("A21");
    expect(
      one("SELECT name FROM categories_albums WHERE id_album=21").name,
    ).toBe("sub");

    const f = one("SELECT dir, file_name FROM files WHERE url='cover.png'");
    expect(f).toEqual({ dir: "/", file_name: "cover.png" });
    const f2 = one("SELECT dir, file_name FROM files WHERE url='/img/a21.png'");
    expect(f2).toEqual({ dir: "/img", file_name: "a21.png" });

    // pivôs: número, track direto, sem nome/pivot, 0 e {} ignorados
    const track = (alb: number, mus: number) =>
      one(
        `SELECT track FROM albums_musics WHERE id_album=${alb} AND id_music=${mus}`,
      )?.track;
    expect(track(20, 31)).toBeNull();
    expect(track(21, 31)).toBe(5);
    expect(track(22, 31)).toBeNull();
    expect(track(20, 32)).toBe(2);
    // detalhe de álbum: upsert do pivô + track preenchido só quando NULL
    expect(track(20, 30)).toBe(7);
    expect(one("SELECT count(*) c FROM albums_musics WHERE id_album=0").c).toBe(
      0,
    );

    // arquivos do detail ligados à música (COALESCE só preenche NULL)
    const m31 = one(
      "SELECT id_file_image, id_file_music, id_file_instrumental_music FROM musics WHERE id_music=31",
    );
    expect(m31.id_file_image).toBeTruthy();
    expect(m31.id_file_music).toBeTruthy();
    expect(m31.id_file_instrumental_music).toBeTruthy();
    expect(
      one("SELECT duration FROM files WHERE url='/m/a31.mp3'").duration,
    ).toBe("12");

    // letras do detail: valores informados e defaults
    const l1 = one("SELECT * FROM lyrics WHERE id_lyric=100");
    expect(l1).toMatchObject({
      lyric: "L1",
      aux_lyric: "aux",
      time: "00:00:01",
      instrumental_time: "00:00:02",
      show_slide: 1,
      order: 4,
    });
    expect(l1.id_file_image).toBe(
      one("SELECT id_file FROM files WHERE url='/m/ly1.png'").id_file,
    );
    const defaults = db
      .prepare(
        'SELECT lyric, aux_lyric, time, instrumental_time, show_slide, "order" o FROM lyrics WHERE id_music=31 AND id_lyric<>100',
      )
      .all();
    expect(defaults).toHaveLength(2);
    for (const d of defaults)
      expect(d).toEqual({
        lyric: "",
        aux_lyric: null,
        time: "00:00:00",
        instrumental_time: "00:00:00",
        show_slide: 0,
        o: 0,
      });
    // detail sem letras não duplica a letra simples de music_32
    expect(one("SELECT count(*) c FROM lyrics WHERE id_music=32").c).toBe(0);
    expect(one("SELECT lyric FROM lyrics WHERE id_music=34").lyric).toBe(
      "so-simples",
    );
    db.close();
  });

  it("falha no meio da transação → ROLLBACK e erro propagado", () => {
    const m = baseEntries();
    m.set("pt_categories.json", j([{ id_category: 77, name: "Rollback" }]));
    m.set("music_5.json", Buffer.from("{ nao e json"));
    expect(() => svc.applyCatalogUpsert(m)).toThrow();
    const db = new Database(env.DB_PATH, { readonly: true });
    expect(
      db.prepare("SELECT 1 FROM categories WHERE id_category=77").get(),
    ).toBeUndefined();
    db.close();
  });

  it("bundle sem pt_categories.json também reverte e propaga", () => {
    const m = baseEntries();
    m.delete("pt_categories.json");
    expect(() => svc.applyCatalogUpsert(m)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// execução (executeSyncRun) — erros, mídia, estado, defaults
// ---------------------------------------------------------------------------
describe("executeSyncRun", () => {
  function clearFiles(): void {
    const d = new Database(process.env.DB_PATH as string);
    d.pragma("foreign_keys = OFF");
    d.prepare("DELETE FROM files").run();
    d.close();
  }

  function begin(): number {
    const b = svc.beginSyncRun("admin@test.local");
    if ("conflict" in b) throw new Error("conflito inesperado");
    return b.runId;
  }

  it("manifest indisponível → failed (status HTTP no erro)", async () => {
    const r = await svc.executeSyncRun(
      begin(),
      async () => new Response("x", { status: 503 }),
    );
    expect(r.status).toBe("failed");
    expect(r.error).toBe("manifest indisponivel (503)");
    expect(svc.getSyncStatus().current?.status).toBe("failed");
  });

  it("catalog-bundle indisponível → failed com requests=2", async () => {
    const entries = baseEntries();
    const manifest = manifestOf(entries);
    const r = await svc.executeSyncRun(begin(), async (url) =>
      url.endsWith("/db/manifest")
        ? new Response(manifest)
        : new Response("x", { status: 502 }),
    );
    expect(r.status).toBe("failed");
    expect(r.error).toBe("catalog-bundle indisponivel (502)");
    expect(svc.getSyncStatus().current?.result).toEqual({
      requests: 2,
      applied: false,
    });
  });

  it("erro que não é Error (string) é sanitizado e gravado", async () => {
    const r = await svc.executeSyncRun(begin(), async () => {
      throw "falha em /var/secreto/arquivo";
    });
    expect(r.status).toBe("failed");
    expect(r.error).toBe("falha em [path]");
  });

  it("UPSTREAM_API (sem _PUBLIC) é usado e a barra final removida", async () => {
    delete process.env.UPSTREAM_API_PUBLIC;
    process.env.UPSTREAM_API = "http://legacy.test/";
    const seen: string[] = [];
    await svc.executeSyncRun(begin(), async (url) => {
      seen.push(url);
      return new Response("x", { status: 500 });
    });
    expect(seen).toEqual(["http://legacy.test/db/manifest"]);
  });

  it("estado de outro schema é ignorado (digest não aplicado)", async () => {
    writeStateFile({ schema: 1, artifact: "catalog", manifestDigest: "x" });
    const seen: string[] = [];
    const entries = baseEntries();
    const manifest = manifestOf(entries);
    await svc.executeSyncRun(begin(), async (url) => {
      seen.push(url);
      return url.endsWith("/db/manifest")
        ? new Response(manifest)
        : new Response("x", { status: 500 });
    });
    expect(seen).toHaveLength(2);
  });

  it("estado schema 2 sem manifestDigest → trata como não aplicado e busca o bundle", async () => {
    writeStateFile({ schema: 2, artifact: "catalog" });
    const seen: string[] = [];
    const entries = baseEntries();
    const manifest = manifestOf(entries);
    await svc.executeSyncRun(begin(), async (url) => {
      seen.push(url);
      return url.endsWith("/db/manifest")
        ? new Response(manifest)
        : new Response("x", { status: 500 });
    });
    expect(seen).toHaveLength(2);
  });

  it("warm run sem appliedAtEpochMs prévio grava 0 e conclui com mídia ok", async () => {
    const entries = baseEntries();
    writeStateFile({
      schema: 2,
      artifact: "catalog",
      manifestDigest: digestOf(entries),
    });
    const runId = begin();
    clearFiles(); // seeds das migrations têm URLs relativas (sempre falham no mirror)
    const r = await svc.executeSyncRun(runId, fixtureFetcher(entries));
    expect(r.status).toBe("completed");
    expect(r.result).toMatchObject({
      requests: 1,
      applied: false,
      media_ok: true,
      media_checked: 0,
    });
    const st = JSON.parse(readFileSync(env.SYNC_STATE_FILE, "utf8"));
    expect(st.appliedAtEpochMs).toBe(0);
    expect(svc.getSyncStatus().current?.phase).toBeUndefined();
  });

  it("fase de mídia: filtro de extensão, skip existente, falhas e cap por run", async () => {
    enterTmpCwd(true); // mediaRoot = cwd/media isolado (não suja o repo)
    const entries = baseEntries();
    writeStateFile({
      schema: 2,
      artifact: "catalog",
      manifestDigest: digestOf(entries),
    });
    const runId = begin();
    clearFiles();
    const db = new Database(env.DB_PATH);
    const ins = db.prepare(
      "INSERT INTO files (name, path, type, url) VALUES (?,?,'audio',?)",
    );
    const H = "http://files.test";
    // SPEC v1.1.1 D18/D19: URL absoluta baixa da própria URL; destino = mediaRoot (cwd/media) sem host.
    const urls = [
      `${H}/lib/000-pre-existente.mp3`,
      `${H}/lib/doc.txt`,
      `${H}/lib/404.mp3`,
      `${H}/lib/5-rede.mp3`,
      ...Array.from({ length: 210 }, (_, i) => `${H}/lib/ok${i}.mp3`),
    ];
    for (const u of urls) ins.run(u, u, u);
    db.close();
    const mediaRoot = join(process.cwd(), "media");
    const existing = join(mediaRoot, "lib", "000-pre-existente.mp3");
    mkdirSync(join(mediaRoot, "lib"), { recursive: true });
    writeFileSync(existing, "ja existe");
    process.env.SYNC_MEDIA_CAP = "200";

    const fetchMock = vi.fn(async (u: string) => {
      if (u.endsWith("/lib/404.mp3")) return new Response("n", { status: 404 });
      if (u.endsWith("/lib/5-rede.mp3")) throw new Error("rede");
      return new Response(Buffer.from("audio"));
    });
    vi.stubGlobal("fetch", fetchMock);

    const r = await svc.executeSyncRun(runId, fixtureFetcher(entries));
    expect(r.status).toBe("completed");
    const res = r.result as Record<string, number | boolean>;
    // SPEC D19: ORDER BY id_file DESC — os 210 "ok*" (ids maiores) consomem o cap de 200
    // antes de chegar ao pré-existente (id mais antigo) e ao 404/rede; o resto fica p/ o próximo run.
    expect(res.media_skip).toBe(0);
    expect(res.media_fail).toBe(0);
    expect(res.media_downloaded).toBe(200);
    expect(res.media_ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(200);
    expect(fetchMock.mock.calls[0][0]).toMatch(/^http:\/\/files\.test\/lib\//);
    expect(existsSync(join(mediaRoot, "lib", "ok209.mp3"))).toBe(true);
    expect(existsSync(join(mediaRoot, "lib", "ok209.mp3.tmp"))).toBe(false);
    expect(existsSync(join(mediaRoot, "lib", "ok0.mp3"))).toBe(false);
    // cap atingido sem falha ⇒ media_ok true e fase nula (tudo que foi tentado baixou)
    expect(svc.getSyncStatus().current?.phase).toBeUndefined();
  });

  it("cold run cujo DB aponta p/ caminho ainda inexistente pula o snapshot", async () => {
    enterTmpCwd(true);
    const entries = baseEntries();
    const inner = fixtureFetcher(entries);
    const r = await svc.executeSyncRun(begin(), async (url) => {
      if (url.endsWith("/db/catalog-bundle"))
        process.env.DB_PATH = join(tmpRoot, "novo", "catalog.db");
      return inner(url);
    });
    expect(r.status).toBe("completed");
    expect(r.result).toMatchObject({ applied: true });
    expect(readdirSync(join(tmpRoot, "cwd", "backups", "snapshots"))).toEqual(
      [],
    );
    const db = new Database(join(tmpRoot, "novo", "catalog.db"), {
      readonly: true,
    });
    expect(
      db.prepare("SELECT name FROM musics WHERE id_music=1").get(),
    ).toEqual({ name: "M1" });
    db.close();
  });

  it("cold run com todas as mídias baixadas → media_ok e fase nula", async () => {
    enterTmpCwd(true);
    const entries = baseEntries();
    entries.set(
      "music_1.json",
      j({
        url_music: "http://files.test/m1.mp3",
        lyric: [{ id_lyric: 1, lyric: "letra", time: "00:00:00" }],
      }),
    );
    const inner = fixtureFetcher(entries);
    const runId = begin();
    const r = await svc.executeSyncRun(runId, async (url) => {
      if (url.endsWith("/db/catalog-bundle")) clearFiles();
      return inner(url);
    });
    expect(r.status).toBe("completed");
    expect(r.result).toMatchObject({
      applied: true,
      media_checked: 1,
      media_downloaded: 1,
      media_ok: true,
    });
    expect(svc.getSyncStatus().current?.phase).toBeUndefined();
    expect(existsSync(join(process.cwd(), "media", "m1.mp3"))).toBe(true);
  });

  it("DB em :memory: pula snapshot e a mídia (DB readonly indisponível) não falha o run", async () => {
    process.env.DB_PATH = ":memory:";
    const r = await svc.executeSyncRun(begin(), fixtureFetcher(baseEntries()));
    expect(r.status).toBe("completed");
    expect(r.result).toMatchObject({ applied: true, media_ok: true });
    expect(existsSync(join(env.SYNC_RAW_DIR, "pt_musics.json"))).toBe(true);
  });

  it("defaults de env (UPSTREAM, data/, backups/) resolvem relativos ao cwd", async () => {
    const cwd = enterTmpCwd(true);
    for (const k of [
      ...Object.keys(env),
      "UPSTREAM_API",
      "UPSTREAM_API_PUBLIC",
    ])
      delete process.env[k];
    const seen: string[] = [];
    const r = await svc.executeSyncRun(
      begin(),
      fixtureFetcher(baseEntries(), seen),
    );
    expect(r.status).toBe("completed");
    expect(seen[0]).toBe("https://api.louvorja.com.br/db/manifest");
    expect(existsSync(join(cwd, "data", "catalog.db"))).toBe(true);
    expect(existsSync(join(cwd, "backups", "raw", "pt_musics.json"))).toBe(
      true,
    );
    const st = JSON.parse(
      readFileSync(join(cwd, "backups", ".state_catalog.json"), "utf8"),
    );
    expect(st.manifestDigest).toBe(r.manifest_digest);
  });

  it("falha ao gravar o resultado propaga a rejeição de executeSyncRun", async () => {
    const runId = begin();
    const other = new Database(env.DB_PATH);
    await expect(
      svc.executeSyncRun(runId, async () => {
        other.exec("DROP TABLE sync_runs");
        other.close();
        return new Response("x", { status: 500 });
      }),
    ).rejects.toThrow(/sync_runs/);
  });
});

// ---------------------------------------------------------------------------
// lock / status / órfãos
// ---------------------------------------------------------------------------
describe("lock, status e triggerSyncRun", () => {
  it("isRunning reflete a tabela; getSyncStatus vazio → current null", () => {
    expect(svc.isRunning()).toBe(false);
    expect(svc.getSyncStatus()).toEqual({ current: null, history: [] });
    const b = svc.beginSyncRun("a@b");
    expect("runId" in b).toBe(true);
    expect(svc.isRunning()).toBe(true);
    expect(svc.getSyncStatus().current?.status).toBe("running");
  });

  it("conflito de run sem started_by informa 'cron'", () => {
    svc.getSyncStatus(); // cria o schema
    const db = new Database(env.DB_PATH);
    db.prepare(
      "INSERT INTO sync_runs (trigger_type, started_by, status, started_at) VALUES ('cron', NULL, 'running', '2026-01-01T00:00:00Z')",
    ).run();
    db.close();
    const c = svc.beginSyncRun("x@y");
    expect("conflict" in c && c.conflict.startedBy).toBe("cron");
  });

  it("triggerSyncRun conflita quando já há run ativo na tabela (lock livre)", () => {
    const first = svc.beginSyncRun("a@b");
    expect("runId" in first).toBe(true);
    const r = svc.triggerSyncRun("c@d");
    expect("conflict" in r).toBe(true);
    expect(upstreamMock).not.toHaveBeenCalled();
  });

  it("lock em memória ativo mas tabela livre: inicia nova tentativa e ainda conflita", async () => {
    let release!: (r: Response) => void;
    upstreamMock.mockImplementation(
      () => new Promise<Response>((res) => (release = res)),
    );
    const r1 = svc.triggerSyncRun("a@b");
    if ("conflict" in r1) throw new Error("conflito inesperado");
    // run 1 marcado como encerrado na tabela, mas o job (lock) ainda roda
    const db = new Database(env.DB_PATH);
    db.prepare("UPDATE sync_runs SET status='failed' WHERE id=?").run(r1.runId);
    db.close();
    const r2 = svc.triggerSyncRun("c@d");
    expect("conflict" in r2).toBe(true);
    if ("conflict" in r2) expect(r2.conflict.runId).toBeGreaterThan(r1.runId);
    release(new Response("x", { status: 500 }));
    await vi.waitFor(() => {
      const d = new Database(env.DB_PATH, { readonly: true });
      const row = d
        .prepare("SELECT result FROM sync_runs WHERE id=?")
        .get(r1.runId) as { result: string | null };
      d.close();
      expect(row.result).not.toBeNull();
    });
  });

  it("erro inesperado em executeSyncRun é logado e não derruba o processo", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    upstreamMock.mockImplementation(async () => {
      const other = new Database(env.DB_PATH);
      other.exec("DROP TABLE sync_runs");
      other.close();
      return new Response("x", { status: 500 });
    });
    const r = svc.triggerSyncRun("a@b");
    expect("runId" in r).toBe(true);
    await vi.waitFor(() =>
      expect(errSpy).toHaveBeenCalledWith(
        "[sync] erro inesperado:",
        expect.any(Error),
      ),
    );
  });

  it("recoverOrphanRuns reclassifica runs presos", () => {
    svc.beginSyncRun("a@b");
    expect(svc.recoverOrphanRuns()).toBe(1);
    expect(svc.isRunning()).toBe(false);
  });

  it("sem diretório de migrations o schema não é criado e a consulta falha", () => {
    enterTmpCwd(false);
    expect(() => svc.isRunning()).toThrow(/sync_runs/);
  });
});
