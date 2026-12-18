/**
 * REVIEW F5 R3 — retenção LGPD: 24 meses após a decisão (SPEC §Privacidade).
 * Anonimiza o texto livre (reason/note) e remove a identidade (gm_user_id), mas
 * MANTÉM as contagens (relatório de transparência, limiar, escada de strikes).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { purgeModerationRetention } from "../../src/v1/custom/moderation-retention.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("REVIEW F5 R3 — retenção de 24 meses", () => {
  let app: SeededDb;
  beforeAll(async () => {
    app = await setupSeededDb();
  });
  afterAll(() => app.cleanup());

  const mkUser = (n: string) =>
    Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, 'piano', '2020-01-01 00:00:00')`,
        )
        .run(`${n}@ret.local`, n).lastInsertRowid,
    );
  const mkCase = (
    reporter: number,
    decidedAt: string | null,
    status: string,
  ) => {
    const db = app.getDb();
    const c = Number(
      db
        .prepare(
          `INSERT INTO moderation_cases (tenant_id, target_type, target_id, status, priority, hidden, opened_at, due_at, decided_at)
           VALUES ('piano','collection', ?, ?, 'leve', 0, '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z', ?)`,
        )
        .run(Math.floor(Math.random() * 1e6), status, decidedAt)
        .lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO content_reports (tenant_id, case_id, target_type, target_id, reporter_id, category, reason, status, created_at, decided_at)
       VALUES ('piano', ?, 'collection', (SELECT target_id FROM moderation_cases WHERE id = ?), ?, 'outro', 'texto livre sensivel', ?, '2020-01-01T00:00:00Z', ?)`,
    ).run(c, c, reporter, status, decidedAt);
    db.prepare(
      `INSERT INTO moderation_opinions (case_id, gm_user_id, decision, coc_item, note, created_at)
       VALUES (?, ?, 'removido', '1.1', 'nota do GM com nome de gente', '2020-01-02T00:00:00Z')`,
    ).run(c, mkUser(`gm${c}`));
    return c;
  };

  it("anonimiza o que passou de 24 meses e preserva o recente e o em aberto", () => {
    const db = app.getDb();
    const now = new Date("2026-12-18T00:00:00Z");
    const velho = mkCase(mkUser("r1"), "2024-06-01T00:00:00Z", "removido"); // > 24m
    const recente = mkCase(mkUser("r2"), "2026-06-01T00:00:00Z", "removido"); // < 24m
    const aberto = mkCase(mkUser("r3"), null, "open"); // sem decisão: nunca purga

    const r = purgeModerationRetention(db, { now, months: 24 });
    expect(r.cases).toBe(1);

    const rep = (c: number) =>
      db
        .prepare(
          `SELECT reason, reporter_id FROM content_reports WHERE case_id = ?`,
        )
        .get(c) as { reason: string | null; reporter_id: number };
    const op = (c: number) =>
      db
        .prepare(`SELECT note FROM moderation_opinions WHERE case_id = ?`)
        .get(c) as { note: string };

    expect(rep(velho).reason).toBeNull(); // texto livre apagado
    expect(op(velho).note).toBe("[removido por retenção]"); // NOT NULL: marcador, não vazio
    expect(rep(recente).reason).toBe("texto livre sensivel"); // intacto
    expect(op(recente).note).toBe("nota do GM com nome de gente");
    expect(rep(aberto).reason).toBe("texto livre sensivel");

    // contagem (transparência/limiar) preservada: nada é apagado, só anonimizado
    const n = (c: number) =>
      (
        db
          .prepare(`SELECT COUNT(*) c FROM content_reports WHERE case_id = ?`)
          .get(c) as { c: number }
      ).c;
    expect(n(velho)).toBe(1);

    // idempotente
    expect(purgeModerationRetention(db, { now, months: 24 }).cases).toBe(0);
  });
});
