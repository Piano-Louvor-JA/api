import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { validateEnv } from "../../src/config/env.js";

// PG-014/F-03-followup: CORS fail-closed em produção.
// Fail-open era o CAVEAT 1 do review do PR #339: com CORS_ORIGINS unset o
// matcher silenciosamente voltava a "*". Em produção isso deve ser erro
// alto e visível na inicialização (simétrico ao fail-closed do F-01).
describe("CORS fail-closed em produção", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    delete process.env.CORS_ORIGINS;
    delete process.env.NODE_ENV;
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.unstubAllEnvs();
  });

  describe("validateEnv", () => {
    it("production + CORS_ORIGINS unset deve lançar na validação de boot", () => {
      expect(() =>
        validateEnv({ NODE_ENV: "production" } as Record<
          string,
          string | undefined
        >),
      ).toThrow(/CORS_ORIGINS/);
    });

    it("production + CORS_ORIGINS vazia/whitespace também lança", () => {
      expect(() =>
        validateEnv({
          NODE_ENV: "production",
          CORS_ORIGINS: "   ",
        } as Record<string, string | undefined>),
      ).toThrow(/CORS_ORIGINS/);
    });

    it("production + CORS_ORIGINS explícita passa", () => {
      const env = validateEnv({
        NODE_ENV: "production",
        CORS_ORIGINS: "https://pianolouvorja.com.br",
        PALCO_RELAY_KEY: "k-teste",
      } as Record<string, string | undefined>);
      expect(env.CORS_ORIGINS).toBe("https://pianolouvorja.com.br");
    });

    it("dev/stg/test continuam aceitando wildcard default (sem throw)", () => {
      expect(() =>
        validateEnv({ NODE_ENV: "development" } as Record<
          string,
          string | undefined
        >),
      ).not.toThrow();
    });
  });

  describe("createApp", () => {
    it("NODE_ENV=production + CORS_ORIGINS unset deve lançar na criação do app", () => {
      process.env.NODE_ENV = "production";
      expect(() => createApp()).toThrow(/CORS_ORIGINS/);
    });

    it("NODE_ENV=production + CORS_ORIGINS explícita cria o app normalmente", () => {
      process.env.NODE_ENV = "production";
      process.env.CORS_ORIGINS = "https://pianolouvorja.com.br";
      expect(() => createApp()).not.toThrow();
    });

    it("dev sem CORS_ORIGINS mantém wildcard (sem mudança de comportamento)", async () => {
      process.env.NODE_ENV = "development";
      const app = createApp();
      const res = await app.request("/v1/health", {
        headers: { origin: "https://anything.example" },
      });
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("cross-origin-resource-policy")).toBe(
        "cross-origin",
      );
    });
  });
});
