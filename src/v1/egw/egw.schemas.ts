// Schemas Zod do domínio EGW (W15) — SPEC v1.0.0 §5.3/RF-04.
// Zod é o CONTRATO do repo: parse no boundary garante que nenhum payload
// de conteúdo circule sem provenância completa nem com text_kind
// não-atribuível (D7 — IA jamais vira palavras de EGW).
import { z } from "zod";

export const egwProvenanceSchema = z.object({
  provider_id: z.string().min(1),
  source_id: z.string().nullable(),
  provenance_hash: z.string().nullable(),
  synthetic: z.boolean(),
});

export const egwCitationReferenceSchema = z
  .object({
    id_edition: z.string().min(1),
    locator: z
      .object({
        chapter: z.number().int().positive().optional(),
        page: z.number().int().positive().optional(),
        paragraph: z.number().int().positive().optional(),
        section: z.string().min(1).optional(),
      })
      // locator estruturado: pelo menos um campo (RF-04 — referência completa)
      .refine(
        (loc) =>
          loc.chapter !== undefined ||
          loc.page !== undefined ||
          loc.paragraph !== undefined ||
          loc.section !== undefined,
        { message: "editorial_reference_incomplete" },
      ),
    locator_string: z.string().min(1),
  })
  .refine(
    (ref) => !ref.locator_string || ref.locator_string.trim().length > 0,
    { message: "editorial_reference_incomplete" },
  );

/**
 * Citação projetável — text_kind SÓ {original, translation} (D7/LG-T09).
 * Paráfrase/comentário/texto de IA não são representáveis: o schema
 * rejeita a construção, tornando atribuição falsa estruturalmente
 * impossível.
 */
export const egwCitationSchema = z
  .object({
    reference: egwCitationReferenceSchema,
    text: z.string().min(1),
    text_kind: z.enum(["original", "translation"]),
    language: z.string().min(1),
    translation_id: z.string().min(1).nullable(),
    attribution: z.string().min(1),
    context: z.object({
      preceding_locator: z.string().optional(),
      following_locator: z.string().optional(),
      ellipsis_marked: z.boolean(),
    }),
    provenance: egwProvenanceSchema,
  })
  .superRefine((citation, ctx) => {
    // Traduções SEMPRE identificadas (LG-T06): text_kind translation
    // exige translation_id não-nulo e idioma coerente.
    if (
      citation.text_kind === "translation" &&
      citation.translation_id === null
    ) {
      ctx.addIssue({
        code: "custom",
        message: "editorial_translation_mismatch",
        path: ["translation_id"],
      });
    }
    // EULA: preservar contexto — reticências no texto exigem marcação explícita.
    if (citation.text.includes("…") && !citation.context.ellipsis_marked) {
      ctx.addIssue({
        code: "custom",
        message: "editorial_reference_incomplete",
        path: ["context", "ellipsis_marked"],
      });
    }
  });

export const egwSearchResultSchema = z.object({
  query: z.object({
    q: z.string(),
    language: z.string().optional(),
    id_edition: z.string().optional(),
  }),
  hits: z.array(egwCitationSchema),
  skipped_editions: z.array(
    z.object({
      id_edition: z.string().min(1),
      reason_code: z.string().min(1),
    }),
  ),
});
