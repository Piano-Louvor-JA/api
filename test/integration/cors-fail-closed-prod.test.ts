// PG-014/F-03 followup (CAVEAT 1 do review run 4824): CORS é fail-closed
// em produção. Se o .env de produção se perder num deploy, o wildcard "*"
// default NÃO pode retornar silenciosamente (fail-open) — a inicialização
// deve falhar alto e visível. Assimétrico com o F-01 (/metrics, fail-closed
// de propósito). Dev/stg continua aceitando wildcard.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { closeDb, initDb } from "../../src/db/connection.js";

const ORIG_NODE_ENV = process.env.NODE_ENV;

beforeAll(() => {
  process.env.DB_PATH = ":memory:";
  initDb();
});

afterAll(() => {
  process.env.NODE_ENV = ORIG_NODE_ENV;
  delete process.env.CORS_ORIGINS;
  closeDb();
});

describe("PG-014/F-03 followup: CORS fail-closed em produção", () => {
  it("NODE_ENV=production sem CORS_ORIGINS → createApp lança (não degrada pra '*')", () => {
    process.env.NODE_ENV = "production";
    delete process.env.CORS_ORIGINS;
    expect(() => createApp()).toThrowError(/CORS_ORIGINS/);
  });

  it("NODE_ENV=production COM CORS_ORIGINS definido → inicializa normalmente", () => {
    process.env.NODE_ENV = "production";
    process.env.CORS_ORIGINS = "https://app.pianolouvorja.com.br,loopback,null";
    expect(() => createApp()).not.toThrow();
  });

  it("dev sem CORS_ORIGINS mantém wildcard (sem mudança de comportamento)", async () => {
    process.env.NODE_ENV = "development";
    delete process.env.CORS_ORIGINS;
    const app = createApp();
    const res = await app.request("http://localhost/v1/health", {
      headers: { Origin: "https://qualquer-app.example" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});
