import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Regressão PG-054 HIGH: rotas de sync são protegidas em runtime
// (requireSyncAuth → 401) mas o OpenAPI não declarava `security`.
const spec = JSON.parse(
  readFileSync(join(process.cwd(), "docs/openapi.json"), "utf8"),
);

const SYNC_OPS: Array<[string, string]> = [
  ["/v1/custom/sync", "post"],
  ["/v1/custom/sync/catalog-manifest", "get"],
  ["/v1/custom/admin/sync", "post"],
  ["/v1/custom/admin/sync/status", "get"],
];

describe("OpenAPI security — sync", () => {
  it("declara bearerAuth em securitySchemes", () => {
    expect(spec.components?.securitySchemes?.bearerAuth).toBeDefined();
    expect(spec.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
  });

  for (const [path, method] of SYNC_OPS) {
    it(`${method.toUpperCase()} ${path} exige bearerAuth`, () => {
      const op = spec.paths?.[path]?.[method];
      expect(op, `${method} ${path} ausente no spec`).toBeDefined();
      expect(op.security).toEqual([{ bearerAuth: [] }]);
    });
  }
});
