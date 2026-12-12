# SPEC — EGW Provider Adapter (W15)

> **Status: FROZEN 1.0.0** | 2026-12-11 | Emitida pelo perfil `architect` (Kanban t_ffd57fed) sob a autorização W15 do freeze estratégico 1.1.0 (11/12/2026).
> **Autorização W15 (verbatim):** "Preparar o EGW Provider Adapter com contratos desacoplados, fixtures sintéticas e integração prevista ao Rights Management. Não importar conteúdos reais sem autorização aplicável."
> **Emendas:** bump de versão + commit/push próprio (regra do programa — SPEC é contrato versionado). Requisito que invalide RF existente = SPEC nova com override, não edição silenciosa.
> **Fonte canônica deste documento:** este arquivo no vault. Cópia congelada (mesmo checksum) vai para `api/.planning/egw-provider/SPEC.md` no card builder.

---

## 1. Contexto e problema

O programa PIANO Global Excellence prevê, no W15 (Spirit of Prophecy & Digital Library), uma biblioteca digital integrada para leitura, estudo, preparação de sermões e **projeção de citações** — sem substituir o app oficial EGW Writings e sem replicar seu banco de dados. O contrato estratégico do W15 é o `11-LEGAL-EXCELLENCE/04-EGW-LIBRARY-SPEC.md`; esta SPEC é a **camada técnica do adapter**: o contrato de software que permite construir e testar TODA a máquina (busca, citação por referência, livro, gate de direitos, integridade editorial) **sem um único caractere de conteúdo real de EGW**, enquanto a resposta do White Estate e o inventário de direitos (PG-045) não chegam.

Problema concreto: sem um contrato desacoplado, qualquer implementação futura de biblioteca EGW tenderia a acoplar-se ao software oficial (proibido pela EULA) ou a embutir texto real em código/teste (proibido pela autorização W15 e pelo gate jurídico). O adapter inverte isso: **primeiro o contrato e as fixtures sintéticas; conteúdo real só entra por provider registrado + rights proof.**

## 2. Estado atual (baseline audit — 11/12/2026)

| Item | Estado | Evidência |
|---|---|---|
| Código EGW no repo `api` | **ZERO** — adapter é greenfield | `rg -i "egw\|ellen\|rights_proof"` em `src/` e `test/` = 0 ocorrências |
| Domínio Rights (PG-013/W03) | **NÃO implementado** (PROPOSED no backlog) | `05-BACKLOG.csv` linha PG-013; sem tabelas/módulo de rights no repo |
| Precedente de chave/licença no repo | `partner_keys` (hash SHA-256, CLI, active/revoked) + `licenses` (CCB, X-License-Key) | `src/middleware/partnerKey.ts`, `src/db/migrations/031_partner_keys.sql`, `011_licenses.sql` |
| White Estate | Contato institucional REALIZADO 11/12 (egwwritings@ellenwhite.org + mail@whiteestate.org), recebimento CONFIRMADO 20h37 BRT, **resposta humana PENDING** | MOC §"Dependências externas — W15" |
| Fontes jurídicas | EGW-EULA, EGW-NOTICE, US-COPYRIGHT, BR-LDA VERIFIED com URL+data | `11-LEGAL-EXCELLENCE/05-SOURCE-REGISTRY.md` v2.0.0 §2.4/§2.1 |
| Padrão técnico do repo | Hono + Zod OpenAPI + SQLite + Kysely; domínios em `src/v1/<domain>/`; migrações `NNN_*.sql` idempotentes (última: 042); testes Vitest em `test/{unit,integration}/` | `src/app.ts`, `src/v1/bible/`, `src/v1/custom/`, `test/integration/` |

## 3. Fontes e autoridade (source-grounded)

