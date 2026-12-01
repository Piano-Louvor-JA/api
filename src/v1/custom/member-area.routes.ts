/**
 * SPEC piano-site-area-membro v1.0.0 (frozen) — Área de Membro (API).
 *
 * A1  POST /v1/custom/auth/register-member  — cria Auth user p/ cadastro
 *     pendente/aprovado existente + email "defina sua senha" (idempotente)
 * A1  POST /v1/custom/auth/member-reset     — fluxo "esqueci minha senha"
 * A2  GET/PATCH /v1/custom/members/me       — perfil do próprio membro
 * A3  POST /v1/custom/members/me/avatar     — upload ≤2MB jpg/png/webp
 * A4  POST /v1/custom/admin/members/invite  — convite em massa (GM)
 *
 * Identidade do doc (decisão de orquestração): SPEC nomeia `members/{email}`
 * como fonte da verdade — a moderação (review.post do site) grava com
 * doc-id = email. O CRUD admin legado usa `memberIdFor(tenant,email)`.
 * Este módulo resolve na ordem: doc(email) → doc(hash); escreve de volta no
 * MESMO ref encontrado; doc novo (PATCH sem doc) é criado com doc-id = email
 * (SPEC) — o mesmo email nunca gera dois docs porque o lookup cobre as duas
 * chaves antes de criar.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getFirestore } from "firebase-admin/firestore";
import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { firebaseAuth } from "./firebase-auth.middleware.js";
import { gmAuth } from "./gm.middleware.js";
import {
  createMemberAccountWithInvite,
  hasAuthUser,
  isUserNotFound,
  sendInviteEmail,
} from "./member-auth.service.js";
import { memberIdFor, normalizeEmail } from "./members.service.js";

const MEMBER_TENANTS = ["pianolouvorja"] as const;
const PUBLIC_SITE_URL =
  process.env.PUBLIC_SITE_URL ?? "https://staging.pianolouvorja.com.br";

const tenantHeader = z.string().optional().openapi("X-Tenant", {
  description: "Tenant opcional; ausente resolve pianolouvorja.",
});

function resolveTenant(
  headerValue: string | undefined,
): { ok: true; tenant: string } | { ok: false } {
  if (headerValue === undefined || headerValue === "") {
    return { ok: true, tenant: "pianolouvorja" };
  }
  return (MEMBER_TENANTS as readonly string[]).includes(headerValue)
    ? { ok: true, tenant: headerValue }
    : { ok: false };
}

// ── Firestore injetável para testes (padrão do módulo members) ──
let firestoreOverride: ReturnType<typeof getFirestore> | null = null;

export function setMemberAreaFirestoreForTests(
  firestore: ReturnType<typeof getFirestore> | null,
): void {
  firestoreOverride = firestore;
}

async function getDb(): Promise<ReturnType<typeof getFirestore>> {
  if (firestoreOverride) return firestoreOverride;
  return getFirestore(
    await import("./firebase-auth.middleware.js").then((m) =>
      m.getFirebaseApp(),
    ),
  );
}

// ── A3: diretório de avatar injetável ──
let avatarDirOverride: string | null = null;

export function setMemberAreaAvatarDirForTests(dir: string | null): void {
  avatarDirOverride = dir;
}

function avatarDir(): string {
  return avatarDirOverride ?? join(process.cwd(), "media", "custom");
}

// ── Auth de membro: firebaseAuth (optional) + 401 se anônimo (AC2) ──
type MemberEnv = {
  Variables: {
    user?: {
      id_user: number;
      email: string;
      display_name?: string;
      /** SPEC F1: presente quando auth via Firebase ID token */
      email_verified?: boolean;
    };
  };
};

export const requireMemberAuth: MiddlewareHandler<MemberEnv> =
  createMiddleware<MemberEnv>(async (c, next) => {
    if (!c.get("user")) return c.json({ error: "Não autenticado" }, 401);
    await next();
  });

// ── Lookup do doc do membro (email-key primeiro, hash fallback) ──
type DocRef = ReturnType<
  ReturnType<typeof getFirestore>["collection"]["prototype"]["doc"]
>;
type DocSnap = {
  id: string;
  exists: boolean;
  data: () => Record<string, unknown> | undefined;
};

