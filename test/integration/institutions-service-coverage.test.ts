import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");
const svc = await import("../../src/v1/institutions/institutions.service.js");

const MISSING = `inst_${"a".repeat(22)}`;

describe("cobertura residual 1.23.0 — instituições", () => {
  let app: SeededDb;
  let adminToken: string;
  let gcId: string;
  let igrejaId: string;
  let congregacaoId: string;

  const auth = () => ({
    authorization: `Bearer ${adminToken}`,
    "user-agent": "piano-e2e/1.0",
    "content-type": "application/json",
  });

  const get = (path: string) => app.router.request(path, { headers: auth() });

  const post = (path: string, body: unknown) =>
    app.router.request(path, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify(body),
    });

  const patch = (path: string, body: unknown) =>
    app.router.request(path, {
      method: "PATCH",
      headers: auth(),
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "adm-rel@test.local";
    app = await setupSeededDb();
    adminToken = registerUser("adm-rel@test.local", "SenhaForte1!").token;
    const gc = await post("/v1/institutions", {
      type_id: "gc",
      parent_public_id: null,
      name: "GC cobertura",
    });
    gcId = ((await gc.json()) as { public_id: string }).public_id;
    const igreja = await post("/v1/institutions", {
      type_id: "igreja",
      parent_public_id: gcId,
      name: "Igreja cobertura",
      country_code: "BR",
    });
    igrejaId = ((await igreja.json()) as { public_id: string }).public_id;
  });

  afterAll(() => {
    process.env.ADMIN_EMAILS = "";
    app.cleanup();
  });

  it("serviço cobre slug, vínculo duplicado, filtros e max_depth sem par repetido", () => {
    expect(() =>
      svc.createType({ id: "Slug Inválido", label: "X" }, null),
    ).toThrow(/Slug/);
    expect(() =>
      svc.createLink({ parent_type: "gc", child_type: "divisao" }),
    ).toThrow(/já existe/);
    expect(
      svc.listInstitutions({ status: "active", page: 1, page_size: 20 }).meta
        .total,
    ).toBeGreaterThan(0);
    expect(() =>
      svc.listInstitutions({ parent: MISSING, page: 1, page_size: 20 }),
    ).toThrow(/Not Found/);

    svc.createLink({
      parent_type: "congregacao",
      child_type: "congregacao",
      max_depth: 4,
    });
    const parentCong = svc.createInstitution(
      {
        type_id: "congregacao",
        parent_public_id: igrejaId,
        name: "Congregação A",
      },
      null,
    );
    const childCong = svc.createInstitution(
      {
        type_id: "congregacao",
        parent_public_id: parentCong.public_id,
        name: "Congregação B",
      },
      null,
    );
    const leaf = svc.createInstitution(
      {
        type_id: "congregacao",
        parent_public_id: childCong.public_id,
        name: "Congregação C",
      },
      null,
    );
    congregacaoId = parentCong.public_id;
    expect(leaf.public_id).toMatch(/^inst_/);
  });

  it("rotas devolvem o erro de domínio e cobrem fusão, ciclo e mudança de pai", async () => {
    expect((await get(`/v1/institutions?parent=${MISSING}`)).status).toBe(404);
    expect(
      (
        await post("/v1/institutions/types", {
          id: "gc",
          label: "Duplicado",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await patch("/v1/institutions/types/naoexiste", {
          label: "Ausente",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await post("/v1/institutions/types/links", {
          parent_type: "gc",
          child_type: "divisao",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await post("/v1/institutions", {
          type_id: "igreja",
          parent_public_id: MISSING,
          name: "Órfã",
        })
      ).status,
    ).toBe(404);
    expect((await get(`/v1/institutions/${MISSING}`)).status).toBe(404);
    expect((await get(`/v1/institutions/${MISSING}/tree`)).status).toBe(404);
    expect((await get(`/v1/institutions/${MISSING}/history`)).status).toBe(404);

    const renamed = await patch("/v1/institutions/types/igreja", {
      label: "Igreja local",
    });
    expect(renamed.status).toBe(200);
    const toggled = await patch("/v1/institutions/types/igreja", { active: 1 });
    expect(toggled.status).toBe(200);

    const other = await post("/v1/institutions", {
      type_id: "igreja",
      parent_public_id: gcId,
      name: "Igreja fusão",
    });
    const otherId = ((await other.json()) as { public_id: string }).public_id;
    expect(
      (
        await patch(`/v1/institutions/${otherId}`, {
          merged_into_public_id: MISSING,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await patch(`/v1/institutions/${otherId}`, {
          merged_into_public_id: otherId,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await patch(`/v1/institutions/${igrejaId}`, {
          status: "merged",
          merged_into_public_id: otherId,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await patch(`/v1/institutions/${igrejaId}`, {
          merged_into_public_id: null,
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await post(`/v1/institutions/${congregacaoId}/move`, {
          parent_public_id: congregacaoId,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(`/v1/institutions/${otherId}/move`, {
          parent_public_id: MISSING,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await post(`/v1/institutions/${otherId}/move`, {
          parent_public_id: null,
        })
      ).status,
    ).toBe(200);
  });

  it("ancestral ausente no banco vira Not Found", async () => {
    const child = await post("/v1/institutions", {
      type_id: "congregacao",
      parent_public_id: igrejaId,
      name: "Filha órfã",
    });
    const childId = ((await child.json()) as { public_id: string }).public_id;
    const db = app.getDb();
    db.pragma("foreign_keys = OFF");
    db.prepare("DELETE FROM institutions WHERE public_id = ?").run(igrejaId);
    expect((await get(`/v1/institutions/${childId}`)).status).toBe(404);
  });

  it("falha inesperada do serviço sobe sem envelope de domínio", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const spies = [
      vi.spyOn(svc, "listInstitutions").mockImplementation(() => {
        throw new Error("lista");
      }),
      vi.spyOn(svc, "createType").mockImplementation(() => {
        throw new Error("tipo");
      }),
      vi.spyOn(svc, "patchType").mockImplementation(() => {
        throw new Error("patch-tipo");
      }),
      vi.spyOn(svc, "createLink").mockImplementation(() => {
        throw new Error("vinculo");
      }),
      vi.spyOn(svc, "createInstitution").mockImplementation(() => {
        throw new Error("criar");
      }),
      vi.spyOn(svc, "getInstitution").mockImplementation(() => {
        throw new Error("detalhe");
      }),
      vi.spyOn(svc, "getTree").mockImplementation(() => {
        throw new Error("arvore");
      }),
      vi.spyOn(svc, "getHistory").mockImplementation(() => {
        throw new Error("historico");
      }),
      vi.spyOn(svc, "patchInstitution").mockImplementation(() => {
        throw new Error("patch");
      }),
      vi.spyOn(svc, "moveInstitution").mockImplementation(() => {
        throw new Error("mover");
      }),
    ];
    try {
      const calls = [
        get("/v1/institutions"),
        post("/v1/institutions/types", { id: "novo_tipo", label: "Novo" }),
        patch("/v1/institutions/types/gc", { label: "GC" }),
        post("/v1/institutions/types/links", {
          parent_type: "gc",
          child_type: "uniao",
        }),
        post("/v1/institutions", {
          type_id: "gc",
          parent_public_id: null,
          name: "Outra",
        }),
        get(`/v1/institutions/${gcId}`),
        get(`/v1/institutions/${gcId}/tree`),
        get(`/v1/institutions/${gcId}/history`),
        patch(`/v1/institutions/${gcId}`, { name: "GC" }),
        post(`/v1/institutions/${gcId}/move`, { parent_public_id: null }),
      ];
      for (const pending of calls) {
        expect((await pending).status).toBe(500);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      error.mockRestore();
    }
  });
});

describe("cobertura residual 1.23.0 — domínio rollbackado", () => {
  let app: SeededDb;
  let adminToken: string;

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "adm-gone@test.local";
    app = await setupSeededDb();
    adminToken = registerUser("adm-gone@test.local", "SenhaForte1!").token;
    app
      .getDb()
      .exec(
        readFileSync(
          join(process.cwd(), "src/db/migrations/043_institutions.down.sql"),
          "utf8",
        ),
      );
  });

  afterAll(() => {
    process.env.ADMIN_EMAILS = "";
    app.cleanup();
  });

  it("todas as rotas respondem 404 quando as tabelas do domínio sumiram", async () => {
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "user-agent": "piano-e2e/1.0",
      "content-type": "application/json",
    };
    const id = MISSING;
    const requests = [
      app.router.request("/v1/institutions", { headers }),
      app.router.request("/v1/institutions/types", { headers }),
      app.router.request("/v1/institutions/types", {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "campo", label: "Campo" }),
      }),
      app.router.request("/v1/institutions/types/gc", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ label: "GC" }),
      }),
      app.router.request("/v1/institutions/types/links", {
        method: "POST",
        headers,
        body: JSON.stringify({ parent_type: "gc", child_type: "divisao" }),
      }),
      app.router.request("/v1/institutions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          type_id: "gc",
          parent_public_id: null,
          name: "GC",
        }),
      }),
      app.router.request(`/v1/institutions/${id}`, { headers }),
      app.router.request(`/v1/institutions/${id}/tree`, { headers }),
      app.router.request(`/v1/institutions/${id}/history`, { headers }),
      app.router.request(`/v1/institutions/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "GC" }),
      }),
      app.router.request(`/v1/institutions/${id}/move`, {
        method: "POST",
        headers,
        body: JSON.stringify({ parent_public_id: null }),
      }),
    ];
    for (const pending of requests) {
      expect((await pending).status).toBe(404);
    }
  });
});
