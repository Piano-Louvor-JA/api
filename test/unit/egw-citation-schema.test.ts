import { describe, expect, it } from "vitest";

import { egwCitationSchema } from "../../src/v1/egw/egw.schemas.js";
import { syntheticCitation } from "../fixtures/egw/index.js";

/**
 * EGW-T07 (RF-04 / LG-T09) — integridade editorial estrutural:
 * `text_kind` só admite texto atribuível (`original` | `translation`).
 * Paráfrase/comentário/texto de IA NÃO são representáveis como citação
 * de EGW — o schema Zod rejeita a construção (nenhuma atribuição falsa).
 */
describe("EGW-T07 — schema Zod rejeita text_kind não-atribuível", () => {
  it("aceita citação sintética válida com text_kind original", () => {
    const citation = syntheticCitation("synthetic-e-alfa-1", 1);
    const parsed = egwCitationSchema.safeParse(citation);
    expect(parsed.success).toBe(true);
  });

  it.each(["paraphrase", "commentary", "ai_generated", "summary", ""])(
    "rejeita text_kind inválido: %s",
    (kind) => {
      const citation = syntheticCitation("synthetic-e-alfa-1", 1);
      const parsed = egwCitationSchema.safeParse({
        ...citation,
        text_kind: kind,
      });
      expect(parsed.success).toBe(false);
    },
  );

  it("rejeita translation com translation_id null (tradução SEMPRE identificada)", () => {
    const citation = syntheticCitation("synthetic-e-alfa-1", 1);
    const parsed = egwCitationSchema.safeParse({
      ...citation,
      text_kind: "translation",
      translation_id: null,
    });
    expect(parsed.success).toBe(false);
  });

  it("aceita locator só com page, só com paragraph ou só com section", () => {
    const citation = syntheticCitation("synthetic-e-alfa-1", 1);
    for (const locator of [
      { page: 12 },
      { paragraph: 4 },
      { section: "intro" },
    ]) {
      const parsed = egwCitationSchema.safeParse({
        ...citation,
        reference: { ...citation.reference, locator },
      });
      expect(parsed.success).toBe(true);
    }
  });

  it("reticências exigem ellipsis_marked; marcação explícita é aceita", () => {
    const citation = syntheticCitation("synthetic-e-alfa-1", 1);
    const unmarked = egwCitationSchema.safeParse({
      ...citation,
      text: "trecho…final",
      context: { ...citation.context, ellipsis_marked: false },
    });
    expect(unmarked.success).toBe(false);
    const marked = egwCitationSchema.safeParse({
      ...citation,
      text: "trecho…final",
      context: { ...citation.context, ellipsis_marked: true },
    });
    expect(marked.success).toBe(true);
  });

  it("rejeita payload sem provenance (emissão sem provenância é proibida)", () => {
    const citation = syntheticCitation("synthetic-e-alfa-1", 1);
    const { provenance: _provenance, ...semProvenance } = citation;
    const parsed = egwCitationSchema.safeParse(semProvenance);
    expect(parsed.success).toBe(false);
  });
});
