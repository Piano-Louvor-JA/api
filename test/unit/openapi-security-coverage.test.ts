import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";

// Gap sistêmico (além do PG-054): toda operação protegida por middleware de auth
// (requireAuth / requireMemberAuth / adminAuth / gmAuth / communityReviewerAuth
// ou guard de prefixo `.use`) deve declarar `security`. As 4 ops de sync
// (/v1/custom/admin/sync*) são cobertas pela PR #351 e não estão aqui.
const PROTECTED: Array<[string, string]> = [
  ["get", "/v1/custom/admin/collections"],
  ["post", "/v1/custom/admin/community/review"],
  ["get", "/v1/custom/admin/members"],
  ["post", "/v1/custom/admin/members"],
  ["patch", "/v1/custom/admin/members/:memberId"],
  ["post", "/v1/custom/admin/members/invite"],
  ["get", "/v1/custom/admin/musics"],
  ["post", "/v1/custom/admin/promote-music"],
  ["get", "/v1/custom/admin/seasonal-events"],
  ["post", "/v1/custom/admin/seasonal-events"],
  ["delete", "/v1/custom/admin/seasonal-events/{id}"],
  ["put", "/v1/custom/admin/seasonal-events/{id}"],
  ["get", "/v1/custom/admin/weekly-tasks"],
  ["put", "/v1/custom/admin/weekly-tasks"],
  ["delete", "/v1/custom/auth/me"],
  ["get", "/v1/custom/blocks"],
  ["delete", "/v1/custom/blocks/{id}"],
  ["delete", "/v1/custom/collections/{id}"],
  ["put", "/v1/custom/collections/{id}"],
  ["post", "/v1/custom/collections/{id}/block-author"],
  ["post", "/v1/custom/collections/{id}/report"],
  ["post", "/v1/custom/collections/{id}/use"],
  ["get", "/v1/custom/edits"],
  ["post", "/v1/custom/edits"],
  ["post", "/v1/custom/edits/:id/decide"],
  ["get", "/v1/custom/edits/mine"],
  ["post", "/v1/custom/files"],
  ["get", "/v1/custom/members/me"],
  ["patch", "/v1/custom/members/me"],
  ["post", "/v1/custom/members/me/avatar"],
  ["delete", "/v1/custom/musics/{id}"],
  ["put", "/v1/custom/musics/{id}"],
  ["get", "/v1/custom/notifications"],
  ["post", "/v1/custom/notifications/read-all"],
  ["get", "/v1/custom/ranking/me"],
  ["get", "/v1/custom/weekly-tasks"],
  ["post", "/v1/custom/weekly-tasks/{taskId}/complete"],
  ["get", "/v1/geo/stats"],
  ["get", "/v1/geo/timeseries"],
  ["get", "/v1/institutions"],
  ["post", "/v1/institutions"],
  ["get", "/v1/institutions/types"],
  ["post", "/v1/institutions/types"],
  ["patch", "/v1/institutions/types/:id"],
  ["post", "/v1/institutions/types/links"],
  ["get", "/v1/institutions/{publicId}"],
  ["patch", "/v1/institutions/{publicId}"],
  ["get", "/v1/institutions/{publicId}/history"],
  ["post", "/v1/institutions/{publicId}/move"],
  ["get", "/v1/institutions/{publicId}/tree"],
  ["get", "/v1/telemetry/history"],
  ["get", "/v1/custom/admin/campaigns"],
  ["post", "/v1/custom/admin/campaigns"],
  ["get", "/v1/custom/admin/campaigns/{id}"],
  ["put", "/v1/custom/admin/campaigns/{id}"],
  ["put", "/v1/custom/admin/campaigns/{id}/translations/{locale}"],
  ["post", "/v1/custom/admin/campaigns/{id}/approve"],
  ["post", "/v1/custom/admin/campaigns/{id}/publish"],
  ["post", "/v1/custom/admin/campaigns/{id}/pause"],
  ["post", "/v1/custom/admin/campaigns/{id}/rollback"],
  ["post", "/v1/custom/admin/campaigns/{id}/assets"],
  ["put", "/v1/custom/admin/flags/{key}"],
  ["post", "/v1/custom/campaigns/{id}/dismiss"],
  ["get", "/v1/telemetry/map"],
  ["get", "/v1/telemetry/online"],
  ["get", "/v1/telemetry/rankings"],
  ["get", "/v1/tickets/admin/triage"],
  ["get", "/v1/tickets/admin/triage/{id}"],
  ["post", "/v1/tickets/admin/triage/{id}/convert"],
  ["post", "/v1/tickets/ai/suggest"],
  ["post", "/v1/tickets/escalation/run"],
  ["get", "/v1/tickets/portal/tickets"],
  ["post", "/v1/tickets/portal/tickets"],
  ["get", "/v1/tickets/portal/tickets/{id}"],
  ["get", "/v1/tickets/portal/tickets/{id}/messages"],
  ["post", "/v1/tickets/portal/tickets/{id}/messages"],
  ["patch", "/v1/tickets/portal/tickets/{id}/status"],
];

describe("OpenAPI security coverage (gap sistêmico PG-054)", () => {
  it("declara securitySchemes.bearerAuth no componente", async () => {
    const spec = await (await createApp().request("/openapi.json")).json();
    expect(spec.components.securitySchemes.bearerAuth).toEqual({
      type: "http",
      scheme: "bearer",
    });
  });

  it.each(PROTECTED)(
    "%s %s declara security bearerAuth",
    async (method, path) => {
      const spec = await (await createApp().request("/openapi.json")).json();
      const op = spec.paths[path]?.[method];
      expect(op, `${method} ${path} ausente no spec`).toBeDefined();
      expect(op.security).toEqual([{ bearerAuth: [] }]);
    },
  );
});
