import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { writeTarball } from "../helpers/tarball.js";

// O tarball existe e o capítulo é lido, mas o carimbo (stat) falha logo depois
// — ex.: arquivo substituído/removido durante um deploy. A resposta deve sair
// normalmente, apenas sem gravar o .tarstamp.
vi.mock("../../src/lib/bibleTarball.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../src/lib/bibleTarball.js")>();
  return { ...real, tarballStamp: () => null };
});

import { existsSync } from "node:fs";
import { resolveBibleCacheDir } from "../../src/lib/bibleCacheDir.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("compat — capítulo multilíngue sem carimbo do tarball", () => {
  let app: SeededDb;
  let tarDir: string;
  const originalTarDir = process.env.BIBLE_TARBALL_DIR;

  beforeAll(async () => {
    tarDir = mkdtempSync(join(tmpdir(), "piano-tarstamp-"));
    process.env.BIBLE_TARBALL_DIR = tarDir;
    writeTarball(tarDir, "en", [
      { name: "bible_100_1_1.json", data: '{"1":"In the beginning"}' },
    ]);
    app = await setupSeededDb();
  }, 60000);

  afterAll(() => {
    app.cleanup();
    if (originalTarDir === undefined) delete process.env.BIBLE_TARBALL_DIR;
    else process.env.BIBLE_TARBALL_DIR = originalTarDir;
    rmSync(tarDir, { recursive: true, force: true });
  });

  it("serve o capítulo e não grava .tarstamp quando o carimbo é nulo", async () => {
    const res = await app.router.request("/json_db/bible_100_1_1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ 1: "In the beginning" });
    expect(existsSync(join(resolveBibleCacheDir(), "bible_100_1_1.json"))).toBe(
      true,
    );
    expect(
      existsSync(join(resolveBibleCacheDir(), "bible_100_1_1.tarstamp")),
    ).toBe(false);
  });
});
