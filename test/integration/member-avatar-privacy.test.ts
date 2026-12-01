import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  memberIdFor,
  setMembersFirestoreForTests,
} from "../../src/v1/custom/members.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";
import { registerUser } from "./helpers/custom-auth-helpers.js";

describe("avatares: somente arquivo atual de membro aprovado é público", () => {
  let app: SeededDb;
  let owner: ReturnType<typeof registerUser>;
  let other: ReturnType<typeof registerUser>;
  let path: string;
  let directory: string;
  const docs = new Map<string, Record<string, unknown>>();
  let unavailable = false;
  const firestore = {
    collection: () => ({
      doc: (id: string) => ({
        get: async () => {
          if (unavailable) throw new Error("offline");
          return { exists: docs.has(id), data: () => docs.get(id) };
        },
      }),
    }),
  };
  const email = "avatar.owner@test.local";
  const member = (patch: Record<string, unknown> = {}) => ({
    email,
    tenant_id: "pianolouvorja",
    status: "aprovado",
    avatar_url: `/${path}`,
    ...patch,
  });
  beforeAll(async () => {
    app = await setupSeededDb();
    owner = registerUser(email, "SenhaForte1!");
    other = registerUser("avatar.other@test.local", "SenhaForte1!");
    directory = join(
      process.cwd(),
      "media",
      "custom",
      String(owner.id_user),
      "membros",
    );
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "avatar_current.webp"), "webp fixture");
    writeFileSync(join(directory, "avatar_old.png"), "old avatar");
    path = `custom/${owner.id_user}/membros/avatar_current.webp`;
    setMembersFirestoreForTests(firestore as never);
  });
  afterAll(() => {
    setMembersFirestoreForTests(null);
    rmSync(directory, { recursive: true, force: true });
    app.cleanup();
  });
  it("serve WebP aprovado sem token e desabilita armazenamento em cache", async () => {
    docs.set(email, member());
    const res = await app.router.request(`/file/${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });
  it("troca de avatar revoga o arquivo antigo", async () => {
    docs.set(email, member());
    const res = await app.router.request(
      `/file/custom/${owner.id_user}/membros/avatar_old.png`,
    );
    expect(res.status).toBe(404);
  });
  it("revoga aprovação antes de avaliar resposta condicional", async () => {
    docs.set(email, member());
    const current = await app.router.request(`/file/${path}`);
    const etag = current.headers.get("etag")!;
    docs.set(email, member({ status: "revisao" }));
    expect(
      (
        await app.router.request(`/file/${path}`, {
          headers: { "if-none-match": etag },
        })
      ).status,
    ).toBe(404);
  });
  it("dono lê avatar pendente; terceiros não", async () => {
    docs.set(email, member({ status: "pendente" }));
    expect(
      (
        await app.router.request(`/file/${path}`, {
          headers: { authorization: `Bearer ${owner.token}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.router.request(`/file/${path}`, {
          headers: { authorization: `Bearer ${other.token}` },
        })
      ).status,
    ).toBe(404);
  });
  it("tenant/email incorretos e falha do Firestore mantêm o arquivo privado", async () => {
    for (const patch of [
      { tenant_id: "outro" },
      { email: "outro@test.local" },
    ]) {
      docs.set(email, member(patch));
      expect((await app.router.request(`/file/${path}`)).status).toBe(404);
    }
    docs.set(email, member());
    unavailable = true;
    expect((await app.router.request(`/file/${path}`)).status).toBe(404);
    expect(
      (
        await app.router.request(`/file/${path}`, {
          headers: { authorization: `Bearer ${owner.token}` },
        })
      ).status,
    ).toBe(200);
    unavailable = false;
  });
  it("referência pública de coletânea e cadastro de terceiro não publicam avatar pendente", async () => {
    docs.clear();
    docs.set(email, member({ status: "pendente" }));
    docs.set(
      "avatar.other@test.local",
      member({ email: "avatar.other@test.local" }),
    );
    const collection = await app.router.request("/v1/custom/collections", {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Avatar reference",
        visibility: "public",
        cover_url: `/${path}`,
        cover_private: false,
      }),
    });
    expect(collection.status).toBe(201);
    expect((await app.router.request(`/file/${path}`)).status).toBe(404);
  });
  it("hash legado funciona sem doc email; doc email atual impede ressuscitar aprovação antiga", async () => {
    docs.clear();
    docs.set(memberIdFor("pianolouvorja", email), member());
    expect((await app.router.request(`/file/${path}`)).status).toBe(200);
    docs.set(email, member({ status: "inativo" }));
    expect((await app.router.request(`/file/${path}`)).status).toBe(404);
  });
});
