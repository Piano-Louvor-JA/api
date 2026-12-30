/**
 * CLI de flags server-side (ADDENDUM ADR-02). Sem bypass: o operador é
 * identificado por e-mail e precisa passar por `isCampaignsAdmin`
 * (allowlist ∩ community_roles.admin ativo, mesmo tenant). Sem F5 ⇒ nega.
 *
 * Uso (produção, dentro do container):
 *   node dist/cli/flag.js set community_campaigns_enabled on|off \
 *        --actor-email <email> [--tenant piano]
 *   node dist/cli/flag.js get community_campaigns_enabled [--tenant piano]
 * Dev: npm run flag -- <comando>
 */
import { pathToFileURL } from "node:url";
import { closeDb, getDb, initDb } from "../db/connection.js";
import { getFlag, isFlagKey, setFlag } from "../lib/appFlags.js";
import { isCampaignsAdmin } from "../v1/custom/campaigns.guard.js";

const USAGE = [
  "Uso:",
  "  flag set <chave> on|off --actor-email <email> [--tenant piano]",
  "  flag get <chave> [--tenant piano]",
].join("\n");

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** 0 ok · 1 negado/erro operacional · 2 uso incorreto. */
export function run(argv: string[], out: (line: string) => void): number {
  const [command, key, value] = argv;
  const tenant = opt(argv, "--tenant") ?? "piano";

  if (command === "get" && key && isFlagKey(key)) {
    out(`${key} (${tenant}): ${getFlag(tenant, key) ? "ON" : "OFF"}`);
    return 0;
  }

  if (
    command === "set" &&
    key &&
    isFlagKey(key) &&
    (value === "on" || value === "off")
  ) {
    const email = opt(argv, "--actor-email");
    if (!email) {
      out("--actor-email obrigatório (ator verificável)");
      return 2;
    }
    const db = getDb();
    const user = db
      .prepare(
        "SELECT id_user, email FROM custom_users WHERE lower(email) = lower(?)",
      )
      .get(email) as { id_user: number; email: string } | undefined;
    if (!user || !isCampaignsAdmin(db, user, tenant)) {
      out(
        "Negado: ator sem autorização administrativa (allowlist ∩ papel admin F5).",
      );
      return 1;
    }
    try {
      setFlag({
        tenantId: tenant,
        key,
        enabled: value === "on",
        actor: `user:${user.id_user}`,
      });
    } catch {
      out("Falha ao persistir/auditar — nenhuma alteração aplicada.");
      return 1;
    }
    out(
      `${key} (${tenant}) => ${value.toUpperCase()} por user:${user.id_user}`,
    );
    return 0;
  }

  out(USAGE);
  return 2;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  initDb();
  const code = run(process.argv.slice(2), (l) => console.log(l));
  closeDb();
  process.exit(code);
}
