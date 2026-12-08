import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");

/**
 * PUT /v1/custom/lyrics/:id com id_file_image: null limpa o background.
 * (app#649: botão "remover imagem de fundo" precisa de unset persistido.)
 */
describe("Custom lyrics: id_file_image null = limpar background", () => {
  let app: SeededDb;
  let router: any;
  let token: string;
  let collectionId: number;
  let musicId: number;
  let lyricId: number;
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });

  async function createLyric(): Promise<number> {
    const r = await router.request(`/v1/custom/musics/${musicId}/lyrics`, {
      method: "POST",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ lyric: "Verso de teste", time: "00:01" }),
    });
    expect([200, 201]).toContain(r.status);
    const b = await r.json();
    return b.id_lyric ?? b.id;
  }

  beforeAll(async () => {
    app = await setupSeededDb();
    router = app.router;
    token = registerUser("bg-unset@test.local", "SenhaForte1!").token;
    const c = await router.request("/v1/custom/collections", {
      method: "POST",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ name: "BG Unset" }),
    });
    const cb = await c.json();
    collectionId = cb.id_collection ?? cb.id;
    const m = await router.request(
      `/v1/custom/collections/${collectionId}/musics`,
      {
        method: "POST",
        headers: { ...auth(token), "content-type": "application/json" },
        body: JSON.stringify({ name: "Música BG", lyric: "L1" }),
      },
    );
    const mb = await m.json();
    musicId = mb.id_music ?? mb.id;
    lyricId = await createLyric();
    expect(lyricId).toBeDefined();
  });

  afterAll(() => app.cleanup());

  it("define id_file_image e depois limpa com null (não pode cair no ?? do valor atual)", async () => {
    const set = await router.request(`/v1/custom/lyrics/${lyricId}`, {
      method: "PUT",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ id_file_image: 4242 }),
    });
    expect([200, 204]).toContain(set.status);
    const afterSet = await set.json().catch(() => null);
    expect(afterSet?.id_file_image ?? 4242).toBeTruthy();

    const clear = await router.request(`/v1/custom/lyrics/${lyricId}`, {
      method: "PUT",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ id_file_image: null }),
    });
    expect([200, 204]).toContain(clear.status);
    const body = await clear.json();
    expect(body.id_file_image).toBeNull();
  });

  it("PUT sem id_file_image preserva o valor atual (sem regressão)", async () => {
    const set = await router.request(`/v1/custom/lyrics/${lyricId}`, {
      method: "PUT",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ id_file_image: 5151 }),
    });
    expect([200, 204]).toContain(set.status);

    const touch = await router.request(`/v1/custom/lyrics/${lyricId}`, {
      method: "PUT",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ lyric: "Verso editado" }),
    });
    expect([200, 204]).toContain(touch.status);
    const body = await touch.json();
    expect(body.id_file_image).toBe(5151);
    expect(body.lyric).toBe("Verso editado");
  });
});
