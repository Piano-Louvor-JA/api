import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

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
    expect(mod.normalizeLocale("e", list)).toBeNull();
    expect(mod.normalizeLocale("pt_BR", list)).toBe("pt-BR");
    expect(mod.normalizeLocale("a".repeat(13), list)).toBeNull();
    expect(mod.normalizeLocale("-", list)).toBeNull();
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
    const emptyApp = join(d, "empty-app.ts");
    writeFileSync(emptyApp, "export const OTHER = []\n");
    expect(() => mod.extractAppLocales(emptyApp)).toThrow(/SUPPORTED_LOCALES/);
    const emptySite = join(d, "empty-site.ts");
    writeFileSync(emptySite, "export default {}\n");
    expect(() => mod.extractSiteLocales(emptySite)).toThrow(/i18n.locales/);
    const blankCaps = join(d, "blank-caps.ts");
    writeFileSync(blankCaps, 'SUPPORTED_LOCALES = ["pt-BR", ""]\n');
    expect(mod.extractAppLocales(blankCaps)).toEqual(["pt-BR"]);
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

  it("fallbacks defensivos de split e grupos de captura ausentes", () => {
    const split = vi.spyOn(String.prototype, "split").mockReturnValueOnce([]);
    expect(mod.normalizeLocale("pt-BR", ["pt-BR"])).toBeNull();
    split.mockRestore();

    const d = mkdtempSync(join(tmpdir(), "loc-fb-"));
    const app = join(d, "i18n.ts");
    writeFileSync(app, 'SUPPORTED_LOCALES = ["pt-BR"]\n');
    const site = join(d, "nuxt.config.ts");
    writeFileSync(site, "locales: [ { code: 'pt-BR' } ] }");
    const match = vi
      .spyOn(String.prototype, "match")
      .mockReturnValueOnce([
        "SUPPORTED_LOCALES = []",
      ] as unknown as RegExpMatchArray)
      .mockReturnValueOnce(["locales: [] }"] as unknown as RegExpMatchArray);
    expect(mod.extractAppLocales(app)).toEqual([]);
    expect(mod.extractSiteLocales(site)).toEqual([]);
    match.mockRestore();
    const all = vi
      .spyOn(String.prototype, "matchAll")
      .mockReturnValue([
        ['"pt-BR"'],
      ] as unknown as RegExpStringIterator<RegExpMatchArray>);
    expect(mod.extractAppLocales(app)).toEqual([""]);
    all.mockReturnValue([
      ["code: 'pt-BR'"],
    ] as unknown as RegExpStringIterator<RegExpMatchArray>);
    expect(mod.extractSiteLocales(site)).toEqual([""]);
    all.mockRestore();
  });
});
