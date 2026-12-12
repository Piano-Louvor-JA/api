// Gate de direitos EGW (W15) — SPEC RF-03/D4/D5.
// v1: PendingLicensingRightsGate — fail-closed. Todo conteúdo REAL sem
// rights proof ⇒ denied + rights_planned_pending_licensing. Substituível
// por injeção quando o domínio Rights (PG-013) existir (mesma interface).
import type {
  EgwRightsCheckRequest,
  EgwRightsDecision,
  EgwRightsGate,
} from "./egw.types.js";

const POLICY_VERSION = "egw-rights-pending-licensing-v1";

/**
 * Território por contexto/config (D5) — NUNCA geo-IP.
 * Env OPCIONAL EGW_DEFAULT_TERRITORY (default "BR"): zero nova secret
 * obrigatória (RNF-02).
 */
export function resolveDefaultTerritory(override?: string): string {
  if (override && override.length > 0) return override;
  const fromEnv = process.env.EGW_DEFAULT_TERRITORY;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return "BR";
}

/**
 * Gate v1: nega TUDO (fail-closed, D4). Conteúdo sintético circula apenas
 * em testes, via SyntheticRightsGate (test/fixtures/egw) — nunca em prod.
 * Não propaga direito entre ações/territórios/edições: toda checagem é
 * independente e o resultado é sempre denied.
 */
export class PendingLicensingRightsGate implements EgwRightsGate {
  async check(req: EgwRightsCheckRequest): Promise<EgwRightsDecision> {
    void req; // fail-closed: decisão não depende do pedido em v1
    return {
      allowed: false,
      state: "planned_pending_licensing",
      reason_code: "rights_planned_pending_licensing",
      policy_version: POLICY_VERSION,
    };
  }
}
