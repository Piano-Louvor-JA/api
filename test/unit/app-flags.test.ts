import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ADDENDUM-B1 ADR-02 + SPIKE P0c: app_flags fail-closed, TTL <= 5 s, sem
 * renovar TTL no hit, erro após expirar => OFF (nunca reutiliza ON expirado),
 * isolamento por tenant/chave/banco, auditoria atômica na escrita.
 */

const { initDb, getDb, closeDb } = await import("../../src/db/connection.js");
const flags = await import("../../src/lib/appFlags.js");

const KEY = "community_campaigns_enabled";

describe("appFlags", () => {
  beforeEach(() => {
    process.env.DB_PATH = ":memory:";
    initDb();
    flags.resetFlagCacheForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    closeDb();
  });

  it("sem linha => OFF (default fail-closed)", () => {
    expect(flags.getFlag("piano", KEY)).toBe(false);
  });

  it("tabela ausente => OFF sem lançar", () => {
    getDb().exec("DROP TABLE app_flags");
    expect(flags.getFlag("piano", KEY)).toBe(false);
  });

  it("chave fora da allowlist => OFF e setFlag rejeita", () => {
    expect(flags.getFlag("piano", "gm_election")).toBe(false);
    expect(() =>
      flags.setFlag({
        tenantId: "piano",
        key: "gm_election",
        enabled: true,
        actor: "cli:op",
      }),
    ).toThrow(/allowlist/);
  });

  it("setFlag liga, grava audit_events com before/after e invalida cache local", () => {
    expect(flags.getFlag("piano", KEY)).toBe(false);
    flags.setFlag({
      tenantId: "piano",
      key: KEY,
      enabled: true,
      actor: "user:7",
    });
    expect(flags.getFlag("piano", KEY)).toBe(true);
    const ev = getDb()
      .prepare(
        "SELECT actor, action, target, before_json, after_json, tenant_id FROM audit_events WHERE action='flag.set'",
      )
      .all() as Record<string, string>[];
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      actor: "user:7",
      target: KEY,
      tenant_id: "piano",
    });
    expect(JSON.parse(ev[0].before_json!)).toEqual({ enabled: false });
    expect(JSON.parse(ev[0].after_json!)).toEqual({ enabled: true });
  });

  it("falha de auditoria aborta a mudança (sem sucesso simulado)", () => {
    getDb().exec("DROP TABLE audit_events");
    expect(() =>
      flags.setFlag({
        tenantId: "piano",
        key: KEY,
        enabled: true,
        actor: "user:7",
      }),
    ).toThrow();
    expect(flags.getFlag("piano", KEY)).toBe(false);
    const rows = getDb().prepare("SELECT * FROM app_flags").all();
    expect(rows).toHaveLength(0);
  });

  it("ator vazio é rejeitado (ator verificável)", () => {
    expect(() =>
      flags.setFlag({
        tenantId: "piano",
        key: KEY,
        enabled: true,
        actor: "  ",
      }),
    ).toThrow(/actor/);
  });

  it("tenant A não afeta tenant B", () => {
    flags.setFlag({
      tenantId: "piano",
      key: KEY,
      enabled: true,
      actor: "user:1",
    });
    expect(flags.getFlag("piano", KEY)).toBe(true);
    expect(flags.getFlag("classic", KEY)).toBe(false);
  });

  it("outra instância desliga: OFF visível em t=5 s; ON em cache antes disso", () => {
    flags.setFlag({
      tenantId: "piano",
      key: KEY,
      enabled: true,
      actor: "user:1",
    });
    expect(flags.getFlag("piano", KEY)).toBe(true);
    // "outra instância" muda direto no banco (sem invalidar este cache)
    getDb().prepare("UPDATE app_flags SET enabled = 0").run();
    vi.advanceTimersByTime(4_999);
    expect(flags.getFlag("piano", KEY)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(flags.getFlag("piano", KEY)).toBe(false);
  });

  it("TTL não renova no hit: hits repetidos não estendem a validade", () => {
    flags.setFlag({
      tenantId: "piano",
      key: KEY,
      enabled: true,
      actor: "user:1",
    });
    getDb().prepare("UPDATE app_flags SET enabled = 0").run();
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(1_200);
      flags.getFlag("piano", KEY); // hit
    }
    vi.advanceTimersByTime(300); // total 5.1 s desde a escrita
    expect(flags.getFlag("piano", KEY)).toBe(false);
  });

  it("erro de leitura após expirar nunca restaura ON expirado", () => {
    flags.setFlag({
      tenantId: "piano",
      key: KEY,
      enabled: true,
      actor: "user:1",
    });
    expect(flags.getFlag("piano", KEY)).toBe(true);
    vi.advanceTimersByTime(5_001);
    getDb().exec("DROP TABLE app_flags"); // leitura passa a falhar
    expect(flags.getFlag("piano", KEY)).toBe(false);
  });

  it("sem banco aberto => OFF (fail-closed)", () => {
    closeDb();
    expect(flags.getFlag("piano", KEY)).toBe(false);
    initDb();
  });

  it("valor inválido no banco (não 0/1) => OFF", () => {
    getDb().exec("DROP TABLE app_flags");
    getDb().exec(
      "CREATE TABLE app_flags (tenant_id TEXT, key TEXT, enabled INTEGER, updated_by TEXT, updated_at TEXT)",
    );
    getDb()
      .prepare("INSERT INTO app_flags VALUES ('piano', ?, 2, 'x', 'y')")
      .run(KEY);
    expect(flags.getFlag("piano", KEY)).toBe(false);
  });
});
