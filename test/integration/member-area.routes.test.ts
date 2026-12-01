/**
 * SPEC piano-site-area-membro v1.0.0 (frozen) — Área de Membro (API).
 * A1 register-member / member-reset · A2 members/me · A3 avatar · A4 invite.
 * ACs mapeados: AC1 (auth admin Firebase), AC1b (reset), AC2 (401/own-doc),
 * AC3 (profile_edited), AC4 (avatar), AC7 (invite idempotente), AC10 (revisao).
 */

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  memberIdFor,
  setMembersFirestoreForTests,
} from "../../src/v1/custom/members.service.js";
import {
  type DocData,
  fakeFirestore,
  seedMember,
} from "./members.routes.test.js";

// ── Fakes ──
type AdminCalls = { created: string[]; lookedUp: string[]; links: string[] };

function fakeAdmin(
  calls: AdminCalls,
  initialUsers: string[] = [],
): MemberAuthAdmin {
  const users = new Set<string>(initialUsers);
  return {
    async getUserByEmail(email: string) {
      calls.lookedUp.push(email);
      if (!users.has(email)) {
        throw Object.assign(new Error("user not found"), {
          code: "auth/user-not-found",
        });
      }
      return { uid: `uid:${email}` };
    },
    async createUser(input: { email: string }) {
      calls.created.push(input.email);
      users.add(input.email);
      return { uid: `uid:${input.email}` };
    },
    async generatePasswordResetLink(email: string) {
      if (!users.has(email)) {
        throw Object.assign(new Error("user not found"), {
          code: "auth/user-not-found",
        });
      }
      calls.links.push(email);
      return `https://reset.test/${encodeURIComponent(email)}`;
    },
  };
}

const sentMail: { to: string; subject: string }[] = [];

function buildApp(
  userEmail: string | null,
  opts?: { emailVerified?: boolean },
) {
  const fake = fakeFirestore();
  const docs = (fake as unknown as { docs: Map<string, DocData> }).docs;
  setMemberAreaFirestoreForTests(fake as never);
  // gmAuth (invite A4) consulta via members.service — mesmo fake:
  setMembersFirestoreForTests(fake as never);
  const h = new Hono();
  const stubAuth: MiddlewareHandler = async (c, next) => {
    if (userEmail)
      c.set("user", {
        id_user: 7,
        email: userEmail,
        display_name: "M",
        email_verified: opts?.emailVerified ?? true,
      });
    await next();
  };
  h.use("*", stubAuth);
  h.route("/v1/custom", memberAreaRoutes);
  return { app: h, docs, fake };
}

const HDR = { "content-type": "application/json", "x-tenant": "pianolouvorja" };

let calls: AdminCalls;
let avatarDir: string;

beforeEach(() => {
  calls = { created: [], lookedUp: [], links: [] };
  sentMail.length = 0;
  setMemberAdminForTests(fakeAdmin(calls));
  setMemberMailForTests(async (to, subject) => {
    sentMail.push({ to, subject });
    return true;
  });
  avatarDir = mkdtempSync(join(tmpdir(), "member-avatar-"));
  setMemberAreaAvatarDirForTests(avatarDir);
});

afterEach(() => {
  setMemberAreaFirestoreForTests(null);
  setMembersFirestoreForTests(null);
  setMemberAdminForTests(null);
  setMemberMailForTests(null);
  setMemberAreaAvatarDirForTests(null);
});

