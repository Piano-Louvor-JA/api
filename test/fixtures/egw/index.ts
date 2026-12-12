// Fixtures 100% SINTÉTICAS do domínio EGW (W15) — SPEC RF-02.
// ZERO texto/título/autor real de EGW: conteúdo inventado por gerador
// determinístico de prosa sintética, marcado provenance.synthetic=true.
// VIVEM SÓ EM TESTE (D8): nenhum build de produção serve conteúdo daqui.
import type {
  EgwBook,
  EgwCitation,
  EgwCitationReference,
  EgwEdition,
  EgwContentProvider,
  EgwReasonCode,
  EgwRightsDecision,
  EgwRightsGate,
  EgwRightsState,
  EgwSearchQuery,
  EgwSearchResult,
  EgwWork,
} from "../../../src/v1/egw/egw.types.js";

export const SYNTHETIC_PROVIDER_ID = "synthetic-fixture";
export const SYNTHETIC_AUTHOR = "Autora Sintética";

const PROVENANCE = {
  provider_id: SYNTHETIC_PROVIDER_ID,
  source_id: null,
  provenance_hash: null,
  synthetic: true,
} as const;

// ---------------------------------------------------------------------------
// Gerador determinístico de prosa sintética — nenhum fragmento real.
// LCG semeado: mesmo seed ⇒ mesmo texto (fixtures estáveis entre runs).
// ---------------------------------------------------------------------------
const VOCABULARIO_SINTETICO = [
  "luz",
  "papel",
  "verão",
  "pedra",
  "janela",
  "corrente",
  "jardim",
  "sino",
  "mapa",
  "tigela",
  "fio",
  "ponte",
  "caixa",
  "nuvem",
  "vinco",
];

function lcg(seed: number): () => number {
  let state = seed % 2147483647;
  if (state <= 0) state += 2147483646;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
}

/** Prosa sintética determinística — conteúdo 100% inventado. */
export function syntheticProse(seed: number, sentences = 3): string {
  const rand = lcg(seed);
  const frases: string[] = [];
  for (let i = 0; i < sentences; i++) {
    const palavras: string[] = [];
    const n = 5 + Math.floor(rand() * 4);
    for (let j = 0; j < n; j++) {
      palavras.push(VOCABULARIO_SINTETICO[Math.floor(rand() * VOCABULARIO_SINTETICO.length)]);
    }
    const frase = palavras.join(" ");
    frases.push(`${frase.charAt(0).toUpperCase()}${frase.slice(1)}.`);
  }
  return frases.join(" ");
}

// ---------------------------------------------------------------------------
// Catálogo sintético: 3 obras do namespace fictício, 4 edições.
// ---------------------------------------------------------------------------
export const syntheticWorks: EgwWork[] = [
  {
    id_work: "synthetic-w01",
    title: "Coleção Fictícia Alfa",
    author_display: SYNTHETIC_AUTHOR,
    original_language: "pt",
    original_publication_year: 1950,
    first_publication_country: "BR",
  },
  {
    id_work: "synthetic-w02",
    title: "Coleção Fictícia Beta",
    author_display: SYNTHETIC_AUTHOR,
    original_language: "pt",
    original_publication_year: 1962,
    first_publication_country: "BR",
  },
  {
    id_work: "synthetic-w03",
    title: "Coleção Fictícia Gama",
    author_display: SYNTHETIC_AUTHOR,
    original_language: "pt",
    original_publication_year: 1971,
    first_publication_country: "BR",
  },
];

export const syntheticEditions: EgwEdition[] = [
  {
    id_edition: "synthetic-e-alfa-1",
    id_work: "synthetic-w01",
    translation_id: null,
    language: "pt",
    publisher: "Editora Fictícia",
    publication_year: 1988,
    rights_state: "exception_verified",
    provenance: PROVENANCE,
  },
  {
    id_edition: "synthetic-e-alfa-2",
    id_work: "synthetic-w01",
    translation_id: "synthetic-t-es",
    language: "es",
    publisher: "Editora Fictícia",
    publication_year: 1999,
    rights_state: "planned_pending_licensing",
    provenance: PROVENANCE,
  },
  {
    id_edition: "synthetic-e-beta-1",
    id_work: "synthetic-w02",
    translation_id: null,
    language: "pt",
    publisher: "Editora Fictícia",
    publication_year: 2001,
    rights_state: "licensed",
    provenance: PROVENANCE,
  },
  {
    id_edition: "synthetic-e-gamma-1",
    id_work: "synthetic-w03",
    translation_id: null,
    language: "pt",
    publisher: "Editora Fictícia",
    publication_year: 2005,
    rights_state: "planned_pending_licensing",
    provenance: PROVENANCE,
  },
];

function editionById(id: string): EgwEdition | undefined {
  return syntheticEditions.find((e) => e.id_edition === id);
}

function workById(id: string): EgwWork | undefined {
  return syntheticWorks.find((w) => w.id_work === id);
}

