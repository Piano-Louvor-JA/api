/**
 * Rework PR #347 (t_13d068f7) — contador inserted.albums e capa NULL.
 *  (a) ensureAlbum (pt_musics.albums) e ensureAlbumDetail (album_{id}.json)
 *      devem somar .changes em inserted.albums (antes subcontavam: só
 *      insertAlbum de pt_categories contava).
 *  (b) álbum sem url_image fica com id_file_image NULL sem erro (ADR-11).
 * Driver: applyCatalogUpsert(byName) direto sobre DB temporário.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = {
  DB_PATH: "",
  SYNC_DATA_DIR: "",
  SYNC_RAW_DIR: "",
  SYNC_STATE_FILE: "",
} as Record<string, string>;
const saved: Record<string, string | undefined> = {};

function j(obj: unknown): Buffer {
  return Buffer.from(JSON.stringify(obj), "utf8");
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "albums-counter-"));
  env.DB_PATH = join(dir, "catalog.db");
  env.SYNC_DATA_DIR = join(dir, "data");
  env.SYNC_RAW_DIR = join(dir, "backups", "raw");
  env.SYNC_STATE_FILE = join(dir, "backups", ".state_catalog.json");
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  vi.resetModules();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("rework #347 — contador inserted.albums", () => {
  it("(a1) álbum criado só via pt_musics.albums conta em inserted.albums", async () => {
    const { applyCatalogUpsert } = await import(
      "../../src/v1/custom/sync-admin.service.js"
    );
    const byName = new Map<string, Buffer>([
      ["pt_categories.json", j([])],
      [
        "pt_musics.json",
        j([
          {
            id_music: 1,
            name: "M1",
            lyric: null,
            albums: [{ id_album: 77, name: "Via Musica", pivot: { track: 1 } }],
          },
        ]),
      ],
    ]);
    const r = applyCatalogUpsert(byName);
    const db = new Database(env.DB_PATH, { readonly: true });
    const row = db
      .prepare("SELECT count(*) c FROM albums WHERE id_album=77")
      .get() as { c: number };
    db.close();
    expect(row.c).toBe(1);
    expect(r.inserted.albums).toBe(1);
  });

  it("(a2) álbum criado só via album_{id}.json conta em inserted.albums", async () => {
    const { applyCatalogUpsert } = await import(
      "../../src/v1/custom/sync-admin.service.js"
    );
    const byName = new Map<string, Buffer>([
      ["pt_categories.json", j([])],
      ["pt_musics.json", j([])],
      [
        "album_88.json",
        j({
          id_album: 88,
          name: "Via Detail",
          color: "",
          url_image: null,
          musics: [],
        }),
      ],
    ]);
    const r = applyCatalogUpsert(byName);
    const db = new Database(env.DB_PATH, { readonly: true });
    const row = db
      .prepare("SELECT count(*) c FROM albums WHERE id_album=88")
      .get() as { c: number };
    db.close();
    expect(row.c).toBe(1);
    expect(r.inserted.albums).toBe(1);
  });

  it("(a3) 2ª aplicação não reconta (changes=0 em INSERT OR IGNORE)", async () => {
    const { applyCatalogUpsert } = await import(
      "../../src/v1/custom/sync-admin.service.js"
    );
    const byName = new Map<string, Buffer>([
      ["pt_categories.json", j([])],
      ["pt_musics.json", j([])],
      [
        "album_88.json",
        j({
          id_album: 88,
          name: "Via Detail",
          color: "",
          url_image: null,
          musics: [],
        }),
      ],
    ]);
    applyCatalogUpsert(byName);
    const second = applyCatalogUpsert(byName);
    expect(second.inserted.albums).toBe(0);
  });
});

describe("rework #347 — álbum sem capa", () => {
  it("(b) album_{id}.json sem url_image fica com id_file_image NULL sem erro", async () => {
    const { applyCatalogUpsert } = await import(
      "../../src/v1/custom/sync-admin.service.js"
    );
    const byName = new Map<string, Buffer>([
      ["pt_categories.json", j([])],
      ["pt_musics.json", j([])],
      [
        "album_690.json",
        j({
          id_album: 690,
          name: "Músicas Infantis",
          color: "",
          url_image: null,
          musics: [],
        }),
      ],
    ]);
    expect(() => applyCatalogUpsert(byName)).not.toThrow();
    const db = new Database(env.DB_PATH, { readonly: true });
    const row = db
      .prepare("SELECT id_file_image FROM albums WHERE id_album=690")
      .get() as { id_file_image: number | null };
    db.close();
    expect(row.id_file_image).toBeNull();
  });
});