async function findMemberDoc(
  db: Awaited<ReturnType<typeof getDb>>,
  tenant: string,
  email: string,
): Promise<{ ref: DocRef; snap: DocSnap } | null> {
  const candidates = [email, memberIdFor(tenant, email)];
  for (const id of candidates) {
    const ref = db.collection("members").doc(id) as DocRef;
    const snap = (await ref.get()) as unknown as DocSnap;
    if (snap.exists) {
      const data = snap.data() ?? {};
      // cross-tenant: doc existe mas não é deste tenant → não é o dono
      if (data.tenant_id === tenant && data.email === email) {
        return { ref, snap };
      }
    }
  }
  return null;
}

// ════════ Schemas ════════

const ErrorJson = {
  "application/json": { schema: z.object({ error: z.string() }) },
};

const EmailBody = z.object({ email: z.string().email() });

const MemberMeSchema = z
  .object({
    id: z.string(),
    tenant_id: z.string(),
    email: z.string(),
    name: z.string(),
    avatar_url: z.string().nullable(),
    bio: z.string().nullable(),
    github: z.string().nullable(),
    instagram: z.string().nullable(),
    since: z.unknown(),
    roles: z.array(z.string()),
    status: z.string(),
    review_note: z.string().nullable(),
  })
  .openapi("MemberMe");

const PatchMeBody = z
  .object({
    name: z.string().min(2).max(120).optional(),
    bio: z.string().max(1000).nullable().optional(),
    github: z.string().max(120).nullable().optional(),
    instagram: z.string().max(120).nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "Ao menos um campo é obrigatório");

const registerRoute = createRoute({
  method: "post",
  path: "/auth/register-member",
  tags: ["custom"],
  description:
    "Cria a conta Auth de um cadastro existente (pendente/aprovado) e envia email 'defina sua senha'. Idempotente.",
  request: {
    headers: z.object({ "X-Tenant": tenantHeader }),
    body: {
      content: { "application/json": { schema: EmailBody } },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ created: z.boolean(), message: z.string() }),
        },
      },
      description: "Conta já existia (idempotente)",
    },
    201: {
      content: {
        "application/json": {
          schema: z.object({ created: z.boolean(), email_sent: z.boolean() }),
        },
      },
      description: "Conta criada e convite enviado",
    },
    404: { content: ErrorJson, description: "Cadastro não encontrado" },
    422: { content: ErrorJson, description: "Status não permite conta" },
    400: { content: ErrorJson, description: "Payload/tenant inválido" },
    500: { content: ErrorJson, description: "Erro no Firebase Auth" },
  },
});

const resetRoute = createRoute({
  method: "post",
  path: "/auth/member-reset",
  tags: ["custom"],
  description:
    "Envia o email de redefinição/definição de senha (Firebase). Resposta genérica 200 (anti-enumeration).",
  request: {
    headers: z.object({ "X-Tenant": tenantHeader }),
    body: {
      content: { "application/json": { schema: EmailBody } },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ message: z.string(), email_sent: z.boolean() }),
        },
      },
      description: "Solicitação aceita",
    },
    400: { content: ErrorJson, description: "Payload inválido" },
    500: { content: ErrorJson, description: "Erro ao processar solicitação" },
  },
});

const getMeRoute = createRoute({
  method: "get",
  path: "/members/me",
  tags: ["custom"],
  description:
    "Perfil completo do membro autenticado (inclui status e review_note)",
  middleware: [requireMemberAuth] as const,
  request: { headers: z.object({ "X-Tenant": tenantHeader }) },
  responses: {
    200: {
      content: { "application/json": { schema: MemberMeSchema } },
      description: "Membro",
    },
    400: { content: ErrorJson, description: "Tenant inválido" },
    401: { content: ErrorJson, description: "Não autenticado" },
    404: { content: ErrorJson, description: "Sem cadastro de membro" },
  },
});