/** Citação sintética da edição `idEdition` na posição ordinal `n` (1-based). */
export function syntheticCitation(
  idEdition: string,
  n: number,
): EgwCitation {
  const edition = editionById(idEdition);
  const work = edition ? workById(edition.id_work) : undefined;
  const chapter = n;
  const paragraph = n;
  const locatorString = `${work?.title ?? "Coleção Fictícia"} — Ed. ${edition?.publication_year ?? 1900} — Cap. ${chapter}, § ${paragraph}`;
  const isTranslation = edition?.translation_id !== null && edition?.translation_id !== undefined;
  const seed = hashSeed(`${idEdition}:${n}`);
  return {
    reference: {
      id_edition: idEdition,
      locator: { chapter, paragraph },
      locator_string: locatorString,
    },
    text: syntheticProse(seed, 3),
    text_kind: isTranslation ? "translation" : "original",
    language: edition?.language ?? "pt",
    translation_id: edition?.translation_id ?? null,
    attribution: `${SYNTHETIC_AUTHOR}, ${work?.title ?? "Coleção Fictícia"}, Ed. ${edition?.publication_year ?? 1900}, ${locatorString}`,
    context: {
      preceding_locator:
        n > 1 ? `Cap. ${chapter}, § ${paragraph - 1}` : undefined,
      following_locator: `Cap. ${chapter}, § ${paragraph + 1}`,
      ellipsis_marked: false,
    },
    provenance: PROVENANCE,
  };
}

function hashSeed(s: string): number {
  let h = 7;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 2147483647;
  return h;
}

/** Livro sintético: estrutura + citações (conteúdo determinístico). */
export function syntheticBook(idEdition: string): EgwBook | null {
  const edition = editionById(idEdition);
  if (!edition) return null;
  const work = workById(edition.id_work);
  if (!work) return null;
  const citations = [1, 2, 3].map((n) => syntheticCitation(idEdition, n));
  return {
    reference: { id_edition: idEdition, id_work: work.id_work },
    title: work.title,
    language: edition.language,
    structure: citations.map((c) => ({
      locator: c.reference.locator,
      locator_string: c.reference.locator_string,
    })),
    content: citations,
    provenance: PROVENANCE,
  };
}