| Fonte | O que fundamenta | URL oficial (verif. 11/12/2026) |
|---|---|---|
| **EGW-EULA** | Licença single-user; **vedação de usar o software "to provide on-line or similar database services to third parties"**; redistribuição restrita; atribuição obrigatória autor+título+página; preservar contexto/pensamento completo | https://whiteestate.org/legal-notice/eula/ |
| **EGW-NOTICE** | All rights reserved sobre sites/apps; fair use 17 USC 107 (sermões/ensino/pesquisa) reconhecido pelo titular; marcas E.G. WHITE®/EGW®/WHITE ESTATE®; foro Maryland | https://whiteestate.org/legal-notice/ |
| **US-COPYRIGHT** | Duração por território: pré-1931-US em domínio público em 2026 como regra geral — **verificação por obra/edição** (Circular 15a) | https://www.copyright.gov/help/faq/faq-duration.html |
| **BR-LDA (9.610/98)** | Art. 41 (vida+70 — originais EGW †1915: patrimoniais expirados 01/01/1986); art. 7 XI/5 VIII g + **art. 14** (tradução/adaptação = titularidade própria — domínio público do original NÃO cobre tradução); art. 7 XIII §2/87 (base de dados protege a estrutura, não o dado); art. 46 III (citação: passagem + fim estudo/crítica/polêmica + medida justificada + **autor e origem**) | https://www.planalto.gov.br/ccivil_03/leis/l9610.htm |
| **04-EGW-LIBRARY-SPEC** | Fases A–D; matriz de direitos por unidade (work/edition/translation/territory/action); enforcement fail-closed; integridade editorial; "Nenhum texto EGW ou capa incluído neste pacote" | `11-LEGAL-EXCELLENCE/04-EGW-LIBRARY-SPEC.md` |
| **07-LEGAL-GATE-TESTS** | LG-T06–T10 (testes candidatos do gate EGW) | `11-LEGAL-EXCELLENCE/07-LEGAL-GATE-TESTS.md` |

**Regra de precedência:** contrato/lei > esta SPEC > implementação. Skill `iasd-ellen-g-white` = base de conhecimento, sujeita às mesmas restrições (ADDENDUM W15).

## 4. Princípios invioláveis

1. **Desacoplamento da fonte oficial (EULA):** nenhuma implementação de provider pode usar o EGW Writings (site/app/API não autorizada) como fonte de dados, nem scraping, nem redistribuição. A citação breve com atribuição é reconhecida pelo titular (fair use/EGW-NOTICE) — mas **não** vira base de banco de dados.
2. **Zero conteúdo real em código/teste:** fixtures 100% sintéticas e marcadas; nenhum texto, capa ou tradução real de EGW no repo até existir rights proof aplicável (autorização W15).
3. **Fail-closed:** sem rights proof válida por edição×ação×território, conteúdo não é distribuído — estado default `planned_pending_licensing` para todo conteúdo real.
4. **Integridade editorial:** atribuição só para texto original/tradução identificados; **IA jamais vira palavras de EGW**; contexto preservado; traduções identificadas; referência completa obrigatória.
5. **Sem microsserviço novo** (diretiva 1.1.0): módulo in-process no repo `api` existente.

## 5. Arquitetura

### 5.1 Decisões (D1–D8)

| ID | Decisão | Justificativa |
|---|---|---|
| D1 | **Módulo in-process `src/v1/egw/`** no repo `pianolouvorja/api`; **sem** serviço/repo/runtime novo | Diretiva 1.1.0 §"Workstreams": "Não criar novos apps/microsserviços sem ADR e justificativa". Não há ADR porque não há serviço novo; se um provider futuro exigir ingest dedicada em escala, ADR + aprovação humana na época. |
| D2 | **Ports & adapters (hexagonal)**: `EgwContentProvider` (conteúdo) e `EgwRightsGate` (direitos) são interfaces; implementações trocáveis | Permite TDD total com fixtures e substituição por domínio real (PG-013) e providers licenciados sem tocar nos consumidores |
| D3 | **Catálogo bibliográfico local** (SQLite, migration 043) separado do conteúdo (providers): obras/edições/links são metadados factuais; texto vem só de provider | Metadados bibliográficos são fatos (não protegidos); conteúdo é que exige rights proof |
| D4 | **Estado inicial universal** `planned_pending_licensing` para todo conteúdo real; `PendingLicensingRightsGate` nega tudo que não seja sintético | Fail-closed sem depender do PG-013 ainda não existir |
| D5 | **Território por contexto/config** (`EGW_DEFAULT_TERRITORY`, default `BR`), **nunca geo-IP** | 04-EGW-LIBRARY-SPEC §Enforcement: "Não usar geolocalização como único critério; respeitar contrato e evitar coleta extra" |
| D6 | **Sem tabelas de conteúdo** em v1 — só catálogo + links; storage de texto licenciado (com `provenance_hash`) fica para PG-049/050 | Nada a armazenar sem licença; evita schema prematuro |
| D7 | **Citação só representa texto atribuível**: `text_kind ∈ {original, translation}`; paráfrase/comentário/IA **não são representáveis** como citação de EGW | LG-T09 estrutural: "nenhuma atribuição falsa" — o tipo não deixa existir |
| D8 | **Fixtures fora do build de produção**: `SyntheticFixtureProvider` registrado apenas em testes; registry de produção nasce vazio | Nenhum caminho de produção serve conteúdo sintético |

