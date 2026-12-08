/**
 * Cobertura complementar da Área de Membro: tenant default/inválido,
 * ramos de erro do Firebase, perfil com campos ausentes, avatar (formatos,
 * ausência de doc/arquivo), convite em massa e Firestore/diretório padrão.
 */

import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const firestoreMock = vi.hoisted(() => ({
  getFirestore: vi.fn(),
}));
vi.mock("firebase-admin/firestore", () => ({
  getFirestore: firestoreMock.getFirestore,
}));
vi.mock("../../src/v1/custom/firebase-auth.middleware.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/v1/custom/firebase-auth.middleware.js")
  >("../../src/v1/custom/firebase-auth.middleware.js");
  return {
    ...actual,
    getFirebaseApp: vi.fn(async () => ({ name: "app-fake" })),
  };
});

import {
  memberAreaRoutes,
  setMemberAreaAvatarDirForTests,
  setMemberAreaFirestoreForTests,
} from "../../src/v1/custom/member-area.routes.js";
import {
  type MemberAuthAdmin,
  setMemberAdminForTests,
  setMemberMailForTests,
} from "../../src/v1/custom/member-auth.service.js";
import {
  isPublicMemberAvatar,
  memberIdFor,
  setMembersFirestoreForTests,
} from "../../src/v1/custom/members.service.js";
import {
  type DocData,
  fakeFirestore,
  seedMember,
} from "./members.routes.test.js";

const TENANT = "pianolouvorja";
const HDR = { "content-type": "application/json", "x-tenant": TENANT };
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

type StubUser = { id_user: number; email: string; display_name?: string };

function buildApp(userEmail: string | null, dbOverride?: unknown) {
  const fake = fakeFirestore();
  const docs = (fake as unknown as { docs: Map<string, DocData> }).docs;
  setMemberAreaFirestoreForTests((dbOverride ?? fake) as never);
  setMembersFirestoreForTests(fake as never);
  const h = new Hono();
  const stubAuth: MiddlewareHandler = async (c, next) => {
    if (userEmail) {
      const u: StubUser = { id_user: 7, email: userEmail, display_name: "M" };
      c.set("user", u);
    }
    await next();
  };
  h.use("*", stubAuth);
  h.route("/v1/custom", memberAreaRoutes);
  return { app: h, docs };
}

/** Firestore cujo doc devolve `data()` definido só nas primeiras `times` chamadas. */
function scriptedDb(
  docs: Map<string, DocData>,
  times: number,
  sets: DocData[] = [],
) {
  return {
    collection: () => ({
      doc: (id: string) => ({
        get: async () => {
          const d = docs.get(id);
          let n = 0;
          return {
            id,
            exists: !!d,
            data: () => (n++ < times ? d : undefined),
          };
        },
        set: async (data: DocData) => {
          sets.push(data);
        },
      }),
    }),
  };
}

function admin(overrides: Partial<MemberAuthAdmin> = {}): MemberAuthAdmin {
  return {
    getUserByEmail: async () => {
      throw Object.assign(new Error("nf"), { code: "auth/user-not-found" });
    },
    createUser: async (i) => ({ uid: `uid:${i.email}` }),
    generatePasswordResetLink: async (e) => `https://reset.test/${e}`,
    ...overrides,
  };
}

