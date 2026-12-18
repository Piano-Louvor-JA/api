/** F5 rework D7: UPDATE/INSERT legado de is_gm não fura o teto de 12 GMs ativos. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_ACTIVE_GMS } from "../../src/v1/custom/community-roles.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

describe("F5 D7 — trigger legado is_gm respeita o teto", () => {
  let app: SeededDb;
  let seq = 0;

  beforeAll(async () => {
    app = await setupSeededDb();
  });
  afterAll(() => app.cleanup());

  const mkUser = (isGm = 0) => {
    seq += 1;
    return Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, is_gm)
           VALUES (?, 'x', ?, 'piano', ?)`,
        )
        .run(`u${seq}@d7.local`, `u${seq}`, isGm).lastInsertRowid,
    );
  };
  const active = () =>
    (
      app
        .getDb()
        .prepare(
          `SELECT COUNT(*) c FROM community_roles WHERE tenant_id='piano' AND role='gm' AND status='active'`,
        )
        .get() as { c: number }
    ).c;
  const fill = () => {
    app.getDb().prepare(`DELETE FROM community_roles`).run();
    for (let i = 0; i < MAX_ACTIVE_GMS; i++) mkUser(1); // INSERT is_gm=1 espelha
    expect(active()).toBe(MAX_ACTIVE_GMS);
  };

  it("UPDATE is_gm 0→1 com 12 ativos não cria o 13º", () => {
    fill();
    const id = mkUser(0);
    app
      .getDb()
      .prepare(`UPDATE custom_users SET is_gm = 1 WHERE id_user = ?`)
      .run(id);
    expect(active()).toBe(MAX_ACTIVE_GMS);
  });

  it("INSERT is_gm=1 com 12 ativos não cria o 13º", () => {
    fill();
    mkUser(1);
    expect(active()).toBe(MAX_ACTIVE_GMS);
  });

  it("abaixo do teto o espelhamento legado segue funcionando", () => {
    fill();
    app
      .getDb()
      .prepare(
        `UPDATE community_roles SET status='revoked' WHERE id = (SELECT MIN(id) FROM community_roles)`,
      )
      .run();
    const id = mkUser(0);
    app
      .getDb()
      .prepare(`UPDATE custom_users SET is_gm = 1 WHERE id_user = ?`)
      .run(id);
    expect(active()).toBe(MAX_ACTIVE_GMS);
  });
});