### 5.2 Diagrama (textual)

```
Clientes (futuro: app/web/apk — PG-049/050)      [fora de escopo v1]
        │  HTTP /v1/egw/*
        ▼
┌─ api (Hono, src/v1/egw/) ─────────────────────────────────────┐
│ egw.routes.ts ──► egw.service.ts (composição + gates)         │
│      │                    │                                   │
│      │              ┌─────┴───────────┐                       │
│      ▼              ▼                   ▼                     │
│ egw.schemas.ts   EgwRightsGate      EgwContentProvider        │
│ (Zod/OpenAPI)    (PORT — D2)        (PORT — D2)               │
│      │              │                   │                     │
│      │   PendingLicensingRightsGate   Registry de providers    │
│      │   (v1: nega tudo real;         (v1 prod: VAZIO;         │
│      │    fixtures p/ teste)           teste: SyntheticFixture │
│      │        ▲ futuro: domínio        Provider)               │
│      │          PG-013 (mesma iface)   ▲ futuro: licensed      │
│      │                                    feed / PD edition    │
│      ▼                                        (rights proof)  │
│ SQLite catálogo (migration 043: egw_works/editions/links)     │
└───────────────────────────────────────────────────────────────┘
```

### 5.3 Contratos TypeScript (shapes obrigatórios; nomes finais do builder)

```ts
// src/v1/egw/egw.types.ts — ESM (imports .js), PT-BR nos comentários (AGENTS.md)

export const SYNTHETIC = "SYNTHETIC" as const;

/** Ações separadas — nunca propagar direito de uma ação para outra (04-EGW-LIBRARY-SPEC). */
export type EgwAction =
  | "link" | "read" | "quote_project" | "public_performance" | "livestream"
  | "cache_offline" | "index" | "api" | "distribute" | "export" | "translate"
  | "adapt" | "audio" | "ai_embedding";

/** Estados de rights por unidade (edição×território×ação). */
export type EgwRightsState =
  | "planned_pending_licensing"   // default universal p/ conteúdo real
  | "licensed"                    // contrato vigente (valid_from/to)
  | "public_domain_verified"      // verificação por edição/território (PG-045)
  | "exception_verified"          // ex.: citação art. 46 III documentada — NÃO implica distribuição
  | "denied"
  | "unknown";                    // fail-closed => treated as denied

export type EgwReasonCode =
  | "rights_planned_pending_licensing" | "rights_unknown" | "rights_expired"
  | "rights_revoked" | "rights_territory_not_covered" | "rights_action_not_covered"
  | "edition_not_found" | "editorial_reference_incomplete"
  | "editorial_translation_mismatch" | "content_synthetic_allowed";

/** Provenância obrigatória em TODO payload de conteúdo. */
export interface EgwProvenance {
  provider_id: string;            // ex.: "synthetic-fixture"
  source_id: string | null;       // id no SOURCE-REGISTRY quando aplicável (ex.: "EGW-EULA")
  provenance_hash: string | null; // sha256 do conteúdo importado (só com importação autorizada)
  synthetic: boolean;             // true = fixture 100% inventado
}

export interface EgwWork {
  id_work: string;                // fixtures: "synthetic-w01"
  title: string;                  // fixtures: "Coleção Fictícia Alfa"
  author_display: string;         // fixtures: "Autora Sintética" — NUNCA "Ellen G. White"
  original_language: string;      // BCP47
  original_publication_year: number | null;
  first_publication_country: string | null;
}

export interface EgwEdition {
  id_edition: string;
  id_work: string;
  translation_id: string | null;  // null = idioma original
  language: string;               // BCP47
  publisher: string | null;
  publication_year: number | null;
  rights_state: EgwRightsState;
  provenance: EgwProvenance;
}

/** Referência completa — obrigatória em toda citação (gate editorial). */
export interface EgwCitationReference {
  id_edition: string;
  locator: { chapter?: number; page?: number; paragraph?: number; section?: string };
  locator_string: string;         // canônica humana: "Coleção Fictícia Alfa — Ed. Beta — Cap. 2, § 4, p. 12"
}

/**
 * Citação projetável. text_kind SÓ admite texto atribuível (D7/LG-T09):
 * paráfrase/comentário/texto de IA NÃO são representáveis aqui.
 */
export interface EgwCitation {
  reference: EgwCitationReference;
  text: string;                   // exato como armazenado — truncamento automático PROIBIDO
  text_kind: "original" | "translation";
  language: string;
  translation_id: string | null;  // obrigatório não-null quando text_kind = "translation"
  attribution: string;            // "<author_display>, <title>, <edition>, <locator_string>"
  context: {
    preceding_locator?: string;
    following_locator?: string;
    ellipsis_marked: boolean;     // true obrigatório se o texto contém "…"
  };
  provenance: EgwProvenance;
}

export interface EgwBook {
  reference: { id_edition: string; id_work: string };
  title: string;
  language: string;
  structure: Array<{ locator: EgwCitationReference["locator"]; locator_string: string }>;
  content: EgwCitation[];         // presente somente quando a rota já passou pelo rights gate
  provenance: EgwProvenance;
}

export interface EgwSearchQuery {
  q: string;                      // busca LITERAL — sem IA/semântica em v1 (LG-T10)
  language?: string;
  id_edition?: string;
}

export interface EgwSearchResult {
  query: EgwSearchQuery;
  hits: Array<EgwCitation>;       // só de edições cujo rights check (action=index) passou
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
  territory: string;              // default EGW_DEFAULT_TERRITORY (BR) — nunca geo-IP (D5)
}

export interface EgwRightsDecision {
  allowed: boolean;
  state: EgwRightsState;
  reason_code: EgwReasonCode;     // não sensível — sem detalhe jurídico/contratual
  valid_from?: string;            // ISO 8601
  valid_to?: string;
  policy_version: string;
}

export interface EgwRightsGate {
  check(req: EgwRightsCheckRequest): Promise<EgwRightsDecision>;
}
```

