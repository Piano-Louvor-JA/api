/**
 * SPEC PG-019 v1.1.0 FROZEN (M2) — Fluxos funcionais RF-001..RF-014
 * + Emenda 1 §16 (EM-1 isolamento, EM-2 anti-ciclo com par válido,
 * EM-3 integridade referencial, EM-6 hierarquia 100% em DADO).
 * Fixtures sintéticos; nenhum dado real de igreja.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");

const UA = "piano-e2e/1.0";

describe("PG-019 — Fluxos funcionais (RF) + Emenda 1", () => {
  let app: SeededDb;
  let adminToken: string;

  const H = (): Record<string, string> => ({
    authorization: `Bearer ${adminToken}`,
    "user-agent": UA,
    "content-type": "application/json",
  });

  const post = async (path: string, body: unknown) => {
    const res = await app.router.request(path, {
      method: "POST",
      headers: H(),
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  };
  const patch = async (path: string, body: unknown) => {
    const res = await app.router.request(path, {
      method: "PATCH",
      headers: H(),
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  };
  const get = async (path: string) => {
    const res = await app.router.request(path, { headers: H() });
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  };

  // Árvore sintética: GC → USeC(divisao) → UCB(uniao) → AC(associacao)
  //   → DJ(distrito) → Igreja A + Igreja B → Congregação (sob A).
  let gc: string;
  let divisao: string;
  let uniao: string;
  let distrito: string;
  let igrejaA: string;
  let igrejaB: string;
  let congregacao: string;

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "adm-crud@test.local";
    app = await setupSeededDb();
    adminToken = registerUser("adm-crud@test.local", "SenhaForte1!").token;
  });

  afterAll(() => {
    process.env.ADMIN_EMAILS = "";
  });

  it("RF-001/RF-002 — seeds: 8 tipos IASD + 8 vínculos (7 canônicos + exceção gc→igreja)", async () => {
    const { status, body } = await get("/v1/institutions/types");
    expect(status).toBe(200);
    const ids = (body.types as Array<{ id: string }>).map((t) => t.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "gc",
        "divisao",
        "uniao",
        "associacao",
        "distrito",
        "igreja",
        "congregacao",
        "grupo",
      ]),
    );
    const links = body.links as Array<{
      parent_type: string;
      child_type: string;
    }>;
    for (const expected of [
      "gc→divisao",
      "divisao→uniao",
      "uniao→associacao",
      "associacao→distrito",
      "distrito→igreja",
      "igreja→congregacao",
      "igreja→grupo",
      "gc→igreja", // exceção: vínculo direto (03-ARCH)
    ]) {
      const [p, ch] = expected.split("→");
      expect(
        links.some((l) => l.parent_type === p && l.child_type === ch),
      ).toBe(true);
    }
    // Nenhuma instituição real seedada.
    const list = await get("/v1/institutions");
    expect((list.body as { meta: { total: number } }).meta.total).toBe(0);
  });

  it("RF-004 — criação: public_id server-side inst_+22, path/depth calculados, 201", async () => {
    const gcRes = await post("/v1/institutions", {
      type_id: "gc",
      parent_public_id: null,
      name: "Conferência Geral (fixture)",
    });
    expect(gcRes.status).toBe(201);
    gc = gcRes.body.public_id as string;
    expect(gc).toMatch(/^inst_[A-Za-z0-9_-]{22}$/);
    expect(gcRes.body.path_depth).toBe(1);
    expect(gcRes.body.parent_public_id).toBeNull();
    expect(gcRes.body.status).toBe("active");

    const div = await post("/v1/institutions", {
      type_id: "divisao",
      parent_public_id: gc,
      name: "Divisão Sul-Americana",
      country_code: "BR",
    });
    divisao = div.body.public_id as string;
    expect(div.body.path_depth).toBe(2);
    expect(div.body.parent_public_id).toBe(gc);
    expect(div.body.country_code).toBe("BR");

    const uni = await post("/v1/institutions", {
      type_id: "uniao",
      parent_public_id: divisao,
      name: "União Central Brasileira",
    });
    uniao = uni.body.public_id as string;
    await post("/v1/institutions", {
      type_id: "associacao",
      parent_public_id: uniao,
      name: "Associação Central",
    });
    const dist = await post("/v1/institutions", {
      type_id: "distrito",
      parent_public_id: (
        (await get("/v1/institutions?type=associacao")).body.data as Array<{
          public_id: string;
        }>
      )[0].public_id,
      name: "Distrito Jaú",
    });
    distrito = dist.body.public_id as string;
    const a = await post("/v1/institutions", {
      type_id: "igreja",
      parent_public_id: distrito,
      name: "IASD Fixture A",
    });
    igrejaA = a.body.public_id as string;
    const b = await post("/v1/institutions", {
      type_id: "igreja",
      parent_public_id: distrito,
      name: "IASD Fixture B",
    });
    igrejaB = b.body.public_id as string;
    const cong = await post("/v1/institutions", {
      type_id: "congregacao",
      parent_public_id: igrejaA,
      name: "Congregação Fixture",
    });
    congregacao = cong.body.public_id as string;
    expect(cong.body.path_depth).toBe(7);
  });

  it("RF-005 — listagem: filtros (type, parent, country, status, q) + paginação + ordenação por path", async () => {
    const all = await get("/v1/institutions?page=1&page_size=50");
    expect(all.status).toBe(200);
    // Ordenação estável por path (determinística; não é identidade).
    const all2 = await get("/v1/institutions?page=1&page_size=50");
    expect(
      await Promise.all([all.body, all2.body]).then(() =>
        JSON.stringify(all.body),
      ),
    ).toBe(JSON.stringify(all2.body));

    const byType = await get("/v1/institutions?type=igreja");
    expect(byType.body.data).toHaveLength(2);

    const byParent = await get(`/v1/institutions?parent=${distrito}`);
    expect(byParent.body.data).toHaveLength(2);

    const byCountry = await get("/v1/institutions?country=BR");
    expect(byCountry.body.data).toHaveLength(1);

    const byQ = await get("/v1/institutions?q=fixture%20a");
    expect(byQ.body.data).toHaveLength(1);

    const meta = byType.body.meta as {
      page: number;
      page_size: number;
      total: number;
    };
    expect(meta).toEqual({ page: 1, page_size: 20, total: 2 });
  });

  it("RF-006 — detalhe com ascendência até a raiz (em public_ids)", async () => {
    const { status, body } = await get(`/v1/institutions/${congregacao}`);
    expect(status).toBe(200);
    const ancestry = body.ancestry as Array<{
      public_id: string;
      type: { id: string };
    }>;
    expect(ancestry).toHaveLength(6);
    expect(ancestry[0].public_id).toBe(gc);
    expect(ancestry[ancestry.length - 1].public_id).toBe(igrejaA);
    expect(ancestry.map((a) => a.type.id)).toEqual([
      "gc",
      "divisao",
      "uniao",
      "associacao",
      "distrito",
      "igreja",
    ]);
  });

  it("RF-006 — tree: subárvore por prefixo com depth", async () => {
    const t1 = await get(`/v1/institutions/${igrejaA}/tree?depth=1`);
    expect(t1.status).toBe(200);
    expect(t1.body.children).toHaveLength(1); // congregação

    const d1 = await get(`/v1/institutions/${distrito}/tree?depth=1`);
    expect(d1.body.children).toHaveLength(2); // igreja A e B

    const d2 = await get(`/v1/institutions/${distrito}/tree?depth=2`);
    expect(d2.body.children).toHaveLength(3); // + congregação

    // depth inválido
    const bad = await get(`/v1/institutions/${distrito}/tree?depth=99`);
    expect(bad.status).toBe(400);
  });

  it("RF-007 — PATCH limitado: name/country_code (preserva sem o campo), status com transições válidas", async () => {
    const r1 = await patch(`/v1/institutions/${igrejaB}`, {
      name: "IASD Fixture B Renomeada",
    });
    expect(r1.status).toBe(200);
    expect(r1.body.name).toBe("IASD Fixture B Renomeada");
    expect(r1.body.country_code).toBeNull(); // preservado (não enviado)

    const r2 = await patch(`/v1/institutions/${igrejaB}`, {
      country_code: null,
    });
    expect(r2.status).toBe(200);
    expect(r2.body.country_code).toBeNull();

    const r3 = await patch(`/v1/institutions/${igrejaB}`, {
      status: "inactive",
    });
    expect(r3.status).toBe(200);
    expect(r3.body.status).toBe("inactive");

    const r4 = await patch(`/v1/institutions/${igrejaB}`, { status: "active" });
    expect(r4.body.status).toBe("active");

    // Transição inválida: active → dissolved ok, dissolved → active não.
    await patch(`/v1/institutions/${igrejaB}`, { status: "dissolved" });
    const r5 = await patch(`/v1/institutions/${igrejaB}`, { status: "active" });
    expect(r5.status).toBe(400);

    // merged sem merged_into ⇒ 400.
    const r6 = await patch(`/v1/institutions/${igrejaA}`, { status: "merged" });
    expect(r6.status).toBe(400);
  });

  it("RF-007/D7 — fusão: status merged + merged_into; leitura da fusionada indica sobrevivente", async () => {
    const r = await patch(`/v1/institutions/${igrejaA}`, {
      status: "merged",
      merged_into_public_id: igrejaB,
    });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("merged");
    expect(r.body.merged_into_public_id).toBe(igrejaB);
  });

  it("RF-008 — move: recalcula path do nó E descendentes na mesma transação", async () => {
    // Igreja B (ativa) sob o distrito; congregação está sob a fusionada A.
    // Move B para a GC (exceção gc→igreja).
    const before = (await get(`/v1/institutions/${igrejaB}`)).body.data as {
      path_depth: number;
    };
    expect(before.path_depth).toBe(6);
    const r = await post(`/v1/institutions/${igrejaB}/move`, {
      parent_public_id: gc,
    });
    expect(r.status).toBe(200);
    expect(r.body.path_depth).toBe(2);
    expect(r.body.parent_public_id).toBe(gc);

    // Move com subárvore: igreja A (com a congregação pendurada) para a GC
    // via exceção gc→igreja — descendente vem junto, mesma transação.
    const mv = await post(`/v1/institutions/${igrejaA}/move`, {
      parent_public_id: gc,
    });
    expect(mv.status).toBe(200);
    expect(mv.body.moved_subtree).toBe(1); // congregação veio junto
    expect(mv.body.path_depth).toBe(2);

    // Congregação segue o pai: gc(1) → A(2) → cong(3).
    const cong = (await get(`/v1/institutions/${congregacao}`)).body.data as {
      path_depth: number;
      parent_public_id: string;
    };
    expect(cong.path_depth).toBe(3);
    expect(cong.parent_public_id).toBe(igrejaA);
  });

  it("RF-008 — move com troca de tipo quando o par continua válido", async () => {
    // congregacao → grupo sob igreja (igreja→grupo é par válido)
    const r = await post(`/v1/institutions/${congregacao}/move`, {
      parent_public_id: igrejaA,
      type_id: "grupo",
    });
    expect(r.status).toBe(200);
    expect((r.body.type as { id: string }).id).toBe("grupo");

    // volta com tipo original (igreja→congregacao)
    const r2 = await post(`/v1/institutions/${congregacao}/move`, {
      parent_public_id: igrejaA,
      type_id: "congregacao",
    });
    expect(r2.status).toBe(200);
    expect((r2.body.type as { id: string }).id).toBe("congregacao");
  });

  it("EM-2 — anti-ciclo com par VÁLIDO em DADO: raiz sob próprio filho → 400 e árvore intacta", async () => {
    // Par b→a permite o vínculo; o gate de ciclo deve barrar.
    await post("/v1/institutions/types", { id: "ta", label: "Tipo TA" });
    await post("/v1/institutions/types", { id: "tb", label: "Tipo TB" });
    await post("/v1/institutions/types/links", {
      parent_type: "ta",
      child_type: "tb",
    });
    await post("/v1/institutions/types/links", {
      parent_type: "tb",
      child_type: "ta",
    });
    const ra = await post("/v1/institutions", {
      type_id: "ta",
      parent_public_id: null,
      name: "TA raiz",
    });
    const taId = ra.body.public_id as string;
    const rb = await post("/v1/institutions", {
      type_id: "tb",
      parent_public_id: taId,
      name: "TB filho",
    });
    const tbId = rb.body.public_id as string;
    const res = await post(`/v1/institutions/${taId}/move`, {
      parent_public_id: tbId,
    });
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toContain("Ciclo");
    // Árvore intacta: TA continua raiz.
    const detail = (await get(`/v1/institutions/${taId}`)).body.data as {
      parent_public_id: string | null;
    };
    expect(detail.parent_public_id).toBeNull();
  });

  it("EM-3 — integridade referencial: órfão impossível (FK violação falha canônica)", async () => {
    const db = app.getDb();
    db.pragma("foreign_keys = ON");
    try {
      expect(() =>
        db
          .prepare(
            "INSERT INTO institutions (public_id, type_id, parent_id, path, name) VALUES ('inst_fkviolation0000000000', 'gc', 999999, '/999999', 'Órfã')",
          )
          .run(),
      ).toThrowError(/FOREIGN KEY/);
      expect(() =>
        db
          .prepare(
            "INSERT INTO institutions (public_id, type_id, parent_id, path, name) VALUES ('inst_fkviolation0000000001', 'tipo-inexistente', NULL, '/1', 'Tipo órfão')",
          )
          .run(),
      ).toThrowError(/FOREIGN KEY/);
      // Self-loop mínimo (CHECK do schema): parent = próprio id.
      expect(() =>
        db.exec(
          "UPDATE institutions SET parent_id = id_institution WHERE id_institution = (SELECT MIN(id_institution) FROM institutions)",
        ),
      ).toThrowError(/CHECK/);
    } finally {
      db.pragma("foreign_keys = OFF");
    }
  });

  it("RF-009/D7 — histórico append-only: create/patch/move registrados, ator auditável, sem internals", async () => {
    const { status, body } = await get(`/v1/institutions/${igrejaB}/history`);
    expect(status).toBe(200);
    const data = body.data as Array<{
      action: string;
      actor: string | null;
      before_json: string | null;
      after_json: string | null;
    }>;
    expect(data.length).toBeGreaterThanOrEqual(3);
    expect(data.some((d) => d.action === "create")).toBe(true);
    expect(data.some((d) => d.action === "patch")).toBe(true);
    expect(data.some((d) => d.action === "move")).toBe(true);
    expect(data.every((d) => d.actor === "adm-crud@test.local")).toBe(true);
    const text = JSON.stringify(body);
    expect(text).not.toContain('"id_institution"');
    expect(text).not.toContain('"created_by"');
  });

  it("RF-002/EM-6 — tipos/vínculos como DADO: criar par novo libera vínculo SEM deploy (vínculo direto GC→congregação)", async () => {
    // Antes: gc→congregacao não existe ⇒ 400.
    const before = await post("/v1/institutions", {
      type_id: "congregacao",
      parent_public_id: gc,
      name: "Congregação direta",
    });
    expect(before.status).toBe(400);
    // Cria o par em DADO (exceção) via API.
    const link = await post("/v1/institutions/types/links", {
      parent_type: "gc",
      child_type: "congregacao",
    });
    expect(link.status).toBe(201);
    // Agora o vínculo direto é aceito — sem nenhuma mudança de código (EM-6).
    const after = await post("/v1/institutions", {
      type_id: "congregacao",
      parent_public_id: gc,
      name: "Congregação direta",
    });
    expect(after.status).toBe(201);
    expect(after.body.path_depth).toBe(2);
  });

  it("RF-002 — slug imutável, label mutável; 409 duplicado; 404 tipo inexistente", async () => {
    const dup = await post("/v1/institutions/types", {
      id: "gc",
      label: "GC de novo",
    });
    expect(dup.status).toBe(409);

    const r = await patch("/v1/institutions/types/gc", {
      label: "Conferência Geral (editada)",
    });
    expect(r.status).toBe(200);
    expect(r.body.label).toBe("Conferência Geral (editada)");

    const r404 = await patch("/v1/institutions/types/inexistente", {
      label: "x",
    });
    expect(r404.status).toBe(404);

    const badType = await post("/v1/institutions", {
      type_id: "tipo-inexistente",
      parent_public_id: null,
      name: "X",
    });
    expect(badType.status).toBe(400);
  });

  it("RF-010 — IDs estáveis: UPDATE direto de public_id → ABORT (trigger D3)", async () => {
    const db = app.getDb();
    expect(() =>
      db.exec(
        `UPDATE institutions SET public_id = 'inst_mutated0000000000000' WHERE public_id = '${igrejaB}'`,
      ),
    ).toThrowError(/imutável/);
  });

  it("RF-010 — DELETE físico de instituição referenciada ⇒ bloqueado (FK)", async () => {
    const db = app.getDb();
    db.pragma("foreign_keys = ON");
    try {
      // igrejaB tem a igrejaA como filha.
      expect(() =>
        db.exec(`DELETE FROM institutions WHERE public_id = '${igrejaB}'`),
      ).toThrowError(/FOREIGN KEY/);
    } finally {
      db.pragma("foreign_keys = OFF");
    }
  });

  it("EM-1 — entidade global ≠ acesso irrestrito: usuário comum NUNCA lê dados privados do domínio", async () => {
    const userToken = registerUser(
      "comum-crud@test.local",
      "SenhaForte1!",
    ).token;
    for (const path of [
      "/v1/institutions",
      "/v1/institutions/types",
      `/v1/institutions/${gc}`,
      `/v1/institutions/${gc}/tree`,
      `/v1/institutions/${gc}/history`,
    ]) {
      const res = await app.router.request(path, {
        headers: {
          authorization: `Bearer ${userToken}`,
          "user-agent": UA,
        },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Sem permissão" });
    }
    // Mutação idem — antes de qualquer validação.
    const res = await app.router.request(`/v1/institutions/${gc}/move`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${userToken}`,
        "user-agent": UA,
        "content-type": "application/json",
      },
      body: JSON.stringify({ parent_public_id: null }),
    });
    expect(res.status).toBe(403);
  });
});