// ── A1: POST /auth/register-member ──
describe("A1 register-member", () => {
  it("sem doc members → 404 (convite-only)", async () => {
    const { app } = buildApp("membro@t.com");
    const res = await app.request("/v1/custom/auth/register-member", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({ email: "novo@t.com" }),
    });
    expect(res.status).toBe(404);
    expect(calls.created).toEqual([]);
  });

  it("doc pendente → cria Auth user + envia email com link (não senha)", async () => {
    const { app, docs } = buildApp(null);
    seedMember(docs, {
      id: "membro@t.com",
      tenant: "pianolouvorja",
      email: "membro@t.com",
      roles: ["tester"],
      status: "pendente",
    });
    const res = await app.request("/v1/custom/auth/register-member", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({ email: "Membro@T.com" }),
    });
    expect(res.status).toBe(201);
    expect(calls.created).toEqual(["membro@t.com"]);
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0]?.to).toBe("membro@t.com");
    expect(sentMail[0]?.subject).toContain("senha");
    // link, nunca senha em texto
    expect(calls.links).toEqual(["membro@t.com"]);
  });

  it("idempotente: re-execução não recria nem reenvia (200 already)", async () => {
    const { app, docs } = buildApp(null);
    seedMember(docs, {
      id: "membro@t.com",
      tenant: "pianolouvorja",
      email: "membro@t.com",
      roles: ["tester"],
      status: "aprovado",
    });
    const first = await app.request("/v1/custom/auth/register-member", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({ email: "membro@t.com" }),
    });
    expect(first.status).toBe(201);
    const second = await app.request("/v1/custom/auth/register-member", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({ email: "membro@t.com" }),
    });
    expect(second.status).toBe(200);
    expect(calls.created).toEqual(["membro@t.com"]);
    expect(sentMail).toHaveLength(1);
  });

  it("doc rejeitado/inativo → 422", async () => {
    const { app, docs } = buildApp(null);
    seedMember(docs, {
      id: "inat@t.com",
      tenant: "pianolouvorja",
      email: "inat@t.com",
      roles: [],
      status: "inativo",
    });
    const res = await app.request("/v1/custom/auth/register-member", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({ email: "inat@t.com" }),
    });
    expect(res.status).toBe(422);
  });

  it("tenant inválido → 400", async () => {
    const { app } = buildApp(null);
    const res = await app.request("/v1/custom/auth/register-member", {
      method: "POST",
      headers: { ...HDR, "x-tenant": "guitarra" },
      body: JSON.stringify({ email: "m@t.com" }),
    });
    expect(res.status).toBe(400);
  });
});

// ── A1: POST /auth/member-reset ──
describe("A1 member-reset (esqueci minha senha)", () => {
  it("auth user existe → envia email com link; 200", async () => {
    const { app } = buildApp(null);
    setMemberAdminForTests(fakeAdmin(calls, ["membro@t.com"]));
    const res = await app.request("/v1/custom/auth/member-reset", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({ email: "membro@t.com" }),
    });
    expect(res.status).toBe(200);
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0]?.to).toBe("membro@t.com");
  });

  it("auth user inexistente → 200 genérico (anti-enumeration), sem email", async () => {
    const { app } = buildApp(null);
    const res = await app.request("/v1/custom/auth/member-reset", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({ email: "ninguem@t.com" }),
    });
    expect(res.status).toBe(200);
    expect(sentMail).toHaveLength(0);
    const body = (await res.json()) as { message?: string };
    expect(body.message).toBeDefined();
  });
});