**Registro de providers:** `EgwProviderRegistry` com `register(provider)`/`get(provider_id)`/`list()`. Em produção o registry nasce **vazio** (D8); registrar provider de conteúdo real exige rights proof anexada (futuro). `provider_id` desconhecido ⇒ erro `edition_not_found`/provider-inexistente — nunca fallback silencioso.

## 6. Requisitos funcionais (ACs testáveis por contrato)

### RF-01 — Contrato Provider desacoplado (search / getCitation / getBook)

**User Story:** Como engenheiro do PIANO, quero uma interface de provider agnóstica à fonte, para construir/testar a biblioteca EGW sem acoplamento ao software oficial (EULA) e sem conteúdo real.

**Critérios de Aceite (EARS):**
- **WHEN** qualquer implementação de `EgwContentProvider` for escrita **THE SYSTEM SHALL** expor `provider_id` único e proveniência (`EgwProvenance`) em 100% dos payloads de conteúdo retornados.
- **WHEN** uma implementação tentar fetch HTTP/scraping do EGW Writings oficial (site, app, endpoints não autorizados) **THE IMPLEMENTATION SHALL** ser rejeitada em review — v1.0.0 **não registra** nenhum provider que faça I/O de rede (teste de contrato EGW-T11).
- **WHEN** `getCitation(ref)` for chamado com referência inexistente **THE SYSTEM SHALL** retornar `null` (rota responde 404 `edition_not_found`).
- **WHEN** `search(query)` for chamado **THE PROVIDER SHALL** retornar `skipped_editions` com `reason_code` para toda edição não autorizada (action `index`) — nunca omitir silenciosamente.
- **IF** o payload de qualquer método não carregar `provenance` completo **THE SYSTEM SHALL** falhar validação Zod no boundary (schema exige o objeto — 400/erro interno tipado, jamais emissão sem proveniência).

### RF-02 — Fixtures sintéticas 100% marcadas

**User Story:** Como QA, quero fixtures de conteúdo totalmente fictícias e marcadas SYNTHETIC, para exercitar TDD dos contratos sem texto real de EGW.

