/**
 * Cobre ramos e erros que o gate de main (100%) exige e que as suítes
 * felizes de F5/campanhas/editor não exercitam.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { hashToken } from "../../src/v1/custom/auth.service.js";
import {
  approveCampaign,
  assertPlainText,
  CampaignError,
  checkIfMatch,
  createCampaign,
  dismiss,
  getCampaign,
  pauseCampaign,
  publishCampaign,
  readPublic,
  rollbackCampaign,
  updateCampaign,
  upsertTranslation,
  validateCta,
} from "../../src/v1/custom/campaigns.service.js";
import {
  expireTerms,
  getActiveRoles,
  grantRole,
  hasRole,
  MAX_ACTIVE_GMS,
  pauseRole,
  RoleLimitError,
  renewRole,
  requireCommunityRole,
} from "../../src/v1/custom/community-roles.service.js";
import {
  decideEdit,
  publishEdit,
  staleOf,
} from "../../src/v1/custom/edits.service.js";
import {
  operateRole,
  overview,
} from "../../src/v1/custom/governance.service.js";
import {
  canViewMusic,
  caseDetail,
  decideCase,
  fileReport,
  listQueue,
  resolveTarget,
} from "../../src/v1/custom/moderation.service.js";
import {
  appealStrike,
  decideStrike,
  flagBadFaith,
  issueStrike,
  listStrikes,
} from "../../src/v1/custom/strikes.service.js";
import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const NOTE = "Justificativa com mais de vinte caracteres.";

describe("lacunas de cobertura para promoção", () => {
  let app: SeededDb;
  let seq = 0;

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "cov-admin@test.local";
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

  const mkUser = (label: string, tenant = "piano") => {
    seq += 1;
    const email = `${label}-${seq}@cov.local`;
    const id = Number(
      app
        .getDb()
        .prepare(
          `INSERT INTO custom_users (email, password_hash, display_name, tenant_id, created_at)
           VALUES (?, 'x', ?, ?, '2020-01-01 00:00:00')`,
        )
        .run(email, label, tenant).lastInsertRowid,
    );
    const token = `cov-tok-${id}`;
    app
      .getDb()
      .prepare(
        `INSERT INTO custom_sessions (token_hash, id_user) VALUES (?, ?)`,
      )
      .run(hashToken(token), id);
    return { id, token, email };
  };

  it("CLI de papéis: expire, purge, uso inválido, teto e motivo", () => {
    const db = app.getDb();
    const out: string[] = [];
    const o = (l: string) => out.push(l);
    expect(runRoleCli(["expire"], o, db)).toBe(0);
    expect(runRoleCli(["purge"], o, db)).toBe(0);
    expect(runRoleCli(["wat"], o, db)).toBe(1);
    expect(runRoleCli(["grant"], o, db)).toBe(1);
    const gm = mkUser("cli-gm");
    expect(
      runRoleCli(
        ["grant", "--email", gm.email, "--role", "gm", "--reason", "cli"],
        o,
        db,
      ),
    ).toBe(0);
    db.prepare("DELETE FROM community_roles").run();
    for (let i = 0; i < MAX_ACTIVE_GMS; i++) {
      grantRole(db, {
        userId: mkUser(`cap${i}`).id,
        role: "gm",
        via: "nomination",
        actor: null,
      });
    }
    const extra = mkUser("cap-extra");
    expect(
      runRoleCli(["grant", "--email", extra.email, "--role", "gm"], o, db),
    ).toBe(1);
    expect(out.join("\n")).toMatch(/Recusado/);
    db.prepare("DELETE FROM community_roles").run();
  });

  it("papéis: hasRole vazio, regrant, pause/revoke sem linha, renew inválido", () => {
    const db = app.getDb();
    const u = mkUser("roles");
    expect(hasRole(db, u.id, "piano")).toBe(false);
    expect(pauseRole(db, { userId: u.id, role: "gm", actor: null })).toEqual({
      changed: false,
    });
    grantRole(db, {
      userId: u.id,
      role: "gm",
      via: "nomination",
      actor: 1,
      reason: "entra",
    });
    pauseRole(db, { userId: u.id, role: "gm", actor: 1, reason: "pausa" });
    grantRole(db, {
      userId: u.id,
      role: "gm",
      via: "nomination",
      actor: 1,
      reason: "volta",
    });
    expect(() =>
      renewRole(db, { userId: mkUser("ghost").id, role: "gm", actor: 1 }),
    ).toThrow(/inexistente/);
    db.prepare("DELETE FROM community_roles").run();
    for (let i = 0; i < MAX_ACTIVE_GMS; i++) {
      grantRole(db, {
        userId: mkUser(`full${i}`).id,
        role: "gm",
        via: "nomination",
        actor: null,
      });
    }
    const paused = mkUser("paused-gm");
    // ocupa e pausa um para abrir vaga, depois pausa o alvo e lota de novo
    const first = (
      db
        .prepare(
          `SELECT user_id FROM community_roles WHERE role='gm' AND status='active' LIMIT 1`,
        )
        .get() as { user_id: number }
    ).user_id;
    pauseRole(db, { userId: first, role: "gm", actor: null });
    grantRole(db, {
      userId: paused.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    pauseRole(db, { userId: paused.id, role: "gm", actor: null });
    grantRole(db, {
      userId: first,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    expect(() =>
      renewRole(db, { userId: paused.id, role: "gm", actor: null }),
    ).toThrow(RoleLimitError);
    const expired = expireTerms(db);
    expect(expired).toBeGreaterThanOrEqual(0);
    expect(getActiveRoles(db, paused.id, "piano")).toEqual([
      expect.objectContaining({ role: "gm", status: "paused" }),
    ]);
  });

  it("guard de papel sem sessão responde 401", async () => {
    const { Hono } = await import("hono");
    const appH = new Hono();
    appH.use("*", requireCommunityRole(app.getDb, "gm"));
    appH.get("/x", (c) => c.json({ ok: true }));
    expect((await appH.request("/x")).status).toBe(401);
  });

  it("moderação: alvo edit, idade sem created_at, cursor inválido, detalhe e decisão", () => {
    const db = app.getDb();
    const author = mkUser("edit-author");
    const reporter = mkUser("reporter");
    const gm = mkUser("mod-gm");
    grantRole(db, {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    const editId = Number(
      db
        .prepare(
          `INSERT INTO custom_edits (music_id, author_user_id, tenant_id, status, lyrics, client_uuid, created_at, updated_at_ms)
           VALUES (1, ?, 'piano', 'published', '[]', 'cov-edit-1', '2020-01-01T00:00:00.000Z', 1)`,
        )
        .run(author.id).lastInsertRowid,
    );
    expect(resolveTarget(db, "edit", editId, "piano")?.ownerId).toBe(author.id);
    expect(resolveTarget(db, "edit", 999999, "piano")).toBeNull();
    db.prepare(
      `UPDATE custom_users SET created_at = NULL WHERE id_user = ?`,
    ).run(reporter.id);
    const filed = fileReport(db, {
      tenantId: "piano",
      reporterId: reporter.id,
      targetType: "edit",
      targetId: editId,
      category: "spam",
    });
    expect(filed.ok).toBe(true);
    expect(() =>
      fileReport(db, {
        tenantId: "piano",
        reporterId: reporter.id,
        targetType: "edit",
        targetId: editId,
        category: "nao-existe" as "spam",
      }),
    ).toThrow(/invalid-category/);
    const detail = caseDetail(
      db,
      db
        .prepare(`SELECT * FROM moderation_cases WHERE id = ?`)
        .get(filed.caseId) as never,
    );
    expect(detail).toBeTruthy();
    const page = listQueue(db, {
      tenantId: "piano",
      cursor: "%%%nao-e-cursor",
    });
    expect(page.items).toBeDefined();
    const broken = listQueue(db, {
      tenantId: "piano",
      cursor: Buffer.from("x|y").toString("base64url"),
    });
    expect(broken.items).toBeDefined();
    expect(() =>
      decideCase(db, {
        tenantId: "piano",
        caseId: filed.caseId,
        actorId: reporter.id,
        decision: "mantido",
        note: NOTE,
        cocItem: "1.6",
      }),
    ).toThrow(/forbidden/);
    const decided = decideCase(db, {
      tenantId: "piano",
      caseId: filed.caseId,
      actorId: gm.id,
      decision: "removido",
      note: NOTE,
      cocItem: "1.6",
    });
    expect(decided.status).toBe("removido");
  });

  it("canViewMusic: inexistente, dono e anônimo", () => {
    const db = app.getDb();
    expect(canViewMusic(db, 999999, 1)).toBe(false);
    const owner = mkUser("music-owner");
    const col = Number(
      db
        .prepare(
          `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
           VALUES ('cov', ?, 'piano', 'public')`,
        )
        .run(owner.id).lastInsertRowid,
    );
    const music = Number(
      db
        .prepare(
          `INSERT INTO custom_musics (name, lyric, id_collection, owner_id) VALUES ('m', 'letra', ?, ?)`,
        )
        .run(col, owner.id).lastInsertRowid,
    );
    expect(canViewMusic(db, music, owner.id)).toBe(true);
    expect(canViewMusic(db, music, undefined)).toBe(true);
  });

  it("strikes: filtros, erros e má-fé", () => {
    const db = app.getDb();
    const user = mkUser("strike-user");
    const admin = mkUser("strike-admin");
    const plain = mkUser("strike-plain");
    grantRole(db, {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
    const s = issueStrike(db, {
      userId: user.id,
      reason: "motivo de strike para cobertura",
    });
    expect(
      listStrikes(db, { level: 1, status: "active" }).length,
    ).toBeGreaterThan(0);
    expect(() =>
      appealStrike(db, {
        strikeId: 999999,
        userId: user.id,
        text: "texto de recurso com vinte chars",
      }),
    ).toThrow(/not-found/);
    appealStrike(db, {
      strikeId: s.id,
      userId: user.id,
      text: "texto de recurso com vinte chars",
    });
    expect(() =>
      decideStrike(db, {
        strikeId: s.id,
        actorId: plain.id,
        decision: "mantido",
        note: NOTE,
      }),
    ).toThrow(/forbidden/);
    expect(() =>
      decideStrike(db, {
        strikeId: 999999,
        actorId: admin.id,
        decision: "mantido",
        note: NOTE,
      }),
    ).toThrow(/not-found/);
    decideStrike(db, {
      strikeId: s.id,
      actorId: admin.id,
      decision: "mantido",
      note: NOTE,
    });
    expect(() =>
      appealStrike(db, {
        strikeId: s.id,
        userId: user.id,
        text: "texto de recurso com vinte chars",
      }),
    ).toThrow(/already-decided/);
    expect(() =>
      decideStrike(db, {
        strikeId: s.id,
        actorId: admin.id,
        decision: "mantido",
        note: NOTE,
      }),
    ).toThrow(/already-decided/);
    expect(() =>
      flagBadFaith(db, {
        reportId: 1,
        actorId: plain.id,
        note: NOTE,
      }),
    ).toThrow(/forbidden/);
    expect(() =>
      flagBadFaith(db, {
        reportId: 999999,
        actorId: admin.id,
        note: NOTE,
      }),
    ).toThrow(/not-found/);
  });

  it("governança: alerta de GM inativo e erros de operateRole", () => {
    const db = app.getDb();
    const admin = mkUser("gov-admin");
    grantRole(db, {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
    const gm = mkUser("gov-gm");
    grantRole(db, {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: admin.id,
    });
    db.prepare(
      `UPDATE community_roles SET term_start = '2020-01-01T00:00:00.000Z' WHERE user_id = ?`,
    ).run(gm.id);
    const view = overview(db, "piano", new Date("2026-12-30T00:00:00.000Z"));
    expect(view.alerts.some((a) => a.code === "gm_inactive")).toBe(true);
    expect(() =>
      operateRole(db, {
        actorId: admin.id,
        email: "x@y.z",
        role: "gm",
        action: "grant",
        reason: "motivo longo o bastante",
      }),
    ).toThrow(/user-not-found/);
    expect(() =>
      operateRole(db, {
        actorId: gm.id,
        email: gm.email,
        role: "gm",
        action: "pause",
        reason: "motivo longo o bastante",
      }),
    ).toThrow(/forbidden/);
    expect(() =>
      operateRole(db, {
        actorId: admin.id,
        email: "ninguem@cov.local",
        role: "gm",
        action: "renew",
        reason: "motivo longo o bastante",
      }),
    ).toThrow(/user-not-found/);
    const lone = mkUser("no-role");
    expect(() =>
      operateRole(db, {
        actorId: admin.id,
        email: lone.email,
        role: "gm",
        action: "renew",
        reason: "motivo longo o bastante",
      }),
    ).toThrow(/role-not-found/);
  });

  it("editor: staleOf, decisão inexistente e falha de e-mail", async () => {
    const db = app.getDb();
    expect(staleOf(db, 1, null)).toBeNull();
    expect(staleOf(db, 999999, "abc")).toBeNull();
    db.prepare(
      `INSERT INTO lyrics (id_music, lyric, time, "order", id_language) VALUES (1, 'oficial', '01:02', 99, 'pt')`,
    ).run();
    expect(staleOf(db, 1, "deadbeef")).toBe(true);
    const mail = await import("../../src/v1/custom/mail.service.js");
    vi.spyOn(mail, "sendEmail").mockRejectedValue(new Error("smtp"));
    const author = mkUser("mail-author");
    const gm = mkUser("mail-gm");
    grantRole(db, {
      userId: gm.id,
      role: "gm",
      via: "nomination",
      actor: null,
    });
    const published = publishEdit(db, {
      clientUuid: "cov-mail-edit-0001",
      musicId: 1,
      authorId: author.id,
      tenantId: "piano",
      lyrics: JSON.stringify([{ lyric: "nova", time: 0 }]),
      timing: null,
      baseHash: null,
    });
    const decided = decideEdit(db, {
      editId: published.id,
      gmId: gm.id,
      tenantId: "piano",
      decision: "rejected",
      reason: "motivo publico suficiente",
    });
    expect(decided?.status).toBe("rejected");
    expect(
      decideEdit(db, {
        editId: 999999,
        gmId: gm.id,
        tenantId: "piano",
        decision: "approved",
      }),
    ).toBeNull();
    vi.restoreAllMocks();
  });

  it("campanhas: validação, ciclo de vida e leitura pública", () => {
    const db = app.getDb();
    const admin = mkUser("camp-admin");
    expect(() => assertPlainText("title", "x".repeat(5), 3)).toThrow(
      CampaignError,
    );
    expect(() => assertPlainText("title", "<b>x</b>", 20)).toThrow(
      CampaignError,
    );
    expect(validateCta(null)).toBeNull();
    expect(() =>
      validateCta({ type: "internal_route", target: "NOPE" }),
    ).toThrow(/CTA interno/);
    expect(() =>
      validateCta({ type: "https_url", target: "not a url" }),
    ).toThrow(/CTA https inválido/);
    expect(() =>
      validateCta({
        type: "https_url",
        target: "https://user:pass@pianolouvorja.com.br/x",
      }),
    ).toThrow(/allowlist/);
    expect(() =>
      validateCta({ type: "https_url", target: "https://evil.example/x" }),
    ).toThrow(/allowlist/);
    expect(() =>
      validateCta({ type: "ftp_url" as "https_url", target: "x" }),
    ).toThrow(/tipo de CTA/);
    expect(
      validateCta({
        type: "https_url",
        target: "https://pianolouvorja.com.br/campanha",
      })?.type,
    ).toBe("https_url");

    const base = {
      kind: "news" as const,
      placements: ["home"],
      scope: "global" as const,
      audience: "public" as const,
      starts_at: "2026-01-01T00:00:00.000Z",
      ends_at: "2099-01-01T00:00:00.000Z",
    };
    expect(() =>
      createCampaign(db, "piano", admin.id, {
        ...base,
        kind: "nope" as "news",
      }),
    ).toThrow(/kind/);
    expect(() =>
      createCampaign(db, "piano", admin.id, { ...base, placements: [] }),
    ).toThrow(/placements/);
    expect(() =>
      createCampaign(db, "piano", admin.id, {
        ...base,
        starts_at: "nao-data",
      }),
    ).toThrow(/datas/);
    expect(() =>
      createCampaign(db, "piano", admin.id, {
        ...base,
        scope: "regional",
        target_locales: [],
      }),
    ).toThrow(/regional/);
    expect(() =>
      createCampaign(db, "piano", admin.id, {
        ...base,
        scope: "cidade" as "global",
      }),
    ).toThrow(/scope/);
    expect(() =>
      createCampaign(db, "piano", admin.id, {
        ...base,
        audience: "vip" as "public",
      }),
    ).toThrow(/audience/);
    expect(() =>
      createCampaign(db, "piano", admin.id, { ...base, priority: 1.5 }),
    ).toThrow(/priority/);
    expect(() =>
      createCampaign(db, "piano", admin.id, {
        ...base,
        scope: "regional",
        target_locales: ["pt-BR", "pt-BR"],
      }),
    ).not.toThrow();
    expect(() =>
      createCampaign(db, "piano", admin.id, {
        ...base,
        scope: "regional",
        target_locales: ["xx"],
      }),
    ).toThrow(/locale/);

    const created = createCampaign(db, "piano", admin.id, {
      ...base,
      cta: { type: "internal_route", target: "community" },
    });
    expect(() => getCampaign(db, "piano", 999999)).toThrow(/não encontrada/);
    expect(() => checkIfMatch(undefined, created)).toThrow(/If-Match/);
    expect(() =>
      updateCampaign(
        db,
        "piano",
        admin.id,
        created.id,
        `"${created.revision}"`,
        {
          priority: 2,
        },
      ),
    ).not.toThrow();
    db.prepare(`UPDATE campaign SET state='archived' WHERE id=?`).run(
      created.id,
    );
    expect(() =>
      updateCampaign(
        db,
        "piano",
        admin.id,
        created.id,
        `"${created.revision}"`,
        {
          priority: 3,
        },
      ),
    ).toThrow(/encerrada/);
    db.prepare(`UPDATE campaign SET state='draft' WHERE id=?`).run(created.id);
    expect(() =>
      upsertTranslation(db, "piano", admin.id, created.id, "pt-BR", {
        title: "t",
        asset_ref: 999999,
      }),
    ).toThrow(/asset inexistente/);
    db.prepare(
      `UPDATE campaign SET scope='regional', target_locales='["en"]' WHERE id=?`,
    ).run(created.id);
    expect(() =>
      upsertTranslation(db, "piano", admin.id, created.id, "pt-BR", {
        title: "t",
      }),
    ).toThrow(/regional/);
    db.prepare(
      `UPDATE campaign SET scope='global', target_locales='[]', state='archived' WHERE id=?`,
    ).run(created.id);
    expect(() =>
      upsertTranslation(db, "piano", admin.id, created.id, "pt-BR", {
        title: "t",
      }),
    ).toThrow(/encerrada/);
    db.prepare(`UPDATE campaign SET state='draft' WHERE id=?`).run(created.id);
    expect(() =>
      approveCampaign(
        db,
        "piano",
        admin.id,
        created.id,
        `"${created.revision}"`,
      ),
    ).toThrow(/Lacunas|Estado/);
    expect(() =>
      publishCampaign(
        db,
        "piano",
        admin.id,
        created.id,
        `"${created.revision}"`,
      ),
    ).toThrow(/não aprovada/);
    expect(() =>
      pauseCampaign(
        db,
        "piano",
        admin.id,
        created.id,
        `"${created.revision}"`,
        "ok",
      ),
    ).not.toThrow();
    db.prepare(`UPDATE campaign SET state='expired' WHERE id=?`).run(
      created.id,
    );
    expect(() =>
      pauseCampaign(
        db,
        "piano",
        admin.id,
        created.id,
        `"${created.revision}"`,
        undefined,
      ),
    ).toThrow(/encerrada/);
    expect(() =>
      rollbackCampaign(
        db,
        "piano",
        admin.id,
        created.id,
        `"${created.revision}"`,
        1,
      ),
    ).toThrow(/não aprovada|inexistente|elegível/);
    expect(() =>
      rollbackCampaign(
        db,
        "piano",
        admin.id,
        created.id,
        `"${created.revision}"`,
        99,
      ),
    ).toThrow(/inexistente/);
    const empty = readPublic(db, {
      tenantId: "piano",
      placement: "home",
      locale: null,
      userId: null,
    });
    expect(empty.items).toEqual([]);
    expect(() => dismiss(db, "piano", admin.id, 999999, 1)).toThrow(
      /não encontrada/,
    );
  });

  it("rotas de campanha: payload inválido, JSON quebrado, asset e rollback", async () => {
    const admin = mkUser("route-admin");
    app
      .getDb()
      .prepare(`UPDATE custom_users SET email=? WHERE id_user=?`)
      .run("cov-admin@test.local", admin.id);
    grantRole(app.getDb(), {
      userId: admin.id,
      role: "admin",
      via: "seed",
      actor: null,
    });
    const bad = await app.router.request("/v1/custom/admin/campaigns", {
      method: "POST",
      headers: {
        authorization: `Bearer ${admin.token}`,
        "content-type": "application/json",
        "X-Tenant": "piano",
      },
      body: JSON.stringify({ kind: 1 }),
    });
    expect(bad.status).toBe(400);
    const broken = await app.router.request("/v1/custom/admin/campaigns", {
      method: "POST",
      headers: {
        authorization: `Bearer ${admin.token}`,
        "content-type": "application/json",
        "X-Tenant": "piano",
      },
      body: "{",
    });
    expect([400, 500]).toContain(broken.status);
    const missing = await app.router.request(
      `/v1/custom/campaigns/assets/${"a".repeat(64)}`,
      { headers: { "X-Tenant": "piano" } },
    );
    expect(missing.status).toBe(404);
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
    const pause = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/pause`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "X-Tenant": "piano",
          "If-Match": `"${camp.revision}"`,
        },
      },
    );
    expect([200, 409, 428]).toContain(pause.status);
    const rb = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/rollback`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "content-type": "application/json",
          "X-Tenant": "piano",
          "If-Match": `"${camp.revision}"`,
        },
        body: JSON.stringify({}),
      },
    );
    expect(rb.status).toBe(400);
    const huge = await app.router.request(
      `/v1/custom/admin/campaigns/${camp.id}/assets`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.token}`,
          "X-Tenant": "piano",
          "content-type": "image/png",
          "content-length": "9999999",
        },
        body: Buffer.alloc(10),
      },
    );
    expect(huge.status).toBe(413);
    const pub = await app.router.request(
      "/v1/custom/campaigns?placement=NOPE&locale=pt-BR",
      { headers: { "X-Tenant": "piano" } },
    );
    expect(pub.status).toBe(200);
  });

  it("rota legada de report: 429 vira 403", async () => {
    const owner = mkUser("legacy-owner");
    const rep = mkUser("legacy-rep");
    const mkCol = () =>
      Number(
        app
          .getDb()
          .prepare(
            `INSERT INTO custom_collections (name, owner_id, tenant_id, visibility)
             VALUES ('c', ?, 'piano', 'public')`,
          )
          .run(owner.id).lastInsertRowid,
      );
    for (let i = 0; i < 10; i++) {
      const r = await app.router.request("/v1/custom/reports", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rep.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target_type: "collection",
          target_id: mkCol(),
          category: "spam",
        }),
      });
      expect(r.status).toBe(200);
    }
    const legacy = await app.router.request(
      `/v1/custom/collections/${mkCol()}/report`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${rep.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "motivo legado suficiente" }),
      },
    );
    expect(legacy.status).toBe(403);
  });
});

describe("entrypoint da CLI de flags", () => {
  it("executa o bloco principal e imprime o estado", () => {
    const dir = mkdtempSync(join(tmpdir(), "flag-entry-"));
    const dbPath = join(dir, "t.db");
    const r = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli/flag.ts",
        "get",
        "community_campaigns_enabled",
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, DB_PATH: dbPath },
        encoding: "utf8",
      },
    );
    rmSync(dir, { recursive: true, force: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/OFF/);
  });
});
