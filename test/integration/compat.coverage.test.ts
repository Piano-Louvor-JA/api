import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { _resetTarballIndexForTest } from "../../src/lib/bibleTarball.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");

/**
 * Ramos restantes de src/routes/compat.ts:
 * - catálogos {lang}_bible_book/_version sem JSON empacotado (cai no DB)
 * - idioma novo sem migration (lista vazia)
 * - /file/custom/* sem uid numérico e avatar de membro de dono inexistente
 */
describe("compat — catálogos bíblicos sem JSON empacotado", () => {
  let app: SeededDb;
  let router: any;
  let emptyTarDir: string;
  const originalTarDir = process.env.BIBLE_TARBALL_DIR;

  beforeAll(async () => {
    emptyTarDir = mkdtempSync(join(tmpdir(), "piano-empty-tar-"));
    process.env.BIBLE_TARBALL_DIR = emptyTarDir;
    _resetTarballIndexForTest();
    app = await setupSeededDb();
    router = app.router;
  }, 60000);

  afterAll(() => {
    app.cleanup();
    if (originalTarDir === undefined) delete process.env.BIBLE_TARBALL_DIR;
    else process.env.BIBLE_TARBALL_DIR = originalTarDir;
    rmSync(emptyTarDir, { recursive: true, force: true });
  });

  it("en_bible_book sem catálogo empacotado serve os livros do DB (sem filtro legado)", async () => {
    const res = await router.request("/json_db/en_bible_book");
    expect(res.status).toBe(200);
    const books = await res.json();
    expect(Array.isArray(books)).toBe(true);
    expect(books.length).toBeGreaterThan(0);
    const dbCount = (
      app
        .getDb()
        .prepare("SELECT COUNT(*) c FROM bible_books WHERE id_language='en'")
        .get() as { c: number }
    ).c;
    expect(books).toHaveLength(dbCount);
    expect(books[0]).toHaveProperty("id_bible_book");
  });

  it("en_bible_version sem catálogo empacotado serve as versões do DB", async () => {
    const res = await router.request("/json_db/en_bible_version");
    expect(res.status).toBe(200);
    const versions = await res.json();
    const dbCount = (
      app
        .getDb()
        .prepare("SELECT COUNT(*) c FROM bible_versions WHERE language='en'")
        .get() as { c: number }
    ).c;
    expect(versions.length).toBeGreaterThan(0);
    expect(versions).toHaveLength(dbCount);
  });

  it("idioma novo sem livros/versões no DB e sem JSON → lista vazia (200)", async () => {
    const db = app.getDb();
    db.prepare("DELETE FROM bible_books WHERE id_language = 'ar'").run();
    db.prepare("DELETE FROM bible_versions WHERE language = 'ar'").run();

    const books = await router.request("/json_db/ar_bible_book");
    expect(books.status).toBe(200);
    expect(await books.json()).toEqual([]);

    const versions = await router.request("/json_db/ar_bible_version");
    expect(versions.status).toBe(200);
    expect(await versions.json()).toEqual([]);
  });
});

describe("compat — /file/custom/* privacidade em caminhos atípicos", () => {
  let app: SeededDb;
  let router: any;
  let ownerId: number;

  beforeAll(async () => {
    app = await setupSeededDb();
    router = app.router;
    ownerId = registerUser("dono-avatar@test.local", "SenhaForte1!").id_user;
  }, 60000);

  afterAll(() => app.cleanup());

  it("custom/ sem diretório de uid numérico → 404 anônimo (sem dono identificável)", async () => {
    const res = await router.request("/file/custom/sem-uid.jpg");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("avatar de membro de uid inexistente → 404 anônimo", async () => {
    const res = await router.request("/file/custom/987654/membros/foto.jpg");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("avatar de membro de dono existente mas não aprovado → 404 anônimo", async () => {
    const res = await router.request(
      `/file/custom/${ownerId}/membros/foto.jpg`,
    );
    expect(res.status).toBe(404);
  });
});
