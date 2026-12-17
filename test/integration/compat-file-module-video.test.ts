// Vídeos de fundo dos Fundos Musicais: mp4 em modulos/ servido só do disco
// (nunca via mirror on-demand).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

let fixture: SeededDb, dir: string, prefix: string;
const fetchSpy = vi.spyOn(globalThis, "fetch");
beforeAll(async () => {
  const modulos = join(process.cwd(), "media", "modulos");
  mkdirSync(modulos, { recursive: true });
  dir = mkdtempSync(join(modulos, "test-video-"));
  prefix = `modulos/${basename(dir)}`;
  writeFileSync(join(dir, "fundo.mp4"), Buffer.alloc(2048, 3));
  fixture = await setupSeededDb();
});
afterAll(() => {
  fixture.cleanup();
  rmSync(dir, { recursive: true, force: true });
  fetchSpy.mockRestore();
});

it("serve mp4 local de modulos/ com video/mp4 e range", async () => {
  const res = await fixture.router.request(`/file/${prefix}/fundo.mp4`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("video/mp4");
  expect(res.headers.get("content-length")).toBe("2048");

  const part = await fixture.router.request(`/file/${prefix}/fundo.mp4`, {
    headers: { range: "bytes=0-99" },
  });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe("bytes 0-99/2048");
});

it("mp4 ausente dá 404 sem consultar o upstream", async () => {
  fetchSpy.mockClear();
  const res = await fixture.router.request(`/file/${prefix}/nao-existe.mp4`);
  expect(res.status).toBe(404);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("mp4 fora de modulos/ continua bloqueado", async () => {
  const res = await fixture.router.request("/file/hinos/video.mp4");
  expect(res.status).toBe(400);
});
