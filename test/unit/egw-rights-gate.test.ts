import { afterEach, describe, expect, it } from "vitest";

import {
  PendingLicensingRightsGate,
  resolveDefaultTerritory,
} from "../../src/v1/egw/egw.rights.js";
import {
  SyntheticRightsGate,
  syntheticRightsUnits,
} from "../fixtures/egw/index.js";

/**
 * RF-03 / D4 — PendingLicensingRightsGate: fail-closed.
 * Todo conteúdo real (não-sintético) sem rights proof ⇒ denied
 * com reason_code `rights_planned_pending_licensing`.
 */
describe("PendingLicensingRightsGate — fail-closed (RF-03)", () => {
  it(" nega toda ação/edição/território com state planned_pending_licensing", async () => {
    const gate = new PendingLicensingRightsGate();
    const decision = await gate.check({
      id_edition: "qualquer-edicao-real",
      action: "read",
      territory: "BR",
    });
    expect(decision.allowed).toBe(false);
    expect(decision.state).toBe("planned_pending_licensing");
    expect(decision.reason_code).toBe("rights_planned_pending_licensing");
    expect(decision.policy_version).toBeTruthy();
  });

  it("não propaga: mesma edição, outra ação ⇒ mesmo denied (sem herança)", async () => {
    const gate = new PendingLicensingRightsGate();
    for (const action of ["read", "quote_project", "cache_offline"] as const) {
      const decision = await gate.check({
        id_edition: "ed",
        action,
        territory: "BR",
      });
      expect(decision.allowed).toBe(false);
    }
  });
});

describe("resolveDefaultTerritory — D5 (nunca geo-IP)", () => {
  afterEach(() => {
    delete process.env.EGW_DEFAULT_TERRITORY;
  });

  it("default BR sem env (sem nova secret obrigatória)", () => {
    delete process.env.EGW_DEFAULT_TERRITORY;
    expect(resolveDefaultTerritory()).toBe("BR");
  });

  it("env opcional sobrescreve o default", () => {
    process.env.EGW_DEFAULT_TERRITORY = "PT";
    expect(resolveDefaultTerritory()).toBe("PT");
  });

  it("override explícito vence env", () => {
    process.env.EGW_DEFAULT_TERRITORY = "PT";
    expect(resolveDefaultTerritory("US")).toBe("US");
  });
});

/**
 * Cenários LG com unidades de rights SINTÉTICAS (SPEC §8):
 * allowed read/quote BR; denied cache_offline; denied outro território;
 * expired com clock injetável.
 */
describe("SyntheticRightsGate — cenários LG (T04/T05/T06)", () => {
  const readOk = syntheticRightsUnits.find(
    (u) => u.id_edition === "synthetic-e-alfa-1" && u.action === "read",
  );
  it("fixtures cobrem os cenários LG mapeados", () => {
    expect(readOk).toBeDefined();
    expect(
      syntheticRightsUnits.find(
        (u) => u.action === "cache_offline" && u.allowed === false,
      ),
    ).toBeDefined();
    expect(
      syntheticRightsUnits.find((u) => u.territory !== "BR"),
    ).toBeDefined();
    expect(syntheticRightsUnits.find((u) => u.valid_to)).toBeDefined();
  });

  it("LG-T05: read/quote autorizados em BR na edição sintética", async () => {
    const gate = new SyntheticRightsGate();
    const read = await gate.check({
      id_edition: "synthetic-e-alfa-1",
      action: "read",
      territory: "BR",
    });
    expect(read.allowed).toBe(true);
    expect(read.reason_code).toBe("content_synthetic_allowed");

    const quote = await gate.check({
      id_edition: "synthetic-e-alfa-1",
      action: "quote_project",
      territory: "BR",
    });
    expect(quote.allowed).toBe(true);
  });

  it("LG-T05: cache_offline NÃO herda leitura (ações separadas)", async () => {
    const gate = new SyntheticRightsGate();
    const offline = await gate.check({
      id_edition: "synthetic-e-alfa-1",
      action: "cache_offline",
      territory: "BR",
    });
    expect(offline.allowed).toBe(false);
    expect(offline.reason_code).toBe("rights_action_not_covered");
  });

  it("LG-T07: território outro NÃO herda BR", async () => {
    const gate = new SyntheticRightsGate();
    const other = await gate.check({
      id_edition: "synthetic-e-alfa-1",
      action: "read",
      territory: "ZZ",
    });
    expect(other.allowed).toBe(false);
    expect(other.reason_code).toBe("rights_territory_not_covered");
  });

  it("LG-T08: valid_to expirado (clock injetável) ⇒ denied rights_expired", async () => {
    const gate = new SyntheticRightsGate();
    const expired = await gate.check(
      {
        id_edition: "synthetic-e-beta-1",
        action: "read",
        territory: "BR",
      },
      { now: () => new Date("2030-01-01T00:00:00Z") },
    );
    expect(expired.allowed).toBe(false);
    expect(expired.reason_code).toBe("rights_expired");
  });

  it("fail-closed: unidade inexistente ⇒ denied rights_unknown", async () => {
    const gate = new SyntheticRightsGate();
    const unknown = await gate.check({
      id_edition: "edicao-nunca-vista",
      action: "read",
      territory: "BR",
    });
    expect(unknown.allowed).toBe(false);
    expect(unknown.reason_code).toBe("rights_unknown");
  });

  it("decisão allowed carrega state/valid_from/valid_to/policy_version", async () => {
    const gate = new SyntheticRightsGate();
    const decision = await gate.check({
      id_edition: "synthetic-e-alfa-1",
      action: "read",
      territory: "BR",
    });
    expect(decision.state).toBeTruthy();
    expect(decision.valid_from).toBeTruthy();
    expect(decision.policy_version).toBeTruthy();
  });
});
