---
status: frozen
version: 1.1.0
date: 2026-12-13
emitted: 2026-12-12
card: t_1ce16998
pg: PG-019
milestone: M2
approver: Rafael (via card t_c487c097)
amendment: "1 - condicoes do freeze M2 (2026-12-13, secao 16)"
---

# SPEC — Domínio Instituições e Hierarquia Flexível (PG-019 · W02 · M2)

> **Status: FROZEN v1.1.0 — freeze humano consolidado M2 aplicado com ajustes (ADJUST AND FREEZE)** | 2026-12-13 | Emitida pelo perfil `architect` (Kanban t_1ce16998) e congelada pelo gate t_c487c097 com a **Emenda 1 (§16 — condições vinculantes do Rafael, aplicadas ANTES do congelamento)**. **Builders despachados pelo gate.**
> **Emendas:** bump de versão + commit/push próprio (regra do programa — SPEC é contrato versionado). Requisito que invalide RF existente = SPEC nova com override, não edição silenciosa.
> **Fonte canônica deste documento:** este arquivo no vault. Cópia congelada (sha256 igual) vai para `api/.planning/institutions/SPEC.md` no card builder.

---

## 1. Contexto e problema

O PG-019 (M2/W02, P1, dep. PG-014 entregue) cria o **domínio instituições** para o PIANO: o registro das unidades organizacionais que adotam (ou podem adotar) o ecossistema — campo, união, associação/missão, distrito, igreja local, congregação, grupo — com **hierarquia flexível** configurável **em DADOS**, não em schema rígido. Referência de capacidade do Master Directive 1.1.0 (freeze 11/12/2026): **185 mil congregações, horizonte 250 mil**.

É **novo território** (paralelizável já, não depende de merge): hoje a API tem tenancy de **produto** (X-Tenant/`tenants`), memberships de tickets e membros de comunidade — **nenhum** conceito institucional/organizacional/hierárquico (busca em `src/` do repo api: 0 ocorrências de institu/organiz/hierarch/congrega, 12/12). Por isso o gate do backlog para este PG é duplo: **isolamento adversarial** e **IDs estáveis**.

Problema concreto: sem um contrato de domínio desenhado antes, qualquer implementação tenderia a (a) endurecer a hierarquia denominacional no *schema* (quebra quando uma igreja se reorganiza ou se vincula direto à GC), (b) expor IDs sequenciais enumeráveis de igrejas (privacidade — dado de religião é sensível), ou (c) confundir instituição com o tenant de produto que já existe (armadilha de vocabulário já documentada como F-07). Esta SPEC fixa o modelo, os contratos e a bateria adversarial ANTES de qualquer código.

Consumidores futuros declarados: **Mission Control** (PG-018, seção "Institutions" do 03-ARCHITECTURE-AND-PRODUCT) e **Partner Portal** (M5/PG-033 — parceiro visualiza somente escopo autorizado). Nenhum dos dois é implementado aqui; o modelo deve ser **extensível** para ambos sem reescrever schema.

## 2. Baseline audit (12/12/2026) — inventário do que existe

