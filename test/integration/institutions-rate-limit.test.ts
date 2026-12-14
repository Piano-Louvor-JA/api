/**
 * SPEC PG-019 §8 — N20: burst acima do rate limit → 429 + X-RateLimit-*.
 * Arquivo próprio (env de bucket baixo ANTES do import da app) para não
 * contaminar os demais testes com throttling.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.RATE_LIMIT_MAX = "5";
process.env.RATE_LIMIT_BURST = "5";
process.env.RATE_LIMIT_DECAY = "60";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");

describe("PG-019 — N20: rate limit burst → 429 com X-RateLimit-*", () => {
  let app: SeededDb;
  let adminToken: string;

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "adm-rl@test.local";
    app = await setupSeededDb();
    adminToken = registerUser("adm-rl@test.local", "SenhaForte1!").token;
  });

  afterAll(() => {
    process.env.ADMIN_EMAILS = "";
    process.env.RATE_LIMIT_MAX = "";
    process.env.RATE_LIMIT_BURST = "";
    process.env.RATE_LIMIT_DECAY = "";
  });

  it("N20 — burst > limite → 429 + headers X-RateLimit-*", async () => {
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "user-agent": "piano-e2e/1.0",
    };
    let saw429 = false;
    let limited: Response | null = null;
    // Burst de 40 requests: burst inicial 5 tokens, refill ~0.08/s.
    for (let i = 0; i < 40 && !saw429; i++) {
      const res = await app.router.request("/v1/institutions", { headers });
      if (res.status === 429) {
        saw429 = true;
        limited = res;
      } else {
        expect([200, 401]).toContain(res.status);
      }
    }
    expect(saw429).toBe(true);
    expect(limited).not.toBeNull();
    const rl = limited as Response;
    expect(rl.headers.get("x-ratelimit-limit")).toBeTruthy();
    expect(rl.headers.get("x-ratelimit-remaining")).not.toBeNull();
    expect(rl.headers.get("retry-after")).not.toBeNull();
  });
});
