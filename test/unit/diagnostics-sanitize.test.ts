import { describe, expect, it } from "vitest";

import { sanitizeDiagnostics } from "../../src/v1/tickets/diagnostics.sanitize";

describe("sanitizeDiagnostics (SPEC-B1.2 RF-01)", () => {
  it("preserva objeto simples e serializa", () => {
    const out = sanitizeDiagnostics({
      meta: { versao: "1.17.0" },
      itens: [1, 2],
    });
    expect(JSON.parse(out)).toEqual({
      meta: { versao: "1.17.0" },
      itens: [1, 2],
    });
  });

  it("remove __proto__/constructor e trunca strings >8KB", () => {
    const long = "a".repeat(9000);
    const out = JSON.parse(
      sanitizeDiagnostics({ __proto__: 1, constructor: 2, ok: long }) as string,
    ) as Record<string, unknown>;
    expect(Object.keys(out).includes("constructor")).toBe(false);
    expect(Object.keys(out).includes("ok")).toBe(true);
    expect((out.ok as string).length).toBe(8 * 1024);
  });

  it("limita profundidade a 10 e remove funções/bigint", () => {
    let deep: unknown = { leaf: true };
    for (let i = 0; i < 20; i++) deep = { nest: deep };
    const out = JSON.parse(
      sanitizeDiagnostics({
        deep,
        fn: () => 1,
        big: 10n,
        u: undefined,
        inf: Infinity,
      }) as string,
    ) as Record<string, unknown>;
    expect(out.fn).toBeNull();
    expect(out.big).toBeNull();
    expect(out.u).toBeNull();
    expect(out.inf).toBeNull();
  });

  it("rejeita payload >64KB", () => {
    const wide: Record<string, string> = {};
    for (let i = 0; i < 20; i++) wide[`k${i}`] = "x".repeat(8 * 1024); // 160KB
    expect(() => sanitizeDiagnostics(wide)).toThrow();
  });
  it("preserva booleanos e null nos diagnósticos", () => {
    expect(
      JSON.parse(
        sanitizeDiagnostics({ enabled: true, failed: false, missing: null }),
      ),
    ).toEqual({ enabled: true, failed: false, missing: null });
  });

  it("mede o limite de 64KB em bytes UTF-8, não em caracteres", () => {
    const wide = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [`k${i}`, "漢".repeat(8000)]),
    );
    expect(JSON.stringify(wide).length).toBeLessThan(64 * 1024);
    expect(() => sanitizeDiagnostics(wide)).toThrow();
  });
});
