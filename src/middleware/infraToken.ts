/**
 * PG-014 F-01: gate de token para rotas de infra (/metrics, Prometheus).
 *
 * Motivação: `GET /metrics` era montado em src/app.ts fora de `/v1/*`, sem
 * antiBot e sem auth — respondia 200 anônimo em prod+stg, expondo volumes,
 * latências, contadores de bloqueio e process start time.
 *
 * Design (mesma disciplina fail-closed do adminAuth/ADMIN_EMAILS):
 * - Header `X-Infra-Token` comparado com env `INFRA_TOKEN` em timing-safe.
 * - `INFRA_TOKEN` ausente/vazio → NINGUÉM passa (403, fail-closed), com warn
 *   por request para o operador perceber (padrão ADMIN_EMAILS). Gate no app
 *   (não no Caddy) para funcionar em qualquer hosting.
 * - Sem header → 401. Header errado → 403 uniforme.
 */
import { timingSafeEqual } from "node:crypto";

import type { Context, Next } from "hono";

export const INFRA_TOKEN_HEADER = "X-Infra-Token";

/** Comparação timing-safe; false se env ausente (fail-closed). */
export function infraTokenValid(provided: string | undefined): boolean {
  const expected = process.env.INFRA_TOKEN ?? "";
  if (!expected.trim() || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function infraTokenAuth(c: Context, next: Next) {
  const expected = process.env.INFRA_TOKEN ?? "";
  if (!expected.trim()) {
    console.warn(
      "[infraTokenAuth] INFRA_TOKEN ausente — rota de infra desativada (fail-closed)",
    );
    return c.json({ error: "Infra token não configurado" }, 403);
  }

  const provided = c.req.header(INFRA_TOKEN_HEADER);
  if (!provided) {
    return c.json({ error: "Não autenticado" }, 401);
  }

  if (!infraTokenValid(provided)) {
    return c.json({ error: "Sem permissão" }, 403);
  }

  await next();
}
