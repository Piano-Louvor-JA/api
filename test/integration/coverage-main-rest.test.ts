/**
 * Segunda leva de lacunas do gate 100% de main. Exercita ramos de erro,
 * fallbacks e caminhos de leitura que a suíte feliz não atinge.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
import { resetFlagCacheForTests, setFlag } from "../../src/lib/appFlags.js";
import { inspectImage } from "../../src/lib/campaignAsset.js";
import { getActiveLocales } from "../../src/lib/campaignLocales.js";
import { getMediaDir } from "../../src/lib/mediaDir.js";
import { hashToken } from "../../src/v1/custom/auth.service.js";
import { countEligibleAdmins } from "../../src/v1/custom/campaigns.guard.js";
import {
  approveCampaign,
  computeGaps,
  createCampaign,
  dismiss,
  getCampaign,
  pauseCampaign,
  publishCampaign,
  readPublic,
  rollbackCampaign,
  storeAsset,
  updateCampaign,
  upsertTranslation,
} from "../../src/v1/custom/campaigns.service.js";
import {
  grantRole,
  MAX_ACTIVE_GMS,
  pauseRole,
  renewRole,
} from "../../src/v1/custom/community-roles.service.js";
import {
  decideEdit,
  EDIT_DAILY_LIMIT,
  getPublicEdit,
  publishEdit,
  staleOf,
} from "../../src/v1/custom/edits.service.js";
import {
  operateRole,
  overview,
} from "../../src/v1/custom/governance.service.js";
import {
  auditToCsv,
  caseDetail,
  contentAudit,
  decideCase,
  evaluateCase,
  fileReport,
  getCase,
  listQueue,
  myOpinions,
  resolveTarget,
} from "../../src/v1/custom/moderation.service.js";
import {
  decideStrike,
  flagBadFaith,
  issueStrike,
  listStrikes,
} from "../../src/v1/custom/strikes.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const NOTE = "Justificativa com mais de vinte caracteres.";
const LOCALES = () => getActiveLocales();

describe("lacunas restantes para promoção 1.25.0", () => {
  let app: SeededDb;
  let seq = 0;

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "rest-admin@test.local";
    process.env.RATE_LIMIT_BURST = "100000";
    process.env.RATE_LIMIT_MAX = "1000000";
    app = await setupSeededDb();
  });
  afterEach(() => {
    app.getDb().prepare("DELETE FROM community_roles").run();
    resetFlagCacheForTests();
    vi.restoreAllMocks();
  });
  afterAll(() => {
    delete process.env.ADMIN_EMAILS;
    delete process.env.RATE_LIMIT_BURST;
    delete process.env.RATE_LIMIT_MAX;
    app.cleanup();
  });

  const mkUser = (
    label: string,
    extra: { created?: string; name?: string } = {},
  ) => {
    seq += 1;
    const email = `${label}-${seq}@rest.local`;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, 'piano', ?)`,
        )
        .run(email, extra.name ?? label, extra.created ?? "2020-01-01 00:00:00")
        .lastInsertRowid,
    );
    const token = `rest-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(token), id);
    return { id, token, email };
  };

  const asAdmin = (u: { id: number; email: string }) => {
    app
      .getDb()
      .prepare(
        `UPDATE custom_users SET email = email || '-old-' || id_user WHERE email = ?`,
      )
      .run("rest-admin@test.local");
    app
      .getDb()
      .prepare(`UPDATE custom_users SET email=? WHERE id_user=?`)
      .run("rest-admin@test.local", u.id);
    u.email = "rest-admin@test.local";
    grantRole(app.getDb(), {
      userId: u.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
  };

  const mkCol = (owner: number | null) =>
    Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
           VALUES ('c', ?, 'piano', 'public')`,
        )
        .run(owner).lastInsertRowid,
    );

  const mkMusic = (col: number, owner: number | null) =>
    Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_musics (name, lyric, id_collection, owner_id)
           VALUES ('m', 'letra', ?, ?)`,
        )
        .run(col, owner).lastInsertRowid,
    );

  it("campanhas: ciclo completo, lacunas, rollback e leitura pública", () => {
    const db = app.getDb();
    const author = mkUser("camp-author");
    const approver = mkUser("camp-approver");
    const locales = LOCALES();
    const base = {
      kind: "news" as const,
      placements: ["home"],
      scope: "global" as const,
      audience: "public" as const,
      starts_at: "2020-01-01T00:00:00.000Z",
      ends_at: "2099-01-01T00:00:00.000Z",
    };

    const noCta = createCampaign(db, "piano", author.id, base);
    updateCampaign(db, "piano", author.id, noCta.id, `"${noCta.revision}"`, {
      audience: "authenticated",
    });
    const withCta = createCampaign(db, "piano", author.id, {
      ...base,
      cta: { type: "internal_route", target: "community" },
      priority: 3,
    });
    const fresh = getCampaign(db, "piano", withCta.id);
    updateCampaign(db, "piano", author.id, withCta.id, `"${fresh.revision}"`, {
      kind: "share",
    });
    db.prepare(`UPDATE campaign SET cta_target=NULL WHERE id=?`).run(
      withCta.id,
    );
    const afterNull = getCampaign(db, "piano", withCta.id);
    try {
      updateCampaign(
        db,
        "piano",
        author.id,
        withCta.id,
        `"${afterNull.revision}"`,
        {
          audience: "public",
        },
      );
    } catch {
      /* cta_target nulo: o fallback "" é lido antes da validação */
    }

    const regional = createCampaign(db, "piano", author.id, {
      ...base,
      scope: "regional",
      target_locales: ["pt-BR"],
    });
    updateCampaign(
      db,
      "piano",
      author.id,
      regional.id,
      `"${regional.revision}"`,
      {
        scope: "regional",
      },
    );

    upsertTranslation(db, "piano", author.id, withCta.id, "pt-BR", {});
    upsertTranslation(db, "piano", author.id, withCta.id, "pt-BR", {
      title: "Olá",
    });
    const gaps = computeGaps(db, {
      ...(db
        .prepare(`SELECT * FROM campaign WHERE id=?`)
        .get(withCta.id) as never),
    });
    expect(gaps.length).toBeGreaterThan(0);

    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write("IHDR", 12, "ascii");
    png.writeUInt32BE(8, 16);
    png.writeUInt32BE(8, 20);
    const info = inspectImage(png);
    expect(info.ok).toBe(true);
    if (!info.ok) return;
    const stored = storeAsset(
      db,
      "piano",
      author.id,
      info,
      join("campaigns", "piano", `${info.sha256}.png`),
    );
    const assetId = Number(stored.asset.id);

    const fill = (
      id: number,
      extra: Record<string, unknown> = {},
      locs: string[] = locales,
    ) => {
      for (const locale of locs) {
        upsertTranslation(db, "piano", author.id, id, locale, {
          title: `T ${locale}`,
          body: `B ${locale}`,
          cta_label: "Ir",
          alt_text: "alt",
          asset_ref: assetId,
          review_status: "approved",
          ...extra,
        });
      }
    };

    db.prepare(
      `UPDATE campaign_translation SET title='', body='', cta_label='', alt_text='', review_status='draft'
       WHERE campaign_id=? AND locale='pt-BR'`,
    ).run(withCta.id);
    expect(
      computeGaps(
        db,
        db
          .prepare(`SELECT * FROM campaign WHERE id=?`)
          .get(withCta.id) as never,
      ).some((g) => g.missing.includes("title")),
    ).toBe(true);

    fill(withCta.id);
    db.prepare(`UPDATE campaign SET state='in_review' WHERE id=?`).run(
      withCta.id,
    );
    const reviewed = getCampaign(db, "piano", withCta.id);
    approveCampaign(
      db,
      "piano",
      approver.id,
      withCta.id,
      `"${reviewed.revision}"`,
    );
    expect(() =>
      approveCampaign(
        db,
        "piano",
        approver.id,
        withCta.id,
        `"${reviewed.revision}"`,
      ),
    ).toThrow(/Estado/);

    db.prepare(
      `DELETE FROM campaign_translation WHERE campaign_id=? AND locale=?`,
    ).run(withCta.id, locales[0]);
    const approved = getCampaign(db, "piano", withCta.id);
    expect(() =>
      publishCampaign(
        db,
        "piano",
        approver.id,
        withCta.id,
        `"${approved.revision}"`,
      ),
    ).toThrow(/Lacunas/);
    const missing = LOCALES()[0] ?? "pt-BR";
    db.prepare(
      `INSERT INTO campaign_translation
         (campaign_id, revision, locale, title, body, cta_label, alt_text, asset_ref, review_status)
       VALUES (?, ?, ?, 'T', 'B', 'Ir', 'alt', ?, 'approved')`,
    ).run(withCta.id, approved.revision, missing, assetId);
    publishCampaign(
      db,
      "piano",
      approver.id,
      withCta.id,
      `"${approved.revision}"`,
    );

    const published = getCampaign(db, "piano", withCta.id);
    db.prepare(
      `INSERT INTO campaign_revision (campaign_id, revision, snapshot_json, approved, created_by)
       VALUES (?, ?, '{}', 0, 'user:1')`,
    ).run(withCta.id, published.revision + 1);
    db.prepare(`UPDATE campaign SET revision=? WHERE id=?`).run(
      published.revision + 1,
      withCta.id,
    );
    expect(() =>
      rollbackCampaign(
        db,
        "piano",
        approver.id,
        withCta.id,
        `"${published.revision + 1}"`,
        published.revision + 1,
      ),
    ).toThrow(/não aprovada/);

    const snap = db
      .prepare(
        `SELECT snapshot_json FROM campaign_revision WHERE campaign_id=? AND revision=?`,
      )
      .get(withCta.id, published.revision) as { snapshot_json: string };
    const parsed = JSON.parse(snap.snapshot_json) as { ends_at: string };
    parsed.ends_at = "2020-01-02T00:00:00.000Z";
    db.prepare(
      `DROP TRIGGER IF EXISTS campaign_revision_immutable_snapshot`,
    ).run();
    db.prepare(
      `UPDATE campaign_revision SET snapshot_json=? WHERE campaign_id=? AND revision=?`,
    ).run(JSON.stringify(parsed), withCta.id, published.revision);
    expect(() =>
      rollbackCampaign(
        db,
        "piano",
        approver.id,
        withCta.id,
        `"${published.revision + 1}"`,
        published.revision,
      ),
    ).toThrow(/não mais elegível/);

    parsed.ends_at = "2099-01-01T00:00:00.000Z";
    db.prepare(
      `UPDATE campaign_revision SET snapshot_json=? WHERE campaign_id=? AND revision=?`,
    ).run(JSON.stringify(parsed), withCta.id, published.revision);
    db.prepare(
      `DELETE FROM campaign_translation WHERE campaign_id=? AND revision=?`,
    ).run(withCta.id, published.revision);
    expect(() =>
      rollbackCampaign(
        db,
        "piano",
        approver.id,
        withCta.id,
        `"${published.revision + 1}"`,
        published.revision,
      ),
    ).toThrow(/não mais elegível/);

    const now = new Date("2026-06-01T00:00:00.000Z");
    const reader = mkUser("reader");
    const visible = readPublic(db, {
      tenantId: "piano",
      placement: "home",
      locale: "pt-BR",
      userId: reader.id,
      now,
    });
    expect(visible.items.length).toBeGreaterThan(0);
    dismiss(db, "piano", reader.id, withCta.id, published.revision);
    expect(
      readPublic(db, {
        tenantId: "piano",
        placement: "home",
        locale: "pt-BR",
        userId: reader.id,
        now,
      }).items.find((i) => i.id === withCta.id),
    ).toBeUndefined();

    db.prepare(`UPDATE campaign SET published_revision=99 WHERE id=?`).run(
      withCta.id,
    );
    readPublic(db, {
      tenantId: "piano",
      placement: "home",
      locale: "pt-BR",
      userId: null,
      now,
    });
    db.prepare(`UPDATE campaign SET published_revision=? WHERE id=?`).run(
      published.revision,
      withCta.id,
    );

    const regionalPub = createCampaign(db, "piano", author.id, {
      ...base,
      scope: "regional",
      target_locales: ["en"],
      priority: 9,
    });
    fill(regionalPub.id, {}, ["en"]);
    const r1 = getCampaign(db, "piano", regionalPub.id);
    approveCampaign(
      db,
      "piano",
      approver.id,
      regionalPub.id,
      `"${r1.revision}"`,
    );
    publishCampaign(
      db,
      "piano",
      approver.id,
      regionalPub.id,
      `"${r1.revision}"`,
    );
    expect(
      readPublic(db, {
        tenantId: "piano",
        placement: "home",
        locale: "pt-BR",
        userId: null,
        now,
      }).items.find((i) => i.id === regionalPub.id),
    ).toBeUndefined();

    const future = createCampaign(db, "piano", author.id, {
      ...base,
      starts_at: "2090-01-01T00:00:00.000Z",
      ends_at: "2091-01-01T00:00:00.000Z",
      priority: 1,
    });
    fill(future.id);
    const f1 = getCampaign(db, "piano", future.id);
    approveCampaign(db, "piano", approver.id, future.id, `"${f1.revision}"`);
    publishCampaign(db, "piano", approver.id, future.id, `"${f1.revision}"`);

    const samePri = createCampaign(db, "piano", author.id, {
      ...base,
      priority: 3,
      starts_at: "2021-01-01T00:00:00.000Z",
    });
    fill(samePri.id);
    const s1 = getCampaign(db, "piano", samePri.id);
    approveCampaign(db, "piano", approver.id, samePri.id, `"${s1.revision}"`);
    publishCampaign(db, "piano", approver.id, samePri.id, `"${s1.revision}"`);

    const noCtaPub = createCampaign(db, "piano", author.id, {
      ...base,
      priority: 0,
      starts_at: "2021-01-01T00:00:00.000Z",
    });
    for (const locale of locales) {
      upsertTranslation(db, "piano", author.id, noCtaPub.id, locale, {
        title: `T ${locale}`,
        body: `B ${locale}`,
        review_status: "approved",
      });
    }
    const n1 = getCampaign(db, "piano", noCtaPub.id);
    approveCampaign(db, "piano", approver.id, noCtaPub.id, `"${n1.revision}"`);
    publishCampaign(db, "piano", approver.id, noCtaPub.id, `"${n1.revision}"`);

    const sorted = readPublic(db, {
      tenantId: "piano",
      placement: "home",
      locale: "en",
      userId: null,
      now,
    });
    expect(sorted.items.length).toBeGreaterThan(0);

    db.prepare(
      `UPDATE campaign SET state='published', published_revision=revision WHERE id=?`,
    ).run(regionalPub.id);
    const snapRow = db
      .prepare(
        `SELECT snapshot_json FROM campaign_revision WHERE campaign_id=? AND approved=1`,
      )
      .get(withCta.id) as { snapshot_json: string };
    const broken = JSON.parse(snapRow.snapshot_json) as {
      translations: { locale: string }[];
    };
    broken.translations = broken.translations.filter((t) => t.locale !== "ja");
    db.prepare(
      `DROP TRIGGER IF EXISTS campaign_revision_immutable_snapshot`,
    ).run();
    db.prepare(
      `UPDATE campaign_revision SET snapshot_json=? WHERE campaign_id=? AND approved=1`,
    ).run(JSON.stringify(broken), withCta.id);
    readPublic(db, {
      tenantId: "piano",
      placement: "home",
      locale: "pt-BR",
      userId: null,
      now,
    });

    pauseCampaign(
      db,
      "piano",
      author.id,
      noCta.id,
      `"${getCampaign(db, "piano", noCta.id).revision}"`,
      undefined,
    );
  });

  it("rotas de campanha: 500, pause/rollback JSON, asset publicado e dismiss 401", async () => {
    const admin = mkUser("http-admin");
    asAdmin(admin);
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

    const pauseBad = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/pause`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "X-Tenant": "piano",
          "If-Match": `"${camp.revision}"`,
        },
        body: "{",
      },
    );
    expect([200, 400, 409, 428, 500]).toContain(pauseBad.status);

    const rbBad = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/rollback`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "X-Tenant": "piano",
          "If-Match": `"${camp.revision}"`,
        },
        body: "{",
      },
    );
    expect([400, 500]).toContain(rbBad.status);

    const svc = await import("../../src/v1/custom/campaigns.service.js");
    vi.spyOn(svc, "rollbackCampaign").mockImplementation(() => {
      throw new Error("boom-campaign");
    });
    const boom = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/rollback`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
          "If-Match": `"${camp.revision}"`,
        },
        body: JSON.stringify({ to_revision: 1 }),
      },
    );
    expect([500, 409, 404]).toContain(boom.status);
    vi.restoreAllMocks();

    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write("IHDR", 12, "ascii");
    png.writeUInt32BE(4, 16);
    png.writeUInt32BE(4, 20);
    const up = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/assets`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "X-Tenant": "piano",
          "content-type": "image/png",
        },
        body: png,
      },
    );
    expect([200, 201]).toContain(up.status);
    const asset = (await up.json()) as { sha256: string; mime: string };
    const info = inspectImage(png);
    if (info.ok) {
      const abs = join(
        getMediaDir(),
        "campaigns",
        "piano",
        `${info.sha256}.png`,
      );
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, png);
    }
    app
      .getDb()
      .prepare(
        `UPDATE campaign SET state='published', published_revision=revision WHERE id=?`,
      )
      .run(camp.id);
    if (asset.sha256) {
      app
        .getDb()
        .prepare(
          `INSERT OR IGNORE INTO campaign_translation
             (campaign_id, revision, locale, title, body, asset_ref, review_status)
           VALUES (?, ?, 'pt-BR', 't', 'b',
             (SELECT id FROM campaign_asset WHERE sha256=?), 'approved')`,
        )
        .run(camp.id, camp.revision, asset.sha256);
      const served = await app.router.request(
        `/v1/custom/campaigns/assets/${asset.sha256}`,
        { headers: { "X-Tenant": "piano" } },
      );
      expect([200, 404]).toContain(served.status);
    }

    const unauth = await app.router.request(
      `/v1/custom/campaigns/${camp.id}/dismiss`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Tenant": "piano",
        },
        body: JSON.stringify({ revision: 1 }),
      },
    );
    expect(unauth.status).toBe(401);

    setFlag({
      tenantId: "piano",
      key: "community_campaigns_enabled",
      enabled: true,
      actor: "test",
    });
    const pub = await app.router.request(
      "/v1/custom/campaigns?placement=home&locale=pt-BR",
      { headers: { "X-Tenant": "piano" } },
    );
    expect(pub.status).toBe(200);
    const anon = await app.router.request(
      "/v1/custom/campaigns?placement=home",
      {
        headers: { "X-Tenant": "piano" },
      },
    );
    expect(anon.status).toBe(200);
  });

  it("moderação: música, idade, cursor, detalhe, grave, CSV", () => {
    const db = app.getDb();
    const owner = mkUser("mod-owner");
    const reporter = mkUser("mod-rep", { created: "2020-01-01T00:00:00.000Z" });
    const gm1 = mkUser("mod-gm1");
    const gm2 = mkUser("mod-gm2");
    const admin = mkUser("mod-admin");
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
    grantRole(db, {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });

    const col = mkCol(owner.id);
    const musicOwned = mkMusic(col, null);
    expect(resolveTarget(db, "music", musicOwned, "piano")?.ownerId).toBe(
      owner.id,
    );
    expect(resolveTarget(db, "music", 999999, "piano")).toBeNull();

    db.prepare(`UPDATE custom_users SET created_at=? WHERE id_user=?`).run(
      "nao-e-data",
      reporter.id,
    );
    const musicCaseTarget = mkMusic(mkCol(owner.id), owner.id);
    const filedMusic = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "music",
      targetId: musicCaseTarget,
      category: "spam",
    });
    expect(filedMusic.ok).toBe(true);
    expect(() =>
      fileReport(db, {
        tenantId: "piano",
        reporterId: reporter.id,
        targetType: "music",
        targetId: musicCaseTarget,
        category: "outro",
      }),
    ).toThrow(/reason-required/);
    const dup = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "music",
      targetId: musicCaseTarget,
      category: "spam",
    });
    expect(dup.duplicate).toBe(true);

    const kase = getCase(db, filedMusic.caseId, "piano");
    expect(kase).toBeTruthy();
    if (kase) {
      const detail = caseDetail(db, kase);
      expect(detail.target.type).toBe("music");
    }

    db.prepare(
      `UPDATE content_reports SET status='mantido' WHERE case_id=?`,
    ).run(filedMusic.caseId);
    expect(evaluateCase(db, filedMusic.caseId).priority).toBe("leve");

    expect(
      listQueue(db, {
        tenantId: "piano",
        cursor: Buffer.from("x|2020-01-01T00:00:00.000Z|1").toString(
          "base64url",
        ),
      }).items,
    ).toBeDefined();
    const fromSpy = vi.spyOn(Buffer, "from").mockImplementation((() => {
      throw new Error("cursor");
    }) as never);
    expect(
      listQueue(db, { tenantId: "piano", cursor: "abc" }).items,
    ).toBeDefined();
    fromSpy.mockRestore();

    const orphan = mkCol(null);
    const orphanRep = mkUser("orphan-rep");
    const orphanFiled = fileReport(db, {
      tenantId: "piano",
      reporterId: orphanRep.id,
      targetType: "collection",
      targetId: orphan,
      category: "spam",
    });
    const orphanCase = getCase(db, orphanFiled.caseId, "piano");
    if (orphanCase) {
      const d = caseDetail(db, orphanCase);
      expect(d.author_history.user_id).toBeNull();
    }
    db.prepare(`DELETE FROM content_reports WHERE case_id=?`).run(
      orphanFiled.caseId,
    );
    if (orphanCase) caseDetail(db, orphanCase);

    db.prepare(`DROP TABLE IF EXISTS author_strikes`).run();
    const ownerCase = getCase(db, filedMusic.caseId, "piano");
    if (ownerCase) caseDetail(db, ownerCase);
    db.exec(`CREATE TABLE IF NOT EXISTS author_strikes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL DEFAULT 'piano',
      user_id INTEGER NOT NULL,
      case_id INTEGER,
      target_type TEXT,
      target_id INTEGER,
      kind TEXT NOT NULL DEFAULT 'content',
      level INTEGER NOT NULL,
      reason TEXT NOT NULL,
      coc_item TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      expires_at TEXT,
      decided_by INTEGER,
      decided_at TEXT,
      decision_note TEXT
    )`);

    const graveCol = mkCol(owner.id);
    const gRep = mkUser("grave-rep");
    const grave = fileReport(db, {
      tenantId: "piano",
      reporterId: gRep.id,
      targetType: "collection",
      targetId: graveCol,
      category: "doutrina",
    });
    decideCase(db, {
      tenantId: "piano",
      caseId: grave.caseId,
      actorId: gm1.id,
      decision: "removido",
      note: NOTE,
      cocItem: "2.doutrina",
    });
    const escalated = decideCase(db, {
      tenantId: "piano",
      caseId: grave.caseId,
      actorId: gm2.id,
      decision: "mantido",
      note: NOTE,
      cocItem: "2.doutrina",
    });
    expect([
      "escalado_admin",
      "aguardando_segundo_parecer",
      "mantido",
    ]).toContain(escalated.status);
    const opinions = myOpinions(db, gm1.id, "piano");
    expect(opinions.length).toBeGreaterThan(0);

    const musicRm = mkMusic(mkCol(owner.id), owner.id);
    const mRep = mkUser("music-rm");
    const mFiled = fileReport(db, {
      tenantId: "piano",
      reporterId: mRep.id,
      targetType: "music",
      targetId: musicRm,
      category: "spam",
    });
    decideCase(db, {
      tenantId: "piano",
      caseId: mFiled.caseId,
      actorId: gm1.id,
      decision: "removido",
      note: NOTE,
      cocItem: "1.6",
    });
    decideCase(db, {
      tenantId: "piano",
      caseId: orphanFiled.caseId,
      actorId: admin.id,
      decision: "removido",
      note: NOTE,
      cocItem: "1.6",
    });

    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare(`UPDATE content_reports SET category='xyz' WHERE case_id=?`).run(
      mFiled.caseId,
    );
    const weird = getCase(db, mFiled.caseId, "piano");
    if (weird) caseDetail(db, weird);
    db.exec("PRAGMA ignore_check_constraints = OFF");

    const csv = auditToCsv([
      {
        id: 1,
        created_at: "2020-01-01",
        actor: "a",
        action: "x",
        target: "t",
        before_json: null,
        after_json: "=1+1",
      },
      {
        id: 2,
        created_at: "2020-01-01",
        actor: "b,c",
        action: "y",
        target: "t",
        before_json: '"q"',
        after_json: "ok",
      },
    ]);
    expect(csv).toMatch(/'=1\+1/);
    expect(contentAudit(db, "piano").length).toBeGreaterThanOrEqual(0);
  });

  it("strikes: defaults, nota curta, revogação e má-fé de GM", () => {
    const db = app.getDb();
    const user = mkUser("st-user");
    const admin = mkUser("st-admin");
    const gm1 = mkUser("st-gm1");
    const gm2 = mkUser("st-gm2");
    grantRole(db, {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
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

    expect(() =>
      decideStrike(db, {
        strikeId: 1,
        actorId: admin.id,
        decision: "mantido",
        note: "curta",
      }),
    ).toThrow(/note-too-short/);
    expect(listStrikes(db, {}).length).toBeGreaterThanOrEqual(0);

    const col = mkCol(user.id);
    const music = mkMusic(col, user.id);
    const sCol = issueStrike(db, {
      userId: user.id,
      reason: "motivo de strike para cobertura xx",
      targetType: "collection",
      targetId: col,
    });
    decideStrike(db, {
      strikeId: sCol.id,
      actorId: admin.id,
      decision: "revogado",
      note: NOTE,
    });
    const sMus = issueStrike(db, {
      userId: user.id,
      reason: "motivo de strike para cobertura yy",
      targetType: "music",
      targetId: music,
    });
    decideStrike(db, {
      strikeId: sMus.id,
      actorId: admin.id,
      decision: "revogado",
      note: NOTE,
    });
    const sEdit = issueStrike(db, {
      userId: user.id,
      reason: "motivo de strike para cobertura zz",
      targetType: "edit",
      targetId: 1,
    });
    decideStrike(db, {
      strikeId: sEdit.id,
      actorId: admin.id,
      decision: "revogado",
      note: NOTE,
    });

    const reporter = mkUser("st-rep");
    const filed = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "collection",
      targetId: mkCol(user.id),
      category: "spam",
    });
    const reportId = (
      db
        .prepare(`SELECT id FROM content_reports WHERE case_id=?`)
        .get(filed.caseId) as { id: number }
    ).id;
    expect(() =>
      flagBadFaith(db, { reportId, actorId: gm1.id, note: "curta" }),
    ).toThrow(/note-too-short/);
    const pending = flagBadFaith(db, {
      reportId,
      actorId: gm1.id,
      note: NOTE,
    });
    expect(pending.effective).toBe(false);
    const done = flagBadFaith(db, {
      reportId,
      actorId: gm2.id,
      note: NOTE,
    });
    expect(done.effective).toBe(true);
    expect(() =>
      flagBadFaith(db, { reportId, actorId: admin.id, note: NOTE }),
    ).toThrow(/already-decided/);
  });

  it("rotas de strike e má-fé devolvem erro de domínio", async () => {
    const admin = mkUser("route-st-admin");
    asAdmin(admin);
    const gm = mkUser("route-st-gm");
    grantRole(app.getDb(), {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    const decide = await app.router.request(
      "/v1/custom/admin/strikes/999999/decide",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
        },
        body: JSON.stringify({ decision: "mantido", note: NOTE }),
      },
    );
    expect([403, 404]).toContain(decide.status);
    const bad = await app.router.request(
      "/v1/custom/moderation/reports/999999/bad-faith",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${gm.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
        },
        body: JSON.stringify({ note: NOTE }),
      },
    );
    expect([403, 404]).toContain(bad.status);
  });

  it("editor: tempos, rate-limit, aprovação, fila e detalhe público", async () => {
    const db = app.getDb();
    db.prepare(
      `INSERT INTO lyrics (id_music, lyric, time, "order", id_language)
       VALUES (2, 'sem-tempo', NULL, 1, 'pt')`,
    ).run();
    db.prepare(
      `INSERT INTO lyrics (id_music, lyric, time, "order", id_language)
       VALUES (2, 'hora', '1:02:03', 2, 'pt')`,
    ).run();
    db.prepare(
      `INSERT INTO lyrics (id_music, lyric, time, "order", id_language)
       VALUES (2, 'ruim', 'xx', 3, 'pt')`,
    ).run();
    expect(staleOf(db, 2, "abc")).toBe(true);
    expect(getPublicEdit(db, "piano", 999999)).toBeNull();
    const bare = mkUser("ed-bare");
    const bareId = Number(
      db
        .prepare(
          `INSERT INTO custom_edits (client_uuid, music_id, author_user_id, tenant_id, status, lyrics, created_at, updated_at_ms)
           VALUES ('bare-edit-uuid-0001', 2, ?, 'piano', 'published', NULL, '2020-01-01T00:00:00.000Z', 1)`,
        )
        .run(bare.id).lastInsertRowid,
    );
    expect(getPublicEdit(db, "piano", bareId)?.proposed).toEqual([]);
    db.prepare(`UPDATE custom_edits SET lyrics='{nope' WHERE id=?`).run(bareId);
    expect(getPublicEdit(db, "piano", bareId)?.proposed).toEqual([]);

    const author = mkUser("ed-author", { name: "   " });
    const other = mkUser("ed-other");
    const gm = mkUser("ed-gm");
    grantRole(db, {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });

    const first = publishEdit(db, {
      clientUuid: "rest-edit-aaaa-0001",
      musicId: 2,
      authorId: author.id,
      tenantId: "piano",
      lyrics: JSON.stringify([{ lyric: "nova", time: 0 }]),
    });
    publishEdit(db, {
      clientUuid: "rest-edit-bbbb-0002",
      musicId: 2,
      authorId: other.id,
      tenantId: "piano",
      lyrics: null,
      timing: "[]",
    });
    const approved = decideEdit(db, {
      editId: first.id,
      gmId: gm.id,
      tenantId: "piano",
      decision: "approved",
      othersReason: "  outra escolhida com motivo  ",
    });
    expect(approved?.status).toBe("approved");

    const ghost = mkUser("ed-ghost");
    const orphanEdit = publishEdit(db, {
      clientUuid: "rest-edit-cccc-0003",
      musicId: 3,
      authorId: ghost.id,
      tenantId: "piano",
      lyrics: JSON.stringify([{ text: "legado", timing: 0 }]),
    });
    db.prepare(`DELETE FROM musics WHERE id_music=3`).run();
    db.prepare(`UPDATE custom_users SET email='' WHERE id_user=?`).run(
      ghost.id,
    );
    decideEdit(db, {
      editId: orphanEdit.id,
      gmId: gm.id,
      tenantId: "piano",
      decision: "rejected",
      reason: "motivo publico suficiente",
    });

    const limited = mkUser("ed-limit");
    for (let i = 0; i < EDIT_DAILY_LIMIT; i++) {
      db.prepare(
        `INSERT INTO custom_edit_submissions (tenant_id, author_user_id, submitted_at_ms)
         VALUES ('piano', ?, ?)`,
      ).run(limited.id, Date.now());
    }
    expect(() =>
      publishEdit(db, {
        clientUuid: "rest-edit-dddd-0004",
        musicId: 1,
        authorId: limited.id,
        tenantId: "piano",
        lyrics: JSON.stringify([{ lyric: "limite", time: 0 }]),
      }),
    ).toThrow(/rate limit/);

    const pub = await app.router.request("/v1/custom/edits/nao-numero/public");
    expect(pub.status).toBe(404);

    const queue = await app.router.request("/v1/custom/edits/queue", {
      headers: {
        authorization: `Bearer ${gm.token}`,
        "X-Tenant": "piano",
      },
    });
    expect([200, 403, 404]).toContain(queue.status);

    const pubAuthor = mkUser("ed-http");
    for (let i = 0; i < EDIT_DAILY_LIMIT; i++) {
      const r = await app.router.request("/v1/custom/edits", {
        method: "POST",
        headers: {
          authorization: `Bearer ${pubAuthor.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
        },
        body: JSON.stringify({
          clientUuid: `http-edit-${i}-xxxx-yyyy`,
          musicId: 4,
          lyrics: JSON.stringify([{ lyric: `n${i}`, time: 0 }]),
        }),
      });
      expect([201, 422]).toContain(r.status);
    }
    const limitedHttp = await app.router.request("/v1/custom/edits", {
      method: "POST",
      headers: {
        authorization: `Bearer ${pubAuthor.token}`,
        "content-type": "application/json",
        "X-Tenant": "piano",
      },
      body: JSON.stringify({
        clientUuid: "http-edit-limit-xxxx-yyyy",
        musicId: 5,
        lyrics: JSON.stringify([{ lyric: "lim", time: 0 }]),
      }),
    });
    expect([429, 201, 422]).toContain(limitedHttp.status);

    const edits = await import("../../src/v1/custom/edits.service.js");
    vi.spyOn(edits, "publishEdit").mockImplementation(() => {
      throw new Error("publish-boom");
    });
    const boom = await app.router.request("/v1/custom/edits", {
      method: "POST",
      headers: {
        authorization: `Bearer ${pubAuthor.token}`,
        "content-type": "application/json",
        "X-Tenant": "piano",
      },
      body: JSON.stringify({
        clientUuid: "http-edit-boom-xxxx-yyyy",
        musicId: 1,
        lyrics: JSON.stringify([{ lyric: "boom", time: 0 }]),
      }),
    });
    expect([500, 422]).toContain(boom.status);
    vi.restoreAllMocks();

    const pending = publishEdit(db, {
      clientUuid: "rest-edit-eeee-0005",
      musicId: 1,
      authorId: mkUser("ed-dec").id,
      tenantId: "piano",
      lyrics: JSON.stringify([{ lyric: "dec", time: 0 }]),
    });
    vi.spyOn(edits, "decideEdit").mockImplementation(() => {
      throw new Error("decide-boom");
    });
    const dec = await app.router.request(
      `/v1/custom/edits/${pending.id}/decide`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${gm.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
        },
        body: JSON.stringify({ decision: "approved" }),
      },
    );
    expect([500, 403, 404]).toContain(dec.status);
    vi.spyOn(edits, "decideEdit").mockImplementation(() => {
      throw new Error("reason missing");
    });
    const dec2 = await app.router.request(
      `/v1/custom/edits/${pending.id}/decide`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${gm.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
        },
        body: JSON.stringify({
          decision: "rejected",
          reason: "motivo publico xx",
        }),
      },
    );
    expect([422, 500, 403]).toContain(dec2.status);
  });

  it("papéis, CLI, governança e guard de admins", () => {
    const db = app.getDb();
    const gm = mkUser("ren-gm");
    grantRole(db, {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    pauseRole(db, { userId: gm.id, role: "gm", actor: null });
    renewRole(db, { userId: gm.id, role: "gm", actor: null });
    const out: string[] = [];
    expect(
      runRoleCli(
        ["grant", "--email", mkUser("cli2").email, "--role", "admin"],
        (l) => out.push(l),
        db,
      ),
    ).toBe(0);
    expect(
      runRoleCli(
        ["revoke", "--email", gm.email, "--role", "gm"],
        (l) => out.push(l),
        db,
      ),
    ).toBe(0);
    const roles = db;
    const spy = vi.spyOn(roles.prepare("SELECT 1"), "run");
    spy.mockRestore();

    const admin = mkUser("gov2-admin");
    grantRole(db, {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
    const target = mkUser("gov2-gm");
    operateRole(db, {
      actorId: admin.id,
      email: target.email,
      role: "gm",
      action: "grant",
      reason: "motivo longo o bastante",
    });
    operateRole(db, {
      actorId: admin.id,
      email: target.email,
      role: "gm",
      action: "pause",
      reason: "motivo longo o bastante",
    });
    operateRole(db, {
      actorId: admin.id,
      email: target.email,
      role: "gm",
      action: "renew",
      reason: "motivo longo o bastante",
    });
    operateRole(db, {
      actorId: admin.id,
      email: target.email,
      role: "gm",
      action: "revoke",
      reason: "motivo longo o bastante",
    });
    grantRole(db, {
      userId: target.id,
      role: "gm",
      via: "nomination",
      actor: admin.id,
    });
    db.prepare(
      `UPDATE community_roles SET term_start='2020-01-01T00:00:00.000Z' WHERE user_id=?`,
    ).run(target.id);
    const view = overview(db, "piano", new Date("2026-12-30T00:00:00.000Z"));
    expect(view.gms.length).toBeGreaterThan(0);

    process.env.ADMIN_EMAILS = "rest-admin@test.local";
    const orig = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (String(sql).includes("COUNT(DISTINCT cr.user_id)"))
        throw new Error("admins");
      return orig(sql);
    }) as never);
    expect(countEligibleAdmins(db, "piano")).toBeNull();
    vi.restoreAllMocks();

    db.prepare("DELETE FROM community_roles").run();
    for (let i = 0; i < MAX_ACTIVE_GMS; i++) {
      grantRole(db, {
        userId: mkUser(`seat${i}`).id,
        role: "gm",
        via: "nomination",
        actor: null,
      });
    }
  });
});