// ── A2: GET/PATCH /members/me ──
describe("A2 members/me", () => {
  it("sem token/user → 401 (AC2)", async () => {
    const { app } = buildApp(null);
    const get = await app.request("/v1/custom/members/me", { headers: HDR });
    expect(get.status).toBe(401);
    const patch = await app.request("/v1/custom/members/me", {
      method: "PATCH",
      headers: HDR,
      body: JSON.stringify({ name: "Hack" }),
    });
    expect(patch.status).toBe(401);
  });

  it("GET me: doc id=email → 200 com status; fallback doc id=hash também acha", async () => {
    const email = "membro@t.com";
    const byEmail = buildApp(email);
    seedMember(byEmail.docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      roles: ["tester"],
      status: "pendente",
    });
    const res = await byEmail.app.request("/v1/custom/members/me", {
      headers: HDR,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { email: string; status: string };
    expect(body.email).toBe(email);
    expect(body.status).toBe("pendente");

    const hash = memberIdFor("pianolouvorja", email);
    const byHash = buildApp(email);
    seedMember(byHash.docs, {
      id: hash,
      tenant: "pianolouvorja",
      email,
      roles: ["dev"],
      status: "aprovado",
    });
    const res2 = await byHash.app.request("/v1/custom/members/me", {
      headers: HDR,
    });
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { status: string };
    expect(body2.status).toBe("aprovado");
  });

  it("GET me sem doc (conta sem cadastro) → 404", async () => {
    const { app } = buildApp("semcadastro@t.com");
    const res = await app.request("/v1/custom/members/me", { headers: HDR });
    expect(res.status).toBe(404);
  });

  it("F1: email_verified=false → PATCH me 403 com mensagem clara (review rodada 1)", async () => {
    const email = "membro@t.com";
    const { app, docs } = buildApp(email, { emailVerified: false });
    seedMember(docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      status: "aprovado",
      name: "Nome",
    });
    const res = await app.request("/v1/custom/members/me", {
      method: "PATCH",
      headers: HDR,
      body: JSON.stringify({ name: "Hack" }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/verifique seu e-mail/i);
    // doc intocado: nenhuma edição gravada
    expect(docs.get(email)).not.toHaveProperty("profile_edited");
  });

  it("F1: email_verified=false → upload avatar 403 (não grava arquivo)", async () => {
    const email = "membro@t.com";
    const { app, docs } = buildApp(email, { emailVerified: false });
    setMemberAdminForTests(fakeAdmin(calls, [email]));
    seedMember(docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      status: "aprovado",
    });
    const fd = new FormData();
    fd.append(
      "file",
      // 403 dispara antes do parse do arquivo — blob qualquer serve
      new File([new Uint8Array(2048) as unknown as BlobPart], "eu.png", {
        type: "image/png",
      }),
    );
    const res = await app.request("/v1/custom/members/me/avatar", {
      method: "POST",
      headers: { "x-tenant": "pianolouvorja" },
      body: fd,
    });
    expect(res.status).toBe(403);
    // seed grava avatar_url: null → continua null (nada gravado)
    expect((docs.get(email) as { avatar_url: unknown }).avatar_url).toBeNull();
  });

  it("PATCH me: whitelist name/bio/github/instagram; ignora roles/status/gm (AC10/roles admin-only)", async () => {
    const email = "membro@t.com";
    const { app, docs } = buildApp(email);
    seedMember(docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      roles: ["tester"],
      status: "aprovado",
    });
    const res = await app.request("/v1/custom/members/me", {
      method: "PATCH",
      headers: HDR,
      body: JSON.stringify({
        name: "Novo Nome",
        bio: "nova bio",
        github: "rafael",
        instagram: "@rafa",
        roles: ["gm"],
        status: "aprovado",
        gm: true,
      }),
    });
    expect(res.status).toBe(200);
    const doc = docs.get(email) as Record<string, unknown>;
    expect(doc.name).toBe("Novo Nome");
    expect(doc.bio).toBe("nova bio");
    expect(doc.github).toBe("rafael");
    expect(doc.instagram).toBe("@rafa");
    expect(doc.roles).toEqual(["tester"]); // não veio do body
    expect(doc.gm).toBe(false);
    // AC3: marca perfil editado pelo membro (moderação não sobrescreve)
    expect(doc.profile_edited).toBe(true);
  });

  it("PATCH me com status=revisao → volta a pendente e limpa review_note (AC10)", async () => {
    const email = "membro@t.com";
    const { app, docs } = buildApp(email);
    seedMember(docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      roles: ["tester"],
      status: "revisao",
    });
    docs.set(email, {
      ...(docs.get(email) as DocData),
      review_note: "ajuste seu nome",
    });
    const res = await app.request("/v1/custom/members/me", {
      method: "PATCH",
      headers: HDR,
      body: JSON.stringify({ name: "Nome Corrigido" }),
    });
    expect(res.status).toBe(200);
    const doc = docs.get(email) as Record<string, unknown>;
    expect(doc.status).toBe("pendente");
    expect(doc.review_note).toBeUndefined();
    expect(doc.name).toBe("Nome Corrigido");
  });

  it("PATCH me não altera doc de outro membro (AC2)", async () => {
    const email = "a@t.com";
    const { app, docs } = buildApp(email);
    seedMember(docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      roles: ["tester"],
      status: "aprovado",
    });
    const other = "b@t.com";
    seedMember(docs, {
      id: other,
      tenant: "pianolouvorja",
      email: other,
      roles: ["tester"],
      status: "pendente",
    });
    await app.request("/v1/custom/members/me", {
      method: "PATCH",
      headers: HDR,
      body: JSON.stringify({ name: "Só o Meu" }),
    });
    expect((docs.get(other) as Record<string, unknown>).name).toBe(
      `Nome ${other}`,
    );
  });
});

