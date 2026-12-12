// Contratos TypeScript do EGW Provider Adapter (W15) — SPEC v1.0.0 §5.3.
// Camada library SEM HTTP: as rotas (/v1/egw/*) vivem no card B2.
// Zero conteúdo real de EGW aqui — só shapes e ports.

export const SYNTHETIC = "SYNTHETIC" as const;

/** Ações separadas — nunca propagar direito de uma ação para outra (04-EGW-LIBRARY-SPEC). */
export type EgwAction =
  | "link"
  | "read"
  | "quote_project"
  | "public_performance"
  | "livestream"
  | "cache_offline"
  | "index"
  | "api"
  | "distribute"
  | "export"
  | "translate"
  | "adapt"
  | "audio"
  | "ai_embedding";

/** Estados de rights por unidade (edição×território×ação). */
export type EgwRightsState =
  | "planned_pending_licensing" // default universal p/ conteúdo real
  | "licensed" // contrato vigente (valid_from/to)
  | "public_domain_verified" // verificação por edição/território (PG-045)
  | "exception_verified" // ex.: citação art. 46 III documentada — NÃO implica distribuição
  | "denied"
  | "unknown"; // fail-closed => treated as denied

export type EgwReasonCode =
  | "rights_planned_pending_licensing"
  | "rights_unknown"
  | "rights_expired"
  | "rights_revoked"
  | "rights_territory_not_covered"
  | "rights_action_not_covered"
  | "edition_not_found"
  | "editorial_reference_incomplete"
  | "editorial_translation_mismatch"
  | "content_synthetic_allowed";

/** Provenância obrigatória em TODO payload de conteúdo. */
export interface EgwProvenance {
  provider_id: string; // ex.: "synthetic-fixture"
  source_id: string | null; // id no SOURCE-REGISTRY quando aplicável (ex.: "EGW-EULA")
  provenance_hash: string | null; // sha256 do conteúdo importado (só com importação autorizada)
  synthetic: boolean; // true = fixture 100% inventado
}

export interface EgwWork {
  id_work: string; // fixtures: "synthetic-w01"
  title: string; // fixtures: "Coleção Fictícia Alfa"
  author_display: string; // fixtures: "Autora Sintética" — NUNCA nome real de EGW
  original_language: string; // BCP47
  original_publication_year: number | null;
  first_publication_country: string | null;
}

export interface EgwEdition {
  id_edition: string;
  id_work: string;
  translation_id: string | null; // null = idioma original
  language: string; // BCP47
  publisher: string | null;
  publication_year: number | null;
  rights_state: EgwRightsState;
  provenance: EgwProvenance;
}

/** Referência completa — obrigatória em toda citação (gate editorial). */
export interface EgwCitationReference {
  id_edition: string;
  locator: {
    chapter?: number;
    page?: number;
    paragraph?: number;
    section?: string;
  };
  locator_string: string; // canônica humana: "Coleção Fictícia Alfa — Ed. Beta — Cap. 2, § 4, p. 12"
}

/**
 * Citação projetável. text_kind SÓ admite texto atribuível (D7/LG-T09):
 * paráfrase/comentário/texto de IA NÃO são representáveis aqui.
 */
export interface EgwCitation {
  reference: EgwCitationReference;
  text: string; // exato como armazenado — truncamento automático PROIBIDO
  text_kind: "original" | "translation";
  language: string;
  translation_id: string | null; // obrigatório não-null quando text_kind = "translation"
  attribution: string; // "<author_display>, <title>, <edition>, <locator_string>"
  context: {
    preceding_locator?: string;
    following_locator?: string;
    ellipsis_marked: boolean; // true obrigatório se o texto contém "…"
  };
  provenance: EgwProvenance;
}

export interface EgwBook {
  reference: { id_edition: string; id_work: string };
  title: string;
  language: string;
  structure: Array<{
    locator: EgwCitationReference["locator"];
    locator_string: string;
  }>;
  content: EgwCitation[]; // presente somente quando a rota já passou pelo rights gate
  provenance: EgwProvenance;
}

export interface EgwSearchQuery {
  q: string; // busca LITERAL — sem IA/semântica em v1 (LG-T10)
  language?: string;
  id_edition?: string;
}

export interface EgwSearchResult {
  query: EgwSearchQuery;
  hits: Array<EgwCitation>; // só de edições cujo rights check (action=index) passou
  skipped_editions: Array<{ id_edition: string; reason_code: EgwReasonCode }>;
}

/** PORT D2 — provedor de conteúdo. Implementações NUNCA tocam EGW Writings oficial. */
export interface EgwContentProvider {
  readonly provider_id: string;
  search(query: EgwSearchQuery): Promise<EgwSearchResult>;
  getCitation(ref: EgwCitationReference): Promise<EgwCitation | null>;
  getBook(ref: { id_edition: string }): Promise<EgwBook | null>;
}

/** PORT D2 — gate de direitos. PG-013 implementará a mesma interface quando existir. */
export interface EgwRightsCheckRequest {
  id_edition: string;
  action: EgwAction;
  territory: string; // default EGW_DEFAULT_TERRITORY (BR) — nunca geo-IP (D5)
}

export interface EgwRightsDecision {
  allowed: boolean;
  state: EgwRightsState;
  reason_code: EgwReasonCode; // não sensível — sem detalhe jurídico/contratual
  valid_from?: string; // ISO 8601
  valid_to?: string;
  policy_version: string;
}

export interface EgwRightsGate {
  check(req: EgwRightsCheckRequest): Promise<EgwRightsDecision>;
}
