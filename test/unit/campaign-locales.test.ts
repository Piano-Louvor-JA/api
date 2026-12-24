import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * CC-14: fonte única de locales em runtime. Contagem NUNCA fixa; teste de
 * paridade deve FALHAR se as 3 listas (API/app/site) divergirem.
 */
const mod = await import("../../src/lib/campaignLocales.js");

describe("campaignLocales (fonte única)", () => {
  it("lista ativa é lida em runtime: sem duplicatas, BCP-47, não vazia", () => {
    const list = mod.getActiveLocales();
    expect(list.length).toBeGreaterThan(0);
    expect(new Set(list).size).toBe(list.length);
    for (const l of list) expect(l).toMatch(/^[a-z]{2,3}(-[A-Z]{2})?$/);
    expect(list).toContain("pt-BR");
  });

  it("override por env CAMPAIGN_LOCALES muda a contagem sem código", () => {
    const prev = process.env.CAMPAIGN_LOCALES;
    process.env.CAMPAIGN_LOCALES = "pt-BR,en,xx";
    try {
      expect(mod.getActiveLocales()).toEqual(["pt-BR", "en", "xx"]);
    } finally {
      if (prev === undefined) delete process.env.CAMPAIGN_LOCALES;
      else process.env.CAMPAIGN_LOCALES = prev;
    }
  });

  it("normalizeLocale: BCP-47 case + alias explícito; sem fallback silencioso", () => {
    const list = ["pt-BR", "en", "es"];
    expect(mod.normalizeLocale("pt-br", list)).toBe("pt-BR");
    expect(mod.normalizeLocale("EN", list)).toBe("en");
    expect(mod.normalizeLocale("pt", list)).toBe("pt-BR"); // alias do registro
    expect(mod.normalizeLocale("en-US", list)).toBe("en"); // região => base ativa
    expect(mod.normalizeLocale("fr", list)).toBeNull(); // sem fallback pt-BR
    expect(mod.normalizeLocale("", list)).toBeNull();
    expect(mod.normalizeLocale("../x", list)).toBeNull();
  });

  it("extractAppLocales/extractSiteLocales leem arquivos reais", () => {
    const d = mkdtempSync(join(tmpdir(), "loc-"));
    const app = join(d, "i18n.ts");
    writeFileSync(
      app,
      'export const SUPPORTED_LOCALES = ["pt-BR","en","es"] as const\n',
    );
    const site = join(d, "nuxt.config.ts");
    writeFileSync(
      site,
      "i18n: { locales: [ { code: 'pt-BR', file: 'a' }, { code: 'en', file: 'b' }, { code: 'es', file: 'c' } ] }",
    );
    expect(mod.extractAppLocales(app)).toEqual(["pt-BR", "en", "es"]);
    expect(mod.extractSiteLocales(site)).toEqual(["pt-BR", "en", "es"]);
  });

  it("paridade FALHA quando as listas divergem e passa quando iguais", () => {
    expect(
      mod.compareLocaleSets(["pt-BR", "en"], ["pt-BR", "en"], ["en", "pt-BR"]),
    ).toEqual({ ok: true, diffs: [] });
    const r = mod.compareLocaleSets(
      ["pt-BR", "en"],
      ["pt-BR", "en", "ja"],
      ["pt-BR"],
    );
    expect(r.ok).toBe(false);
    expect(r.diffs.join(" ")).toMatch(/ja/);
  });
});
