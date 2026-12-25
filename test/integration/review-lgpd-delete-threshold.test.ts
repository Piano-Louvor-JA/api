/**
 * REVIEW F5 (adversarial) — LGPD x limiar: excluir conta de reportante não pode
 * apagar o report nem reduzir "reportantes distintos" do caso (ocultação já aplicada
 * seria desfeita / limiar de 3 burlado por exclusão em massa de contas).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { deleteAccount } from "../../src/v1/custom/account-deletion.service.js";
import { fileReport } from "../../src/v1/custom/moderation.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("REVIEW F5 — exclusão de conta x limiar de reports", () => {
  let app: SeededDb;
  let seq = 0;
  beforeAll(async () => {
    app = await setupSeededDb();
  });
  afterAll(() => app.cleanup());
  const mkUser = (label: string) => {
    seq += 1;
    return Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, 'piano', '2020-01-01 00:00:00')`,
        )
        .run(`${label}-${seq}@rv.local`, label).lastInsertRowid,
    );
  };

  it("3 reportantes ocultam; 2 excluem a conta; conteúdo continua com 3 reports", () => {
    const db = app.getDb();
    const author = mkUser("autor");
    const reps = [mkUser("r1"), mkUser("r2"), mkUser("r3")];
    const col = Number(
      db
        .prepare(
          `INSERT INTO custom_collections (owner_id, name, tenant_id, visibility) VALUES (?, 'Col LGPD', 'piano', 'public')`,
        )
        .run(author).lastInsertRowid,
    );
    let last = { hidden: false, caseId: 0 };
    for (const r of reps) {
      last = fileReport(db, {
        tenantId: "piano",
        reporterId: r,
        targetType: "collection",
        targetId: col,
        category: "outro",
        reason: "Conteudo inadequado para a comunidade, relato detalhado.",
      });
    }
    expect(last.hidden).toBe(true); // 3 distintos => oculto
    const count = () =>
      (
        db
          .prepare(`SELECT COUNT(*) c FROM content_reports WHERE case_id = ?`)
          .get(last.caseId) as { c: number }
      ).c;
    expect(count()).toBe(3);

    deleteAccount(db, reps[0]!);
    deleteAccount(db, reps[1]!);

    // Exigência LGPD: dado pessoal some (reporter -> sentinela, texto apagado)
    // SEM perder o fato de que houve 3 reports (evidência do caso).
    expect(count()).toBe(3);
  });
});
