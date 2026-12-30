/**
 * ADDENDUM-B1 ADR-01 — ponto ÚNICO de autorização administrativa de Campanhas.
 *
 * Fail-closed, sem fallback para `adminAuth` puro:
 *  - sem sessão => 401;
 *  - sem F5 (tabela community_roles ausente), sem allowlist, sem papel admin
 *    ativo/vigente no MESMO usuário e tenant, GM apenas, revogado, outro
 *    tenant => 403 uniforme;
 *  - falha técnica de consulta => nega (403), loga sem dado sensível.
 * Não importa símbolo do F5 (ausente em staging): consulta `community_roles`
 * por SQL e trata a ausência da tabela como "F5 não presente" => nega.
 * Nunca aceita token fixo nem papel declarado pelo cliente.
 */
import type { Database } from "better-sqlite3";
import type { MiddlewareHandler } from "hono";
import { getDb } from "../../db/connection.js";

export type CampaignsAdminEnv = {
  Variables: {
    user?: { id_user: number; email: string; display_name?: string };
    tenantId: string;
  };
};

const DENIED = { error: "Sem permissão" } as const;

function allowlist(): Set<string> {
  return new Set(
    (process.env.ADMIN_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** true só se a tabela de papéis do F5 existe (leitura estrutural, não de dados). */
function hasF5Roles(db: Database): boolean {
  return !!db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'community_roles'",
    )
    .get();
}

/**
 * Interseção adminAuth ∩ community_roles.admin (ativo, mandato vigente, mesmo
 * usuário e tenant). Qualquer erro => false. Reutilizada pelo CLI/endpoint de
 * flag: não existe caminho de escrita que não passe por aqui.
 */
export function isCampaignsAdmin(
  db: Database,
  user: { id_user: number; email: string },
  tenantId: string,
): boolean {
  try {
    if (!allowlist().has(user.email.toLowerCase())) return false;
    if (!hasF5Roles(db)) return false;
    return !!db
      .prepare(
        `SELECT 1 FROM community_roles
         WHERE user_id = ? AND tenant_id = ? AND role = 'admin'
           AND status = 'active'
           AND (term_end IS NULL OR term_end >= ?)
         LIMIT 1`,
      )
      .get(user.id_user, tenantId, new Date().toISOString());
  } catch {
    console.error(
      "[campaignsAdminGuard] falha técnica na verificação — negado",
    );
    return false;
  }
}

/** Quantidade de admins elegíveis (allowlist ∩ papel ativo); null = indeterminado. */
export function countEligibleAdmins(
  db: Database,
  tenantId: string,
): number | null {
  try {
    if (!hasF5Roles(db)) return null;
    const emails = [...allowlist()];
    if (emails.length === 0) return 0;
    const marks = emails.map(() => "?").join(",");
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT cr.user_id) AS n
         FROM community_roles cr
         JOIN custom_users cu ON cu.id_user = cr.user_id
         WHERE cr.tenant_id = ? AND cr.role = 'admin' AND cr.status = 'active'
           AND (cr.term_end IS NULL OR cr.term_end >= ?)
           AND lower(cu.email) IN (${marks})`,
      )
      .get(tenantId, new Date().toISOString(), ...emails) as { n: number };
    return row.n;
  } catch {
    return null;
  }
}

export const campaignsAdminGuard: MiddlewareHandler<CampaignsAdminEnv> = async (
  c,
  next,
) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "Não autenticado" }, 401);
  let allowed = false;
  try {
    allowed = isCampaignsAdmin(getDb(), user, c.get("tenantId"));
  } catch {
    allowed = false;
  }
  if (!allowed) return c.json(DENIED, 403);
  await next();
};