**Critérios de Aceite (EARS):**
- **WHEN** qualquer fixture de conteúdo for criada em `test/fixtures/egw/**` **THE FIXTURE SHALL** ter `provenance.synthetic === true`, `author_display = "Autora Sintética"`, títulos do namespace fictício (ex.: `Coleção Fictícia Alfa/Beta/Gama`) e texto gerado por gerador determinístico de prosa sintética — **zero** título/autor/texto real de EGW.
- **WHEN** o teste guardião (EGW-T01) iterar sobre 100% do conteúdo das fixtures **THE TEST SHALL** exigir `synthetic === true` em todas as unidades de conteúdo e falhar na primeira não marcada.
- **WHEN** o QA de review executar o grep-audit (EGW-T02) com ≥10 trechos reais conhecidos de EGW escolhidos no momento do review (blocklist **não commitada** no repo — viva fora, no contexto do reviewer) **THE GREP SHALL** retornar **zero** matches em `test/fixtures/egw/**` e `src/v1/egw/**`.
- **WHEN** o build de produção for gerado **THE BUILD SHALL** excluir fixtures (registry vazio — D8): nenhuma rota de produção serve conteúdo sintético.

### RF-03 — Integração prevista ao Rights Management (PG-013) com estado `planned_pending_licensing`

**User Story:** Como arquiteto do programa, quero o adapter plugado ao futuro domínio de Rights via port, para que cada conteúdo exija rights proof (edição/território/ação) antes de exibir.

**Critérios de Aceite (EARS):**
- **WHEN** qualquer rota que devolva CONTEÚDO (citação, livro, busca) for acionada **THE ROUTE SHALL** chamar `EgwRightsGate.check({id_edition, action, territory})` **antes** de buscar texto no provider — decisão deny/unknown aborta sem fetch de conteúdo.
- **WHEN** o conteúdo for real (não-sintético) e não existir rights unit com prova registrada **THE DECISION SHALL** ser `denied` com `reason_code = "rights_planned_pending_licensing"` (estado default D4) e a rota responde **403** `{"error":"rights_planned_pending_licensing"}` **sem corpo de conteúdo**.
- **WHEN** a decisão for `allowed` **THE DECISION SHALL** carregar `state ∈ {licensed, public_domain_verified, exception_verified}`, `valid_from/valid_to` e `policy_version`; expirada/revogada/`unknown` ⇒ tratada como denied (fail-closed, LG-T08).
- **WHEN** a rights unit autorizar ação A em território T **THE SYSTEM SHALL NOT** propagar para ação A′≠A nem território T′≠T (LG-T06/T07: tradução protegida de original PD é negada; offline não herda leitura; território não herda).
- **WHEN** o domínio Rights (PG-013) existir **IT SHALL** implementar `EgwRightsGate` (mesma interface) e substituir `PendingLicensingRightsGate` por injeção — sem mudar consumidores.
- **WHEN** a rota for de catálogo/links (metadados) **THE ROUTE SHALL** servir sem gate de conteúdo, mas **sempre** expor `rights_state` por edição (transparência do pending).

### RF-04 — Gate de projeção de citações: referência completa + integridade editorial

**User Story:** Como usuário de culto, quero projetar citações com referência completa e atribuição correta, sem risco de atribuir a EGW texto que não é dela.

**Critérios de Aceite (EARS):**
- **WHEN** uma citação for projetada **THE PAYLOAD SHALL** conter: `reference.locator` estruturado + `locator_string` canônica + `attribution` (autor, título, edição, localizador) + `language` + `translation_id` + `text_kind` + `context` + `provenance` — faltando qualquer campo, o schema Zod rejeita (400 `editorial_reference_incomplete`).
- **WHEN** `text_kind` for `"translation"` **THE PAYLOAD SHALL** ter `translation_id` não-nulo e `language` coerente com a edição; mistura (texto de tradução com edition de original) ⇒ 422 `editorial_translation_mismatch` (traduções SEMPRE identificadas — LG-T06).
- **WHEN** qualquer texto de IA/paráfrase/comentário for submetido como citação de EGW **THE SYSTEM SHALL** rejeitar estruturalmente (D7: `EgwCitation.text_kind` não representa esses tipos) — teste EGW-T07 prova que o schema Zod rejeita a construção (LG-T09: nenhuma atribuição falsa possível).
- **WHEN** o texto da citação contiver reticências **THE PAYLOAD SHALL** ter `context.ellipsis_marked = true` e os localizadores vizinhos quando disponíveis; **truncamento automático de contexto é proibido** — o texto servido é exatamente o da unidade licenciada (EULA: preservar contexto e pensamento completo).
- **WHEN** a projeção ocorrer em edição sem rights para `quote_project` **THE ROUTE SHALL** responder 403 com reason code — a citação não é parcialmente servida (sem texto "de amostra").

