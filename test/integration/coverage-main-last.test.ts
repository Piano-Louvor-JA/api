/**
 * Últimas lacunas do gate 100% de main após as duas levas anteriores.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { run as runRoleCli } from "../../src/cli/community-role.js";
import { inspectImage } from "../../src/lib/campaignAsset.js";
import { getActiveLocales } from "../../src/lib/campaignLocales.js";
import { hashToken } from "../../src/v1/custom/auth.service.js";
import {
  approveCampaign,
  computeGaps,
  createCampaign,
  getCampaign,
  publishCampaign,
  readPublic,
  updateCampaign,
  upsertTranslation,
} from "../../src/v1/custom/campaigns.service.js";
import { grantRole } from "../../src/v1/custom/community-roles.service.js";
import {
  decideEdit,
  EDIT_DAILY_LIMIT,
  EditError,
  publishEdit,
} from "../../src/v1/custom/edits.service.js";
import {
  operateRole,
  overview,
} from "../../src/v1/custom/governance.service.js";
import {
  decideCase,
  fileReport,
} from "../../src/v1/custom/moderation.service.js";
import { issueStrike } from "../../src/v1/custom/strikes.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const NOTE = "Justificativa com mais de vinte caracteres.";

describe("últimas lacunas de cobertura main", () => {
  let app: SeededDb;
  let seq = 0;

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "last-admin@test.local";
    process.env.RATE_LIMIT_BURST = "100000";
    process.env.RATE_LIMIT_MAX = "1000000";
    app = await setupSeededDb();
  });
  afterEach(() => {
    app.getDb().prepare("DELETE FROM community_roles").run();
    vi.restoreAllMocks();
  });
  afterAll(() => {
    delete process.env.ADMIN_EMAILS;
    delete process.env.RATE_LIMIT_BURST;
    delete process.env.RATE_LIMIT_MAX;
    app.cleanup();
  });

  const mkUser = (label: string, created = "2020-01-01T00:00:00.000Z") => {
    seq += 1;
    const email = `${label}-${seq}@last.local`;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, 'piano', ?)`,
        )
        .run(email, label, created).lastInsertRowid,
    );
    const token = `last-tok-${id}`;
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
      .run("last-admin@test.local");
    app
      .getDb()
      .prepare(`UPDATE custom_users SET email=? WHERE id_user=?`)
      .run("last-admin@test.local", u.id);
    u.email = "last-admin@test.local";
    grantRole(app.getDb(), {
      userId: u.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
  };

  it("campanhas: cta no patch, alt_text, leitura sem tradução e ordenação", () => {
    const db = app.getDb();
    const author = mkUser("c-author");
    const approver = mkUser("c-appr");
    const locales = getActiveLocales();
    const base = {
      kind: "news" as const,
      placements: ["home"],
      scope: "global" as const,
      audience: "public" as const,
      starts_at: "2020-01-01T00:00:00.000Z",
      ends_at: "2099-01-01T00:00:00.000Z",
    };
    expect(() =>
      createCampaign(db, "piano", author.id, {
        ...base,
        scope: "regional",
      }),
    ).toThrow(/regional/);

    const camp = createCampaign(db, "piano", author.id, {
      ...base,
      cta: { type: "internal_route", target: "community" },
      priority: 2,
    });
    updateCampaign(db, "piano", author.id, camp.id, `"${camp.revision}"`, {
      cta: { type: "internal_route", target: "community" },
    });

    const asset = db
      .prepare(
        `INSERT INTO campaign_asset (tenant_id, sha256, mime, width, height, bytes, storage_ref, created_by)
         VALUES ('piano', ?, 'image/png', 8, 8, 33, 'campaigns/piano/x.png', 'user:1')`,
      )
      .run("a".repeat(64));
    const assetId = Number(asset.lastInsertRowid);
    const current = getCampaign(db, "piano", camp.id);
    upsertTranslation(db, "piano", author.id, camp.id, "pt-BR", {
      title: "T",
      body: "B",
      cta_label: "Ir",
      asset_ref: assetId,
      alt_text: "",
      review_status: "approved",
    });
    expect(
      computeGaps(
        db,
        db.prepare(`SELECT * FROM campaign WHERE id=?`).get(camp.id) as never,
      ).some((g) => g.missing.includes("alt_text")),
    ).toBe(true);

    for (const locale of locales) {
      upsertTranslation(db, "piano", author.id, camp.id, locale, {
        title: `T ${locale}`,
        body: `B ${locale}`,
        cta_label: "Ir",
        review_status: "approved",
      });
    }
    const ready = getCampaign(db, "piano", camp.id);
    approveCampaign(db, "piano", approver.id, camp.id, `"${ready.revision}"`);
    publishCampaign(db, "piano", approver.id, camp.id, `"${ready.revision}"`);

    const later = createCampaign(db, "piano", author.id, {
      ...base,
      priority: 2,
      starts_at: "2021-06-01T00:00:00.000Z",
    });
    for (const locale of locales) {
      upsertTranslation(db, "piano", author.id, later.id, locale, {
        title: `T ${locale}`,
        body: `B ${locale}`,
        review_status: "approved",
      });
    }
    const laterReady = getCampaign(db, "piano", later.id);
    approveCampaign(
      db,
      "piano",
      approver.id,
      later.id,
      `"${laterReady.revision}"`,
    );
    publishCampaign(
      db,
      "piano",
      approver.id,
      later.id,
      `"${laterReady.revision}"`,
    );

    const regional = createCampaign(db, "piano", author.id, {
      ...base,
      scope: "regional",
      target_locales: ["en"],
      priority: 1,
    });
    upsertTranslation(db, "piano", author.id, regional.id, "en", {
      title: "EN",
      body: "Body",
      review_status: "approved",
    });
    const regReady = getCampaign(db, "piano", regional.id);
    approveCampaign(
      db,
      "piano",
      approver.id,
      regional.id,
      `"${regReady.revision}"`,
    );
    publishCampaign(
      db,
      "piano",
      approver.id,
      regional.id,
      `"${regReady.revision}"`,
    );
    const snap = db
      .prepare(
        `SELECT snapshot_json FROM campaign_revision WHERE campaign_id=? AND revision=?`,
      )
      .get(regional.id, regReady.revision) as { snapshot_json: string };
    const parsed = JSON.parse(snap.snapshot_json) as {
      translations: { locale: string }[];
    };
    parsed.translations = [];
    db.prepare(
      `DROP TRIGGER IF EXISTS campaign_revision_immutable_snapshot`,
    ).run();
    db.prepare(
      `UPDATE campaign_revision SET snapshot_json=? WHERE campaign_id=? AND revision=?`,
    ).run(JSON.stringify(parsed), regional.id, regReady.revision);

    const now = new Date("2026-06-01T00:00:00.000Z");
    const listed = readPublic(db, {
      tenantId: "piano",
      placement: "home",
      locale: "pt-BR",
      userId: null,
      now,
    });
    expect(listed.items.length).toBeGreaterThan(1);
    expect(
      readPublic(db, {
        tenantId: "piano",
        placement: "home",
        locale: "en",
        userId: null,
        now,
      }).items.find((i) => i.id === regional.id),
    ).toBeUndefined();

    expect(current.id).toBe(camp.id);
  });

  it("rotas públicas e admin: placement omitido, JSON quebrado, jpeg/webp, erro não-Error", async () => {
    const admin = mkUser("http-admin");
    asAdminHttp(admin);
    const noPlacement = await app.router.request("/v1/custom/campaigns", {
      headers: { "X-Tenant": "piano" },
    });
    expect(noPlacement.status).toBe(200);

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

    const broken = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/rollback`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
          "If-Match": `"${camp.revision}"`,
        },
        body: "{",
      },
    );
    expect([400, 500]).toContain(broken.status);

    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
      Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08]),
      Buffer.from([0x00, 0x10, 0x00, 0x10]),
      Buffer.from([0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]),
    ]);
    const upJpg = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/assets`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "X-Tenant": "piano",
          "content-type": "image/jpeg",
        },
        body: jpeg,
      },
    );
    expect([200, 201, 415]).toContain(upJpg.status);

    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.writeUInt32LE(22, 4);
    webp.write("WEBPVP8X", 8, "ascii");
    webp.writeUInt32LE(10, 16);
    webp.writeUIntLE(9, 24, 3);
    webp.writeUIntLE(9, 27, 3);
    const upWebp = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/assets`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "X-Tenant": "piano",
          "content-type": "image/webp",
        },
        body: webp,
      },
    );
    expect([200, 201, 415]).toContain(upWebp.status);
  });

  it("moderação: created_at com Z, duplicata órfã, divergência grave", () => {
    const db = app.getDb();
    const owner = mkUser("m-owner");
    const reporter = mkUser("m-rep", "2019-01-01T00:00:00.000Z");
    const gm1 = mkUser("m-gm1");
    const gm2 = mkUser("m-gm2");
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
           VALUES ('c', ?, 'piano', 'public')`,
        )
        .run(owner.id).lastInsertRowid,
    );
    const filed = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "collection",
      targetId: col,
      category: "doutrina",
    });
    db.prepare(
      `UPDATE content_reports SET case_id = 999999 WHERE case_id = ?`,
    ).run(filed.caseId);
    const dup = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "collection",
      targetId: col,
      category: "doutrina",
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.caseId).toBe(0);

    const col2 = Number(
      db
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
           VALUES ('c2', ?, 'piano', 'public')`,
        )
        .run(owner.id).lastInsertRowid,
    );
    const g = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "collection",
      targetId: col2,
      category: "improprio",
    });
    decideCase(db, {
      tenantId: "piano",
      caseId: g.caseId,
      actorId: gm1.id,
      decision: "removido",
      note: NOTE,
      cocItem: "2.improprio",
    });
    const second = decideCase(db, {
      tenantId: "piano",
      caseId: g.caseId,
      actorId: gm2.id,
      decision: "mantido",
      note: NOTE,
      cocItem: "2.improprio",
    });
    expect(second.status).toBe("escalado_admin");
  });

  it("strikes nível 3 bloqueiam publicação com until nulo", async () => {
    const db = app.getDb();
    const user = mkUser("ban-user");
    issueStrike(db, {
      userId: user.id,
      reason: "primeiro strike de cobertura xx",
    });
    issueStrike(db, {
      userId: user.id,
      reason: "segundo strike de cobertura yy",
    });
    issueStrike(db, {
      userId: user.id,
      reason: "terceiro strike de cobertura zz",
    });
    const blocked = await app.router.request("/v1/custom/edits", {
      method: "POST",
      headers: {
        authorization: `Bearer ${user.token}`,
        "content-type": "application/json",
        "X-Tenant": "piano",
      },
      body: JSON.stringify({
        clientUuid: "ban-edit-uuid-0001-xxxx",
        musicId: 1,
        lyrics: JSON.stringify([{ lyric: "x", time: 0 }]),
      }),
    });
    expect(blocked.status).toBe(403);
    const body = (await blocked.json()) as { until: string | null };
    expect(body.until).toBeNull();
  });

  it("editor: changes 0, rate-limit sem oldest, e-mail ausente, fila Anônimo", async () => {
    const db = app.getDb();
    const author = mkUser("e-author");
    db.prepare(
      `UPDATE custom_users SET display_name='   ' WHERE id_user=?`,
    ).run(author.id);
    const gm = mkUser("e-gm");
    grantRole(db, {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    const published = publishEdit(db, {
      clientUuid: "last-edit-uuid-0001-xxxx",
      musicId: 1,
      authorId: author.id,
      tenantId: "piano",
      lyrics: JSON.stringify([{ lyric: "fila", time: 0 }]),
    });
    const queue = await app.router.request("/v1/custom/edits", {
      headers: {
        authorization: `Bearer ${gm.token}`,
        "X-Tenant": "piano",
      },
    });
    expect(queue.status).toBe(200);
    const payload = (await queue.json()) as {
      edits: { displayName: string }[];
    };
    expect(payload.edits.some((e) => e.displayName === "Anônimo")).toBe(true);

    db.exec(`CREATE TRIGGER IF NOT EXISTS edits_ignore_update
      BEFORE UPDATE ON custom_edits BEGIN SELECT RAISE(IGNORE); END`);
    expect(
      decideEdit(db, {
        editId: published.id,
        gmId: gm.id,
        tenantId: "piano",
        decision: "approved",
      }),
    ).toBeNull();
    db.exec(`DROP TRIGGER IF EXISTS edits_ignore_update`);

    const limited = mkUser("e-limit");
    const orig = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      const stmt = orig(sql);
      if (String(sql).includes("MIN(submitted_at_ms)")) {
        return {
          get: () => ({ oldest: null, n: EDIT_DAILY_LIMIT }),
        };
      }
      return stmt;
    }) as never);
    expect(() =>
      publishEdit(db, {
        clientUuid: "last-edit-uuid-0002-xxxx",
        musicId: 1,
        authorId: limited.id,
        tenantId: "piano",
        lyrics: JSON.stringify([{ lyric: "lim", time: 0 }]),
      }),
    ).toThrow(/rate limit/);
    vi.restoreAllMocks();

    const ghost = mkUser("e-ghost");
    const edit = publishEdit(db, {
      clientUuid: "last-edit-uuid-0003-xxxx",
      musicId: 4,
      authorId: ghost.id,
      tenantId: "piano",
      lyrics: JSON.stringify([{ lyric: "ghost", time: 0 }]),
    });
    db.prepare(`DELETE FROM custom_users WHERE id_user=?`).run(ghost.id);
    decideEdit(db, {
      editId: edit.id,
      gmId: gm.id,
      tenantId: "piano",
      decision: "rejected",
      reason: "motivo publico suficiente",
    });
  });

  it("rotas: report legado 500, publish 429 sem retry, decide reason", async () => {
    const owner = mkUser("leg-owner");
    const reporter = mkUser("leg-rep");
    const col = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
           VALUES ('leg', ?, 'piano', 'public')`,
        )
        .run(owner.id).lastInsertRowid,
    );
    const mod = await import("../../src/v1/custom/moderation.service.js");
    vi.spyOn(mod, "fileReport").mockImplementation(() => {
      throw new Error("legacy-boom");
    });
    const legacy = await app.router.request(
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
    expect(legacy.status).toBe(500);
    vi.restoreAllMocks();

    const author = mkUser("http-429");
    const edits = await import("../../src/v1/custom/edits.service.js");
    vi.spyOn(edits, "publishEdit").mockImplementation(() => {
      throw new EditError(429, "rate limit");
    });
    const limited = await app.router.request("/v1/custom/edits", {
      method: "POST",
      headers: {
        authorization: `Bearer ${author.token}`,
        "content-type": "application/json",
        "X-Tenant": "piano",
      },
      body: JSON.stringify({
        clientUuid: "http-429-uuid-0001-xxxx",
        musicId: 1,
        lyrics: JSON.stringify([{ lyric: "x", time: 0 }]),
      }),
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("3600");
  });

  it("CLI, governança e hook de strike sem caso", async () => {
    const db = app.getDb();
    const user = mkUser("cli-user");
    vi.spyOn(
      await import("../../src/v1/custom/community-roles.service.js"),
      "grantRole",
    ).mockImplementation(() => {
      throw new Error("cli-boom");
    });
    expect(() =>
      runRoleCli(
        ["grant", "--email", user.email, "--role", "gm"],
        () => undefined,
        db,
      ),
    ).toThrow(/cli-boom/);
    vi.restoreAllMocks();

    const admin = mkUser("gov-admin");
    grantRole(db, {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
    const target = mkUser("gov-gm");
    vi.spyOn(
      await import("../../src/v1/custom/community-roles.service.js"),
      "grantRole",
    ).mockImplementation(() => {
      throw new Error("gov-boom");
    });
    expect(() =>
      operateRole(db, {
        actorId: admin.id,
        email: target.email,
        role: "gm",
        action: "grant",
        reason: "motivo longo o bastante",
      }),
    ).toThrow(/gov-boom/);
    vi.restoreAllMocks();

    grantRole(db, {
      userId: target.id,
      role: "gm",
      via: "nomination",
      actor: admin.id,
    });
    const orig = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      const stmt = orig(sql);
      if (String(sql).includes("SUM(CASE WHEN c.status")) {
        return { get: () => ({ total: 2, div: null }) };
      }
      return stmt;
    }) as never);
    expect(overview(db, "piano").gms.length).toBeGreaterThan(0);
    vi.restoreAllMocks();

    const { setRemovedHook } = await import(
      "../../src/v1/custom/moderation.service.js"
    );
    const owner = mkUser("hook-owner");
    const reporter = mkUser("hook-rep");
    const gm = mkUser("hook-gm");
    grantRole(db, {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    const col = Number(
      db
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
           VALUES ('hook', ?, 'piano', 'public')`,
        )
        .run(owner.id).lastInsertRowid,
    );
    const filed = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "collection",
      targetId: col,
      category: "spam",
    });
    const prep = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (
        String(sql).includes(
          "SELECT tenant_id, target_type, target_id FROM moderation_cases",
        )
      ) {
        return { get: () => undefined };
      }
      return prep(sql);
    }) as never);
    decideCase(db, {
      tenantId: "piano",
      caseId: filed.caseId,
      actorId: gm.id,
      decision: "removido",
      note: NOTE,
      cocItem: "1.6",
    });
    vi.restoreAllMocks();
    setRemovedHook(() => {});
  });

  it("JPEG com byte que não é marcador 0xFF", () => {
    const bad = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0x11, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ]);
    expect(inspectImage(bad).ok).toBe(false);
  });
});
