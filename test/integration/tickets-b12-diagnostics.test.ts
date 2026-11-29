// SPEC-B1.2 — intake com diagnóstico + detalhe admin (RF-01)
process.env.TICKETS_AUTH_TEST_MODE = "1";

import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { closeDb, getDb, initDb } from "../../src/db/connection.js";
import { buildTicketsRoutes } from "../../src/v1/tickets/tickets.routes.js";

type App = ReturnType<typeof createApp>;

function makeApp(): App {
  const app = createApp();
  app.route("/v1/tickets", buildTicketsRoutes());
  return app;
}

function seed() {
  const db = getDb();
  db.prepare("INSERT INTO tenants (id, name) VALUES ('a', 'Tenant A')").run();
  db.prepare(
    "INSERT INTO tenant_memberships (tenant_id, principal_id, role) VALUES ('a', 'uid-admin', 'admin')",
  ).run();
  return db;
}

function authHeader(uid: string) {
  return { authorization: `Bearer uid:${uid}` };
}

function intakeBody(extra: Record<string, unknown> = {}) {
  return {
    requester_name: "Maria",
    requester_email: "maria@example.com",
    subject: "Erro no app",
    message: "App travou ao abrir",
    consent_lgpd: true,
    ...extra,
  };
}

async function intake(app: App, body: object) {
  return app.request("/v1/tickets/public/intake", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("SPEC-B1.2 intake com diagnóstico", () => {
  let app: App;
  beforeEach(() => {
    closeDb();
    process.env.DB_PATH = ":memory:";
    initDb();
    seed();
    app = makeApp();
  });

  it("intake com diagnostics persiste JSON sanitizado na coluna", async () => {
    const res = await intake(
      app,
      intakeBody({
        diagnostics: { meta: { versao: "1.17.0", plataforma: "win32" } },
      }),
    );
    expect(res.status).toBe(201);
    const row = getDb()
      .prepare(
        "SELECT diagnostics FROM triage_requests ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { diagnostics: string | null };
    expect(row.diagnostics).toBeTruthy();
    expect(JSON.parse(row.diagnostics as string)).toEqual({
      meta: { versao: "1.17.0", plataforma: "win32" },
    });
  });

  it("intake sem diagnostics → NULL (retrocompatível)", async () => {
    const res = await intake(app, intakeBody());
    expect(res.status).toBe(201);
    const row = getDb()
      .prepare(
        "SELECT diagnostics FROM triage_requests ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { diagnostics: string | null };
    expect(row.diagnostics).toBeNull();
  });

  it("diagnostics >64KB → 400", async () => {
    const wide: Record<string, string> = {};
    for (let i = 0; i < 20; i++) wide[`k${i}`] = "x".repeat(8 * 1024);
    const res = await intake(app, intakeBody({ diagnostics: wide }));
    expect(res.status).toBe(400);
  });

  it("GET /admin/triage/{id} retorna diagnostics parseado (admin)", async () => {
    await intake(
      app,
      intakeBody({ diagnostics: { meta: { versao: "1.17.0" } } }),
    );
    const row = getDb()
      .prepare("SELECT id FROM triage_requests LIMIT 1")
      .get() as { id: string };
    const res = await app.request(`/v1/tickets/admin/triage/${row.id}`, {
      headers: authHeader("uid-admin"),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      diagnostics: { meta: { versao: string } } | null;
    };
    expect(json.diagnostics?.meta?.versao).toBe("1.17.0");
  });

  it("GET /admin/triage/{id} sem diagnostics → null; não-admin → 403; 404 se inexistente", async () => {
    await intake(app, intakeBody());
    const row = getDb()
      .prepare("SELECT id FROM triage_requests LIMIT 1")
      .get() as { id: string };
    const res = await app.request(`/v1/tickets/admin/triage/${row.id}`, {
      headers: authHeader("uid-admin"),
    });
    expect(
      ((await res.json()) as { diagnostics: unknown }).diagnostics,
    ).toBeNull();
    const forbidden = await app.request(`/v1/tickets/admin/triage/${row.id}`, {
      headers: authHeader("uid-user"),
    });
    expect(forbidden.status).toBe(403);
    const missing = await app.request("/v1/tickets/admin/triage/nao-existe", {
      headers: authHeader("uid-admin"),
    });
    expect(missing.status).toBe(404);
  });

  it("GET /admin/triage/{id} com diagnostics corrompido no banco → null (nunca 500)", async () => {
    getDb()
      .prepare(
        `INSERT INTO triage_requests (id, protocol, requester_name, requester_email, subject, message, consent_lgpd, origin, diagnostics)
         VALUES ('tr-corrupt', 'P-CORRUPT', 'Maria', 'maria@example.com', 'Erro', 'Mensagem', 1, 'public_form', '{corrompido')`,
      )
      .run();
    const res = await app.request("/v1/tickets/admin/triage/tr-corrupt", {
      headers: authHeader("uid-admin"),
    });
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { diagnostics: unknown }).diagnostics,
    ).toBeNull();
  });
});
