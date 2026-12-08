import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");

/**
 * - POST /v1/custom/admin/sync: 202 (run iniciado), 409 (já em andamento),
 *   GET /admin/sync/status devolve o histórico — com upstream local controlado.
 * - PUT /v1/custom/collections/:id com cover_private=false.
 */
describe("admin sync manual + coletânea cover_private (HTTP)", () => {
  let app: SeededDb;
  let router: any;
  let server: Server;
  let release: () => void;
  let adminToken: string;
  let userToken: string;
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of ["ADMIN_EMAILS", "UPSTREAM_API_PUBLIC"]) {
      saved[k] = process.env[k];
    }
    process.env.ADMIN_EMAILS = "admin-sync@test.local";
    // upstream controlado: o manifest só responde quando liberamos (404)
    const gate = new Promise<void>((r) => {
      release = r;
    });
    server = createServer((_req, res) => {
      void gate.then(() => {
        res.statusCode = 404;
        res.end("not found");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.UPSTREAM_API_PUBLIC = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    app = await setupSeededDb();
    router = app.router;
    adminToken = registerUser("admin-sync@test.local", "SenhaForte1!").token;
    userToken = registerUser("comum-sync@test.local", "SenhaForte1!").token;
  }, 60000);

  afterAll(async () => {
    release?.();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    app.cleanup();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("sync exige admin (401 anônimo, 403 usuário comum)", async () => {
    expect(
      (await router.request("/v1/custom/admin/sync", { method: "POST" }))
        .status,
    ).toBe(401);
    expect(
      (
        await router.request("/v1/custom/admin/sync", {
          method: "POST",
          headers: auth(userToken),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await router.request("/v1/custom/admin/sync/status", {
          headers: auth(userToken),
        })
      ).status,
    ).toBe(403);
  });

  it("POST dispara run (202), segundo POST conflita (409) e status reflete o run", async () => {
    const first = await router.request("/v1/custom/admin/sync", {
      method: "POST",
      headers: auth(adminToken),
    });
    expect(first.status).toBe(202);
    const started = await first.json();
    expect(started.status).toBe("running");
    expect(typeof started.run_id).toBe("number");
    expect(typeof started.started_at).toBe("string");

    const second = await router.request("/v1/custom/admin/sync", {
      method: "POST",
      headers: auth(adminToken),
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: "Sync já em andamento",
      run_id: started.run_id,
      started_by: "admin-sync@test.local",
      started_at: started.started_at,
    });

    const running = await router.request("/v1/custom/admin/sync/status", {
      headers: auth(adminToken),
    });
    expect(running.status).toBe(200);
    const runningBody = await running.json();
    expect(runningBody.current.run_id).toBe(started.run_id);
    expect(runningBody.current.status).toBe("running");

    // libera o upstream (404 no manifest) e espera o run terminar como failed
    release();
    let status: any;
    for (let i = 0; i < 100; i++) {
      const r = await router.request("/v1/custom/admin/sync/status", {
        headers: auth(adminToken),
      });
      status = await r.json();
      if (status.current.status !== "running") break;
      await new Promise((r2) => setTimeout(r2, 50));
    }
    expect(status.current.status).toBe("failed");
    expect(status.current.error).toContain("Upstream returned 404");
    expect(status.history.length).toBeGreaterThanOrEqual(1);
  });

  it("PUT coletânea com cover_private=false grava 0 (e true grava 1)", async () => {
    const created = await router.request("/v1/custom/collections", {
      method: "POST",
      headers: { ...auth(userToken), "content-type": "application/json" },
      body: JSON.stringify({ name: "Capa", description: "x" }),
    });
    expect(created.status).toBe(201);
    const body = await created.json();
    const id = body.id_collection ?? body.id;

    const put = (payload: object) =>
      router.request(`/v1/custom/collections/${id}`, {
        method: "PUT",
        headers: { ...auth(userToken), "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    const coverPrivate = () =>
      (
        app
          .getDb()
          .prepare(
            "SELECT cover_private FROM custom_collections WHERE id_collection = ?",
          )
          .get(id) as { cover_private: number }
      ).cover_private;

    expect((await put({ cover_private: true })).status).toBe(200);
    expect(coverPrivate()).toBe(1);
    expect((await put({ cover_private: false })).status).toBe(200);
    expect(coverPrivate()).toBe(0);
  });
});