const post = (
  app: Hono,
  path: string,
  body: unknown,
  headers: Record<string, string> = HDR,
) =>
  app.request(`/v1/custom${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

let avatarDir: string;

beforeEach(() => {
  setMemberAdminForTests(admin());
  setMemberMailForTests(async () => true);
  avatarDir = mkdtempSync(join(tmpdir(), "member-cov-"));
  setMemberAreaAvatarDirForTests(avatarDir);
});

afterEach(() => {
  setMemberAreaFirestoreForTests(null);
  setMembersFirestoreForTests(null);
  setMemberAdminForTests(null);
  setMemberMailForTests(null);
  setMemberAreaAvatarDirForTests(null);
  firestoreMock.getFirestore.mockReset();
  vi.restoreAllMocks();
});

describe("tenant default (sem X-Tenant) e tenant inválido", () => {
  it("register/reset sem header resolvem pianolouvorja; tenant inválido → 400", async () => {
    const { app, docs } = buildApp(null);
    seedMember(docs, {
      id: "a@t.com",
      tenant: TENANT,
      email: "a@t.com",
      status: "pendente",
    });
    const ok = await post(
      app,
      "/auth/register-member",
      { email: "a@t.com" },
      { "content-type": "application/json" },
    );
    expect(ok.status).toBe(201);
    const empty = await post(
      app,
      "/auth/register-member",
      { email: "a@t.com" },
      { "content-type": "application/json", "x-tenant": "" },
    );
    expect(empty.status).toBe(201);
    const reset = await post(
      app,
      "/auth/member-reset",
      { email: "a@t.com" },
      { "content-type": "application/json" },
    );
    expect(reset.status).toBe(200);

    const bad = { "content-type": "application/json", "x-tenant": "outro" };
    for (const path of ["/auth/register-member", "/auth/member-reset"]) {
      const res = await post(app, path, { email: "a@t.com" }, bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Tenant inválido" });
    }
  });

  it("GET/PATCH/avatar com tenant inválido → 400; sem header usam o default", async () => {
    const { app, docs } = buildApp("m@t.com");
    seedMember(docs, {
      id: "m@t.com",
      tenant: TENANT,
      email: "m@t.com",
    });
    const bad = { "content-type": "application/json", "x-tenant": "outro" };
    expect(
      (await app.request("/v1/custom/members/me", { headers: bad })).status,
    ).toBe(400);
    expect(
      (
        await app.request("/v1/custom/members/me", {
          method: "PATCH",
          headers: bad,
          body: JSON.stringify({ name: "Novo Nome" }),
        })
      ).status,
    ).toBe(400);
    const fd = new FormData();
    fd.append("file", new File([new Uint8Array(PNG)], "a.png"));
    const avatar = await app.request("/v1/custom/members/me/avatar", {
      method: "POST",
      headers: { "x-tenant": "outro" },
      body: fd,
    });
    expect(avatar.status).toBe(400);
    expect(await avatar.json()).toEqual({ error: "Tenant inválido" });
    const noHeader = await app.request("/v1/custom/members/me");
    expect(noHeader.status).toBe(200);
  });

  it("anônimo em /members/me → 401 (requireMemberAuth)", async () => {
    const { app } = buildApp(null);
    for (const [method, path] of [
      ["GET", "/members/me"],
      ["PATCH", "/members/me"],
      ["POST", "/members/me/avatar"],
    ] as const) {
      const res = await app.request(`/v1/custom${path}`, {
        method,
        headers: HDR,
        body: method === "GET" ? undefined : JSON.stringify({ name: "Abc" }),
      });
      expect(res.status).toBe(401);
    }
  });
});

describe("findMemberDoc / register-member — ramos defensivos", () => {
  it("doc com e-mail diferente do solicitado não é o dono → 404", async () => {
    const { app, docs } = buildApp(null);
    seedMember(docs, {
      id: "x@t.com",
      tenant: TENANT,
      email: "outro@t.com",
    });
    const res = await post(app, "/auth/register-member", { email: "x@t.com" });
    expect(res.status).toBe(404);
  });

  it("doc existente sem dados legíveis é ignorado → 404", async () => {
    const docs = new Map<string, DocData>([["x@t.com", {}]]);
    const { app } = buildApp(null, scriptedDb(docs, 0));
    const res = await post(app, "/auth/register-member", { email: "x@t.com" });
    expect(res.status).toBe(404);
  });

  it("doc sem campo status → 422", async () => {
    const docs = new Map<string, DocData>([
      ["x@t.com", { tenant_id: TENANT, email: "x@t.com" }],
    ]);
    const { app } = buildApp(null, scriptedDb(docs, 1));
    const res = await post(app, "/auth/register-member", { email: "x@t.com" });
    expect(res.status).toBe(422);
  });

  it("encontrado pelo hash legado; dados lidos só no lookup → 422 (status vazio)", async () => {
    const id = memberIdFor(TENANT, "x@t.com");
    const docs = new Map<string, DocData>([
      [id, { tenant_id: TENANT, email: "x@t.com", status: "aprovado" }],
    ]);
    const { app } = buildApp(null, scriptedDb(docs, 1));
    const res = await post(app, "/auth/register-member", { email: "x@t.com" });
    expect(res.status).toBe(422);
  });

  it("conta já existente → 200 idempotente", async () => {
    setMemberAdminForTests(
      admin({ getUserByEmail: async () => ({ uid: "u" }) }),
    );
    const { app, docs } = buildApp(null);
    seedMember(docs, { id: "x@t.com", tenant: TENANT, email: "x@t.com" });
    const res = await post(app, "/auth/register-member", { email: "x@t.com" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { created: boolean }).created).toBe(false);
  });

  it("falha do Firebase: Error → mensagem; valor não-Error → mensagem padrão (500)", async () => {
    const { app, docs } = buildApp(null);
    seedMember(docs, { id: "x@t.com", tenant: TENANT, email: "x@t.com" });
    setMemberAdminForTests(
      admin({
        getUserByEmail: async () => {
          throw new Error("firebase fora do ar");
        },
      }),
    );
    const r1 = await post(app, "/auth/register-member", { email: "x@t.com" });
    expect(r1.status).toBe(500);
    expect(await r1.json()).toEqual({ error: "firebase fora do ar" });

    setMemberAdminForTests(
      admin({
        getUserByEmail: async () => {
          throw "falha opaca";
        },
      }),
    );
    const r2 = await post(app, "/auth/register-member", { email: "x@t.com" });
    expect(r2.status).toBe(500);
    expect(await r2.json()).toEqual({ error: "Erro no Firebase Auth" });
  });
});

describe("member-reset — erros ao gerar link", () => {
  const withUser = (
    gen: MemberAuthAdmin["generatePasswordResetLink"],
  ): MemberAuthAdmin =>
    admin({
      getUserByEmail: async () => ({ uid: "u" }),
      generatePasswordResetLink: gen,
    });

  it("erro inesperado → 500", async () => {
    setMemberAdminForTests(
      withUser(async () => {
        throw new Error("quota");
      }),
    );
    const { app } = buildApp(null);
    const res = await post(app, "/auth/member-reset", { email: "x@t.com" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "Erro ao processar solicitação",
    });
  });

  it("user-not-found na geração do link (corrida) → 200 genérico sem email", async () => {
    setMemberAdminForTests(
      withUser(async () => {
        throw Object.assign(new Error("gone"), {
          code: "auth/user-not-found",
        });
      }),
    );
    const { app } = buildApp(null);
    const res = await post(app, "/auth/member-reset", { email: "x@t.com" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { email_sent: boolean }).email_sent).toBe(
      false,
    );
  });
});

describe("GET/PATCH /members/me — campos ausentes e doc inexistente", () => {
  const email = "m@t.com";

  it("GET sem doc → 404; doc mínimo → defaults nulos/vazios", async () => {
    const { app, docs } = buildApp(email);
    const r404 = await app.request("/v1/custom/members/me", { headers: HDR });
    expect(r404.status).toBe(404);
    docs.set(email, { tenant_id: TENANT, email });
    const res = await app.request("/v1/custom/members/me", { headers: HDR });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: email,
      tenant_id: TENANT,
      email,
      name: "",
      avatar_url: null,
      bio: null,
      github: null,
      instagram: null,
      since: null,
      roles: [],
      status: "",
      review_note: null,
    });
  });

  it("GET com dados desaparecendo após o lookup → resposta com defaults", async () => {
    const docs = new Map<string, DocData>([
      [email, { tenant_id: TENANT, email, roles: ["a"], bio: "oi" }],
    ]);
    const { app } = buildApp(email, scriptedDb(docs, 1));
    const res = await app.request("/v1/custom/members/me", { headers: HDR });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.roles).toEqual([]);
    expect(body.tenant_id).toBe("");
  });

  it("PATCH sem doc → 404", async () => {
    const { app } = buildApp(email);
    const res = await app.request("/v1/custom/members/me", {
      method: "PATCH",
      headers: HDR,
      body: JSON.stringify({ name: "Novo Nome" }),
    });
    expect(res.status).toBe(404);
  });

  it("PATCH aceita null (limpa campo) e ignora chaves ausentes", async () => {
    const { app, docs } = buildApp(email);
    docs.set(email, {
      tenant_id: TENANT,
      email,
      name: "Nome",
      bio: "bio antiga",
      github: "gh",
      status: "aprovado",
    });
    const res = await app.request("/v1/custom/members/me", {
      method: "PATCH",
      headers: HDR,
      body: JSON.stringify({ bio: null, instagram: "@ig" }),
    });
    expect(res.status).toBe(200);
    const saved = docs.get(email) as Record<string, unknown>;
    expect(saved.bio).toBeNull();
    expect(saved.instagram).toBe("@ig");
    expect(saved.github).toBe("gh");
    expect(saved.status).toBe("aprovado");
    expect(saved.profile_edited).toBe(true);
  });

  it("PATCH com dados ilegíveis após o lookup parte de objeto vazio", async () => {
    const docs = new Map<string, DocData>([
      [email, { tenant_id: TENANT, email }],
    ]);
    const sets: DocData[] = [];
    const { app } = buildApp(email, scriptedDb(docs, 1, sets));
    const res = await app.request("/v1/custom/members/me", {
      method: "PATCH",
      headers: HDR,
      body: JSON.stringify({ name: "Nome Novo" }),
    });
    expect(res.status).toBe(200);
    expect(sets).toHaveLength(1);
    expect(sets[0].name).toBe("Nome Novo");
    expect(sets[0].tenant_id).toBeUndefined();
    expect(sets[0].profile_edited).toBe(true);
  });
});

describe("POST /members/me/avatar — validações e gravação", () => {
  const email = "m@t.com";
  const seed = (docs: Map<string, DocData>) =>
    seedMember(docs, { id: email, tenant: TENANT, email });
  const send = (app: Hono, fd: FormData) =>
    app.request("/v1/custom/members/me/avatar", {
      method: "POST",
      body: fd,
      headers: { "x-tenant": TENANT },
    });
  const fileFd = (bytes: Uint8Array | Buffer, name: string) => {
    const fd = new FormData();
    fd.append("file", new File([new Uint8Array(bytes)], name));
    return fd;
  };

  it("sem doc de membro → 404", async () => {
    const { app } = buildApp(email);
    const res = await send(app, fileFd(PNG, "a.png"));
    expect(res.status).toBe(404);
  });

  it("campo file ausente ou texto → 400", async () => {
    const { app, docs } = buildApp(email);
    seed(docs);
    expect((await send(app, new FormData())).status).toBe(400);
    const fd = new FormData();
    fd.append("file", "texto");
    expect((await send(app, fd)).status).toBe(400);
  });

  it("extensão não permitida ou sem extensão → 400", async () => {
    const { app, docs } = buildApp(email);
    seed(docs);
    expect((await send(app, fileFd(PNG, "a.gif"))).status).toBe(400);
    expect((await send(app, fileFd(PNG, "semextensao"))).status).toBe(400);
    expect((await send(app, fileFd(PNG, ".png"))).status).toBe(400);
  });

  it("conteúdo não corresponde à extensão → 400", async () => {
    const { app, docs } = buildApp(email);
    seed(docs);
    const res = await send(app, fileFd(Buffer.from("not an image"), "a.png"));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/Conteúdo/);
  });

  it("jpeg → salvo como .jpg; webp aceito; doc legível apenas no lookup ainda grava", async () => {
    const { app, docs } = buildApp(email);
    seed(docs);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
    const r1 = await send(app, fileFd(jpeg, "Foto.JPEG"));
    expect(r1.status).toBe(201);
    expect(((await r1.json()) as { url: string }).url).toMatch(/\.jpg$/);
    const webp = Buffer.from("RIFF0000WEBPVP8 ");
    const r2 = await send(app, fileFd(webp, "a.webp"));
    expect(r2.status).toBe(201);
    expect(((await r2.json()) as { url: string }).url).toMatch(/\.webp$/);
    expect(readdirSync(join(avatarDir, "7", "membros")).length).toBeGreaterThan(
      0,
    );
  });

  it("dados ilegíveis após o lookup: grava avatar_url sem os campos antigos", async () => {
    const docs = new Map<string, DocData>([
      [email, { tenant_id: TENANT, email }],
    ]);
    const sets: DocData[] = [];
    const { app } = buildApp(email, scriptedDb(docs, 1, sets));
    const res = await send(app, fileFd(PNG, "a.png"));
    expect(res.status).toBe(201);
    expect(sets).toHaveLength(1);
    expect(sets[0].avatar_url).toMatch(/^\/custom\/7\/membros\/avatar_/);
    expect(sets[0].tenant_id).toBeUndefined();
  });

  it("sem override de diretório usa <cwd>/media/custom", async () => {
    setMemberAreaAvatarDirForTests(null);
    const cwd = mkdtempSync(join(tmpdir(), "member-cwd-"));
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const { app, docs } = buildApp(email);
    seed(docs);
    const res = await send(app, fileFd(PNG, "a.png"));
    expect(res.status).toBe(201);
    expect(
      readdirSync(join(cwd, "media", "custom", "7", "membros")).length,
    ).toBe(1);
  });
});

describe("POST /admin/members/invite — convite em massa", () => {
  const gm = "gm@t.com";
  const hdr = { "content-type": "application/json" };

  function seedGm(docs: Map<string, DocData>) {
    seedMember(docs, {
      id: memberIdFor(TENANT, gm),
      tenant: TENANT,
      email: gm,
      gm: true,
      status: "pendente",
    });
  }

  it("tenant inválido → 400 (gmAuth); sem header usa o default", async () => {
    const { app, docs } = buildApp(gm);
    seedGm(docs);
    const bad = await post(
      app,
      "/admin/members/invite",
      {},
      {
        ...hdr,
        "x-tenant": "outro",
      },
    );
    expect(bad.status).toBe(400);
    const res = await post(app, "/admin/members/invite", {}, hdr);
    expect(res.status).toBe(200);
    const empty = await post(
      app,
      "/admin/members/invite",
      {},
      {
        ...hdr,
        "x-tenant": "",
      },
    );
    expect(empty.status).toBe(200);
  });

  it("classifica: convidado, pulados (status, já convidado, sem email, conta existente) e erros", async () => {
    const mailFailing = new Set<string>(["semmail@t.com"]);
    setMemberMailForTests(async (to) => !mailFailing.has(to));
    setMemberAdminForTests(
      admin({
        getUserByEmail: async (e) => {
          if (e === "existe@t.com") return { uid: "u" };
          if (e === "quebra@t.com") throw new Error("auth down");
          if (e === "opaco@t.com") throw "falha";
          throw Object.assign(new Error("nf"), { code: "auth/user-not-found" });
        },
      }),
    );
    const { app, docs } = buildApp(gm);
    seedGm(docs);
    const mk = (id: string, extra: DocData = {}) =>
      docs.set(id, {
        tenant_id: TENANT,
        email: id,
        status: "aprovado",
        ...extra,
      });
    mk("novo@t.com");
    mk("semmail@t.com"); // criada, email falhou → conta como convidado
    mk("pend@t.com", { status: "pendente" });
    mk("ja@t.com", { invite_sent_at: new Date() });
    mk("existe@t.com");
    mk("quebra@t.com");
    mk("opaco@t.com");
    docs.set("vazio", { tenant_id: TENANT, status: "aprovado" });

    const res = await post(app, "/admin/members/invite", {}, HDR);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      invited: number;
      skipped: number;
      errors: { email: string; error: string }[];
    };
    expect(body.invited).toBe(2);
    expect(body.skipped).toBe(5); // gm pendente, pendente, já convidado, conta existente, sem email
    expect(body.errors).toEqual(
      expect.arrayContaining([
        { email: "quebra@t.com", error: "auth down" },
        { email: "opaco@t.com", error: "erro" },
      ]),
    );
    expect(docs.get("novo@t.com")?.invite_sent_at).toBeInstanceOf(Date);
    expect(docs.get("existe@t.com")?.invite_sent_at).toBeInstanceOf(Date);
    expect(docs.get("quebra@t.com")?.invite_sent_at).toBeUndefined();
  });
});

describe("Firestore padrão (sem override)", () => {
  it("getDb resolve getFirestore(getFirebaseApp())", async () => {
    const docs = new Map<string, DocData>([
      ["m@t.com", { tenant_id: TENANT, email: "m@t.com", name: "Real" }],
    ]);
    firestoreMock.getFirestore.mockReturnValue(scriptedDb(docs, 99));
    const { app } = buildApp("m@t.com");
    setMemberAreaFirestoreForTests(null);
    const res = await app.request("/v1/custom/members/me", { headers: HDR });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { name: string }).name).toBe("Real");
    expect(firestoreMock.getFirestore).toHaveBeenCalledWith({
      name: "app-fake",
    });
  });
});

describe("isPublicMemberAvatar — entradas rejeitadas antes do Firestore", () => {
  it("caminho fora do padrão ou e-mail vazio → false", async () => {
    expect(await isPublicMemberAvatar("m@t.com", "custom/7/x.png")).toBe(false);
    expect(
      await isPublicMemberAvatar("   ", "custom/7/membros/avatar_1.png"),
    ).toBe(false);
  });
});
