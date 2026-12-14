import { describe, expect, it, vi } from "vitest";
import { syncErrorHook, syncOnError } from "../../src/v1/custom/sync.routes.js";
import { SYNTHETIC } from "../../src/v1/egw/egw.types.js";
import { actorEmail } from "../../src/v1/institutions/institutions.routes.js";

describe("cobertura residual 1.23.0 — unidades", () => {
  it("constante SYNTHETIC permanece o marcador de fixture", () => {
    expect(SYNTHETIC).toBe("SYNTHETIC");
  });

  it("actorEmail devolve null quando o admin não trouxe usuário", () => {
    expect(actorEmail({ get: () => undefined })).toBeNull();
    expect(actorEmail({ get: () => ({ email: "adm@test.local" }) })).toBe(
      "adm@test.local",
    );
  });

  it("syncErrorHook registra lista vazia quando o erro Zod não traz issues", () => {
    const json = vi.fn((body: unknown, status: 400) => ({ body, status }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = syncErrorHook({ success: false }, { json });
      expect(result).toEqual({
        body: { error: "Payload inválido" },
        status: 400,
      });
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("syncOnError responde 500 quando o erro não é JSON malformado", () => {
    const json = vi.fn((body: unknown, status: 400 | 500) => ({
      body,
      status,
    }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = syncOnError(new Error("falha interna"), { json });
      expect(result).toEqual({
        body: { error: "Erro interno no sync" },
        status: 500,
      });
    } finally {
      error.mockRestore();
    }
  });
});
