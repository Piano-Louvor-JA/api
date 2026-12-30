/**
 * CC-14 — fonte ÚNICA de locales ativos de Campanhas, lida em runtime.
 * Sem contagem fixa em lógica: consumidores usam getActiveLocales().length.
 *
 * Fonte: constante da API (baseline = app SUPPORTED_LOCALES), sobrescrevível
 * por env CAMPAIGN_LOCALES (lista CSV) para adicionar/remover locale sem
 * deploy de código. Paridade API×app×site validada por compareLocaleSets
 * (script/teste de CI) — falha se as 3 listas divergirem.
 */
import { readFileSync } from "node:fs";

/** Baseline = app `SUPPORTED_LOCALES` (SPEC CC-14). */
const DEFAULT_LOCALES = [
  "pt-BR",
  "en",
  "es",
  "ru",
  "uk",
  "fr",
  "ja",
  "ko",
  "zh",
  "tr",
  "ar",
  "hi",
  "it",
  "nl",
  "pl",
] as const;

const BCP47 = /^[a-z]{2,3}(-[A-Z]{2})?$/;

/** Aliases EXPLÍCITOS do registro (nunca fallback implícito para pt-BR). */
const ALIASES: Record<string, string> = { pt: "pt-BR" };

export function getActiveLocales(): string[] {
  const raw = process.env.CAMPAIGN_LOCALES;
  const list = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [...DEFAULT_LOCALES];
  return [...new Set(list.filter((l) => BCP47.test(l)))];
}

/** Normaliza para um locale ativo; null se não resolver (proibido fallback silencioso). */
export function normalizeLocale(
  input: string,
  active: readonly string[] = getActiveLocales(),
): string | null {
  const raw = input.trim();
  if (!raw || raw.length > 12) return null;
  const parts = raw.replace(/_/g, "-").split("-");
  const lang = parts[0]?.toLowerCase() ?? "";
  if (!/^[a-z]{2,3}$/.test(lang)) return null;
  const region = parts[1]?.toUpperCase();
  const full = region ? `${lang}-${region}` : lang;
  if (active.includes(full)) return full;
  const aliased = ALIASES[full] ?? ALIASES[lang];
  if (aliased && active.includes(aliased)) return aliased;
  if (active.includes(lang)) return lang; // en-US => en (mapeamento explícito de base)
  return null;
}

export function extractAppLocales(file: string): string[] {
  const src = readFileSync(file, "utf-8");
  const m = src.match(/SUPPORTED_LOCALES\s*=\s*\[([^\]]*)\]/);
  if (!m) throw new Error("SUPPORTED_LOCALES não encontrado");
  return [...(m[1] ?? "").matchAll(/["']([^"']+)["']/g)].map((x) => x[1] ?? "");
}

export function extractSiteLocales(file: string): string[] {
  const src = readFileSync(file, "utf-8");
  const m = src.match(
    /locales\s*:\s*\[([\s\S]*?)\]\s*,?\s*(?:defaultLocale|\})/,
  );
  if (!m) throw new Error("i18n.locales não encontrado");
  return [...(m[1] ?? "").matchAll(/code\s*:\s*["']([^"']+)["']/g)].map(
    (x) => x[1] ?? "",
  );
}

export function compareLocaleSets(
  api: readonly string[],
  app: readonly string[],
  site: readonly string[],
): { ok: boolean; diffs: string[] } {
  const diffs: string[] = [];
  const sets = { api: new Set(api), app: new Set(app), site: new Set(site) };
  const all = new Set([...api, ...app, ...site]);
  for (const l of [...all].sort()) {
    const missing = (Object.keys(sets) as (keyof typeof sets)[]).filter(
      (k) => !sets[k].has(l),
    );
    if (missing.length) diffs.push(`${l}: ausente em ${missing.join(",")}`);
  }
  return { ok: diffs.length === 0, diffs };
}
