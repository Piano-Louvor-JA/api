/**
 * Papéis da comunidade (SPEC-F5 RF-0.3). Idempotente.
 *
 * Produção: docker compose exec api node dist/cli/community-role.js grant --email X --role admin
 * Dev: npm run community-role -- grant --email X --role admin
 * Cron diário (mandato): ... community-role.js expire
 */
import { pathToFileURL } from "node:url";
import type { Database } from "better-sqlite3";
import { closeDb, getDb, initDb } from "../db/connection.js";
import {
  type CommunityRole,
  expireTerms,
  getActiveRoles,
  grantRole,
  RoleLimitError,
  revokeRole,
} from "../v1/custom/community-roles.service.js";
import { purgeModerationRetention } from "../v1/custom/moderation-retention.service.js";

const USAGE = [
  "Uso:",
  "  community-role grant  --email X --role admin|gm [--reason R] [--tenant T]",
  "  community-role revoke --email X --role admin|gm [--reason R] [--tenant T]",
  "  community-role expire   (mandatos vencidos → paused; rodar diário)",
  "  community-role purge    (LGPD: apaga texto livre de moderação com +24 meses; rodar diário)",
].join("\n");

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

export function run(
  argv: string[],
  out: (line: string) => void,
  db: Database = getDb(),
): number {
  const [command, ...args] = argv;

  if (command === "expire") {
    out(`Mandatos vencidos pausados: ${expireTerms(db)}`);
    return 0;
  }
  if (command === "purge") {
    out(
      `Casos anonimizados por retenção: ${purgeModerationRetention(db).cases}`,
    );
    return 0;
  }
  if (command !== "grant" && command !== "revoke") {
    out(USAGE);
    return 1;
  }

  const email = flag(args, "email");
  const role = flag(args, "role");
  const tenantId = flag(args, "tenant") ?? "piano";
  const reason = flag(args, "reason");
  if (!email || (role !== "admin" && role !== "gm")) {
    out(USAGE);
    return 1;
  }
  const user = db
    .prepare(
      `SELECT id_user FROM custom_users WHERE email = ? AND tenant_id = ?`,
    )
    .get(email, tenantId) as { id_user: number } | undefined;
  if (!user) {
    out(`Usuário não encontrado: ${email} (tenant ${tenantId})`);
    return 1;
  }

  try {
    const r: { changed: boolean } =
      command === "grant"
        ? grantRole(db, {
            userId: user.id_user,
            role: role as CommunityRole,
            via: "seed",
            actor: null,
            tenantId,
            reason: reason ?? "CLI",
          })
        : revokeRole(db, {
            userId: user.id_user,
            role: role as CommunityRole,
            actor: null,
            tenantId,
            reason: reason ?? "CLI",
          });
    out(r.changed ? "Alterado." : "Sem mudança (já no estado pedido).");
  } catch (e) {
    if (e instanceof RoleLimitError) {
      out(`Recusado: ${e.message}`);
      return 1;
    }
    throw e;
  }
  const roles = getActiveRoles(db, user.id_user, tenantId)
    .map((r) => `${r.role}:${r.status}`)
    .join(", ");
  out(`Estado final de ${email}: ${roles || "(sem papéis)"}`);
  return 0;
}

/* istanbul ignore if -- entrypoint do processo; a lógica é coberta via run() */
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  initDb();
  const code = run(process.argv.slice(2), (line) => console.log(line));
  closeDb();
  process.exit(code);
}