Método: leitura **read-only** do clone local `/media/rafaelejosi/Dados/repos/piano-api` (symlink `~/piano-api`), branch de trabalho `fix/custom-lyric-bg-unset` @ `251c57d8` (último commit 03/12; working tree pode conter trabalho à frente do último commit), `origin/main` local em `54525dc2` (fetch anterior à v1.22.1). **Pin autoritativo das afirmações de segurança**: main GitHub = `7a8d5a2f` = **v1.22.1** (merge PR #336, 2026-12-11T22:29:25Z — verificado via API GitHub em 12/12), mesmo SHA do [[M1-SECURITY-REVALIDATION]] v1.1. Ausência de evidência não prova ausência de implementação; o que segue foi lido em código.

| # | Item existente | Estado | Evidência (fonte, data) |
|---|---|---|---|
| B1 | **Tabela `tenants`** — `id TEXT PK, name, created_at` (migration 027) + `status TEXT DEFAULT 'active', automation_opt_in, automation_kill_switch, updated_at` (migration 036). Seeds: `piano, classic, flute, violin, pianolouvorja, ndaad` | **VERIFIED** — tenant = **PRODUTO** (ADR-001 da comunidade-multitenant), NÃO organização | `027_community_multitenancy.sql`, `036_tickets_central.sql`; ADR-001 via skill `pianolouvorja-api` → `references/comunidade-multitenant.md`; M1 §5/§8 (11–12/12) |
| B2 | **`tenantMiddleware`** (`src/middleware/tenant.middleware.ts`): `X-Tenant ?? "piano"`, allowlist da tabela `tenants` **cacheada em memória no boot** (memoização; reset só em teste), inválido ⇒ `400 {error, valid_tenants}`; ecoa `X-Tenant` na resposta | **VERIFIED** — tenants novos em runtime exigem restart (cache) | código lido 12/12; M1 §3.1/§5 (middleware em `/v1/custom/*`, app.ts:225) |
| B3 | **`tenant_memberships`** (036): `INTEGER PK, tenant_id FK, principal_id` (Firebase UID)`, role CHECK(member/agent/admin/global_operator), status CHECK(active/suspended), UNIQUE(tenant_id, principal_id)` — usada por `tickets.auth.ts` (`resolveTicketsAuth`: membership ativa + tenant ativo; sem membership ⇒ **403 genérico sem revelar existência**; `global_operator` escapa do tenant; v1: 1 membership ativa por UID) | **VERIFIED** — prior art de membership + isolamento | `036_tickets_central.sql` l.16–25; `tickets.auth.ts` l.64–106 (12/12) |
| B4 | **Módulo tickets** (036+037): `tickets, ticket_messages, triage_requests, knowledge_sources (scope global/tenant), automation_policies, automation_runs, audit_events (append-only c/ triggers), tickets_escalations` — tudo `tenant_id REFERENCES tenants(id)` | **VERIFIED** | migrations 036/037; M1 §3.3 (`/v1/tickets/*` existe em v1.22.1) |
| B5 | **Membros de comunidade (Firestore)**: coleção `members`, doc id = `sha256(tenant\0email)` — **ID público opaco e determinístico** (prior art de chave pública); campos `tenant_id, email, name, roles[dev/tester/conteudo/curador/staff], status[pendente/aprovado/inativo/revisao], gm`. Gate `gmAuth`: lookup `(tenant, email)`, **fail-closed absoluto** em erro do Firestore. Vocabulário `pianolouvorja` (vs `piano` do SQLite) = **F-07** | **VERIFIED** | `members.service.ts` (`memberIdFor` l.62–66, `isGmMember` l.149–164), `gm.middleware.ts` l.25 (12/12); M1 §5 F-07 |
| B6 | **`partner_keys`** (031): `id_partner INTEGER PK, name, key_prefix, key_hash SHA-256, active, created_at, revoked_at`. Header opcional `X-Partner-Key`; inválido ⇒ 401; gestão **só por CLI** (`create/list/revoke`), sem rotas HTTP admin; token `plj_<43 chars>` emitido 1× em claro | **VERIFIED** — prior art de identificador revogável p/ M5 | `031_partner_keys.sql`, `src/lib/partnerKeys.ts`, `.planning/partner-keys/SPEC.md` (12/12); M1 §3.1 passo 7 |
| B7 | **Conceito institucional/organizacional/hierárquico/congregacional na API** | **NOT_IMPLEMENTED** — zero ocorrências em `src/` (busca 12/12); greenfield confirmado |
| B8 | **Admin do site** (`piano-site`/`logo-email-sig`, Nuxt): páginas `/admin/{index,comunidade,conteudo,gestao,infra,login,membros,newsletter,reset-password}`; `gestao.vue` = eventos sazonais + tasks semanais via `usePianoApi` (login PBKDF2 + `ADMIN_EMAILS` 403); `membros.vue` = membros via `useCommunityAdmin`. **Nada institucional** | **VERIFIED** | listagem + cabeçalhos das páginas lidos 12/12; M1 §2.2 (painéis `/admin`, `/admin/gestao`) |
| B9 | **Padrão técnico canônico do repo api**: Hono + Zod OpenAPI + SQLite (better-sqlite3/Kysely) + Vitest; domínios em `src/v1/<domain>/`; migrations `NNN_*.sql` **replayadas a cada boot** (idempotência obrigatória; lição api#88), runner **filtra `*.down.sql`** (convenção de rollback existe), triggers em **linha única** (parser divide por `;`), `PRAGMA foreign_keys = ON`; última migration do working tree = **042**, com duplicatas de numeração conhecidas (017, 023, 025, 026, 027×3, 039, 041) | **VERIFIED** | `src/db/connection.ts` l.29/59–61/94–109 (12/12); `AGENTS.md` do repo (Zod é contrato; mudança de schema = breaking change cross-repo; OpenAPI regenerado e commitado; `npm run validate:pr`) |
| B10 | **Vinculação de identidade**: `custom_users.firebase_uid` (026, nullable, índice único parcial) — bridge Firebase ⇄ custom | **VERIFIED** | `026_firebase_auth_bridge.sql` (12/12) |

**Tenancy hoje (resumo M1 §8.3, @ 7a8d5a2f):** `sync.service` e `ranking.service` **FECHADOS** (todas as queries escopam `tenant_id`); `promotion.service` **PARCIAL** (F-11: `promoteMusicToF` sem tenantId — gap funcional P3). Bateria negativa completa 17/17 (M1 §8.2) e GET 22/22 (§4) com 401/403/404 uniformes — **padrão que esta SPEC replica** para o novo domínio.

## 3. Fontes e autoridade

| Fonte | O que fundamenta | Data |
|---|---|---|
| [[01-MASTER-DIRECTIVE]] 1.1.0 (FROZEN) | 185k/250k congregações; W02 adoção/interoperabilidade institucional; "não usar X-Tenant escolhido pelo cliente como autorização" está em 03-ARCH; Global First; "não criar apps/microsserviços sem ADR" | 11/12/2026 |
| [[03-ARCHITECTURE-AND-PRODUCT]] §Mission Control | "Hierarquia configurável (GC, divisões, uniões, associações/missões, distritos, igrejas/grupos, **vínculos diretos e exceções**), **IDs estáveis**, histórico de mudanças e memberships explícitos"; "Drilldown agregado, supressão de células pequenas, **sem localização individual pública**"; "Parceiros visualizam somente escopo autorizado" | pacote v1.1 |
| [[M1-SECURITY-REVALIDATION]] v1.1 | Cadeia de middlewares (§3.1), inventário rotas×gate (§3.3), bateria negativa (§4, §8.2), tenancy (§5, §8.3), F-01..F-11 | 11–12/12/2026 |
| [[M0-BASELINE]] §1.1 | Inventário de repos/org (10 repos MCP; api MIT; consumers app/web/apk/site) | 11/12/2026 |
| [[MOC]] §"M2 — Plano de decomposição" | PG-019 paralelo agora; gate de freeze t_c487c097; builders gated; WIP máx 2 heavy | 12/12/2026 |
| Código do repo `Piano-Louvor-JA/api` | Migrations 026/027/031/036/037; `tenant.middleware.ts`; `tickets.auth.ts`; `members.service.ts`; `gm.middleware.ts`; `partnerKeys.ts`; `connection.ts`; `app.ts` | lido 12/12 (clone local @ 251c57d8; main GitHub 7a8d5a2f = v1.22.1) |
| `AGENTS.md` do repo api | Zod = contrato; breaking change cross-repo; OpenAPI regenerado; migrations idempotentes; `npm run validate:pr`; consumers no mesmo PR | lido 12/12 |
| Skill `pianolouvorja-api` → `references/comunidade-multitenant.md` | ADR-001 (tenant = produto); padrão migration aditiva + pitfall SQLite (ALTER + REFERENCES + default não-nulo falha) | 12/12/2026 |

**Regra de precedência:** contrato/lei > esta SPEC > implementação. O backlog é proposta, não autorização (Master Directive).

## 4. Princípios invioláveis

1. **Hierarquia é DADO, não schema.** Nenhum nível denominacional (campo/união/…) vira tabela ou coluna fixa. Tipos, rótulos e pares pai→filho permitidos vivem em tabelas configuráveis. Reorganização real de igreja = UPDATE de vínculo, nunca migration.
2. **IDs estáveis, imutáveis, jamais renumerados.** Identidade interna (INTEGER AUTOINCREMENT — SQLite nunca reusa) **nunca sai da API**; identidade pública é opaca e aleatória (`inst_` + 128 bits). Renumeração/ordinais jamais são identidade. Fusão redireciona (`merged_into`), não deleta.
3. **Isolamento adversarial por padrão.** Cross-scope negado sem autorização; `X-Tenant` **não é e nunca será** autorização para dados institucionais (03-ARCH). Fail-closed em toda a cadeia (padrão M1 §3.2: sem user ⇒ 401; allowlist vazia ⇒ 403 p/ todos; 403/404 uniformes que não vazam existência — atenção a F-08: mutação de recurso inexistente/de outro escopo ⇒ 404).
4. **Sem alteração de contratos existentes.** Superfície 100% aditiva: novas rotas, novas tabelas, zero mudança em schemas de resposta atuais (AGENTS.md: mudança de shape quebra 3 clientes em runtime). Nenhuma coluna nova em `tenants`/`tenant_memberships`/`custom_*`.
5. **Privacidade de dado religioso.** Sem endpoint público de instituições em M2; sem localização individual; futuro drilldown (PG-018) só agregado com supressão de células pequenas (03-ARCH; F-10 como lição de exposição).
6. **Migrations idempotentes, aditivas, replay-safe** (boot replaya tudo — lição api#88); rollback testável via convenção `.down.sql` já suportada pelo runner.
7. **Evidence first:** toda afirmação do builder cita fonte+data; nada de "10/10" sem gate (Master Directive).

## 5. Modelo de domínio (proposta — sujeita ao freeze)

### 5.1 Entidades

```
institution_types        (DADO — catálogo de tipos/categorias)
  id            TEXT PK            -- slug estável: 'gc','divisao','uniao','associacao','distrito','igreja','congregacao','grupo'
  label         TEXT NOT NULL      -- rótulo exibível (mutável; identidade é o slug)
  rank_hint     INTEGER NULL       -- dica ordinal p/ UI; NUNCA identidade
  active        INTEGER 0/1
  created_at / updated_at

institution_type_links   (DADO — quais vínculos pai→filho são permitidos = hierarquia flexível)
  parent_type   TEXT FK → institution_types.id  \
  child_type    TEXT FK → institution_types.id   > PK composta
  max_depth     INTEGER NULL       -- opcional: limite de repetição do par (anti-cadeia infinita)
  active        INTEGER 0/1

institutions             (a unidade organizacional em si)
  id_institution  INTEGER PK AUTOINCREMENT   -- INTERNO; nunca serializado na API
  public_id       TEXT NOT NULL UNIQUE       -- 'inst_' + 22 chars base64url (128 bits aleatórios)
  type_id         TEXT FK → institution_types.id
  parent_id       INTEGER FK → institutions(id_institution) NULL  -- adjacência (auto-referência)
  path            TEXT NOT NULL              -- caminho materializado '/<id>/<id>/…' p/ subtree O(prefixo)
  name            TEXT NOT NULL
  country_code    TEXT NULL                  -- ISO 3166-1 alpha-2 (filtrável; sem geolocalização fina)
  status          TEXT CHECK(active|inactive|dissolved|merged)
  merged_into     TEXT FK → institutions(public_id) NULL
  created_by      TEXT NULL                  -- uid do admin criador (auditável; não sai na resposta pública)
  created_at / updated_at
  CHECK (parent_id IS NULL OR parent_id != id_institution)   -- anti self-loop mínimo

institution_changes       (histórico de mudanças — append-only, padrão audit_events da 036)
  id / public_id / actor / action / before_json / after_json / created_at
  triggers UPDATE/DELETE ⇒ RAISE(ABORT)  -- EM LINHA ÚNICA (runner divide por ';')
```

### 5.2 Hierarquia flexível (como funciona)

- **Adjacência** (`parent_id`) + **path materializado** (`path`): criação/move recalcula `path` do nó e descendentes **na mesma transação** (subtree move em 250k unidades é UPDATE indexado por prefixo — custo aceitável em SQLite; batch dentro de transação única better-sqlite3, síncrono).
- **Validação de vínculo** = lookup do par `(type(pai), type(filho))` em `institution_type_links` (ativo). Par inexistente ⇒ 400 com regra violada. **Exceções e vínculos diretos** (03-ARCH: "vínculos diretos e exceções") = pares extras em DADO (ex.: `gc→igreja` para igrejas diretamente vinculadas), sem tocar em código.
- **Anti-ciclo**: `move` valida que o novo pai não está na subárvore do nó (checa `path LIKE path_do_nó || '%'` antes de aceitar) + `parent_id != id` + `max_depth` por par. Ciclo ⇒ 400.
- **Fusão**: `status='merged'` + `merged_into` aponta para o sobrevivente; leitura da fusionada redireciona/indica; histórico preservado (jamais DELETE de nó referenciado).
- **Extensibilidade M5 (Partner Portal)**: escopo de parceiro = subárvore por `path` (e/ou par de tipos) — não exige novo schema, só gate novo (fora daqui). Extensibilidade PG-018 (Mission Control): agregados por `path`/`type`/`country_code` com supressão de células pequenas.

### 5.3 IDs estáveis (contrato)

- **Interno**: `id_institution` INTEGER AUTOINCREMENT — o SQLite com AUTOINCREMENT **nunca reusa** valores, mesmo após DELETE. Não sai em nenhuma resposta.
- **Público**: `public_id` = `inst_` + 22 chars base64url (128 bits de entropia, `node:crypto.randomBytes`) — imutável pós-criação (PATCH que inclua `public_id` ⇒ 400; imutabilidade garantida em app-layer + teste negativo; trigger opcional é decisão D3). Aleatório ⇒ **não enumerável** (sequência `inst_aaa…` probing ⇒ 404 uniforme, sem distinguir "formato válido mas inexistente" de "nunca existiu").
- **Tipos**: slug TEXT estável; renomear exibição = trocar `label`, nunca `id`.
- **Respostas da API** expõem apenas: `public_id`, `name`, `type {id, label}`, `parent_public_id` (null para raiz), `path_depth` (número de níveis — o `path` cru com ids internos NÃO sai), `country_code`, `status`, `merged_into_public_id`, timestamps. Campo `path` materializado com ids internos é interno.

## 6. Requisitos funcionais (RF-001..RF-014)

> Formato WHEN/SHALL no espírito do AGENTS.md; cada RF nasce com teste citado (§9). Builder implementa TDD RED→GREEN.

- **RF-001 (entidades)** — WHEN a migration inicial rodar THE SYSTEM SHALL criar `institution_types`, `institution_type_links`, `institutions`, `institution_changes` (aditivo, `IF NOT EXISTS`, replay 2× sem erro) SEM tocar em tabelas existentes (ver §10).
- **RF-002 (tipos em DADO)** — WHEN um admin criar/alterar um tipo (slug novo, rótulo, ativo) THE SYSTEM SHALL persistir como DADO (tabela), sem deploy; slug é imutável; `GET /v1/institutions/types` lista tipos + links ativos.
- **RF-003 (hierarquia configurável)** — WHEN um vínculo pai→filho for criado com par presente e ativo em `institution_type_links` THE SYSTEM SHALL aceitar; par ausente/inativo ⇒ **400** com o par violado. Vínculos diretos/exceções = INSERT de par novo (DADO).
- **RF-004 (criação)** — WHEN um admin (cadeia adminAuth) criar instituição com `type_id`, `parent_public_id` (ou null p/ raiz), `name`, opcional `country_code` THE SYSTEM SHALL gerar `public_id` server-side (128 bits), calcular `path`, gravar e registrar `institution_changes` (append-only) e responder **201** com a representação pública (§5.3).
- **RF-005 (listagem)** — `GET /v1/institutions` paginado (`page`, `page_size` ≤ 100), filtros `type`, `parent` (public_id), `country`, `status`, `q` (name normalizado). Ordenação estável por `path` (determinística, não é identidade).
- **RF-006 (detalhe/árvore)** — `GET /v1/institutions/:publicId` (com ascendência até a raiz em public_ids) e `GET /v1/institutions/:publicId/tree?depth=N` (subárvore por prefixo de `path`, depth default 1, máx configurável).
- **RF-007 (edição limitada)** — `PATCH` aceita `name`, `country_code`, `status` (transições válidas: active↔inactive; →dissolved; →merged só com `merged_into`). Campos `public_id`/`type_id`(ver RF-008)/`path` no body ⇒ **400** (imutáveis). Sem o campo ⇒ preserva (lição pitfall 111: unset exige `.nullable().optional()` + presença explícita — aqui v1 não precisa de unset além de `country_code`).
- **RF-008 (re-vinculação explícita)** — `POST /v1/institutions/:publicId/move {parent_public_id}` valida: par de tipos permitido (RF-003), não-ciclo, `max_depth`, e recalcula `path` do nó + descendentes em transação única. Trocar `type_id` junto ao move é permitido quando o par continua válido; troca de tipo sem move ⇒ mesmo endpoint.
- **RF-009 (histórico)** — `GET /v1/institutions/:publicId/history` (paginado) lê `institution_changes`; a tabela é append-only (triggers UPDATE/DELETE ⇒ ABORT — testado).
- **RF-010 (IDs estáveis)** — public_id e id_institution imutáveis (RF-007 + trigger/teste); nunca renumerar: nenhuma resposta usa ordinal como identidade; DELETE físico de instituição referenciada ⇒ bloqueado (soft status apenas).
- **RF-011 (isolamento por padrão)** — TODAS as rotas de instituições atrás da cadeia `optionalAuth → firebaseAuth → adminAuth` (padrão geo, fora de `/v1/custom/*` — M1 §3.3): anônimo ⇒ **401**; autenticado fora de `ADMIN_EMAILS` ⇒ **403**; allowlist vazia ⇒ ninguém (fail-closed). **`X-Tenant` não é consumido** nessas rotas: presença/valor do header não altera resposta (teste N09) e **nunca** autoriza (03-ARCH).
- **RF-012 (sem vazamento de internals)** — respostas NÃO contêm `id_institution`, `parent_id` inteiro, `path` cru, `created_by`, nem lista de tenants (`valid_tenants` não aparece em nenhuma rota deste domínio) — contract test com Zod de resposta que rejeita campos extras.
- **RF-013 (contratos Zod/OpenAPI)** — toda rota via `@hono/zod-openapi` (`createRoute`, request/response schemas, `params` na definição/`param` na extração — pitfall 10/13); validação ⇒ 400 `{error: "Parâmetros inválidos"}` genérico (zodErrorHook, não distingue causa — padrão B1c do M1 §8.2); OpenAPI regenerado e commitado (AGENTS.md).
- **RF-014 (admin do site)** — nova página `/admin/instituicoes` (padrão `gestao.vue`: layout admin + middleware auth + `usePianoApi` Bearer; composable `useInstitutionsAdmin`): listagem com filtros, criar/editar, tree drawer, gestão de tipos, histórico. Zero mudança em páginas existentes.

## 7. Contratos de API (Zod — resumo por rota)

Todas sob `/v1/institutions*`, montadas em `src/v1/institutions/` (novo módulo — **não** em `custom.routes.ts`, que é hotspot documentado de PRs paralelas), cadeia `optionalAuth, firebaseAuth, adminAuth` (idem geo — a regra "fora de custom" do M1 §3.3).

| Rota | Body/Query (Zod) | Resposta (esboço) | Erros canônicos |
|---|---|---|---|
| `GET /v1/institutions` | query: `type?, parent?, country?, status?, q?, page≥1, page_size 1..100` | `{data: [Institution], meta: {page, page_size, total}}` | 401/403/400 |
| `GET /v1/institutions/:publicId` | param `^inst_[A-Za-z0-9_-]{22}$` | `Institution` + `ancestry: [{public_id, name, type}]` | 401/403/404 |
| `GET /v1/institutions/:publicId/tree` | `depth? 1..10` | `{root, children: [Institution…]}` (por nível) | 401/403/404/400 |
| `POST /v1/institutions` | `{type_id, parent_public_id\|null, name 1..200, country_code? ^[A-Z]{2}$}` | 201 `Institution` | 401/403/400/404(parent) |
| `PATCH /v1/institutions/:publicId` | `{name?, country_code? nullable, status?}` | `Institution` | 401/403/400/404 |
| `POST /v1/institutions/:publicId/move` | `{parent_public_id\|null, type_id?}` | `Institution` (+`moved_subtree: n`) | 400(regra/ciclo/depth)/404 |
| `GET /v1/institutions/types` | — | `{types: […], links: […]}` | 401/403 |
| `POST /v1/institutions/types` | `{id slug, label}` | 201 | 400/409(duplicado) |
| `PATCH /v1/institutions/types/:id` | `{label?, active?}` | tipo | 400/404 |
| `POST /v1/institutions/types/links` | `{parent_type, child_type, max_depth?}` | 201 | 400/409 |
| `GET /v1/institutions/:publicId/history` | `page` | `{data: [Change], meta}` | 401/403/404 |

`Institution` (schema público — RF-012): `{public_id, name, type: {id, label}, parent_public_id: string|null, path_depth: int, country_code: string|null, status, merged_into_public_id: string|null, created_at, updated_at}`.

Convenções herdadas: envelope de erro `{"error": …}` padronizado; `onError` nunca vaza stack; 404 uniforme; antiBot em `/v1/*` continua valendo (403 p/ UA curl/wget/python — bateria usa UA `piano-e2e/1.0`); rate limit global por IP com `X-RateLimit-*`.

## 8. Isolamento adversarial — bateria de testes negativos (obrigatória no builder)

Padrão [[M1-SECURITY-REVALIDATION]] §4/§8.2 (saídas reais contra staging com UA `piano-e2e/1.0` + token Firebase de usuário comum sintético; em CI, testes de integração contra app importada). **Cada probe abaixo vira teste nominal no PR do builder** — sem bateria verde, o PR não passa no review.

| # | Probe | Esperado |
|---|---|---|
| N01 | `GET /v1/institutions` anônimo | **401** `{"error":"Não autenticado"}` |
| N02 | `GET /v1/institutions` token comum (fora de ADMIN_EMAILS) | **403** `{"error":"Sem permissão"}` |
| N03 | `POST /v1/institutions` token comum | **403** (antes de qualquer validação de body) |
| N04 | `PATCH /v1/institutions/:publicId` token comum | **403** |
| N05 | `GET /v1/institutions` UA `curl/8` | **403** antiBot (camada de perímetro, antes do auth) |
| N06 | `GET /v1/institutions` UA `piano-e2e/1.0` anônimo | **401** (UA ok, auth dispara) |
| N07 | `GET /v1/institutions/inst_aaaaaaaaaaaaaaaaaaaaaa` (formato ok, inexistente) admin | **404** uniforme, corpo `{"error":"Not Found"}` |
| N08 | `GET /v1/institutions/123` / `inst_abc` (malformado) admin | **400** `Parâmetros inválidos` (Zod param) |
| N09 | `GET /v1/institutions` admin com `X-Tenant: piano` / `pianolouvorja` / `tenant-invalido-x` | **resposta byte-idêntica** entre as 3 (header não consumido; nunca autorização) |
| N10 | `DELETE /v1/institutions/types` (método inexistente) | **404** |
| N11 | `POST /v1/institutions` admin sem `name`/`type_id` | **400** `Parâmetros inválidos` (não distingue campo) |
| N12 | `POST` com `parent_public_id` inexistente (admin) | **404** (não vaza existência — padrão F-08) |
| N13 | `POST` com par de tipos não permitido (admin) | **400** com regra violada |
| N14 | `move` para descendente próprio (ciclo) | **400** |
| N15 | `move` para si mesmo | **400** |
| N16 | `move` violando `max_depth` do par | **400** |
| N17 | `PATCH` incluindo `public_id` no body | **400** (imutável) |
| N18 | `PATCH` incluindo `path`/`id_institution` no body | **400** |
| N19 | `page_size=10000` | **400** (cap 100) |
| N20 | burst > rate limit | **429** + headers `X-RateLimit-*` |
| N21 | `Bearer` inválido | **401** (idêntico ao anônimo) |
| N22 | resposta de listagem/detalhe serializa `id_institution`/`parent_id`/`path`/`created_by` | **falha de contract test** (schema Zod de resposta estrito) |
| N23 | qualquer resposta do domínio contém `valid_tenants` | **falha de contract test** (não vaza tenants) |
| N24 | `UPDATE`/`DELETE` em `institution_changes` (via teste de integração) | **ABORT** (trigger append-only) |
| N25 | `GET /doc` (fora de production) inclui rotas novas; em production `/doc` ⇒ **404** | SEC-5 preservado (M1 §4 #20) |

Cobertura análoga em unidade: imutabilidade de public_id (UPDATE direto rejeitado/ignorado conforme D3), FK enforcement (`foreign_keys=ON` — connection.ts l.29), replay de migration 2×, rollback preservando tenants (§10).

## 9. Migração forward/backward (sem quebrar tenants existentes)

- **Arquivo**: `src/db/migrations/043_institutions.sql` (número ≥ 043 — working tree local chega em 042 com duplicatas 017/023/025/026/027×3/039/041; **o builder confere o maior número real do branch na data** — ver R4/D6). Idempotente: `CREATE TABLE/INDEX IF NOT EXISTS`, `INSERT OR IGNORE` nos seeds; triggers em **linha única**; `ALTER` sobre tabelas existentes: **ZERO** (padrão aditivo 027/036; pitfall SQLite: ADD COLUMN com REFERENCES + default não-nulo falha — não se aplica porque nada é alterado).
- **Seeds (DADO)**: tipos IASD `gc, divisao, uniao, associacao, distrito, igreja, congregacao, grupo` + links canônicos `gc→divisao, divisao→uniao, uniao→associacao, associacao→distrito, distrito→igreja, igreja→congregacao, igreja→grupo` + exceção `gc→igreja` (vínculo direto). Marcados como exemplo configurável — **nenhuma instituição real é seedada** (entrada de dados é humana/futura; ver Fora de escopo).
- **Rollback**: `043_institutions.down.sql` (o runner já filtra `*.down.sql` — connection.ts l.60) com `DROP TABLE IF EXISTS` das 4 tabelas + `DROP TRIGGER IF EXISTS` + `DROP INDEX IF EXISTS`. Executável manualmente em cópia do DB. **Perde dados do domínio novo** (aceitável: M2 não tem dado institucional real); **não toca** em `tenants`/`tenant_memberships`/`custom_*`/catálogo.
- **Testes de migração (no PR do builder)**:
  1. **Forward em DB novo**: boot → tabelas criadas → `GET /v1/health` ok.
  2. **Replay**: segunda execução do runner (boot 2×) sem erro (idempotência — AGENTS.md "test the second run").
  3. **Forward em DB com dados**: snapshot de staging (cópia) → contagens de `tenants` (6 seeds), `tenant_memberships`, `custom_collections` antes/depois **idênticas** → nenhuma tabela existente alterada (`sqlite_master` diff vazio fora das 4 novas).
  4. **Rollback testável**: aplicar `.down.sql` na cópia → as 4 tabelas somem → contagens de tenants/memberships/custom **inalteradas** → API sobe e rotas de instituições respondem 404 (módulo removido/feature-flag) sem quebrar rotas existentes.
- **Ordem de deploy** (lane futura do builder, sem antecipar): PR → staging (migration roda no boot do container) → validação da bateria em stg → PR → main. Deploy/promoção = humano (Ezequias), padrão do programa.

## 10. Impacto no admin do site

- **Nova página** `/admin/instituicoes` + composable `useInstitutionsAdmin` — replica o padrão comprovado de `gestao.vue` (SPEC piano-admin-panel: `usePianoApi` com Bearer do login custom; API rejeita 403 quem não está em ADMIN_EMAILS — fail-closed) e de `membros.vue` (listagem paginada + modal de detalhe + ações auditáveis).
- **Nenhuma** página existente muda; nenhum layout/middleware novo; autenticação segue os dois caminhos já estabelecidos (login Google p/ admin; PBKDF2 p/ gestao) — a página usa o caminho `usePianoApi`.
- Testes unit da página no padrão do repo site (Vitest — `test/unit/pages/admin-gestao.test.ts` como referência).
- UI: lista com filtros (tipo/país/status/busca), criação/edição em modal, árvore (drawer) por `tree`, gestão de tipos (tabela DADO), histórico por instituição. Sem métricas/mapas (PG-018). Sem localização individual.

## 11. Matriz de impacto (rotas/plataformas consumidoras)

| Consumidor | Impacto no M2 | Detalhe |
|---|---|---|
| **api** (prod + stg) | **ADITIVO — novo domínio** | módulo `src/v1/institutions/`, migrations 043(+down), rotas novas, OpenAPI regenerado; **zero** mudança em contratos existentes (AGENTS.md) |
| **site (admin)** | **NOVA página** | `/admin/instituicoes` + composable (§10); pages existentes intocadas |
| **app (Electron)** | **NENHUM** | não consome o domínio em M2; X-Tenant/catálogo inalterados |
| **web (PWA)** | **NENHUM** | idem |
| **apk (Flutter)** | **NENHUM** | idem |
| **palco / receiver** | **NENHUM** | WS congelado; sem intersecção |
| **OpenAPI `/doc`** | regenerado (novos paths) | SEC-5 preservado: docs só fora de production (N25) |
| **CI do api** | novos testes | unit (lib/serviços) + integration (rotas + bateria N01..N25 + migrações); gate `npm run validate:pr` |
| **Mission Control (PG-018, futuro)** | consumidor de agregados | agregação por path/type/country + supressão de células pequenas — **não implementar aqui** |
| **Partner Portal (M5/PG-033, futuro)** | extensão de escopo | gate por subárvore (`path`) sobre este domínio — **não implementar aqui** |
| **Context MCP** | indireto (futuro) | documentação/source canônica — segue lane PG-017/MCP |
| **Grafana/telemetria** | **NENHUM** | não criar alertas/painéis neste PG (lane SEC-01/PG-017 separadas) |

## 12. Fora de escopo (explícito)

1. **Implementação** — todo código/PR/deploy/staging fica para o builder pós-freeze (Gauntlet Loop: SPEC → FREEZE humano → TDD).
2. **Partner Portal (M5/PG-033)** — apenas modelagem extensível (path/subárvore); nenhuma rota de parceiro, nenhum escopo auto-serviço.
3. **Mudanças em auth/RBAC existentes** — `adminAuth`/`gmAuth`/`communityReviewerAuth`/Firebase ficam como estão (referência M1 §3.2); nenhum papel novo é criado em M2 (v1 = allowlist admin existente; novo papel = decisão M5).
4. **Unificação do vocabulário de tenants (F-07)** — `piano` × `pianolouvorja` permanece; ADR de unificação é card/decisão própria (M1 §6). Esta SPEC apenas **não piora**: o domínio novo não usa `X-Tenant`.
5. **Importação automática de dados denominacionais** (Adventist Technology/Atlas/ACMS, listas oficiais de campos/unidades) — W02 manda investigar por canais autorizados, "nenhuma API ou endosso presumido" (Master Directive). Nenhum scraper/import de igrejas reais; seed = estrutura de tipos, sem unidades reais.
6. **Mission Control/dashboards/agregações/mapas** (PG-018/PG-017) — consumidor futuro; nada de métricas inventadas.
7. **Mudanças em X-Tenant/tenancy de produto** — semanticas atuais preservadas; `tenantMiddleware` intocado.
8. **Clients (app/web/apk)** — zero mudança de cliente em M2.
9. **LGPD/policy de dados de contato institucional** (emails/telefones de dirigentes) — campo de contato NÃO entra no schema M2 (evita PII novo; PG-016 referencia).
10. **Migração de dados reais de igrejas** (185k) — carga real é fase futura com fonte/decisão humana.

## 13. Riscos

| ID | Risco | Mitigação |
|---|---|---|
| R1 | **Confusão de vocabulário tenant×instituição** (F-07 já é P3; risco de alguém "ligar" igreja a tenant de produto) | D1 decide o modelo; SPEC deixa instituição como registro global SEM tenant_id em M2; docs + naming discipline; nenhuma rota do domínio lê X-Tenant |
| R2 | **Colisão em hotspot** — `custom.routes.ts` é hotspot documentado de PRs paralelas | módulo novo `src/v1/institutions/` fora de custom; app.ts só ganha 1 `app.route()` + cadeia explícita |
| R3 | **Subtree move em escala** (250k): reescrita de `path` de descendentes | transação única + índice por prefixo; move é operação rara e admin-only; benchmark do builder no AC (cópia com 10k nós sintéticos) |
| R4 | **Colisão de numeração de migration** com outros builders M2 (números duplicados já existem: 017..041) | D6: gate de freeze atribui faixas por PG; builder confere maior N real do branch |
| R5 | **Privacidade/dado sensível de religião** (enumeração de igrejas, localização) | sem endpoint público; public_id aleatório não enumerável; sem geolocalização fina (só country_code); drilldown futuro com supressão (PG-018) |
| R6 | **Imutabilidade de public_id sem trigger** (app-layer só) | N17 testa o 400; D3 decide trigger adicional; AUTOINCREMENT interno nunca reusa |
| R7 | **Qualidade/procedência do cadastro** (dados errados de hierarquia real) | seeds só de tipos; unidades reais = entrada humana futura; histórico append-only permite correção auditável |
| R8 | **Dependência do Firebase p/ teste de bateria** (adminAuth exige token) | padrão M1 §8.1 (service account de stg + custom token) OU test-mode local documentado; CI de integração usa app importada com allowlist de teste via env |

## 14. Decisões pedidas ao freeze (card t_c487c097)

| ID | Decisão | Proposta do architect (recomendada) |
|---|---|---|
| D1 | **Relação instituição × tenant de produto**: domínio global independente (registro compartilhado do ecossistema) vs. linhas por tenant | **Global, sem `tenant_id` na tabela em M2** — igreja é uma, adota produtos; vínculo instituição↔tenant/plano/parceiro entra aditivamente em M5 (ALTER nullable é viável; lição 027 para não-nulo). X-Tenant nunca é autorização (03-ARCH) |
| D2 | **Formato da chave pública** | `inst_` + 22 chars base64url (128 bits, `randomBytes`) — não enumerável, imutável, gerada server-side. Alternativas: ULID (ordenável = enumerável cronologicamente — rejeitada por privacidade) |
| D3 | **Enforcement de imutabilidade de IDs**: só app-layer+testes, ou trigger SQLite bloqueando UPDATE de `public_id`/`id_institution` | **App-layer + N17 + trigger opcional no down-path** — trigger de UPDATE de coluna exige leitura de `OLD`/`NEW` em linha única (factível); recomendo trigger simples e testado |
| D4 | **Nomenclatura visível** (pt-BR) | Entidade = "Instituição" (unidade organizacional genérica); página admin "Instituições"; tipos com labels pt-BR; slugs em inglês minúsculo (`gc, divisao…` — exceção: slugs seguem o termo denominacional) |
| D5 | **Gate de acesso v1** | **`adminAuth` (ADMIN_EMAILS fail-closed)** — igual geo; papel dedicado (ex.: "institutions_admin") fica para M5 com RBAC; sem criar auth nova (fora de escopo §12.3) |
| D6 | **Numeração da migration + faixas anti-colisão M2** | `043_institutions` para PG-019; gate de freeze publica tabela de faixas por PG antes de despachar builders |
| D7 | **Histórico**: tabela própria append-only vs. reuso de `audit_events` | **Própria** (`institution_changes`) — `audit_events` é do domínio tickets (tenant_id obrigatório em contexto); mesmo padrão de triggers, zero acoplamento |
| D8 | **Exposição de IDs**: interno jamais serializado | Confirmar §5.3/RF-012 (resposta = só public_id/depth) — se o freeze quiser o `path` legível, exigir versão em public_ids (mapeamento), nunca ids internos |

## 15. Critérios de aceite do builder (resumo — corpo completo vem do card builder pós-freeze)

- [ ] `npm run validate:pr` verde localmente antes do PR (AGENTS.md).
- [ ] Bateria N01..N25 implementada como testes nominais em `test/integration/institutions*.test.ts` (+ unit), todos verdes — **sem exceções puladas**.
- [ ] Testes de migração §9.1–9.4 (forward novo, replay 2×, forward com dados preservando tenants, rollback) verdes.
- [ ] Contract tests de resposta (RF-012/N22/N23) — schema Zod estrito.
- [ ] OpenAPI regenerado e commitado; `/doc` reflete as rotas novas fora de production.
- [ ] Página `/admin/instituicoes` + composable + testes unit (padrão site).
- [ ] SPEC copiada para `api/.planning/institutions/SPEC.md` com sha256 == deste arquivo no vault, colada no PR.
- [ ] TDD RED→GREEN; commits -S conventional; PR → staging; **merge = Ezequias**; `completion_contract: local-only`; worktree próprio; AGENTS.md do repo é lei.
- [ ] Nenhuma alteração em: `tenants`, `tenant_memberships`, `custom_*`, `app.ts` (exceto 1 mount), schemas de resposta existentes.

---

*Emitida em 12/12/2026 pelo perfil `architect` (t_1ce16998). Nenhum código foi escrito, nenhum deploy feito. Próximo passo: push do vault (card mpan-dev) → gate de freeze consolidado t_c487c097 → pedido humano único.*

---

## 16. EMENDA 1 — Condições do Freeze M2 (2026-12-13)

> Incorporada por determinação do **Rafael** na resposta ao pedido humano único do gate `t_c487c097` (13/12/2026 ~14:20; documento-fonte integral: `~/.hermes/composer-pastes/pasted_content_2026-12-13_14-20-34-007_808896.txt`). Veredito: **ADJUST AND FREEZE** — os ajustes abaixo foram aplicados ANTES do congelamento (regra do freeze: SPEC não congela com decisão arquitetural material não resolvida). Emenda versionada (v1.0.0 → v1.1.0); os itens têm força de requisito. Decisões **D1–D8 (§14) APPROVADAS** conforme propostas (domínio global sem tenant_id, `inst_`+128 bits imutável, enforcement app+trigger, nomenclatura, adminAuth v1, migration 043 + faixas anti-colisão, histórico próprio, exposição mínima de campos), com os ajustes seguintes.

| ID | Ajuste/condição (determinação do Rafael) | Efeito vinculante |
|---|---|---|
| **EM-1** | Entidade global **não implica acesso global irrestrito** | Isolamento de dados privados (igrejas/usuários/organizações) preservado: nenhuma rota/consulta expõe dados privados além do escopo autorizado do chamador (v1: `adminAuth` fail-closed; evolução futura por função/escopo); relacionamentos instituição↔tenant são vínculos DECLARADOS, jamais bypass de isolamento por conta/tenant; X-Tenant nunca é autorização (§1) |
| **EM-2** | Prevenção de **ciclos hierárquicos** | `parent_id` formando ciclo ⇒ rejeitado (validação na escrita + teste adversarial dedicado na bateria N); hierarquia flexível não pode ser trapaceada com ciclos |
| **EM-3** | **Integridade referencial** garantida | FKs/checks no schema: órfãos impossíveis por construção; teste de violação (inserir órfão/referência inexistente ⇒ falha canônica) |
| **EM-4** | **Testes negativos de autorização** | Bateria N01..N25 mantida como gate inegociável, com os casos de isolamento por usuário/tenant/escopo citados nominalmente na PR (EM-1) |
| **EM-5** | Validar disponibilidade da **migration 043** imediatamente antes da implementação — **sem numeração conflitante** | O builder re-verifica `migrations/` de `origin/staging` no PRIMEIRO passo (faixa publicada pelo freeze: **PG-019 = 043–044**; PG-054 = 045; reserva M2 = 046+ — ver MOC §M2); conflito ⇒ parar e reportar no card — **jamais renumerar por conta própria** |
| **EM-6** | Hierarquia sem **hardcoding de níveis administrativos** nem dependência obrigatória de sistemas externos | Hierarquia permanece 100% em DADOS (§5.2): tipos/labels/níveis são linhas de tabela, não branches de código; nenhuma camada exige sistema externo para funcionar; evolução institucional (reorganização, vínculo direto à GC) não exige mudança de código |

*Aplicada e verificada pelo gate (perfil architect) em 13/12/2026 — frontmatter bumpado para `frozen` v1.1.0 APÓS esta emenda (regra ADJUST AND FREEZE). Push do vault via card mpan-dev (commit -S escopado).*