### RF-05 — Superfície HTTP v1 (fase A: link-only + catálogo, contratos completos)

**User Story:** Como cliente futuro (app/web/apk), quero endpoints `/v1/egw/*` documentados em OpenAPI, para integrar quando o produto for autorizado (PG-049/050).

**Rotas** (montagem: `app.route("/v1/egw", egwRoutes)` em `src/app.ts`; middlewares globais existentes aplicam — rateLimit/partnerKey/trace/antiBot):

| Método/Path | Direitos (ação) | Resposta |
|---|---|---|
| `GET /v1/egw/works` | — (metadados) | Lista `EgwWork` + edições com `rights_state` |
| `GET /v1/egw/works/:idWork` | — | Obra + edições + links oficiais |
| `GET /v1/egw/editions/:idEdition` | — | `EgwEdition` (sem texto) |
| `GET /v1/egw/citations/:idEdition?chapter=&page=&paragraph=&section=` | `quote_project` | `EgwCitation` ou 403/404/400 |
| `GET /v1/egw/search?q=&language=&edition=` | `index` | `EgwSearchResult` |
| `GET /v1/egw/books/:idEdition` | `read` | `EgwBook` (estrutura sempre; `content` só com allow) |
| `GET /v1/egw/links/:idWork` | `link` | Links oficiais verificados (v1: dataset vazio até PG-045) |

**Critérios de Aceite (EARS):**
- **WHEN** qualquer rota responder sucesso **THE RESPONSE SHALL** validar contra schema Zod registrado em OpenAPI (`tags: ["egw"]`; convenção `z.object({...}).openapi({example, description})` do repo) — `/doc` reflete a superfície.
- **WHEN** conteúdo for negado por rights **THE ERROR ENVELOPE SHALL** ser `{"error": "<reason_code>"}` (convenção do repo) com status 403 — reason code não sensível, sem detalhe contratual/jurídico.
- **WHEN** `GET /v1/egw/links/:idWork` for chamado em v1 (sem dataset) **THE ROUTE SHALL** responder lista vazia (200) — estrutura pronta, dados aguardando PG-045; links exigem `verified_at` + `source_ref` quando existirem.
- **IF** um cliente pedir edição inexistente **THE ROUTE SHALL** responder 404 `{"error":"edition_not_found"}`.

### RF-06 — Persistência: migration 043 (catálogo bibliográfico, zero conteúdo)

**User Story:** Como mantenedor, quero tabelas de catálogo idempotentes e vazias, para que dados reais entrem só por processo auditado.

**Critérios de Aceite (EARS):**
- **WHEN** a migration `043_egw_catalog.sql` rodar (1ª e 2ª vez — idempotência testada, AGENTS.md) **THE MIGRATION SHALL** criar `egw_works`, `egw_editions`, `egw_official_links` (chaves TEXT PK; `rights_state` default `'planned_pending_licensing'`; índices por work) e **nenhuma tabela de conteúdo/texto** (D6).
- **WHEN** a migration rodar em produção **THE SEED SHALL** ser zero linhas — fixtures vivem só em `test/fixtures/egw/`, jamais em migrations.
- **WHEN** dados reais forem carregados no futuro (PG-045) **THE LOAD SHALL** preencher `source_ref` (SOURCE-REGISTRY) e `review_at` — colunas já presentes.

### RF-07 — Busca literal sem IA (LG-T10)

**Critérios de Aceite (EARS):**
- **WHEN** `GET /v1/egw/search?q=` executar **THE SEARCH SHALL** ser literal (substring/termo) sobre unidades autorizadas (action `index`); `ai_embedding` nunca é inferido — ação separada, negada em v1.
- **WHEN** a busca rodar **THE SYSTEM SHALL** registrar apenas telemetria padrão (trace/métricas de rota) — **sem** persistir histórico de consulta vinculado a identidade/perfil (LG-T10: logs sem histórico sensível; dado religioso é sensível LGPD art. 5º II).

## 7. Requisitos não-funcionais

