import { describe, expect, it } from "vitest";

import {
  assertAllSynthetic,
  SYNTHETIC_AUTHOR,
  syntheticEditions,
  syntheticFixtureProvider,
  syntheticWorks,
} from "../fixtures/egw/index.js";

/**
 * EGW-T01 (RF-02) — fixture guard: 100% das unidades de conteúdo das
 * fixtures são SYNTHETIC, com autor/título do namespace fictício.
 * O guard falha na PRIMEIRA unidade não marcada (fail-fast).
 */
async function coletarUnidadesDeConteudo() {
  const unidades: Array<{
    provenance: { synthetic: boolean };
    author_display?: string;
    title?: string;
  }> = [];

  for (const edition of syntheticEditions) {
    unidades.push(edition);
    const book = await syntheticFixtureProvider.getBook({
      id_edition: edition.id_edition,
    });
    if (!book) throw new Error(`edition sem book: ${edition.id_edition}`);
    unidades.push(book);
    for (const citation of book.content) unidades.push(citation);
  }
  return unidades;
}

describe("EGW-T01 — fixture guard 100% SYNTHETIC", () => {
  it("toda unidade de conteúdo tem provenance.synthetic === true", async () => {
    const unidades = await coletarUnidadesDeConteudo();
    expect(unidades.length).toBeGreaterThanOrEqual(6);
    assertAllSynthetic(unidades);
  });

  it("toda obra usa autor fictício e títulos do namespace fictício", () => {
    expect(syntheticWorks.length).toBeGreaterThanOrEqual(3);
    for (const work of syntheticWorks) {
      expect(work.title).toMatch(/^Coleção Fictícia (Alfa|Beta|Gama)$/);
      expect(work.author_display).toBe(SYNTHETIC_AUTHOR);
    }
  });

  it("guard falha na primeira unidade não marcada como synthetic", () => {
    const units = [
      { provenance: { synthetic: true } },
      { provenance: { synthetic: false } },
      { provenance: { synthetic: true } },
    ];
    expect(() => assertAllSynthetic(units)).toThrowError(/synthetic/);
  });
});