const patchMeRoute = createRoute({
  method: "patch",
  path: "/members/me",
  tags: ["custom"],
  description:
    "Edita o próprio perfil (name/bio/github/instagram). Em status=revisao, salvar volta a pendente e limpa review_note.",
  middleware: [requireMemberAuth] as const,
  request: {
    headers: z.object({ "X-Tenant": tenantHeader }),
    body: {
      content: { "application/json": { schema: PatchMeBody } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: MemberMeSchema } },
      description: "Atualizado",
    },
    400: { content: ErrorJson, description: "Tenant/payload inválido" },
    401: { content: ErrorJson, description: "Não autenticado" },
    403: { content: ErrorJson, description: "E-mail não verificado (SPEC F1)" },
    404: { content: ErrorJson, description: "Sem cadastro de membro" },
  },
});

const avatarRoute = createRoute({
  method: "post",
  path: "/members/me/avatar",
  tags: ["custom"],
  description:
    "Upload de avatar (jpg/png/webp, ≤2MB). Grava em media/custom e atualiza avatar_url.",
  middleware: [requireMemberAuth] as const,
  request: {
    headers: z.object({ "X-Tenant": tenantHeader }),
    body: {
      content: {
        "multipart/form-data": {
          schema: z.object({ file: z.any().describe("jpg/png/webp ≤2MB") }),
        },
      },
    },
  },
  responses: {
    201: {
      content: {
        "application/json": {
          schema: z.object({ url: z.string(), size: z.number() }),
        },
      },
      description: "Avatar salvo e perfil atualizado",
    },
    400: { content: ErrorJson, description: "Formato inválido" },
    401: { content: ErrorJson, description: "Não autenticado" },
    403: { content: ErrorJson, description: "E-mail não verificado (SPEC F1)" },
    404: { content: ErrorJson, description: "Sem cadastro de membro" },
    413: { content: ErrorJson, description: "Arquivo >2MB" },
  },
});

const inviteRoute = createRoute({
  method: "post",
  path: "/admin/members/invite",
  tags: ["custom"],
  description:
    "GM: envia 'defina sua senha' a aprovados sem conta/convite. Idempotente (invite_sent_at).",
  request: {
    headers: z.object({ "X-Tenant": tenantHeader }),
    body: {
      content: { "application/json": { schema: z.object({}).optional() } },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            invited: z.number(),
            skipped: z.number(),
            errors: z.array(z.object({ email: z.string(), error: z.string() })),
          }),
        },
      },
      description: "Convites processados",
    },
    401: { content: ErrorJson, description: "Não autenticado" },
    403: { content: ErrorJson, description: "Sem permissão GM" },
    400: { content: ErrorJson, description: "Tenant inválido" },
  },
});

// ════════ Handlers ════════

export const memberAreaRoutes = new OpenAPIHono();

// middleware: firebaseAuth opcional para todas as rotas de área
memberAreaRoutes.use("/auth/register-member", firebaseAuth);
memberAreaRoutes.use("/auth/member-reset", firebaseAuth);
memberAreaRoutes.use("/members/me", firebaseAuth);
memberAreaRoutes.use("/members/me/*", firebaseAuth);
memberAreaRoutes.use("/admin/members/invite", firebaseAuth, gmAuth);

memberAreaRoutes.openapi(registerRoute, async (c) => {
  const tenant = resolveTenant(c.req.header("X-Tenant"));
  if (!tenant.ok) return c.json({ error: "Tenant inválido" }, 400);
  const email = normalizeEmail(c.req.valid("json").email);
  const db = await getDb();
  const found = await findMemberDoc(db, tenant.tenant, email);
  if (!found) {
    return c.json(
      { error: "Cadastro não encontrado — a área de membro é por convite" },
      404,
    );
  }
  const data = found.snap.data() ?? {};
  const status = String(data.status ?? "");
  if (status !== "pendente" && status !== "aprovado") {
    return c.json({ error: "Status do cadastro não permite criar conta" }, 422);
  }
  try {
    const result = await createMemberAccountWithInvite(email, PUBLIC_SITE_URL);
    if (!result.created) {
      return c.json(
        {
          created: false,
          message: "Conta já existente — use 'esqueci minha senha'",
        },
        200,
      );
    }
    return c.json({ created: true, email_sent: result.emailSent }, 201);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "Erro no Firebase Auth" },
      500,
    );
  }
});