- **RNF-01 Performance:** endpoints de catálogo P95 < 50 ms (SQLite local in-process); **nenhuma chamada de rede no request path em v1** (o único provider é fixture/teste).
- **RNF-02 Segurança:** zero novas secrets (env opcional `EGW_DEFAULT_TERRITORY` com default `BR` em código — sem handoff obrigatório); middlewares globais aplicam sem alteração; reason codes não vazam detalhe jurídico.
- **RNF-03 Privacidade:** sem inferência de crença/perfil a partir de leitura/busca; sem gamificação de leitura espiritual (regra W15 do 04-EGW-LIBRARY-SPEC).
- **RNF-04 Qualidade/TDD:** RED antes do GREEN em todo RF; `npm run validate:pr` verde (biome + `tsc -p tsconfig.test.json` + vitest — gate canônico do repo); migration idempotente testada 2×; cobertura conforme política vigente do repo.
- **RNF-05 Compatibilidade:** namespace novo `/v1/egw/*` — verificado zero consumidores existentes; nenhum contrato existente alterado (regression-guard: suíte atual permanece verde).
- **RNF-06 OpenAPI:** documentação gerada dos schemas Zod e commitada (AGENTS.md: stale spec = broken promise).
- **RNF-07 Convenções:** ESM imports `.js`; comentários PT-BR; commits conventional assinados (SSH signing) com `git log --show-signature` verificado; PR `feat/egw-adapter → staging` (fluxo da org; merge é decisão humana do codeowner).

## 8. Testes candidatos (mapa LG + novos)

| ID | Cenário | Resultado exigido | Ref |
|---|---|---|---|
| EGW-T01 | Fixture guard: iterar 100% do conteúdo em `test/fixtures/egw/**` | Toda unidade com `synthetic === true`, autor/título fictícios; falha na 1ª não marcada | RF-02 |
| EGW-T02 | Grep-audit (procedimento de QA — blocklist externa, não commitada): ≥10 trechos reais conhecidos contra `test/fixtures/egw/**` + `src/v1/egw/**` | **Zero matches** | RF-02 |
| EGW-T03 | Edição real sem rights unit → rotas de conteúdo | 403 `rights_planned_pending_licensing`, corpo sem conteúdo | RF-03 |
| EGW-T04 | Tradução sintética protegida; original sintético "PD" | distribute/index/cache/export NEGADOS sem autorização da edição | **LG-T06** |
| EGW-T05 | Edição sintética autorizada (read BR), sem offline | read OK; `cache_offline` negado; território outro não herda | **LG-T07** |
| EGW-T06 | `valid_to` expirado (clock injetado) | Decisão vira denied; rota respeita; metadados seguem servíveis | **LG-T08** |
| EGW-T07 | Payload de citação com `text_kind` fora de {original, translation} | Rejeitado no schema Zod (não representável) — nenhuma atribuição falsa | **LG-T09** |
| EGW-T08 | Busca literal permitida; ação `ai_embedding` pedida | Busca OK (edições autorizadas); embedding negado; logs sem query-history sensível | **LG-T10** |
| EGW-T09 | `getCitation` com locator vazio (nenhum campo) | 400 `editorial_reference_incomplete` | RF-04 |
| EGW-T10 | Registry de providers no build de produção | Vazio (zero providers de conteúdo); provider_id desconhecido ⇒ erro | RF-01/D8 |
| EGW-T11 | Contrato de provider: implementações v1 fazem I/O de rede? | Proibido — teste de contrato/enumeração: única implementação registrável em v1 é `SyntheticFixtureProvider` (teste) | RF-01 |
| EGW-T12 | Migration 043 executada 2× | Idempotente — sucesso nas duas | RF-06 |

**Fixtures de rights (teste):** unidades sintéticas exercitam os cenários LG (allowed read/quote BR; denied offline; denied other-territory; expired com clock injetável). Conteúdo real NUNCA entra em fixture (EGW-T01/T02).

## 9. Fora de escopo (explícito — v1.0.0)

1. **Importação/carga de qualquer conteúdo real de EGW** (texto, capas, áudio, traduções) — bloqueado até PG-045 + resposta White Estate + rights proof aplicável (autorização W15).
2. Negociação/licenciamento com White Estate/CPB/ACES/editoras (PG-046 — humano; contato já realizado, resposta PENDING).
3. UI/paridade em app/web/apk/palco-receiver (PG-049/PG-050 — M4).
4. Offline/cache/CDN/pacotes assinados de conteúdo (PG-050; a decisão de rights já é testável via LG-T08).
5. IA/semântica/embeddings/TTS/tradução automática (Phase D do W15 — condicionado a direitos E privacidade).
6. Domínio Rights completo (PG-013/W03) — esta SPEC define o **port** `EgwRightsGate`, não o domínio.
7. Cross-reference com Bíblia, planos de leitura, favoritos (P1/P2 do W15).
8. Novo microsserviço/repo/runtime (diretiva 1.1.0 — ver D1).
9. Criação de testes além dos mapeados — Rafael escreve testes incrementalmente (padrão do programa: agente padroniza infra/contrato, não substitui o autor).

