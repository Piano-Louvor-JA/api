/**
 * SPEC PG-019 §5.3 (D2) — unit: formato e entropia do public_id.
 * `inst_` + 22 chars base64url = 128 bits aleatórios, não enumerável.
 */

import { describe, expect, it } from "vitest";

import { generatePublicId } from "../../src/v1/institutions/institutions.service.js";

describe("PG-019 D2 — generatePublicId", () => {
  it("formato: inst_ + 22 chars base64url (128 bits)", () => {
    for (let i = 0; i < 200; i++) {
      const id = generatePublicId();
      expect(id).toMatch(/^inst_[A-Za-z0-9_-]{22}$/);
    }
  });

  it("aleatório: 5000 ids sem colisão (não enumerável, não sequencial)", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 5000; i++) ids.add(generatePublicId());
    expect(ids.size).toBe(5000);
  });

  it("prefixo inst_ nunca confundível com tenant de produto", () => {
    const id = generatePublicId();
    expect(id.startsWith("inst_")).toBe(true);
    expect(id.slice(5)).not.toMatch(/^piano|classic|flute/);
  });
});
