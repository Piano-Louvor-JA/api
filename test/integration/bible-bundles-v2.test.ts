import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { _resetBibleBundleCacheForTest } from "../../src/v1/bible/bundle.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

/**
 * SPEC-v2 ADR-v2-02 (opção A): o bundle offline fica só com a v1. As
 * versões 200-213 (migration 041) só têm livros 2000-3399, que o bundle
 * ignora; listadas no manifesto, apareciam sempre incompletas e o build
 * de release do desktop exige todas completas.
 */
describe("GET /v1/bible/bundles — versões SPEC-v2 fora do bundle", () => {
  let app: SeededDb;
  let router: any;
  let cacheDir: string;
  const originalCacheDir = process.env.BIBLE_CACHE_DIR;

  beforeAll(async () => {
    cacheDir = mkdtempSync(join(tmpdir(), "piano-bible-cache-v2-"));
    process.env.BIBLE_CACHE_DIR = cacheDir;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("upstream proibido")),
    );
    _resetBibleBundleCacheForTest();
    app = await setupSeededDb();
    router = app.router;
  });

  afterAll(() => {
    app.cleanup();
    rmSync(cacheDir, { recursive: true, force: true });
    if (originalCacheDir === undefined) delete process.env.BIBLE_CACHE_DIR;
    else process.env.BIBLE_CACHE_DIR = originalCacheDir;
    vi.unstubAllGlobals();
  });

  it("a migration 041 cadastrou as versões 200-213", () => {
    const ids = (
      app
        .getDb()
        .prepare("SELECT id_version FROM bible_versions")
        .all() as Array<{ id_version: string }>
    ).map((r) => Number(r.id_version));
    expect(ids).toEqual(expect.arrayContaining([200, 207, 213]));
  });

  it("manifesto não lista versões 200-213; v1 continua listada", async () => {
    const res = await router.request("/v1/bible/bundles");
    expect(res.status).toBe(200);
    const ids = (await res.json()).versions.map((v: any) => v.versionId);
    expect(ids.filter((id: number) => id >= 200 && id <= 213)).toEqual([]);
    expect(ids).toEqual(expect.arrayContaining([10, 100, 101]));
  });

  it("bundle de versão SPEC-v2 → 404", async () => {
    const res = await router.request("/v1/bible/bundles/213");
    expect(res.status).toBe(404);
  });
});
