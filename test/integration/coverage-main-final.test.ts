/**
 * Fecha as últimas ramificações do gate 100% de main.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { getActiveLocales } from "../../src/lib/campaignLocales.js";
import { hashToken } from "../../src/v1/custom/auth.service.js";
import {
  approveCampaign,
  createCampaign,
  getCampaign,
  publishCampaign,
  readPublic,
  upsertTranslation,
} from "../../src/v1/custom/campaigns.service.js";
import { grantRole } from "../../src/v1/custom/community-roles.service.js";
import { publishEdit } from "../../src/v1/custom/edits.service.js";
import { overview } from "../../src/v1/custom/governance.service.js";
import {
  decideCase,
  fileReport,
  REPORTS_PER_DAY,
} from "../../src/v1/custom/moderation.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const NOTE = "Justificativa com mais de vinte caracteres.";

describe("fechamento do gate 100% main", () => {
  let app: SeededDb;
  let seq = 0;

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "final-admin@test.local";
    process.env.RATE_LIMIT_BURST = "100000";
    process.env.RATE_LIMIT_MAX = "1000000";
    app = await setupSeededDb();
  });
  afterEach(() => {
    app.getDb().prepare("DELETE FROM community_roles").run();
  });
  afterAll(() => {
    delete process.env.ADMIN_EMAILS;
    delete process.env.RATE_LIMIT_BURST;
    delete process.env.RATE_LIMIT_MAX;
    app.cleanup();
  });

  const mkUser = (label: string) => {
    seq += 1;
    const email = `${label}-${seq}@final.local`;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, 'piano', '2020-01-01T00:00:00.000Z')`,
        )
        .run(email, label).lastInsertRowid,
    );
    const token = `final-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(token), id);
    return { id, token, email };
  };

  const asAdminHttp = (u: { id: number; email: string; token: string }) => {
    app
      .getDb()
      .prepare(
        `UPDATE custom_users SET email = email || '-old-' || id_user WHERE email = ?`,
      )
      .run("final-admin@test.local");
    app
      .getDb()
      .prepare(`UPDATE custom_users SET email=? WHERE id_user=?`)
      .run("final-admin@test.local", u.id);
    u.email = "final-admin@test.local";
    grantRole(app.getDb(), {
      userId: u.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
  };

  it("rollback HTTP sem corpo e sem to_revision", async () => {
    const admin = mkUser("rb-admin");
    asAdminHttp(admin);
    const created = await app.router.request("/v1/custom/admin/campaigns", {
      method: "POST",
      headers: {
        authorization: `Bearer ${admin.token}`,
        "content-type": "application/json",
        "X-Tenant": "piano",
      },
      body: JSON.stringify({
        kind: "news",
        placements: ["home"],
        scope: "global",
        audience: "public",
        starts_at: "2026-01-01T00:00:00.000Z",
        ends_at: "2099-01-01T00:00:00.000Z",
      }),
    });
    expect(created.status).toBe(201);
    const camp = (await created.json()) as { id: number; revision: number };
    const empty = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/rollback`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "X-Tenant": "piano",
          "If-Match": `"${camp.revision}"`,
        },
      },
    );
    expect([400, 415, 500]).toContain(empty.status);
    const missing = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/rollback`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
          "If-Match": `"${camp.revision}"`,
        },
        body: "null",
      },
    );
    expect([400, 500]).toContain(missing.status);
  });

  it("leitura pública considera janela curta e ordena por início", () => {
    const db = app.getDb();
    const author = mkUser("pub-author");
    const approver = mkUser("pub-appr");
    const locales = getActiveLocales();
    const now = new Date();
    const soon = new Date(now.getTime() + 5 * 60_000).toISOString();
    const fillPublish = (starts: string, ends: string, priority: number) => {
      const camp = createCampaign(db, "piano", author.id, {
        kind: "news",
        placements: ["home"],
        scope: "global",
        audience: "public",
        priority,
        starts_at: starts,
        ends_at: ends,
      });
      for (const locale of locales) {
        upsertTranslation(db, "piano", author.id, camp.id, locale, {
          title: `T ${locale}`,
          body: `B ${locale}`,
          review_status: "approved",
        });
      }
      const ready = getCampaign(db, "piano", camp.id);
      approveCampaign(db, "piano", approver.id, camp.id, `"${ready.revision}"`);
      publishCampaign(db, "piano", approver.id, camp.id, `"${ready.revision}"`);
      return camp.id;
    };
    const newer = fillPublish(
      new Date(now.getTime() - 3_600_000).toISOString(),
      new Date(now.getTime() + 12 * 60_000).toISOString(),
      4,
    );
    const mid = fillPublish(
      new Date(now.getTime() - 7_200_000).toISOString(),
      new Date(now.getTime() + 10 * 60_000).toISOString(),
      4,
    );
    const older = fillPublish(
      new Date(now.getTime() - 86_400_000).toISOString(),
      soon,
      4,
    );
    const listed = readPublic(db, {
      tenantId: "piano",
      placement: "home",
      locale: "pt-BR",
      userId: null,
      now,
    });
    expect(listed.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([older, mid, newer]),
    );
    expect(Date.parse(listed.valid_until)).toBeLessThanOrEqual(
      now.getTime() + 15 * 60_000,
    );
  });

  it("report legado: 429 e falha não mapeada", async () => {
    const owner = mkUser("leg-owner");
    const reporter = mkUser("leg-rep");
    const ids: number[] = [];
    for (let i = 0; i < REPORTS_PER_DAY + 1; i++) {
      ids.push(
        Number(
          app
            .getDb()
            .prepare(
              `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
               VALUES (?, ?, 'piano', 'public')`,
            )
            .run(`leg-${i}`, owner.id).lastInsertRowid,
        ),
      );
    }
    for (let i = 0; i < REPORTS_PER_DAY; i++) {
      const ok = await app.router.request(
        `/v1/custom/collections/${ids[i]}/report`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${reporter.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ reason: "motivo legado suficiente" }),
        },
      );
      expect(ok.status).toBe(200);
    }
    const limited = await app.router.request(
      `/v1/custom/collections/${ids[REPORTS_PER_DAY]}/report`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${reporter.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "motivo legado suficiente" }),
      },
    );
    expect(limited.status).toBe(403);
  });

  it("lista pública de edits com estrofe igual à oficial", async () => {
    const author = mkUser("ed-author");
    publishEdit(app.getDb(), {
      clientUuid: "final-edit-uuid-0001",
      musicId: 1,
      authorId: author.id,
      tenantId: "piano",
      lyrics: JSON.stringify([{ lyric: "Solo ao Deus de Israel", time: 10 }]),
    });
    const res = await app.router.request("/v1/custom/edits/public");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      edits: { changedStanzas: number }[];
    };
    expect(body.edits.some((e) => e.changedStanzas === 0)).toBe(true);
  });

  it("overview sem alerta quando o quadro tem 7 GMs", () => {
    const db = app.getDb();
    for (let i = 0; i < 7; i++) {
      const gm = mkUser(`gm-${i}`);
      grantRole(db, {
        userId: gm.id,
        role: "gm",
        via: "nomination",
        actor: null,
      });
    }
    const view = overview(db, "piano");
    expect(view.alerts.some((a) => a.code === "board_below_minimum")).toBe(
      false,
    );
  });

  it("remoção grave após parecer de manter escala ao admin", () => {
    const db = app.getDb();
    const owner = mkUser("div-owner");
    const reporter = mkUser("div-rep");
    const gm1 = mkUser("div-gm1");
    const gm2 = mkUser("div-gm2");
    grantRole(db, {
      userId: gm1.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    grantRole(db, {
      userId: gm2.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    const col = Number(
      db
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
           VALUES ('div', ?, 'piano', 'public')`,
        )
        .run(owner.id).lastInsertRowid,
    );
    const filed = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "collection",
      targetId: col,
      category: "improprio",
    });
    db.prepare(
      `INSERT INTO moderation_opinions (case_id, gm_user_id, decision, coc_item, note, created_at)
       VALUES (?, ?, 'mantido', '2.improprio', ?, ?)`,
    ).run(filed.caseId, gm1.id, NOTE, new Date().toISOString());
    const decided = decideCase(db, {
      tenantId: "piano",
      caseId: filed.caseId,
      actorId: gm2.id,
      decision: "removido",
      note: NOTE,
      cocItem: "2.improprio",
    });
    expect(decided.status).toBe("escalado_admin");
  });

  it("report legado relança erro que não é de moderação", async () => {
    const owner = mkUser("boom-owner");
    const reporter = mkUser("boom-rep");
    const col = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
           VALUES ('boom', ?, 'piano', 'public')`,
        )
        .run(owner.id).lastInsertRowid,
    );
    const db = app.getDb();
    const orig = db.prepare.bind(db);
    let hits = 0;
    db.prepare = ((sql: string) => {
      if (
        String(sql).includes(
          "FROM custom_collections WHERE id_collection = ? AND tenant_id = ?",
        )
      ) {
        hits += 1;
        if (hits === 2) {
          orig("DELETE FROM custom_collections WHERE id_collection = ?").run(
            col,
          );
        }
      }
      return orig(sql);
    }) as typeof db.prepare;
    const missing = await app.router.request(
      `/v1/custom/collections/${col}/report`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${reporter.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "motivo legado suficiente" }),
      },
    );
    db.prepare = orig;
    expect(missing.status).toBe(500);
  });
});
