// PG-014/F-03: CORS_ORIGINS explícito em produção — fim do wildcard *.
// Valida o comportamento RESTRICTED (CORS_ORIGINS setado):
// 1. ACAO reflete somente origens da lista; origem não listada NÃO recebe ACAO.
// 2. CORP same-origin nas rotas de dados (endurecimento), EXCETO /file/*:
//    mídia (covers/MP3) é embutida cross-origin no-cors (<img>/<audio>) pelo
//    web PWA e pelo Electron — CORP same-origin em /file/* quebra a exibição
//    (ERR_BLOCKED_BY_RESPONSE.NotSameOrigin, reproduzido contra stg em
//    11/12/2026 com o web dev na 5173: ~48 recursos bloqueados).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { closeDb, initDb } from "../../src/db/connection.js";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  process.env.DB_PATH = ":memory:";
  process.env.NODE_ENV = "production";
  // Lista restrita como a de produção (app/www/site + null p/ Electron file://)
  process.env.CORS_ORIGINS =
    "https://app.pianolouvorja.com.br,https://pianolouvorja.com.br,null";
  initDb();
  app = createApp();
});

afterAll(() => {
  delete process.env.CORS_ORIGINS;
  closeDb();
});

describe("PG-014/F-03: CORS restrito (CORS_ORIGINS explícito)", () => {
  it("reflete ACAO apenas para origens da lista", async () => {
    const res = await app.request("http://localhost/v1/health", {
      headers: { Origin: "https://app.pianolouvorja.com.br" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://app.pianolouvorja.com.br",
    );
  });

  it("aceita origem null (Electron empacotado via file://)", async () => {
    const res = await app.request("http://localhost/v1/health", {
      headers: { Origin: "null" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
  });

  it("NÃO envia ACAO para origem fora da lista (evil)", async () => {
    const res = await app.request("http://localhost/v1/health", {
      headers: { Origin: "https://evil.example" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("preflight (OPTIONS) responde allow-headers/origin só p/ origem listada", async () => {
    const res = await app.request("http://localhost/v1/musics?page=1", {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.pianolouvorja.com.br",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-partner-key,content-type",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://app.pianolouvorja.com.br",
    );
    expect(res.headers.get("access-control-allow-headers")).toContain(
      "X-Partner-Key",
    );

    const resEvil = await app.request("http://localhost/v1/musics?page=1", {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "GET",
      },
    });
    expect(resEvil.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("CORP same-origin nas rotas de dados (endurecimento em prod)", async () => {
    const res = await app.request("http://localhost/v1/health");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it("CORP cross-origin em /file/* — mídia embutível pelo web/Electron (no-cors)", async () => {
    // /file/* responde 302 (redirect upstream) — header aplica pós-next
    const res = await app.request("http://localhost/file/musics/pt/x.mp3");
    expect(res.headers.get("cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
    const res2 = await app.request("http://localhost/file/covers/x.jpg");
    expect(res2.headers.get("cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
  });
});