// ── A3: avatar ──
describe("A3 avatar upload", () => {
  const email = "membro@t.com";
  const png1x1 = Buffer.from(
    "89504e470d0a1a0a0000000d494844520000000100000001080600000" +
      "01f15c4890000000d49444154789c6260000000060005" +
      "27de3aaa0000000049454e44ae426082",
    "hex",
  );

  function pngOfSize(bytes: number): Uint8Array {
    const pad = Math.max(0, bytes - png1x1.length - 100);
    const buf = Buffer.concat([png1x1, Buffer.alloc(pad, 0)]);
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    return out;
  }

  it("png ≤2MB → 201 salva em disco + atualiza avatar_url no doc", async () => {
    const { app, docs } = buildApp(email);
    seedMember(docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      roles: ["tester"],
      status: "aprovado",
    });
    const fd = new FormData();
    fd.append(
      "file",
      new File([pngOfSize(1024) as unknown as BlobPart], "eu.png", {
        type: "image/png",
      }),
    );
    const res = await app.request("/v1/custom/members/me/avatar", {
      method: "POST",
      body: fd,
      headers: { "x-tenant": "pianolouvorja" },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { url: string };
    expect(body.url).toMatch(/^\/custom\/7\/membros\//);
    const written = readFileSync(
      join(avatarDir, "7", "membros", body.url.split("/").pop()!),
    );
    expect(written.length).toBeGreaterThan(0);
    expect((docs.get(email) as Record<string, unknown>).avatar_url).toBe(
      body.url,
    );
  });

  it(">2MB → 413 com mensagem clara (AC4)", async () => {
    const { app, docs } = buildApp(email);
    seedMember(docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      roles: ["tester"],
      status: "aprovado",
    });
    const fd = new FormData();
    fd.append(
      "file",
      new File(
        [pngOfSize(3 * 1024 * 1024) as unknown as BlobPart],
        "grande.png",
        {
          type: "image/png",
        },
      ),
    );
    const res = await app.request("/v1/custom/members/me/avatar", {
      method: "POST",
      body: fd,
      headers: { "x-tenant": "pianolouvorja" },
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBeDefined();
  });

  it("formato inválido (txt) → 400 (AC4)", async () => {
    const { app, docs } = buildApp(email);
    seedMember(docs, {
      id: email,
      tenant: "pianolouvorja",
      email,
      roles: ["tester"],
      status: "aprovado",
    });
    const fd = new FormData();
    fd.append(
      "file",
      new File([Buffer.from("texto")], "eu.txt", { type: "text/plain" }),
    );
    const res = await app.request("/v1/custom/members/me/avatar", {
      method: "POST",
      body: fd,
      headers: { "x-tenant": "pianolouvorja" },
    });
    expect(res.status).toBe(400);
  });
});

// ── A4: POST /admin/members/invite ──
describe("A4 admin invite (em massa)", () => {
  it("sem user → 401; user não-GM → 403", async () => {
    const anon = buildApp(null);
    expect(
      (
        await anon.app.request("/v1/custom/admin/members/invite", {
          method: "POST",
          headers: HDR,
        })
      ).status,
    ).toBe(401);
    const plebeu = buildApp("plebeu@t.com");
    expect(
      (
        await plebeu.app.request("/v1/custom/admin/members/invite", {
          method: "POST",
          headers: HDR,
        })
      ).status,
    ).toBe(403);
  });

  it("GM: envia 1 email por aprovado sem senha; re-execução não duplica (AC7)", async () => {
    const gm = "gm@t.com";
    const { app, docs } = buildApp(gm);
    // gmAuth resolve por lookup determinístico (hash doc-id) — semeia na chave real
    const gmDocId = memberIdFor("pianolouvorja", gm);
    seedMember(docs, {
      id: gmDocId,
      tenant: "pianolouvorja",
      email: gm,
      roles: ["staff"],
      gm: true,
    });
    // GM já ativou a própria conta — convite já enviado:
    docs.set(gmDocId, {
      ...(docs.get(gmDocId) as DocData),
      invite_sent_at: new Date(),
    });
    seedMember(docs, {
      id: "aprovado1@t.com",
      tenant: "pianolouvorja",
      email: "aprovado1@t.com",
      roles: ["tester"],
      status: "aprovado",
    });
    seedMember(docs, {
      id: "pendente1@t.com",
      tenant: "pianolouvorja",
      email: "pendente1@t.com",
      roles: [],
      status: "pendente",
    });
    const first = await app.request("/v1/custom/admin/members/invite", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({}),
    });
    expect(first.status).toBe(200);
    const body1 = (await first.json()) as { invited: number; skipped: number };
    expect(body1.invited).toBe(1);
    expect(sentMail).toHaveLength(1);
    expect(
      (docs.get("aprovado1@t.com") as Record<string, unknown>).invite_sent_at,
    ).toBeDefined();

    // já tem auth user criado (createUser na 1ª onda) → 2ª onda idempotente
    const second = await app.request("/v1/custom/admin/members/invite", {
      method: "POST",
      headers: HDR,
      body: JSON.stringify({}),
    });
    expect(second.status).toBe(200);
    const body2 = (await second.json()) as { invited: number };
    expect(body2.invited).toBe(0);
    expect(sentMail).toHaveLength(1);
  });
});
