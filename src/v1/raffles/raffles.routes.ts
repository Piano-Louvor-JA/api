import { z } from "@hono/zod-openapi";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  createRaffle,
  endRaffle,
  findHostedRaffle,
  findRaffle,
  holderView,
  listChanges,
  type RaffleError,
  registerCompanion,
  registerHolder,
  removeEntry,
  updateRaffle,
} from "./raffles.service.js";

const titleSchema = z.string().trim().max(80);
const companionsSchema = z.number().int().min(0).max(10);

const createSchema = z.object({
  title: titleSchema.default(""),
  onePerDevice: z.boolean().default(true),
  maxCompanions: companionsSchema.default(5),
});
const patchSchema = z.object({
  status: z.enum(["open", "closed"]).optional(),
  title: titleSchema.optional(),
  onePerDevice: z.boolean().optional(),
  maxCompanions: companionsSchema.optional(),
});
const entrySchema = z.object({
  name: z.string().max(200),
  phone: z.string().max(40),
  device: z.string().min(16).max(100),
  /** Campo isca, invisível para pessoas. */
  website: z.string().max(200).default(""),
  /** Tempo entre abrir o formulário e enviar. */
  elapsedMs: z.number().default(0),
});
const companionSchema = z.object({ name: z.string().max(200) });

const MIN_FILL_MS = 1_200;
const ERROR_STATUS: Record<RaffleError, 400 | 403 | 404 | 409 | 422> = {
  not_found: 404,
  closed: 403,
  full: 403,
  invalid_name: 422,
  invalid_phone: 422,
  already_registered: 409,
  device_registered: 409,
  holder_not_found: 404,
  companion_duplicate: 409,
  companion_limit: 409,
};

/**
 * Tentativas por sorteio, em memória. Por sessão e não por IP: no Wi-Fi da
 * igreja todos saem com o mesmo endereço.
 */
const ATTEMPTS_PER_MINUTE = 600;
const attempts = new Map<string, { windowStart: number; count: number }>();
function tooManyAttempts(code: string): boolean {
  const now = Date.now();
  if (attempts.size > 5_000) attempts.clear();
  const current = attempts.get(code);
  if (!current || now - current.windowStart > 60_000) {
    attempts.set(code, { windowStart: now, count: 1 });
    return false;
  }
  current.count += 1;
  return current.count > ATTEMPTS_PER_MINUTE;
}

function bearer(c: Context): string {
  return /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
}

const hosted = (c: Context) =>
  findHostedRaffle(c.req.param("code") ?? "", bearer(c));

const body = (c: Context) => c.req.json().catch(() => null);

export const rafflesRoutes = new Hono();

rafflesRoutes.use("*", bodyLimit({ maxSize: 4 * 1024 }));
rafflesRoutes.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
});

rafflesRoutes.post("/", async (c) => {
  const input = createSchema.safeParse(await body(c));
  if (!input.success) return c.json({ error: "invalid_body" }, 400);
  const created = createRaffle(input.data);
  if (!created) return c.json({ error: "unavailable" }, 503);
  const { session, hostToken } = created;
  return c.json(
    {
      code: session.code,
      hostToken,
      joinPath: `/sorteio/${session.code}`,
      expiresAt: new Date(session.expires_at).toISOString(),
    },
    201,
  );
});

/** Público: só o que o formulário precisa. Com a chave do titular, o cadastro dele. */
rafflesRoutes.get("/:code", (c) => {
  const session = findRaffle(c.req.param("code"));
  if (!session) return c.json({ error: "not_found" }, 404);
  const token = bearer(c);
  return c.json({
    title: session.title,
    status: session.status,
    onePerDevice: session.one_per_device === 1,
    maxCompanions: session.max_companions,
    me: token ? holderView(session, token) : null,
  });
});

rafflesRoutes.post("/:code/entries", async (c) => {
  const code = c.req.param("code");
  const input = entrySchema.safeParse(await body(c));
  if (!input.success) return c.json({ error: "invalid_body" }, 400);
  if (!findRaffle(code)) return c.json({ error: "not_found" }, 404);
  if (tooManyAttempts(code)) return c.json({ error: "too_many" }, 429);
  if (input.data.website || input.data.elapsedMs < MIN_FILL_MS)
    return c.json({ error: "rejected" }, 400);
  const result = registerHolder(code, input.data);
  if (!result.ok)
    return c.json({ error: result.error }, ERROR_STATUS[result.error]);
  return c.json({ name: result.name, holderToken: result.holderToken }, 201);
});

rafflesRoutes.post("/:code/companions", async (c) => {
  const code = c.req.param("code");
  const input = companionSchema.safeParse(await body(c));
  if (!input.success) return c.json({ error: "invalid_body" }, 400);
  if (!findRaffle(code)) return c.json({ error: "not_found" }, 404);
  if (tooManyAttempts(code)) return c.json({ error: "too_many" }, 429);
  const result = registerCompanion(code, bearer(c), input.data.name);
  if (!result.ok)
    return c.json({ error: result.error }, ERROR_STATUS[result.error]);
  return c.json({ name: result.name }, 201);
});

rafflesRoutes.get("/:code/entries", (c) => {
  const session = hosted(c);
  if (!session) return c.json({ error: "not_found" }, 404);
  const after = Number(c.req.query("after") ?? 0);
  return c.json(
    listChanges(session, Number.isSafeInteger(after) && after > 0 ? after : 0),
  );
});

rafflesRoutes.patch("/:code", async (c) => {
  const session = hosted(c);
  if (!session) return c.json({ error: "not_found" }, 404);
  const input = patchSchema.safeParse(await body(c));
  if (!input.success) return c.json({ error: "invalid_body" }, 400);
  updateRaffle(session, input.data);
  return c.json({ ok: true });
});

rafflesRoutes.delete("/:code/entries/:id", (c) => {
  const session = hosted(c);
  if (!session) return c.json({ error: "not_found" }, 404);
  const removed = removeEntry(
    session,
    Number(c.req.param("id")),
    c.req.query("companions") === "1",
  );
  return removed ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
});

rafflesRoutes.delete("/:code", (c) => {
  const session = hosted(c);
  if (!session) return c.json({ error: "not_found" }, 404);
  endRaffle(session);
  return c.json({ ok: true });
});
