/**
 * Flags server-side (ADDENDUM-B1 ADR-02, SPIKE P0c). Fail-closed:
 * ausente, inválida, tabela ausente ou erro de leitura => OFF.
 *
 * Cache: TTL máximo 5 s por (banco, tenant, chave). O TTL NÃO é renovado no
 * hit e um valor expirado nunca é reutilizado (nem em erro de leitura).
 * `setFlag` invalida o cache local depois do commit; outras instâncias
 * reconsultam em no máximo FLAG_TTL_MS.
 */
import type { Database } from "better-sqlite3";
import { getDb } from "../db/connection.js";

export const FLAG_TTL_MS = 5_000;

/** Allowlist em código. `gm_election` fica FORA até BD-4..BD-10 (S4). */
export const FLAG_KEYS = ["community_campaigns_enabled"] as const;
export type FlagKey = (typeof FLAG_KEYS)[number];

export const CAMPAIGNS_FLAG: FlagKey = "community_campaigns_enabled";

export function isFlagKey(key: string): key is FlagKey {
  return (FLAG_KEYS as readonly string[]).includes(key);
}

type Entry = { value: boolean; expiresAt: number };
const cache = new WeakMap<Database, Map<string, Entry>>();

function bucket(db: Database): Map<string, Entry> {
  let m = cache.get(db);
  if (!m) {
    m = new Map();
    cache.set(db, m);
  }
  return m;
}

export function resetFlagCacheForTests(): void {
  try {
    cache.delete(getDb());
  } catch {
    /* sem DB aberto */
  }
}

/** Leitura fail-closed com TTL (sem renovar no hit). */
export function getFlag(tenantId: string, key: string): boolean {
  if (!isFlagKey(key)) return false;
  let db: Database;
  try {
    db = getDb();
  } catch {
    return false;
  }
  const now = Date.now();
  const ck = `${tenantId}\u0000${key}`;
  const b = bucket(db);
  const hit = b.get(ck);
  if (hit && now < hit.expiresAt) return hit.value;
  if (hit) b.delete(ck); // expirado: nunca reutilizar
  let value = false;
  try {
    const row = db
      .prepare("SELECT enabled FROM app_flags WHERE tenant_id = ? AND key = ?")
      .get(tenantId, key) as { enabled: number } | undefined;
    value = row?.enabled === 1;
  } catch {
    return false; // erro de leitura: OFF e não cacheia
  }
  b.set(ck, { value, expiresAt: now + FLAG_TTL_MS });
  return value;
}

export interface SetFlagInput {
  tenantId: string;
  key: string;
  enabled: boolean;
  /** Ator verificável, ex.: `user:<id>` ou `cli:<operador>`. */
  actor: string;
}

/**
 * Persistência + auditoria na MESMA transação: falha em qualquer uma aborta a
 * mudança. Autorização é responsabilidade do chamador (campaignsAdminGuard).
 */
export function setFlag(input: SetFlagInput): { before: boolean } {
  if (!isFlagKey(input.key)) {
    throw new Error(`chave fora da allowlist: ${input.key}`);
  }
  const actor = input.actor.trim();
  if (!actor) throw new Error("actor obrigatório");
  const db = getDb();
  const tx = db.transaction(() => {
    const row = db
      .prepare("SELECT enabled FROM app_flags WHERE tenant_id = ? AND key = ?")
      .get(input.tenantId, input.key) as { enabled: number } | undefined;
    const before = row?.enabled === 1;
    db.prepare(
      `INSERT INTO app_flags (tenant_id, key, enabled, updated_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(tenant_id, key) DO UPDATE SET
         enabled = excluded.enabled, updated_by = excluded.updated_by,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    ).run(input.tenantId, input.key, input.enabled ? 1 : 0, actor);
    db.prepare(
      `INSERT INTO audit_events (tenant_id, actor, action, target, before_json, after_json)
       VALUES (?, ?, 'flag.set', ?, ?, ?)`,
    ).run(
      input.tenantId,
      actor,
      input.key,
      JSON.stringify({ enabled: before }),
      JSON.stringify({ enabled: input.enabled }),
    );
    return { before };
  });
  const out = tx();
  bucket(db).delete(`${input.tenantId}\u0000${input.key}`); // após commit
  return out;
}
