import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PG-014 F-01: gate do /metrics com X-Infra-Token (env INFRA_TOKEN).
 * Fail-closed por design (padrão adminAuth/ADMIN_EMAILS):
 * - INFRA_TOKEN ausente/vazio → 403 mesmo com header (ninguém passa).
 * - Sem header → 401. Header inválido → 403 uniforme.
 * - Token válido → passa (next chamado, sem resposta de erro).
 * - Comparação timing-safe (não revela tamanho/prefixo por timing).
 */

import {
  infraTokenAuth,
  infraTokenValid,
} from "../../src/middleware/infraToken.js";

function makeCtx(token: string | undefined) {
  const json = vi.fn();
  return {
    req: { header: () => token },
    json,
  };
}

describe("infraTokenAuth (/metrics)", () => {
  beforeEach(() => {
    delete process.env.INFRA_TOKEN;
  });

  it("anônimo (sem header) com INFRA_TOKEN configurado → 401", async () => {
    process.env.INFRA_TOKEN = "tok-123";
    const ctx = makeCtx(undefined);
    await infraTokenAuth(ctx as never, vi.fn());
    expect(ctx.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(String) }),
      401,
    );
  });

  it("header inválido → 403 uniforme", async () => {
    process.env.INFRA_TOKEN = "tok-123";
    const ctx = makeCtx("errado");
    await infraTokenAuth(ctx as never, vi.fn());
    expect(ctx.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(String) }),
      403,
    );
  });

  it("token válido → passa (next chamado, sem erro)", async () => {
    process.env.INFRA_TOKEN = "tok-123";
    const ctx = makeCtx("tok-123");
    const next = vi.fn();
    await infraTokenAuth(ctx as never, next);
    expect(next).toHaveBeenCalled();
    expect(ctx.json).not.toHaveBeenCalled();
  });

  it("INFRA_TOKEN ausente → 403 mesmo com header correto (fail-closed, padrão ADMIN_EMAILS)", async () => {
    // sem env; mesmo um adivinho não passa
    const ctx = makeCtx("tok-123");
    await infraTokenAuth(ctx as never, vi.fn());
    expect(ctx.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(String) }),
      403,
    );
  });

  it("INFRA_TOKEN ausente → infraTokenValid false (fail-closed)", () => {
    delete process.env.INFRA_TOKEN;
    expect(infraTokenValid("tok-123")).toBe(false);
  });

  it("INFRA_TOKEN vazio/whitespace → fail-closed (infraTokenValid false)", () => {
    process.env.INFRA_TOKEN = "   ";
    expect(infraTokenValid("   ")).toBe(false);
  });

  it("comparação não trai por tamanho (timing-safe): token de tamanho diferente → false", () => {
    process.env.INFRA_TOKEN = "abcdefgh";
    expect(infraTokenValid("abcdefgi")).toBe(false);
    expect(infraTokenValid("abcdef")).toBe(false);
    expect(infraTokenValid(undefined)).toBe(false);
  });
});
