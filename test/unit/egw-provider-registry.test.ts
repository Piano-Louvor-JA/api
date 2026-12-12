import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createProductionEgwProviderRegistry,
  EgwProviderRegistry,
} from "../../src/v1/egw/egw.providers.js";
import { syntheticFixtureProvider } from "../fixtures/egw/index.js";

/**
 * EGW-T10 (RF-01/D8) — registry de produção nasce VAZIO:
 * nenhum provider de conteúdo registrado em v1; provider_id
 * desconhecido ⇒ erro (nunca fallback silencioso).
 *
 * EGW-T11 (RF-01) — implementações v1 fazem ZERO I/O de rede:
 * a única implementação registrável é o SyntheticFixtureProvider (teste).
 */
describe("EGW-T10 — registry de produção vazio", () => {
  it("list() retorna array vazio no registry de produção", () => {
    expect(createProductionEgwProviderRegistry().list()).toEqual([]);
  });

  it("get() com provider_id desconhecido lança erro (sem fallback)", () => {
    const registry = createProductionEgwProviderRegistry();
    expect(() => registry.get("synthetic-fixture")).toThrowError(
      /não registrado/,
    );
  });
});

describe("EgwProviderRegistry — contrato register/get/list", () => {
  it("registra e recupera provider por provider_id", () => {
    const registry = new EgwProviderRegistry();
    registry.register(syntheticFixtureProvider);
    expect(registry.list()).toEqual(["synthetic-fixture"]);
    expect(registry.get("synthetic-fixture")).toBe(syntheticFixtureProvider);
  });

  it("rejeita provider duplicado (provider_id único)", () => {
    const registry = new EgwProviderRegistry();
    registry.register(syntheticFixtureProvider);
    expect(() => registry.register(syntheticFixtureProvider)).toThrowError(
      /duplicado/,
    );
  });
});

describe("EGW-T11 — implementações v1 sem I/O de rede", () => {
  beforeEach(() => {
    // Qualquer tentativa de rede explode — o provider de fixture é
    // memória pura; nenhuma implementação v1 pode usar fetch.
    vi.stubGlobal("fetch", () => {
      throw new Error("I/O de rede proibido em implementações v1 (EULA)");
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("search/getCitation/getBook do fixture provider não tocam a rede", async () => {
    const result = await syntheticFixtureProvider.search({ q: "luz" });
    expect(result.hits.length).toBeGreaterThan(0);

    const citation = await syntheticFixtureProvider.getCitation({
      id_edition: "synthetic-e-alfa-1",
      locator: { chapter: 1, paragraph: 1 },
      locator_string: "qualquer",
    });
    expect(citation).not.toBeNull();

    const book = await syntheticFixtureProvider.getBook({
      id_edition: "synthetic-e-alfa-1",
    });
    expect(book).not.toBeNull();
  });

  it("getCitation com referência inexistente retorna null", async () => {
    const citation = await syntheticFixtureProvider.getCitation({
      id_edition: "nao-existe",
      locator: { chapter: 9 },
      locator_string: "x",
    });
    expect(citation).toBeNull();
  });

  it("search lista skipped_editions com reason_code para edições sem direito de index", async () => {
    const result = await syntheticFixtureProvider.search({
      q: "inexistente-no-universo-sintetico",
    });
    expect(result.hits).toEqual([]);
    expect(result.skipped_editions.length).toBeGreaterThan(0);
    for (const skipped of result.skipped_editions) {
      expect(skipped.reason_code).toBeTruthy();
    }
  });
});
