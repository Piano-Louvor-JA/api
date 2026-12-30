import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { initDb, getDb, closeDb } = await import("../../src/db/connection.js");
const { grantRole } = await import(
  "../../src/v1/custom/community-roles.service.js"
);
const { decideCase, fileReport } = await import(
  "../../src/v1/custom/moderation.service.js"
);

describe("hook padrão onRemoved (no-op)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hook-default-"));
    process.env.DB_PATH = join(dir, "t.db");
    initDb();
  });
  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  it("remoção leve funciona sem o hook das rotas", () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
       VALUES ('own@h.local','x','own','piano','2020-01-01 00:00:00'),
              ('rep@h.local','x','rep','piano','2020-01-01 00:00:00'),
              ('gm@h.local','x','gm','piano','2020-01-01 00:00:00')`,
    ).run();
    const owner = (
      db
        .prepare(`SELECT id_user FROM custom_users WHERE email='own@h.local'`)
        .get() as {
        id_user: number;
      }
    ).id_user;
    const reporter = (
      db
        .prepare(`SELECT id_user FROM custom_users WHERE email='rep@h.local'`)
        .get() as {
        id_user: number;
      }
    ).id_user;
    const gm = (
      db
        .prepare(`SELECT id_user FROM custom_users WHERE email='gm@h.local'`)
        .get() as {
        id_user: number;
      }
    ).id_user;
    grantRole(db, { userId: gm, role: "gm", via: "nomination", actor: null });
    const col = Number(
      db
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
           VALUES ('c', ?, 'piano', 'public')`,
        )
        .run(owner).lastInsertRowid,
    );
    const filed = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter,
      targetType: "collection",
      targetId: col,
      category: "spam",
    });
    const decided = decideCase(db, {
      tenantId: "piano",
      caseId: filed.caseId,
      actorId: gm,
      decision: "removido",
      note: "Justificativa com mais de vinte caracteres.",
      cocItem: "1.6",
    });
    expect(decided.status).toBe("removido");
  });
});