// ---------------------------------------------------------------------------
// EGW-T01 — guard: falha na PRIMEIRA unidade sem synthetic === true.
// ---------------------------------------------------------------------------
export function assertAllSynthetic(
  units: Array<{ provenance: { synthetic: boolean } }>,
): void {
  for (const unit of units) {
    if (unit.provenance?.synthetic !== true) {
      throw new Error(
        "EGW-T01: unidade de conteúdo sem provenance.synthetic === true (conteúdo real em fixture é proibido — RF-02)",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Unidades de rights sintéticas — cenários LG (SPEC §8):
// allowed read/quote BR; denied cache_offline; denied outro território;
// expired com clock injetável.
// ---------------------------------------------------------------------------
export interface EgwSyntheticRightsUnit {
  id_edition: string;
  action: "read" | "quote_project" | "cache_offline" | "index";
  territory: string;
  allowed: boolean;
  state: EgwRightsState;
  valid_from?: string;
  valid_to?: string;
}

export const syntheticRightsUnits: EgwSyntheticRightsUnit[] = [
  {
    id_edition: "synthetic-e-alfa-1",
    action: "read",
    territory: "BR",
    allowed: true,
    state: "exception_verified",
    valid_from: "2026-01-01T00:00:00Z",
  },
  {
    id_edition: "synthetic-e-alfa-1",
    action: "quote_project",
    territory: "BR",
    allowed: true,
    state: "exception_verified",
    valid_from: "2026-01-01T00:00:00Z",
  },
  {
    id_edition: "synthetic-e-alfa-1",
    action: "index",
    territory: "BR",
    allowed: true,
    state: "exception_verified",
    valid_from: "2026-01-01T00:00:00Z",
  },
  // cache_offline NEGADO — offline não herda leitura (LG-T07)
  {
    id_edition: "synthetic-e-alfa-1",
    action: "cache_offline",
    territory: "BR",
    allowed: false,
    state: "denied",
  },
  // valid_to no passado relativo a 2030 ⇒ expired com clock injetável (LG-T08)
  {
    id_edition: "synthetic-e-beta-1",
    action: "read",
    territory: "BR",
    allowed: true,
    state: "licensed",
    valid_from: "2026-01-01T00:00:00Z",
    valid_to: "2027-12-31T23:59:59Z",
  },
  // Território PT coberto p/ beta — prova que direito por território é
  // unitário: BR expirado não implica PT, e PT não herda BR (LG-T07).
  {
    id_edition: "synthetic-e-beta-1",
    action: "read",
    territory: "PT",
    allowed: true,
    state: "licensed",
    valid_from: "2026-01-01T00:00:00Z",
  },
  {
    id_edition: "synthetic-e-gamma-1",
    action: "index",
    territory: "BR",
    allowed: false,
    state: "planned_pending_licensing",
  },
  {
    id_edition: "synthetic-e-alfa-2",
    action: "index",
    territory: "BR",
    allowed: false,
    state: "planned_pending_licensing",
  },
];

/**
 * Gate de rights SINTÉTICO — exercita os cenários LG em teste, com clock
 * injetável para expiração (LG-T08). Fail-closed: sem unidade ⇒ denied.
 */
export class SyntheticRightsGate implements EgwRightsGate {
  #now: () => Date;

  constructor(options?: { now?: () => Date }) {
    this.#now = options?.now ?? (() => new Date());
  }

  async check(
    req: { id_edition: string; action: string; territory: string },
    options?: { now?: () => Date },
  ): Promise<EgwRightsDecision> {
    const now = options?.now ?? this.#now;
    const unit = syntheticRightsUnits.find(
      (u) =>
        u.id_edition === req.id_edition &&
        u.action === req.action &&
        u.territory === req.territory,
    );
    if (!unit) {
      // Fail-closed com reason específica: edição desconhecida vs.
      // território não coberto vs. ação não coberta (nunca herda).
      const anyForEdition = syntheticRightsUnits.some(
        (u) => u.id_edition === req.id_edition,
      );
      if (!anyForEdition) {
        return {
          allowed: false,
          state: "unknown",
          reason_code: "rights_unknown",
          policy_version: "synthetic-rights-v1",
        };
      }
      const anyForTerritory = syntheticRightsUnits.some(
        (u) => u.id_edition === req.id_edition && u.territory === req.territory,
      );
      return {
        allowed: false,
        state: "denied",
        reason_code: anyForTerritory
          ? "rights_action_not_covered"
          : "rights_territory_not_covered",
        policy_version: "synthetic-rights-v1",
      };
    }
    if (unit.valid_to) {
      const validTo = new Date(unit.valid_to);
      if (Number.isNaN(validTo.getTime()) || now() > validTo) {
        return {
          allowed: false,
          state: "denied",
          reason_code: "rights_expired",
          valid_from: unit.valid_from,
          valid_to: unit.valid_to,
          policy_version: "synthetic-rights-v1",
        };
      }
    }
    if (!unit.allowed) {
      return {
        allowed: false,
        state: unit.state,
        reason_code: unit.state === "planned_pending_licensing"
          ? "rights_planned_pending_licensing"
          : "rights_action_not_covered",
        policy_version: "synthetic-rights-v1",
      };
    }
    return {
      allowed: true,
      state: unit.state,
      reason_code: "content_synthetic_allowed",
      valid_from: unit.valid_from,
      valid_to: unit.valid_to,
      policy_version: "synthetic-rights-v1",
    };
  }
}

// ---------------------------------------------------------------------------
// SyntheticFixtureProvider — ÚNICA implementação v1 do port (teste, D8).
// Memória pura: ZERO I/O de rede (EULA veda database-service; EGW-T11).
// ---------------------------------------------------------------------------
const EDICOES_COM_INDEX = new Set(
  syntheticRightsUnits
    .filter((u) => u.action === "index" && u.allowed)
    .map((u) => u.id_edition),
);

export const syntheticFixtureProvider: EgwContentProvider = {
  provider_id: SYNTHETIC_PROVIDER_ID,

  async search(query: EgwSearchQuery): Promise<EgwSearchResult> {
    const hits: EgwCitation[] = [];
    const skipped: Array<{ id_edition: string; reason_code: EgwReasonCode }> = [];
    for (const edition of syntheticEditions) {
      if (!EDICOES_COM_INDEX.has(edition.id_edition)) {
        skipped.push({
          id_edition: edition.id_edition,
          reason_code:
            edition.rights_state === "planned_pending_licensing"
              ? "rights_planned_pending_licensing"
              : "rights_action_not_covered",
        });
        continue;
      }
      if (query.id_edition && query.id_edition !== edition.id_edition) {
        continue;
      }
      if (query.language && query.language !== edition.language) {
        continue;
      }
      const book = syntheticBook(edition.id_edition);
      for (const citation of book?.content ?? []) {
        // Busca LITERAL (LG-T10) — sem semântica/IA.
        if (citation.text.includes(query.q) || citation.attribution.includes(query.q)) {
          hits.push(citation);
        }
      }
      if (hits.length === 0 && query.q.length > 0 && !hits.length) {
        // busca sem match: hits vazio, sem skip (edição foi indexável)
      }
    }
    return { query, hits, skipped_editions: skipped };
  },

  async getCitation(ref: EgwCitationReference): Promise<EgwCitation | null> {
    const book = syntheticBook(ref.id_edition);
    if (!book) return null;
    return (
      book.content.find((c) => {
        const loc = c.reference.locator;
        return (
          loc.chapter === ref.locator.chapter &&
          loc.paragraph === ref.locator.paragraph &&
          loc.page === ref.locator.page &&
          loc.section === ref.locator.section
        );
      }) ?? null
    );
  },

  async getBook(ref: { id_edition: string }): Promise<EgwBook | null> {
    return syntheticBook(ref.id_edition);
  },
};