memberAreaRoutes.openapi(resetRoute, async (c) => {
  const tenant = resolveTenant(c.req.header("X-Tenant"));
  if (!tenant.ok) return c.json({ error: "Tenant inválido" }, 400);
  const email = normalizeEmail(c.req.valid("json").email);
  // Anti-enumeration (AC1b): conta inexistente → mesmo 200 genérico, sem email.
  if (!(await hasAuthUser(email))) {
    return c.json(
      {
        message: "Se houver conta para este e-mail, você receberá o link.",
        email_sent: false,
      },
      200,
    );
  }
  let emailSent = false;
  try {
    emailSent = await sendInviteEmail(email, PUBLIC_SITE_URL);
  } catch (e) {
    if (!isUserNotFound(e)) {
      return c.json({ error: "Erro ao processar solicitação" }, 500);
    }
  }
  // anti-enumeration: sempre 200 com mensagem genérica
  return c.json(
    {
      message:
        "Se o email possui conta, você receberá um link para definir a senha.",
      email_sent: emailSent,
    },
    200,
  );
});

function meResponse(snap: DocSnap, data: Record<string, unknown>) {
  return {
    id: snap.id,
    tenant_id: String(data.tenant_id ?? ""),
    email: String(data.email ?? ""),
    name: String(data.name ?? ""),
    avatar_url: (data.avatar_url as string | null) ?? null,
    bio: (data.bio as string | null) ?? null,
    github: (data.github as string | null) ?? null,
    instagram: (data.instagram as string | null) ?? null,
    since: data.since ?? null,
    roles: Array.isArray(data.roles) ? (data.roles as string[]) : [],
    status: String(data.status ?? ""),
    review_note: (data.review_note as string | null) ?? null,
  };
}

memberAreaRoutes.openapi(getMeRoute, async (c) => {
  const tenant = resolveTenant(c.req.header("X-Tenant"));
  if (!tenant.ok) return c.json({ error: "Tenant inválido" }, 400);
  const user = c.get("user");
  if (!user) return c.json({ error: "Não autenticado" }, 401);
  const email = normalizeEmail(user.email);
  const db = await getDb();
  const found = await findMemberDoc(db, tenant.tenant, email);
  if (!found)
    return c.json({ error: "Cadastro de membro não encontrado" }, 404);
  return c.json(meResponse(found.snap, found.snap.data() ?? {}), 200);
});

memberAreaRoutes.openapi(patchMeRoute, async (c) => {
  const tenant = resolveTenant(c.req.header("X-Tenant"));
  if (!tenant.ok) return c.json({ error: "Tenant inválido" }, 400);
  const user = c.get("user");
  if (!user) return c.json({ error: "Não autenticado" }, 401);
  // SPEC F1: verificação de e-mail obrigatória antes de editar perfil
  if (user.email_verified === false) {
    return c.json(
      { error: "Verifique seu e-mail antes de editar o perfil" },
      403,
    );
  }
  const email = normalizeEmail(user.email);
  const db = await getDb();
  const found = await findMemberDoc(db, tenant.tenant, email);
  if (!found)
    return c.json({ error: "Cadastro de membro não encontrado" }, 404);
  const current = found.snap.data() ?? {};
  const body = c.req.valid("json");
  const next: Record<string, unknown> = { ...current };
  // whitelist: só campos de perfil (roles/status/gm são do admin, jamais do body)
  for (const key of ["name", "bio", "github", "instagram"] as const) {
    if (key in body) next[key] = (body as Record<string, unknown>)[key] ?? null;
  }
  // AC3: marca que o perfil foi editado pelo membro — a moderação
  // (upsert sheet→Firestore) não sobrescreve campos editados.
  next.profile_edited = true;
  // AC10: salvar em revisao → volta a pendente e limpa a nota
  if (current.status === "revisao") {
    next.status = "pendente";
    delete next.review_note;
  }
  next.updated_at = new Date();
  await found.ref.set(next as never);
  return c.json(meResponse(found.snap, next), 200);
});

// ── A3 avatar ──
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_EXT = new Set(["jpg", "jpeg", "png", "webp"]);
const AVATAR_MAGIC: Record<string, number[]> = {
  jpg: [0xff, 0xd8, 0xff],
  png: [0x89, 0x50, 0x4e, 0x47],
  webp: [0x52, 0x49, 0x46, 0x46], // RIFF....WEBP
};

