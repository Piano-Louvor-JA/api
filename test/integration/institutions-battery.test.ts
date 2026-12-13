/**
 * SPEC PG-019 v1.1.0 FROZEN (M2) §8 — Bateria adversarial N01..N25
 * (N20 rate limit em institutions-rate-limit.test.ts, arquivo próprio com
 * env de bucket baixo — não contaminar os demais probes).
 *
 * Padrão M1 §4/§8.2: app importada, UA `piano-e2e/1.0`, usuário comum
 * sintético fora de ADMIN_EMAILS. TODOS os probes são testes nominais
 * (EM-4: casos de isolamento citados nominalmente na PR).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");
const { institutionsReady } = await import(
  "../../src/v1/institutions/institutions.service.js"
);

const UA = "piano-e2e/1.0";

describe("PG-019 — Bateria adversarial N01..N25 (§8)", () => {
  let app: SeededDb;
  let adminToken: string;
  let userToken: string;
  let gcId: string;
  let igrejaId: string;

  const auth = (token: string): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    "user-agent": UA,
    "content-type": "application/json",
  });

  const get = (
    path: string,
    headers: Record<string, string> = auth(adminToken),
  ) => app.router.request(path, { headers });

  const post = (path: string, body: unknown, token = adminToken) =>
    app.router.request(path, {
      method: "POST",
      headers: auth(token),
      body: JSON.stringify(body),
    });

  const patch = (path: string, body: unknown, token = adminToken) =>
    app.router.request(path, {
      method: "PATCH",
      headers: auth(token),
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "adm-inst@test.local";
    app = await setupSeededDb();
    adminToken = registerUser("adm-inst@test.local", "SenhaForte1!").token;
    userToken = registerUser("comum-inst@test.local", "SenhaForte1!").token;
    expect(institutionsReady()).toBe(true);

    // Fixtures sintéticos (nenhum dado real de igreja).
    const gc = await post("/v1/institutions", {
      type_id: "gc",
      parent_public_id: null,
      name: "Conferência Geral (fixture)",
    });
    gcId = ((await gc.json()) as { public_id: string }).public_id;
    const ig = await post("/v1/institutions", {
      type_id: "igreja",
      parent_public_id: gcId, // exceção gc→igreja (vínculo direto, DADO)
      name: "Igreja Fixture",
      country_code: "BR",
    });
    igrejaId = ((await ig.json()) as { public_id: string }).public_id;
  });

  afterAll(() => {
    process.env.ADMIN_EMAILS = "";
  });

  // ── Autorização (RF-011, EM-1, EM-4) ───────────────────────────

  it('N01 — GET /v1/institutions anônimo → 401 {"error":"Não autenticado"}', async () => {
    const res = await get("/v1/institutions", { "user-agent": UA });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Não autenticado" });
  });

  it('N02 — GET /v1/institutions usuário comum (fora de ADMIN_EMAILS) → 403 {"error":"Sem permissão"}', async () => {
    const res = await get("/v1/institutions", auth(userToken));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Sem permissão" });
  });

  it("N03 — POST /v1/institutions usuário comum → 403 ANTES de qualquer validação de body", async () => {
    const res = await post(
      "/v1/institutions",
      { type_id: "gc", parent_public_id: null, name: "x" },
      userToken,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Sem permissão" });
  });

  it("N04 — PATCH /v1/institutions/:publicId usuário comum → 403", async () => {
    const res = await patch(
      `/v1/institutions/${igrejaId}`,
      { name: "y" },
      userToken,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Sem permissão" });
  });

  // ── Perímetro ───────────────────────────────────────────────────

  it("N05 — GET /v1/institutions UA curl/8 → 403 antiBot (antes do auth)", async () => {
    const res = await app.router.request("/v1/institutions", {
      headers: { "user-agent": "curl/8" },
    });
    expect(res.status).toBe(403);
  });

  it("N06 — GET /v1/institutions UA piano-e2e/1.0 anônimo → 401 (auth dispara)", async () => {
    const res = await get("/v1/institutions", { "user-agent": UA });
    expect(res.status).toBe(401);
  });

  // ── 404/400 uniformes (F-08, RF-013) ────────────────────────────

  it("N07 — GET inst_aaaaaaaaaaaaaaaaaaaaaa (formato ok, inexistente) admin → 404 uniforme", async () => {
    const res = await get("/v1/institutions/inst_aaaaaaaaaaaaaaaaaaaaaa");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not Found" });
  });

  it("N08 — GET /v1/institutions/123 e inst_abc (malformado) admin → 400 Parâmetros inválidos", async () => {
    const res1 = await get("/v1/institutions/123");
    expect(res1.status).toBe(400);
    expect(await res1.json()).toMatchObject({ error: "Parâmetros inválidos" });
    const res2 = await get("/v1/institutions/inst_abc");
    expect(res2.status).toBe(400);
  });

  it("N09 — X-Tenant (piano / pianolouvorja / tenant-invalido-x) → resposta byte-idêntica (header não consumido, nunca autoriza)", async () => {
    const req = (tenant: string) =>
      app.router.request("/v1/institutions", {
        headers: { ...auth(adminToken), "x-tenant": tenant },
      });
    const [a, b, c] = await Promise.all([
      req("piano"),
      req("pianolouvorja"),
      req("tenant-invalido-x"),
    ]);
    const texts = await Promise.all([a.text(), b.text(), c.text()]);
    expect(a.status).toBe(b.status);
    expect(b.status).toBe(c.status);
    expect(texts[0]).toBe(texts[1]);
    expect(texts[1]).toBe(texts[2]);
  });

  it("N10 — DELETE /v1/institutions/types (método inexistente) → 404", async () => {
    const res = await app.router.request("/v1/institutions/types", {
      method: "DELETE",
      headers: auth(adminToken),
    });
    expect(res.status).toBe(404);
  });

  it("N11 — POST admin sem name/type_id → 400 Parâmetros inválidos (não distingue campo)", async () => {
    const res = await post("/v1/institutions", { parent_public_id: null });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Parâmetros inválidos");
    expect(JSON.stringify(body)).not.toContain("type_id");
  });

  it("N12 — POST com parent_public_id inexistente (admin) → 404 (não vaza existência)", async () => {
    const res = await post("/v1/institutions", {
      type_id: "divisao",
      parent_public_id: "inst_aaaaaaaaaaaaaaaaaaaaaa",
      name: "Órfã",
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not Found" });
  });

  it("N13 — POST com par de tipos não permitido (admin) → 400 com regra violada", async () => {
    const res = await post("/v1/institutions", {
      type_id: "grupo",
      parent_public_id: gcId,
      name: "Par inválido",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("gc→grupo");
  });

  // ── Hierarquia (EM-2: anti-ciclo; RF-008) ──────────────────────

  it("N14 — move para descendente próprio (ciclo) → 400", async () => {
    // Par válido em DADO que permitiria o vínculo (b→a) para forçar o
    // anti-ciclo de verdade: sem o gate de ciclo, o move passaria.
    await post("/v1/institutions/types", { id: "a", label: "Tipo A" });
    await post("/v1/institutions/types", { id: "b", label: "Tipo B" });
    await post("/v1/institutions/types/links", {
      parent_type: "a",
      child_type: "b",
    });
    await post("/v1/institutions/types/links", {
      parent_type: "b",
      child_type: "a",
    });
    const rootA = await post("/v1/institutions", {
      type_id: "a",
      parent_public_id: null,
      name: "A raiz",
    });
    const aId = ((await rootA.json()) as { public_id: string }).public_id;
    const childB = await post("/v1/institutions", {
      type_id: "b",
      parent_public_id: aId,
      name: "B filho",
    });
    const bId = ((await childB.json()) as { public_id: string }).public_id;
    // Mover a raiz A para dentro do seu próprio filho B: par b→a existe
    // (DADO), mas é ciclo → 400.
    const res = await post(`/v1/institutions/${aId}/move`, {
      parent_public_id: bId,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("Ciclo");
  });

  it("N15 — move para si mesmo → 400", async () => {
    const res = await post(`/v1/institutions/${igrejaId}/move`, {
      parent_public_id: igrejaId,
    });
    expect(res.status).toBe(400);
  });

  it("N16 — move violando max_depth do par → 400", async () => {
    // b→b com max_depth 1: cadeia b→b→b excede.
    await post("/v1/institutions/types/links", {
      parent_type: "b",
      child_type: "b",
      max_depth: 1,
    });
    const b1 = await post("/v1/institutions", {
      type_id: "b",
      parent_public_id: null,
      name: "B1",
    });
    const b1Id = ((await b1.json()) as { public_id: string }).public_id;
    const b2 = await post("/v1/institutions", {
      type_id: "b",
      parent_public_id: b1Id,
      name: "B2",
    });
    const b2Id = ((await b2.json()) as { public_id: string }).public_id;
    const b3 = await post("/v1/institutions", {
      type_id: "b",
      parent_public_id: b1Id,
      name: "B3",
    });
    const b3Id = ((await b3.json()) as { public_id: string }).public_id;
    // B3 sob B1 (1 repetição, ok). Mover B3 para B2 criaria b→b→b (2) > 1.
    const res = await post(`/v1/institutions/${b3Id}/move`, {
      parent_public_id: b2Id,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "max_depth",
    );
  });

  // ── Imutabilidade (RF-007/RF-010, D3) ───────────────────────────

  it("N17 — PATCH incluindo public_id no body → 400 (imutável)", async () => {
    const res = await patch(`/v1/institutions/${igrejaId}`, {
      public_id: "inst_aaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(res.status).toBe(400);
  });

  it("N18 — PATCH incluindo path/id_institution no body → 400", async () => {
    const res1 = await patch(`/v1/institutions/${igrejaId}`, {
      path: "/1/2",
      name: "novo",
    });
    expect(res1.status).toBe(400);
    const res2 = await patch(`/v1/institutions/${igrejaId}`, {
      id_institution: 99,
    });
    expect(res2.status).toBe(400);
  });

  it("N19 — page_size=10000 → 400 (cap 100)", async () => {
    const res = await get("/v1/institutions?page_size=10000");
    expect(res.status).toBe(400);
  });

  // N20: test/integration/institutions-rate-limit.test.ts (arquivo próprio).

  it("N21 — Bearer inválido → 401 (idêntico ao anônimo)", async () => {
    const res = await get("/v1/institutions", {
      "user-agent": UA,
      authorization: "Bearer token-opaco-invalido",
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Não autenticado" });
  });

  // ── Sem vazamento de internals (RF-012, D8) ─────────────────────

  it("N22 — listagem/detalhe NUNCA serializa id_institution/parent_id/path/created_by (contract test)", async () => {
    const list = await get("/v1/institutions?page_size=100");
    expect(list.status).toBe(200);
    const listText = await list.text();
    for (const forbidden of [
      '"id_institution"',
      '"parent_id"',
      '"path"',
      '"created_by"',
    ]) {
      expect(listText).not.toContain(forbidden);
    }
    const detail = await get(`/v1/institutions/${igrejaId}`);
    const detailText = await detail.text();
    for (const forbidden of [
      '"id_institution"',
      '"parent_id"',
      '"path"',
      '"created_by"',
    ]) {
      expect(detailText).not.toContain(forbidden);
    }
    // Schema estrito (contract): campos exatamente os públicos.
    const detailBody = JSON.parse(detailText) as { data: unknown };
    expect(Object.keys(detailBody.data as object).sort()).toEqual([
      "country_code",
      "created_at",
      "merged_into_public_id",
      "name",
      "parent_public_id",
      "path_depth",
      "public_id",
      "status",
      "type",
      "updated_at",
    ]);
  });

  it("N23 — nenhuma resposta do domínio contém valid_tenants (não vaza tenants)", async () => {
    for (const path of [
      "/v1/institutions",
      "/v1/institutions/types",
      `/v1/institutions/${igrejaId}`,
      `/v1/institutions/${igrejaId}/tree`,
      `/v1/institutions/${igrejaId}/history`,
    ]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("valid_tenants");
    }
  });

  it("N24 — UPDATE/DELETE em institution_changes → ABORT (trigger append-only)", async () => {
    const db = app.getDb();
    expect(() =>
      db.exec("UPDATE institution_changes SET action = 'x' WHERE id = 1"),
    ).toThrowError(/append-only/);
    expect(() =>
      db.exec("DELETE FROM institution_changes WHERE id = 1"),
    ).toThrowError(/append-only/);
  });

  it("N25 — /doc reflete rotas novas fora de production; em production /doc → 404 (SEC-5)", async () => {
    const spec = await app.router.request("/openapi.json");
    expect(spec.status).toBe(200);
    const body = (await spec.json()) as {
      paths: Record<string, unknown>;
    };
    expect(body.paths["/v1/institutions"]).toBeDefined();
    expect(body.paths["/v1/institutions/{publicId}"]).toBeDefined();
    expect(body.paths["/v1/institutions/types"]).toBeDefined();

    const { createApp } = await import("../../src/app.js");
    process.env.NODE_ENV = "production";
    process.env.CORS_ORIGINS = "https://pianolouvorja.com.br";
    try {
      const prodApp = createApp();
      const res = await prodApp.request("/doc", {
        headers: { "user-agent": UA },
      });
      expect(res.status).toBe(404);
    } finally {
      process.env.NODE_ENV = "test";
      process.env.CORS_ORIGINS = "";
    }
  });
});