## 10. Dependências e desbloqueios

| Dependência | Tipo | Estado | Efeito enquanto pendente |
|---|---|---|---|
| **Rights proof (PG-013/PG-012)** | Técnica (domínio Rights) | PROPOSED — bloqueio de domínio M1 | Todo conteúdo real fica `planned_pending_licensing` (fail-closed). O port é a integração prevista; substituição por injeção. |
| **Resposta White Estate** | Externa (humana) | Contato 11/12, recebimento confirmado 20h37 BRT, resposta PENDING | Nenhum provider de conteúdo real se registra; adapter roda só com fixtures (testes) e catálogo vazio (prod). |
| **PG-045 — inventário EGW (edições/territórios/ações)** | Dados | PROPOSED (depende PG-042 ✔ + PG-012) | Catálogo bibliográfico permanece vazio; links oficiais sem dataset. |
| **EGW-EULA** | Jurídica (contrato) | VERIFIED 11/12 (SOURCE-REGISTRY) | Vedação de database-service e atribuição autor+título+página moldam RF-01/RF-04. |
| **SOURCE-REGISTRY v2.0.0** | Fontes | VERIFIED | §3 desta SPEC. |

**Estados de desbloqueio:** resposta White Estate + PG-045 ⇒ catálogo/links reais; PG-013 ⇒ gate real; acordos por edição ⇒ providers licenciados; verificação PD por edição ⇒ providers de edição verificada (com `provenance_hash`).

## 11. Decomposição de implementação (cards builder — criados junto a esta SPEC)

| Card | Escopo | Entregáveis | Dependência |
|---|---|---|---|
| **B1 — Contratos + fixtures + rights port** | Camada library sem HTTP: `egw.types.ts`, port `EgwContentProvider` + registry, port `EgwRightsGate` + `PendingLicensingRightsGate`, `SyntheticFixtureProvider` + fixtures, testes unit EGW-T01/T07/T11 + copiar SPEC v1.0.0 (checksum igual) para `api/.planning/egw-provider/SPEC.md` | PR `feat/egw-adapter-contracts → staging` | SPEC congelada (push do vault) |
| **B2 — Rotas + migração + OpenAPI** | HTTP: `egw.schemas.ts`, `egw.service.ts`, `egw.routes.ts`, wiring em `app.ts`, migration `043_egw_catalog.sql`, testes integração EGW-T03..T06/T08/T09/T12 | PR `feat/egw-adapter-routes → staging` | B1 merged |

Cada card: TDD estrito, `npm run validate:pr` verde, commits assinados, PR para staging (merge = codeowner). QA/review: fluxo padrão do programa (reviewer independente; LG-T06..T10 como critérios do review).

## 12. Versionamento e emenda

- v1.0.0 (11/12/2026): emissão inicial FROZEN sob autorização W15.
- Emenda pré-build que não invalida RF: patch (v1.0.1) — bump + push próprio + comentário nos cards builder apontando a versão vigente.
- Requisito que invalida RF: SPEC nova com override (padrão do programa), antiga permanece para rastreabilidade.
- Checklist de aceite desta SPEC (da task W15): ☑ contratos desacoplados (RF-01) · ☑ fixtures sintéticas marcadas + grep-audit (RF-02/EGW-T02) · ☑ rights proof + `planned_pending_licensing` (RF-03) · ☑ gates de citação/integridade editorial (RF-04) · ☑ arquitetura sem microsserviço (D1) · ☑ dependências explícitas (§10: rights proof, White Estate, PG-045) · ☑ ACs testáveis por contrato (§6, EARS).

---

*Integridade: este documento NÃO contém texto real de EGW — apenas títulos de fontes jurídicas, citações legais curtas com atribuição (art. 46 III) e conteúdo 100% sintético nos exemplos. Nenhum claim de conformidade: esta SPEC é first-pass de engenharia; revisão jurídica humana permanece gate (04-EGW-LIBRARY-SPEC, 07-ACCEPTANCE-GATES).*