function extOf(name: string): string {
  const raw = name.replace(/^.*[/\\]/, "");
  const dot = raw.lastIndexOf(".");
  return dot > 0 ? raw.slice(dot + 1).toLowerCase() : "";
}

function magicOk(bytes: Buffer, ext: string): boolean {
  const sig = AVATAR_MAGIC[ext === "jpeg" ? "jpg" : ext];
  if (!sig) return false;
  return sig.every((b, i) => bytes[i] === b);
}

memberAreaRoutes.openapi(avatarRoute, async (c) => {
  const tenant = resolveTenant(c.req.header("X-Tenant"));
  if (!tenant.ok) return c.json({ error: "Tenant inválido" }, 400);
  const user = c.get("user");
  if (!user) return c.json({ error: "Não autenticado" }, 401);
  // SPEC F1: verificação de e-mail obrigatória antes de trocar avatar
  if (user.email_verified === false) {
    return c.json(
      { error: "Verifique seu e-mail antes de trocar o avatar" },
      403,
    );
  }
  const email = normalizeEmail(user.email);
  const db = await getDb();
  const found = await findMemberDoc(db, tenant.tenant, email);
  if (!found)
    return c.json({ error: "Cadastro de membro não encontrado" }, 404);

  const formData = await c.req.formData();
  const file = formData.get("file");
  if (!(file instanceof File)) {
    return c.json({ error: 'Campo "file" ausente ou inválido' }, 400);
  }
  const ext = extOf(file.name);
  if (!AVATAR_EXT.has(ext)) {
    return c.json({ error: "Formato inválido — aceitos jpg, png e webp" }, 400);
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length > AVATAR_MAX_BYTES) {
    return c.json({ error: "Arquivo excede 2MB" }, 413);
  }
  if (!magicOk(bytes, ext)) {
    return c.json({ error: "Conteúdo não corresponde a jpg/png/webp" }, 400);
  }

  // mídia isolada por id numérico (B11: nunca e-mail no path)
  const destDir = join(avatarDir(), String(user.id_user), "membros");
  mkdirSync(destDir, { recursive: true });
  const safeName = `avatar_${Date.now()}.${ext === "jpeg" ? "jpg" : ext}`;
  writeFileSync(join(destDir, safeName), bytes);
  const url = `/custom/${user.id_user}/membros/${safeName}`;

  const current = found.snap.data() ?? {};
  await found.ref.set({
    ...current,
    avatar_url: url,
    updated_at: new Date(),
  } as never);
  return c.json({ url, size: bytes.length }, 201);
});

// ── A4 invite em massa (GM) ──
memberAreaRoutes.openapi(inviteRoute, async (c) => {
  // gmAuth já validou user/tenant (401/403/400 antes de chegar aqui)
  const header = c.req.header("X-Tenant");
  const tenantId =
    header === undefined || header === "" ? "pianolouvorja" : header;
  const db = await getDb();
  const snapshot = await db
    .collection("members")
    .where("tenant_id", "==", tenantId)
    .get();
  let invited = 0;
  let skipped = 0;
  const errors: { email: string; error: string }[] = [];
  const docs = snapshot.docs as unknown as {
    id: string;
    data: () => Record<string, unknown>;
    ref: DocRef;
  }[];
  for (const doc of docs) {
    const data = doc.data();
    if (data.status !== "aprovado") {
      skipped++;
      continue;
    }
    if (data.invite_sent_at) {
      skipped++;
      continue;
    }
    const email = normalizeEmail(String(data.email ?? ""));
    if (!email) {
      skipped++;
      continue;
    }
    try {
      // cria conta (se não existir) + envia email — idempotente por flag
      const result = await createMemberAccountWithInvite(
        email,
        PUBLIC_SITE_URL,
      );
      if (!result.created && !result.emailSent) {
        // conta já existia: marca flag para não repetir lookup/email
        skipped++;
      } else {
        invited++;
      }
      await doc.ref.set({
        ...data,
        invite_sent_at: new Date(),
        updated_at: new Date(),
      } as never);
    } catch (e) {
      errors.push({ email, error: e instanceof Error ? e.message : "erro" });
    }
  }
  return c.json({ invited, skipped, errors }, 200);
});
