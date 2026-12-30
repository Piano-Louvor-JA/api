import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/v1/custom/auth.middleware.js", async (importOriginal) => {
  const orig =
    await importOriginal<
      typeof import("../../src/v1/custom/auth.middleware.js")
    >();
  return {
    ...orig,
    requireAuth: async (_c: unknown, next: () => Promise<void>) => {
      await next();
    },
  };
});

const { setupSeededDb } = await import("../helpers/seeded-db.js");

describe("GET /auth/me sem usuário no contexto", () => {
  let cleanup: () => void;
  let router: {
    request: (path: string, init?: RequestInit) => Promise<Response>;
  };

  beforeAll(async () => {
    const app = await setupSeededDb();
    cleanup = app.cleanup;
    router = app.router;
  });
  afterAll(() => cleanup());

  it("responde 401 quando requireAuth deixa passar sem user", async () => {
    const res = await router.request("/v1/custom/auth/me", {
      headers: { "X-Tenant": "piano" },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Não autenticado" });
  });
});
