import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// Versões es v1 (10, 11, 12) vêm do upstream, não do tarball multilíngue.
// Bug: com o tarball "es" (versões v2 205/206), o fallback pelo DB mandava
// as v1 em espanhol para o tarball — 404 e o cache já baixado era apagado,
// deixando o bundle da SEV (12) incompleto (falta bible_12_67_1).
const { cleanTarDir } = vi.hoisted(() => {
  process.env.FETCH_TIMEOUT_MS = "1000";
  process.env.MEDIA_MIRROR = "off";
  process.env.ON_MISS_FETCH = "off";
  return {
    cleanTarDir: `${process.cwd()}/data/json_db/bible_multilingue`,
  };
});

import { createApp } from "../../src/app.js";
import { resolveBibleCacheDir } from "../../src/lib/bibleCacheDir.js";
import { _resetThrottleForTest } from "../../src/lib/upstream.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

process.env.BIBLE_TARBALL_DIR = cleanTarDir;

let fixture: SeededDb, app: ReturnType<typeof createApp>;

beforeAll(async () => {
  fixture = await setupSeededDb();
  app = createApp();
}, 60000);
afterEach(() => {
  vi.unstubAllGlobals();
  _resetThrottleForTest();
});
afterAll(() => fixture.cleanup());

function cachePath(key: string): string {
  return join(resolveBibleCacheDir(), `${key}.json`);
}

describe("Bíblias es v1 (10, 11, 12) seguem no upstream", () => {
  it("bible_12_67_1 (SEV Gn 1) busca no upstream e grava no cache", async () => {
    const key = "bible_12_67_1";
    rmSync(cachePath(key), { force: true });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            "1": "En el principio creó Dios los cielos y la tierra.",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(`/json_db/${key}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      "1": "En el principio creó Dios los cielos y la tierra.",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(existsSync(cachePath(key))).toBe(true);
    rmSync(cachePath(key), { force: true });
  });

  it("capítulo es v1 já em cache (sem carimbo de tarball) é servido, não apagado", async () => {
    const key = "bible_10_67_2";
    mkdirSync(resolveBibleCacheDir(), { recursive: true });
    writeFileSync(cachePath(key), JSON.stringify({ "1": "Y fueron acabados" }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(`/json_db/${key}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ "1": "Y fueron acabados" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(cachePath(key))).toBe(true);
    rmSync(cachePath(key), { force: true });
  });

  it("versão v2 (≥100) fora do mapa estático, com idioma de tarball no DB, vai ao tarball", async () => {
    const key = "bible_299_67_1";
    rmSync(cachePath(key), { force: true });
    fixture
      .getDb()
      .prepare(
        "INSERT OR REPLACE INTO bible_versions (id_version, name, language) VALUES ('299', 'Teste v2', 'es')",
      )
      .run();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(`/json_db/${key}`);
    // Capítulo ausente no tarball "es": 404 definitivo, sem upstream
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(cachePath(key))).toBe(false);
  });
});
