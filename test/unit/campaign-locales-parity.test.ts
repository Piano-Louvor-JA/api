import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * CC-14 / AC-03: teste de paridade API × app × site de locales ativos.
 * Falha se as 3 listas divergirem. Caminhos dos repos irmãos por env
 * (CAMPAIGN_APP_I18N / CAMPAIGN_SITE_NUXT); sem eles (ex.: runner de CI do
 * repo api, que não tem app/site) o teste de paridade é PULADO COM MOTIVO
 * explícito — a paridade fica coberta pelo comparador (sempre executado) e pelo
 * gate local do Builder/QA (evidência colada no card), não por inferência.
 */
const mod = await import("../../src/lib/campaignLocales.js");

const APP = process.env.CAMPAIGN_APP_I18N ?? "";
const SITE = process.env.CAMPAIGN_SITE_NUXT ?? "";
const have = !!APP && !!SITE && existsSync(APP) && existsSync(SITE);

describe("paridade de locales API×app×site (CC-14)", () => {
  it.skipIf(!have)("as 3 listas são idênticas", () => {
    const r = mod.compareLocaleSets(
      mod.getActiveLocales(),
      mod.extractAppLocales(APP),
      mod.extractSiteLocales(SITE),
    );
    expect(r.diffs).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("o comparador detecta divergência entre as 3 listas (sempre executa)", () => {
    const api = mod.getActiveLocales();
    expect(mod.compareLocaleSets(api, api, api).ok).toBe(true);
    expect(mod.compareLocaleSets(api, api, api.slice(1)).ok).toBe(false);
    expect(mod.compareLocaleSets(api, [...api, "xx"], api).ok).toBe(false);
  });

  it("baseline observado no app (15) está na lista da API, sem contagem fixa no código", () => {
    const list = mod.getActiveLocales();
    expect(list.length).toBe(new Set(list).size);
    for (const l of ["pt-BR", "en", "es", "ar"]) expect(list).toContain(l);
  });
});
