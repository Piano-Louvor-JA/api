// PG-014/F-03 (parte 2): token `loopback` no CORS_ORIGINS.
// O Electron carrega o renderer de um servidor local efêmero
// (renderer-server.mjs, 127.0.0.1:porta dinâmica preferindo 43000) —
// origem impossível de listar estaticamente. O token `loopback` aceita
// http(s)://(localhost|127.0.0.1|[::1]):<porta> de qualquer porta.
// Evidência da quebra sem ele: fetch do renderer real (origin
// http://localhost:43000) contra stg com lista estática → "Failed to fetch".
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { closeDb, initDb } from "../../src/db/connection.js";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  process.env.DB_PATH = ":memory:";
  process.env.NODE_ENV = "production";
  process.env.CORS_ORIGINS = "https://app.pianolouvorja.com.br,loopback,null";
  initDb();
  app = createApp();
});

afterAll(() => {
  delete process.env.CORS_ORIGINS;
  closeDb();
});

describe("PG-014/F-03: token loopback no CORS_ORIGINS", () => {
  it.each([
    "http://localhost:43000", // renderer-server Electron (porta preferida)
    "http://localhost:41235", // porta efêmera do SO
    "http://127.0.0.1:43000", // LOOPBACK_HOST do renderer-server
    "https://localhost:5173", // web dev vite (loopback qualquer porta/esquema)
  ])("permite origin loopback %s", async (origin) => {
    const res = await app.request("http://localhost/v1/health", {
      headers: { Origin: origin },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
  });

  it.each([
    "https://evil.example",
    "http://localhost.evil.com:43000", // subdomínio NÃO é loopback
    "http://127.0.0.1.evil.com",
    "https://app.pianolouvorja.com.br.evil.test",
  ])("rejeita origin malicioso %s (sem ACAO)", async (origin) => {
    const res = await app.request("http://localhost/v1/health", {
      headers: { Origin: origin },
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("origem exata da lista continua permitida junto com loopback", async () => {
    const res = await app.request("http://localhost/v1/health", {
      headers: { Origin: "https://app.pianolouvorja.com.br" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://app.pianolouvorja.com.br",
    );
  });
});
