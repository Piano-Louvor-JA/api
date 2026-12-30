import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";

describe("OpenAPI Docs", () => {
  const app = createApp();

  it("GET /openapi.json deve retornar spec valida", async () => {
    const res = await app.request("/openapi.json");
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.openapi).toBe("3.0.0");
    expect(body.info.title).toBe("Piano Louvor JA API");
    expect(body.info.version).toBeDefined();
    // O endpoint /v1/health deve estar documentado
    expect(body.paths["/v1/health"]).toBeDefined();
    expect(body.paths["/v1/health"].get).toBeDefined();
  });

  it("GET /doc deve servir Swagger UI em HTML", async () => {
    const res = await app.request("/doc");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("documents X-Tenant for every custom operation and tenant_id as read-only", async () => {
    const res = await app.request("/openapi.json");
    const body = await res.json();
    const customOperations = Object.values(
      body.paths as Record<string, Record<string, unknown>>,
    )
      .flatMap((pathItem) =>
        Object.entries(pathItem).filter(([method]) =>
          ["delete", "get", "patch", "post", "put"].includes(method),
        ),
      )
      .filter(([, operation]) =>
        (operation as { tags?: string[] }).tags?.includes("custom"),
      )
      .map(([, operation]) => operation as { parameters?: unknown[] });
    const collectionGet = body.paths["/v1/custom/collections"].get;
    const collectionSchema =
      collectionGet.responses["200"].content["application/json"].schema
        .properties.data.items;
    const tenantSchema = body.components.schemas["X-Tenant"];

    // SPEC piano-admin-panel v1.1.0: +6 rotas admin (GET/POST/PUT/DELETE
    // seasonal-events + GET/PUT weekly-tasks); +1 DELETE /auth/me (exclusão
    // de conta, App Store 5.1.1(v)); +3 bloqueio de usuários (App Store 1.2).
    // SPEC piano-admin-comunidade-moderacao v2.0.0: +1 POST community/review.
    // SPEC comunidade-organica v1.0.0: +4 rotas members (roster + admin CRUD).
    // SPEC admin-conteudo-global v1.1.0: +2 GET admin/collections + admin/musics → 57
    // SPEC piano-admin-sync-manual v1.0.0: +2 POST/GET admin/sync → 59
    // SPEC piano-site-area-membro v1.0.0: +6 rotas member-area (register/reset/me/avatar/invite) → 65
    // SPEC PG-054 sync v2 FROZEN v2.1.0 §265: +2 rotas sync (POST /sync diff
    // incremental + GET /sync/catalog-manifest) — OpenAPI regenerado → 67
    // PLAN editor-catalogo §3-A: +3 (GET /edits/public, GET /edits/:id/public,
    // POST /edits/:id/promote) → 70
    // SPEC-F5 A1: +1 (POST /reports) → 71
    // SPEC-F5 A2: +4 (GET /moderation/queue, /mine, /{id}; POST /{id}/decide) → 75
    // SPEC-F5 A3: +2 (POST /admin/content/moderation-state, GET /admin/content/audit) → 77
    // SPEC-F5 A4: +5 (GET /strikes/mine; POST /strikes/{id}/appeal; GET /admin/strikes;
    //   POST /admin/strikes/{id}/decide; POST /moderation/reports/{id}/bad-faith) → 82
    // SPEC-F5 A5: +3 (GET /governance/overview; POST /governance/roles; GET /transparency/monthly) → 85
    // SPEC community-banner-carousel v1.0.0 B1 + ADDENDUM v1.0.1: +14 rotas
    // campanhas (3 públicas + 10 admin campanhas + 1 flag admin) → 99
    expect(customOperations).toHaveLength(99);
    for (const operation of customOperations) {
      expect(operation.parameters).toContainEqual(
        expect.objectContaining({ in: "header", name: "X-Tenant" }),
      );
    }
    expect(tenantSchema).toEqual(expect.objectContaining({ default: "piano" }));
    expect(collectionSchema.properties.tenant_id).toEqual(
      expect.objectContaining({ readOnly: true }),
    );
  });

  it("GET /v1/health deve estar documentado com schema", async () => {
    const res = await app.request("/openapi.json");
    const body = await res.json();
    const healthPath = body.paths["/v1/health"].get;
    const responseSchema =
      healthPath.responses["200"].content["application/json"].schema;
    expect(responseSchema.properties.status).toBeDefined();
    expect(responseSchema.properties.version).toBeDefined();
    expect(responseSchema.properties.uptime).toBeDefined();
    expect(responseSchema.properties.db_size).toBeDefined();
    expect(responseSchema.properties.tables).toBeDefined();
  });
});

describe("SEC-5: docs bloqueados em producao", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("GET /openapi.json responde 404 com NODE_ENV=production", async () => {
    // PG-014/F-03 followup: production sem CORS_ORIGINS lança (fail-closed) —
    // stub explícito para este teste focar só no bloqueio de docs (SEC-5).
    vi.stubEnv("CORS_ORIGINS", "https://app.pianolouvorja.com.br");
    vi.stubEnv("NODE_ENV", "production");
    // PG-014/F-03-followup: CORS_ORIGINS obrigatória em produção (fail-closed)
    vi.stubEnv("CORS_ORIGINS", "https://pianolouvorja.com.br");
    const prodApp = createApp();

    const res = await prodApp.request("/openapi.json");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBeTruthy();
  });

  it("GET /doc responde 404 com NODE_ENV=production", async () => {
    vi.stubEnv("CORS_ORIGINS", "https://app.pianolouvorja.com.br");
    vi.stubEnv("NODE_ENV", "production");
    // PG-014/F-03-followup: CORS_ORIGINS obrigatória em produção (fail-closed)
    vi.stubEnv("CORS_ORIGINS", "https://pianolouvorja.com.br");
    const prodApp = createApp();

    const res = await prodApp.request("/doc");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBeTruthy();
  });

  it("GET /doc e /openapi.json continuam 200 sem NODE_ENV=production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const devApp = createApp();

    const spec = await devApp.request("/openapi.json");
    expect(spec.status).toBe(200);
    const specBody = (await spec.json()) as { paths?: Record<string, unknown> };
    expect(specBody.paths?.["/v1/health"]).toBeDefined();

    const doc = await devApp.request("/doc");
    expect(doc.status).toBe(200);
    expect(doc.headers.get("content-type")).toContain("text/html");
  });
});
