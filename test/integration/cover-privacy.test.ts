import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");

/**
 * Cover privacy (t_c68a47ac, api — decisão Rafael 27/11):
 * capa privada/pública por coletânea. cover_url redigido para não-donos
 * quando cover_private=1; arquivo /file/custom também protegido.
 *
 * Compat: cover_private default 1 (nova coluna) — coletâneas legadas com
 * cover continuam visíveis só ao dono (LGPD conservador).
 */
describe("Cover privacy — cover_url por privacidade", () => {
  let app: SeededDb;
  let router: any;
  let ownerToken: string;
  let otherToken: string;
  let ownerId: number;
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });

  beforeAll(async () => {
    app = await setupSeededDb();
    router = app.router;
    const owner = registerUser("cover.owner@test.local", "SenhaForte1!");
    const other = registerUser("cover.other@test.local", "SenhaForte1!");
    ownerToken = owner.token;
    otherToken = other.token;
    ownerId = owner.id_user;
  });

  afterAll(() => app.cleanup());

  async function createCollection(
    token: string,
    visibility: "public" | "private",
    coverUrl: string | null,
    coverPrivate?: boolean,
  ): Promise<number> {
    const res = await router.request("/v1/custom/collections", {
      method: "POST",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({
        name: `cover-${visibility}-${Math.random().toString(36).slice(2, 7)}`,
        visibility,
        ...(coverUrl !== undefined ? { cover_url: coverUrl } : {}),
        ...(coverPrivate !== undefined ? { cover_private: coverPrivate } : {}),
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    return body.id_collection ?? body.id;
  }

  it("GET detail: cover_private=1 (default) → cover_url null para não-dono; dono vê", async () => {
    const id = await createCollection(
      ownerToken,
      "public",
      "/custom/1/imagens/capa.png",
    );
    // default: sem cover_private → 1 (privada)

    const asOwner = await router.request(`/v1/custom/collections/${id}`, {
      headers: auth(ownerToken),
    });
    expect(asOwner.status).toBe(200);
    expect((await asOwner.json()).cover_url).toBe("/custom/1/imagens/capa.png");

    const asOther = await router.request(`/v1/custom/collections/${id}`, {
      headers: auth(otherToken),
    });
    expect(asOther.status).toBe(200);
    expect((await asOther.json()).cover_url).toBeNull();

    const anon = await router.request(`/v1/custom/collections/${id}`);
    expect(anon.status).toBe(200);
    expect((await anon.json()).cover_url).toBeNull();
  });

  it("GET detail: cover_private=0 → cover_url público sem auth", async () => {
    const id = await createCollection(
      ownerToken,
      "public",
      "/custom/1/imagens/aberta.png",
      false,
    );
    const anon = await router.request(`/v1/custom/collections/${id}`);
    expect(anon.status).toBe(200);
    expect((await anon.json()).cover_url).toBe("/custom/1/imagens/aberta.png");
  });

  it("PUT cover_private atualiza privacidade da capa", async () => {
    const id = await createCollection(
      ownerToken,
      "public",
      "/custom/1/imagens/toggle.png",
      false,
    );
    const put = await router.request(`/v1/custom/collections/${id}`, {
      method: "PUT",
      headers: { ...auth(ownerToken), "content-type": "application/json" },
      body: JSON.stringify({ cover_private: true }),
    });
    expect(put.status).toBe(200);
    const asOther = await router.request(`/v1/custom/collections/${id}`, {
      headers: auth(otherToken),
    });
    expect((await asOther.json()).cover_url).toBeNull();
  });

  it("LIST pública: cover_private=1 → cover_url null na listagem", async () => {
    const priv = await createCollection(
      ownerToken,
      "public",
      "/custom/1/imagens/lp.png",
    );
    await createCollection(
      ownerToken,
      "public",
      "/custom/1/imagens/lpub.png",
      false,
    );

    const list = await router.request("/v1/custom/collections");
    expect(list.status).toBe(200);
    const items = (await list.json()).data;
    const privRow = items.find((c: any) => c.id_collection === priv);
    expect(privRow.cover_url).toBeNull();

    const listOwner = await router.request("/v1/custom/collections", {
      headers: auth(ownerToken),
    });
    const ownerItems = (await listOwner.json()).data;
    const ownRow = ownerItems.find((c: any) => c.id_collection === priv);
    expect(ownRow.cover_url).toBe("/custom/1/imagens/lp.png");
  });

  it("file guard: /file/custom de cover privada → 404 para não-dono, 200 p/ dono", async () => {
    // grava arquivo físico no CUSTOM_MEDIA_DIR do teste
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    // MEDIA_DIR do /file é process.cwd()/media (ver compat-file-disk-onda7)
    const dir = join(
      process.cwd(),
      "media",
      "custom",
      String(ownerId),
      "imagens",
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "guard.png"), Buffer.from("fakepng"));

    const priv = await createCollection(
      ownerToken,
      "public",
      `/custom/${ownerId}/imagens/guard.png`,
    );

    const res = await router.request(
      `/file/custom/${ownerId}/imagens/guard.png`,
    );
    expect(res.status).toBe(404);

    const resOther = await router.request(
      `/file/custom/${ownerId}/imagens/guard.png`,
      {
        headers: auth(otherToken),
      },
    );
    expect(resOther.status).toBe(404);

    const resOwner = await router.request(
      `/file/custom/${ownerId}/imagens/guard.png`,
      {
        headers: auth(ownerToken),
      },
    );
    expect(resOwner.status).toBe(200);

    const pub = await createCollection(
      ownerToken,
      "public",
      `/custom/${ownerId}/imagens/guard.png`,
      false,
    );
    expect(pub).toBeDefined();
    const resAnon = await router.request(
      `/file/custom/${ownerId}/imagens/guard.png`,
    );
    // agora é pública → anônimo vê
    expect(resAnon.status).toBe(200);
  });
  it("outra pessoa não pode publicar uma capa privada usando o mesmo caminho", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const path = `custom/${ownerId}/imagens/owner-only.png`;
    const directory = join(
      process.cwd(),
      "media",
      "custom",
      String(ownerId),
      "imagens",
    );
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "owner-only.png"), "private cover");
    await createCollection(ownerToken, "public", `/${path}`, true);
    await createCollection(otherToken, "public", `/${path}`, false);
    const anonymous = await router.request(`/file/${path}`);
    expect(anonymous.status).toBe(404);
    const other = await router.request(`/file/${path}`, {
      headers: auth(otherToken),
    });
    expect(other.status).toBe(404);
    const owner = await router.request(`/file/${path}`, {
      headers: auth(ownerToken),
    });
    expect(owner.status).toBe(200);
  });
  async function publishMusicMedia(
    token: string,
    visibility: "public" | "private",
    path: string,
  ) {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const diskPath = join(process.cwd(), "media", path);
    mkdirSync(dirname(diskPath), { recursive: true });
    writeFileSync(diskPath, "public media fixture");
    const file = app
      .getDb()
      .prepare("INSERT INTO files (name, path, type, url) VALUES (?, ?, ?, ?)")
      .run(
        path,
        `/${path}`,
        path.endsWith(".mp3") ? "audio" : "image",
        `/${path}`,
      );
    const collectionId = await createCollection(token, visibility, null);
    const res = await router.request(
      `/v1/custom/collections/${collectionId}/musics`,
      {
        method: "POST",
        headers: { ...auth(token), "content-type": "application/json" },
        body: JSON.stringify({
          name: "Public music",
          id_file_audio: Number(file.lastInsertRowid),
        }),
      },
    );
    expect(res.status).toBe(201);
    const music = await res.json();
    return {
      collectionId,
      musicId: music.id_music,
      fileId: Number(file.lastInsertRowid),
    };
  }

  it("áudio publicado pelo dono continua acessível em coletânea pública; privada bloqueia", async () => {
    const path = `custom/${ownerId}/audio/public-song.mp3`;
    const { collectionId, musicId, fileId } = await publishMusicMedia(
      ownerToken,
      "public",
      path,
    );
    const publicFile = await router.request(`/file/${path}`);
    expect(publicFile.status).toBe(200);
    expect(
      (
        await router.request(`/file/${path}`, {
          headers: { range: "bytes=0-3" },
        })
      ).status,
    ).toBe(206);
    expect(
      (
        await router.request(`/file/${path}`, {
          headers: { "if-none-match": publicFile.headers.get("etag") },
        })
      ).status,
    ).toBe(304);
    app
      .getDb()
      .prepare(
        "UPDATE custom_musics SET id_file_audio = NULL, id_file_instrumental = ? WHERE id_music = ?",
      )
      .run(fileId, musicId);
    expect((await router.request(`/file/${path}`)).status).toBe(200);
    app
      .getDb()
      .prepare(
        "UPDATE custom_collections SET visibility = 'private' WHERE id_collection = ?",
      )
      .run(collectionId);
    expect((await router.request(`/file/${path}`)).status).toBe(404);
    expect(
      (await router.request(`/file/${path}`, { headers: auth(ownerToken) }))
        .status,
    ).toBe(200);
    expect(
      (await router.request(`/file/${path}`, { headers: auth(otherToken) }))
        .status,
    ).toBe(404);
  });

  it("imagem e imagem de estrofe públicas continuam disponíveis; exclusão revoga acesso", async () => {
    const path = `custom/${ownerId}/imagens/public-song-image.png`;
    const { collectionId, musicId, fileId } = await publishMusicMedia(
      ownerToken,
      "public",
      path,
    );
    app
      .getDb()
      .prepare(
        "UPDATE custom_musics SET id_file_audio = NULL, id_file_image = ? WHERE id_music = ?",
      )
      .run(fileId, musicId);
    expect((await router.request(`/file/${path}`)).status).toBe(200);
    app
      .getDb()
      .prepare(
        "UPDATE custom_musics SET id_file_image = NULL WHERE id_music = ?",
      )
      .run(musicId);
    app
      .getDb()
      .prepare(
        "INSERT INTO custom_lyrics (id_music, lyric, id_file_image) VALUES (?, 'verse', ?)",
      )
      .run(musicId, fileId);
    expect((await router.request(`/file/${path}`)).status).toBe(200);
    app
      .getDb()
      .prepare("UPDATE custom_musics SET deleted_at = 1 WHERE id_music = ?")
      .run(musicId);
    expect((await router.request(`/file/${path}`)).status).toBe(404);
    app
      .getDb()
      .prepare("UPDATE custom_musics SET deleted_at = NULL WHERE id_music = ?")
      .run(musicId);
    app
      .getDb()
      .prepare(
        "UPDATE custom_collections SET deleted_at = 1 WHERE id_collection = ?",
      )
      .run(collectionId);
    expect((await router.request(`/file/${path}`)).status).toBe(404);
  });

  // SPEC cover-privacy-fix v1.1.0 (t_d2b9bfac, t_162164a9): ACs B1-B4.
  it("AC-B1: coletânea pública, música com id_file_audio de arquivo sob uid de OUTRO usuário (cópia) → anônimo 200", async () => {
    const path = `custom/${ownerId}/audio/copied-song.mp3`;
    await publishMusicMedia(otherToken, "public", path);
    // cópia: música pertence a other, arquivo está sob ownerId → sem match
    // de dono. Antes do fix: COALESCE(owner) mismatch → 404 (bug).
    expect((await router.request(`/file/${path}`)).status).toBe(200);
  });

  it("AC-B2: coletânea privada, mesmo cenário → 404 anônimo; dono do arquivo 200", async () => {
    const path = `custom/${ownerId}/audio/copied-private.mp3`;
    await publishMusicMedia(otherToken, "private", path);
    expect((await router.request(`/file/${path}`)).status).toBe(404);
    expect(
      (await router.request(`/file/${path}`, { headers: auth(otherToken) }))
        .status,
    ).toBe(404);
    expect(
      (await router.request(`/file/${path}`, { headers: auth(ownerToken) }))
        .status,
    ).toBe(200);
  });

  it("AC-B3: capa cover_private=1 → 404 anônimo; cover_private=0 → 200 (regressão do gate de capa preservada)", async () => {
    const path = `custom/${ownerId}/imagens/ac-b3.png`;
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(
      process.cwd(),
      "media",
      "custom",
      String(ownerId),
      "imagens",
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ac-b3.png"), "fakepng");
    await createCollection(ownerToken, "public", `/${path}`, true);
    expect((await router.request(`/file/${path}`)).status).toBe(404);
    await createCollection(ownerToken, "public", `/${path}`, false);
    expect((await router.request(`/file/${path}`)).status).toBe(200);
  });

  it("AC-B4: mídia órfã (nenhuma coletânea referencia) → 404 anônimo; dono 200", async () => {
    const path = `custom/${ownerId}/audio/orphan.mp3`;
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(
      process.cwd(),
      "media",
      "custom",
      String(ownerId),
      "audio",
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "orphan.mp3"), "orphan media");
    app
      .getDb()
      .prepare("INSERT INTO files (name, path, type, url) VALUES (?, ?, ?, ?)")
      .run(path, `/${path}`, "audio", `/${path}`);
    expect((await router.request(`/file/${path}`)).status).toBe(404);
    expect(
      (await router.request(`/file/${path}`, { headers: auth(ownerToken) }))
        .status,
    ).toBe(200);
  });

  it("SPEC v1.1.0 risco aceito: arquivo de capa privada re-referenciado por música de coletânea pública fica público", async () => {
    // supersede o teste v1.0 "terceiro não pode liberar mídia privada":
    // modelo de cópia por referência — se a música da cópia está em coletânea
    // pública, a mídia referenciada é pública (era pública pré-PR#315).
    const path = `custom/${ownerId}/imagens/shared-image.png`;
    await createCollection(ownerToken, "public", `/${path}`, true);
    await publishMusicMedia(otherToken, "public", path);
    expect((await router.request(`/file/${path}`)).status).toBe(200);
  });
});
