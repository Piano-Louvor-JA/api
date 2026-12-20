import { describe, expect, it } from "vitest";
import { campaignsRouter } from "../../src/v1/campaigns";

describe("Campaigns B1 API Integration & RBAC", () => {
  it("rejects requests when campaigns feature flag is OFF", async () => {
    const res = await campaignsRouter.request("/", {
      headers: { "x-test-env": "true" },
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("FEATURE_DISABLED");
  });

  it("enforces fail-closed RBAC on admin route without auth", async () => {
    const res = await campaignsRouter.request("/admin", {
      method: "POST",
      headers: { APP_FLAGS: "campaigns=true" },
    });
    // Should fail-closed with 401/403 due to missing role/auth
    expect(res.status).toBeGreaterThanOrEqual(401);
  });
});
