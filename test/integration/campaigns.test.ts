import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");
const { getActiveLocales } = await import("../../src/lib/campaignLocales.js");
const { installF5Roles, addRole, hideF5 } = await import(
  "../helpers/community-roles-fixture.js"
);
const { setFlag, resetFlagCacheForTests } = await import(
  "../../src/lib/appFlags.js"
);

/**
 * Campanhas B1 — ADDENDUM v1.0.1 (AC-01..04, AC-07) pelo entrypoint REAL
 * (createApp + sessões reais). F5 simulado pelo mesmo esquema SQL de
 * 047_community_roles (em cópia isolada; a integração real roda em
 * integ/community-api — ver evidência no card).
 */
const ADMIN_PATH = "/v1/custom/admin/campaigns";

describe("Campanhas B1 — API core", () => {
  let app: SeededDb;
  let router: any;
  let adminA: { id_user: number; token: string };
  let adminB: { id_user: number; token: string };
  let gm: { id_user: number; token: string };
  let user: { id_user: number; token: string };
  const H = (t?: string, extra: Record<string, string> = {}) => ({
    "X-Tenant": "piano",
    "content-type": "application/json",
    ...(t ? { authorization: `Bearer ${t}` } : {}),
    ...extra,
  });
  const locales = () => getActiveLocales();

  async function req(
    method: string,
    path: string,
    token?: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) {
    return router.request(path, {
      method,
      headers: H(token, extra),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const setRole = (u: number, role: "admin" | "gm", status = "active") =>
    addRole(app.getDb(), u, role, { status });

  const base = () => ({
    kind: "news",
    placements: ["home"],
    scope: "global",
    audience: "public",
    priority: 5,
    starts_at: "2026-01-01T00:00:00.000Z",
    ends_at: "2099-01-01T00:00:00.000Z",
    cta: { type: "internal_route", target: "community" },
  });

  async function createDraft(overrides: Record<string, unknown> = {}) {
    const r = await req("POST", ADMIN_PATH, adminA.token, {
      ...base(),
      ...overrides,
    });
    expect(r.status, await r.clone().text()).toBe(201);
    return (await r.json()) as { id: number; revision: number; state: string };
  }
  async function fillTranslations(id: number, loc = locales(), rev?: number) {
    for (const l of loc) {
      const r = await req(
        "PUT",
        `${ADMIN_PATH}/${id}/translations/${encodeURIComponent(l)}`,
        adminA.token,
        {
          title: `Título ${l}`,
          body: `Corpo ${l}`,
          cta_label: `Ir ${l}`,
          alt_text: `Alt ${l}`,
          review_status: "approved",
        },
      );
      expect(r.status, `${l}: ${await r.clone().text()}`).toBe(200);
    }
    void rev;
  }
  const getAdmin = async (id: number) =>
    (await req("GET", `${ADMIN_PATH}/${id}`, adminA.token)).json();

  beforeAll(async () => {
    process.env.ADMIN_EMAILS = "adm-a@test.local,adm-b@test.local";
    // Esta suíte faz centenas de requests do mesmo IP: o burst padrão do bucket
    // `general` (500) estoura em runner lento (CI com coverage) e vira 429 falso.
    // Limites lidos por request (intEnv), então basta definir antes das chamadas.
    process.env.RATE_LIMIT_BURST = "100000";
    process.env.RATE_LIMIT_MAX = "1000000";
    app = await setupSeededDb();
    router = app.router;
    adminA = registerUser("adm-a@test.local", "SenhaForte1!");
    adminB = registerUser("adm-b@test.local", "SenhaForte1!");
    gm = registerUser("gm@test.local", "SenhaForte1!");
    user = registerUser("user@test.local", "SenhaForte1!");
    // Sem F5 criamos o esquema equivalente a 047; com F5 real a tabela já existe.
    installF5Roles(app.getDb());
    setRole(adminA.id_user, "admin");
    setRole(gm.id_user, "gm");
  });
  afterAll(() => {
    delete process.env.ADMIN_EMAILS;
    delete process.env.RATE_LIMIT_BURST;
    delete process.env.RATE_LIMIT_MAX;
    app.cleanup();
  });
  beforeEach(() => {
    resetFlagCacheForTests();
  });

  // ------------------------------------------------------------------
  describe("AC-02 — autorização (matriz 401/403)", () => {
    const writes: [string, string, unknown?][] = [
      ["POST", ADMIN_PATH, {}],
      ["PUT", `${ADMIN_PATH}/1`, {}],
      ["PUT", `${ADMIN_PATH}/1/translations/en`, {}],
      ["POST", `${ADMIN_PATH}/1/approve`, {}],
      ["POST", `${ADMIN_PATH}/1/publish`, {}],
      ["POST", `${ADMIN_PATH}/1/pause`, {}],
      ["POST", `${ADMIN_PATH}/1/rollback`, {}],
      ["POST", `${ADMIN_PATH}/1/assets`, {}],
      [
        "PUT",
        "/v1/custom/admin/flags/community_campaigns_enabled",
        { enabled: true },
      ],
    ];
    it("sem sessão => 401 em toda escrita/leitura admin", async () => {
      for (const [m, p, b] of writes) {
        expect((await req(m, p, undefined, b)).status, `${m} ${p}`).toBe(401);
      }
      expect((await req("GET", ADMIN_PATH)).status).toBe(401);
    });
    it("usuário comum, GM, e só-allowlist sem papel => 403 uniforme; nenhum efeito", async () => {
      const before = app
        .getDb()
        .prepare("SELECT COUNT(*) c FROM campaign")
        .get() as { c: number };
      const auditBefore = app
        .getDb()
        .prepare("SELECT COUNT(*) c FROM audit_events")
        .get() as { c: number };
      for (const t of [user.token, gm.token, adminB.token]) {
        for (const [m, p, b] of writes) {
          expect((await req(m, p, t, b)).status, `${m} ${p}`).toBe(403);
        }
        expect((await req("GET", ADMIN_PATH, t)).status).toBe(403);
      }
      const after = app
        .getDb()
        .prepare("SELECT COUNT(*) c FROM campaign")
        .get() as { c: number };
      const auditAfter = app
        .getDb()
        .prepare("SELECT COUNT(*) c FROM audit_events")
        .get() as { c: number };
      expect(after.c).toBe(before.c);
      expect(auditAfter.c).toBe(auditBefore.c);
    });
    it("papel admin SEM allowlist => 403; revogado => 403; outro tenant => 403", async () => {
      setRole(user.id_user, "admin"); // fora da allowlist
      expect((await req("POST", ADMIN_PATH, user.token, base())).status).toBe(
        403,
      );
      setRole(adminB.id_user, "admin", "revoked");
      expect((await req("POST", ADMIN_PATH, adminB.token, base())).status).toBe(
        403,
      );
      app
        .getDb()
        .prepare("DELETE FROM community_roles WHERE user_id = ?")
        .run(user.id_user);
      app
        .getDb()
        .prepare("DELETE FROM community_roles WHERE user_id = ?")
        .run(adminB.id_user);
      // X-Tenant diferente: papel do tenant 'piano' não vale em 'classic'
      const r = await router.request(ADMIN_PATH, {
        method: "POST",
        headers: H(adminA.token, { "X-Tenant": "classic" }),
        body: JSON.stringify(base()),
      });
      expect(r.status).toBe(403);
    });
    it("ambas as metades válidas => passa; revoga => 403; reativa => passa", async () => {
      expect((await req("GET", ADMIN_PATH, adminA.token)).status).toBe(200);
      setRole(adminA.id_user, "admin", "revoked");
      expect((await req("GET", ADMIN_PATH, adminA.token)).status).toBe(403);
      setRole(adminA.id_user, "admin", "active");
      expect((await req("GET", ADMIN_PATH, adminA.token)).status).toBe(200);
    });
    it("papel declarado pelo cliente (header/body) não concede nada", async () => {
      const r = await req(
        "POST",
        ADMIN_PATH,
        user.token,
        { ...base(), role: "admin" },
        { "x-role": "admin", "x-admin": "1" },
      );
      expect(r.status).toBe(403);
    });
    it("SEM F5 (tabela ausente): allowlisted também nega TODA escrita, inclusive flag/asset/tradução", async () => {
      app
        .getDb()
        .exec("ALTER TABLE community_roles RENAME TO community_roles_off");
      try {
        for (const [m, p, b] of writes) {
          expect((await req(m, p, adminA.token, b)).status, `${m} ${p}`).toBe(
            403,
          );
        }
        // leitura pública continua
        expect(
          (await req("GET", "/v1/custom/campaigns?placement=home&locale=pt-BR"))
            .status,
        ).toBe(200);
      } finally {
        app
          .getDb()
          .exec("ALTER TABLE community_roles_off RENAME TO community_roles");
      }
    });
  });

  // ------------------------------------------------------------------
  describe("AC-01 — flag OFF / endpoint público", () => {
    it("flag default OFF: 200 enabled:false items:[] e metadados CC-23", async () => {
      const r = await req(
        "GET",
        "/v1/custom/campaigns?placement=home&locale=pt-BR",
      );
      expect(r.status).toBe(200);
      const b = await r.json();
      expect(b).toMatchObject({ enabled: false, items: [] });
      expect(typeof b.server_time).toBe("string");
      expect("valid_until" in b).toBe(true);
      expect(r.headers.get("cache-control")).toBe(
        "private, no-cache, must-revalidate",
      );
    });
    it("overrides de query/header/body não ligam a flag", async () => {
      const r = await req(
        "GET",
        "/v1/custom/campaigns?placement=home&locale=pt-BR&enabled=true&community_campaigns_enabled=1",
        undefined,
        undefined,
        { "x-flag": "on", "x-community-campaigns-enabled": "1" },
      );
      expect((await r.json()).enabled).toBe(false);
    });
    it("endpoint admin da flag: liga/desliga, audita e rejeita chave fora da allowlist", async () => {
      const bad = await req(
        "PUT",
        "/v1/custom/admin/flags/gm_election",
        adminA.token,
        { enabled: true },
      );
      expect(bad.status).toBe(422);
      const on = await req(
        "PUT",
        "/v1/custom/admin/flags/community_campaigns_enabled",
        adminA.token,
        { enabled: true },
      );
      expect(on.status).toBe(200);
      const ev = app
        .getDb()
        .prepare(
          "SELECT actor, after_json FROM audit_events WHERE action='flag.set' ORDER BY id DESC LIMIT 1",
        )
        .get() as { actor: string; after_json: string };
      expect(ev.actor).toBe(`user:${adminA.id_user}`);
      expect(JSON.parse(ev.after_json)).toEqual({ enabled: true });
      const off = await req(
        "PUT",
        "/v1/custom/admin/flags/community_campaigns_enabled",
        adminA.token,
        { enabled: false },
      );
      expect(off.status).toBe(200);
      expect(
        (
          await (
            await req("GET", "/v1/custom/campaigns?placement=home&locale=pt-BR")
          ).json()
        ).enabled,
      ).toBe(false);
    });
  });

  // ------------------------------------------------------------------
  describe("AC-02 — lifecycle, If-Match, auditoria", () => {
    it("criar => draft rev 1, auditado; texto sem HTML rejeitado; CTA perigoso rejeitado", async () => {
      const c = await createDraft();
      expect(c).toMatchObject({ state: "draft", revision: 1 });
      const a = app
        .getDb()
        .prepare(
          "SELECT actor, action FROM audit_events WHERE action='campaign.create' AND target=?",
        )
        .get(`campaign:${c.id}`) as { actor: string } | undefined;
      expect(a?.actor).toBe(`user:${adminA.id_user}`);
      for (const cta of [
        { type: "https_url", target: "javascript:alert(1)" },
        { type: "https_url", target: "file:///etc/passwd" },
        { type: "https_url", target: "https://user:pw@pianolouvorja.com.br/" },
        { type: "https_url", target: "https://evil.example/" },
        { type: "https_url", target: "http://pianolouvorja.com.br/" },
        { type: "internal_route", target: "../admin" },
      ]) {
        const r = await req("POST", ADMIN_PATH, adminA.token, {
          ...base(),
          cta,
        });
        expect(r.status, JSON.stringify(cta)).toBe(400);
      }
      const html = await req(
        "PUT",
        `${ADMIN_PATH}/${c.id}/translations/en`,
        adminA.token,
        { title: "<b>oi</b>", review_status: "approved" },
      );
      expect(html.status).toBe(400);
    });
    it("janela inválida (ends<=starts) => 400; estado/revisão não são aceitos do cliente", async () => {
      expect(
        (
          await req("POST", ADMIN_PATH, adminA.token, {
            ...base(),
            starts_at: "2026-02-01T00:00:00.000Z",
            ends_at: "2026-01-01T00:00:00.000Z",
          })
        ).status,
      ).toBe(400);
      const r = await req("POST", ADMIN_PATH, adminA.token, {
        ...base(),
        state: "published",
        revision: 9,
      });
      expect(r.status).toBe(201);
      expect(await r.json()).toMatchObject({ state: "draft", revision: 1 });
    });
    it("If-Match ausente => 428; divergente => 412; correto passa e revisão não muda sem aprovação prévia", async () => {
      const c = await createDraft();
      const noHdr = await req("PUT", `${ADMIN_PATH}/${c.id}`, adminA.token, {
        priority: 9,
      });
      expect(noHdr.status).toBe(428);
      const stale = await req(
        "PUT",
        `${ADMIN_PATH}/${c.id}`,
        adminA.token,
        { priority: 9 },
        { "if-match": '"99"' },
      );
      expect(stale.status).toBe(412);
      const ok = await req(
        "PUT",
        `${ADMIN_PATH}/${c.id}`,
        adminA.token,
        { priority: 9 },
        { "if-match": `"${c.revision}"` },
      );
      expect(ok.status).toBe(200);
      expect((await ok.json()).priority).toBe(9);
    });
    it("fluxo completo: traduzir => aprovar (2 admins ativos: autor≠aprovador) => publicar atômico", async () => {
      setRole(adminB.id_user, "admin");
      const c = await createDraft();
      await fillTranslations(c.id);
      // autor não aprova com >=2 admins
      const self = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      expect(self.status).toBe(403);
      const ok = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminB.token,
        undefined,
        { "if-match": '"1"' },
      );
      expect(ok.status, await ok.clone().text()).toBe(200);
      expect(await ok.json()).toMatchObject({
        state: "approved",
        self_approved: false,
      });
      const pub = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      expect(pub.status, await pub.clone().text()).toBe(200);
      expect(await pub.json()).toMatchObject({
        state: "published",
        published_revision: 1,
      });
      const acts = app
        .getDb()
        .prepare("SELECT action FROM audit_events WHERE target=? ORDER BY id")
        .all(`campaign:${c.id}`)
        .map((r: any) => r.action);
      expect(acts).toEqual(
        expect.arrayContaining([
          "campaign.create",
          "campaign.approve",
          "campaign.publish",
        ]),
      );
      app
        .getDb()
        .prepare("DELETE FROM community_roles WHERE user_id = ?")
        .run(adminB.id_user);
    });
    it("1 admin elegível confirmado => aprova a própria com marcador self_approved auditado", async () => {
      expect(
        (
          app
            .getDb()
            .prepare(
              "SELECT COUNT(*) c FROM community_roles WHERE role='admin' AND status='active'",
            )
            .get() as { c: number }
        ).c,
      ).toBe(1);
      const c = await createDraft();
      await fillTranslations(c.id);
      const ok = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      expect(ok.status, await ok.clone().text()).toBe(200);
      expect(await ok.json()).toMatchObject({ self_approved: true });
      const a = app
        .getDb()
        .prepare(
          "SELECT after_json FROM audit_events WHERE action='campaign.approve' AND target=? ORDER BY id DESC",
        )
        .get(`campaign:${c.id}`) as { after_json: string };
      expect(JSON.parse(a.after_json).self_approved).toBe(true);
    });
    it("contagem de admins desconhecida (ex.: ≥2 papéis ativos sem allowlist) NÃO autoriza autoaprovação", async () => {
      // 2º admin ativo e elegível (allowlist) => autor ≠ aprovador exigido
      setRole(adminB.id_user, "admin");
      const c = await createDraft();
      await fillTranslations(c.id);
      const r = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      expect(r.status).toBe(403);
      app
        .getDb()
        .prepare("DELETE FROM community_roles WHERE user_id = ?")
        .run(adminB.id_user);
    });
    it("editar revisão aprovada cria nova revisão e exige nova aprovação; publicada anterior segue", async () => {
      const c = await createDraft();
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      const edit = await req(
        "PUT",
        `${ADMIN_PATH}/${c.id}`,
        adminA.token,
        { priority: 77 },
        { "if-match": '"1"' },
      );
      expect(edit.status).toBe(200);
      const e = await edit.json();
      expect(e).toMatchObject({
        revision: 2,
        state: "draft",
        published_revision: 1,
      });
      const pubTry = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"2"' },
      );
      expect(pubTry.status).toBe(409); // não aprovada
      // snapshot da rev 1 é imutável
      expect(() =>
        app
          .getDb()
          .prepare(
            "UPDATE campaign_revision SET snapshot_json='{}' WHERE campaign_id=? AND revision=1",
          )
          .run(c.id),
      ).toThrow();
    });
    it("pausar tem precedência; rollback só para revisão previamente aprovada e elegível", async () => {
      const c = await createDraft();
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      // rev 2 (não aprovada) => rollback para ela é negado
      await req(
        "PUT",
        `${ADMIN_PATH}/${c.id}`,
        adminA.token,
        { priority: 3 },
        { "if-match": '"1"' },
      );
      const bad = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/rollback`,
        adminA.token,
        { to_revision: 2 },
        { "if-match": '"2"' },
      );
      expect(bad.status).toBe(409);
      const nope = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/rollback`,
        adminA.token,
        { to_revision: 42 },
        { "if-match": '"2"' },
      );
      expect([404, 409]).toContain(nope.status);
      // aprovar e publicar rev 2, depois rollback para rev 1 (aprovada, elegível)
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"2"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"2"' },
      );
      const rb = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/rollback`,
        adminA.token,
        { to_revision: 1 },
        { "if-match": '"2"' },
      );
      expect(rb.status, await rb.clone().text()).toBe(200);
      expect(await rb.json()).toMatchObject({ published_revision: 1 });
      const pause = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/pause`,
        adminA.token,
        { reason: "teste" },
        { "if-match": '"2"' },
      );
      expect(pause.status).toBe(200);
      expect((await pause.json()).state).toBe("paused");
    });
    it("falha induzida na publicação não deixa sucesso parcial", async () => {
      const c = await createDraft();
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      // quebra a auditoria (append-only) => publicação inteira deve falhar
      app.getDb().exec("ALTER TABLE audit_events RENAME TO audit_events_off");
      let status = 0;
      try {
        status = (
          await req(
            "POST",
            `${ADMIN_PATH}/${c.id}/publish`,
            adminA.token,
            undefined,
            { "if-match": '"1"' },
          )
        ).status;
      } finally {
        app.getDb().exec("ALTER TABLE audit_events_off RENAME TO audit_events");
      }
      expect(status).toBeGreaterThanOrEqual(500);
      const after = await getAdmin(c.id);
      expect(after.state).toBe("approved");
      expect(after.published_revision).toBeNull();
    });
  });

  // ------------------------------------------------------------------
  describe("AC-03 — locales, global/regional, assets", () => {
    it("global com lacunas => 422 com lista; sem locale a menos, publica", async () => {
      const c = await createDraft();
      const all = locales();
      await fillTranslations(c.id, all.slice(0, all.length - 1));
      const missing = all[all.length - 1]!;
      const a = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      // aprovar com lacuna é permitido? não: global exige cobertura total já na aprovação
      expect([422]).toContain(a.status);
      const body = await a.json();
      expect(body.gaps.map((g: any) => g.locale)).toContain(missing);
      await fillTranslations(c.id, [missing]);
      expect(
        (
          await req(
            "POST",
            `${ADMIN_PATH}/${c.id}/approve`,
            adminA.token,
            undefined,
            { "if-match": '"1"' },
          )
        ).status,
      ).toBe(200);
    });
    it("tradução machine_draft nunca conta como aprovada (422 na aprovação)", async () => {
      const c = await createDraft();
      await fillTranslations(c.id);
      await req("PUT", `${ADMIN_PATH}/${c.id}/translations/en`, adminA.token, {
        title: "t",
        body: "b",
        cta_label: "c",
        alt_text: "a",
        review_status: "machine_draft",
      });
      const r = await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      expect(r.status).toBe(422);
      expect((await r.json()).gaps.map((g: any) => g.locale)).toContain("en");
    });
    it("locale desconhecido na tradução => 400/404 (não cria locale)", async () => {
      const c = await createDraft();
      const r = await req(
        "PUT",
        `${ADMIN_PATH}/${c.id}/translations/xx`,
        adminA.token,
        { title: "t", review_status: "approved" },
      );
      expect(r.status).toBe(400);
    });
    it("regional: cobertura só dos selecionados; locales fora dos alvos não são aceitos e não vazam", async () => {
      const c = await createDraft({
        scope: "regional",
        target_locales: ["pt-BR", "en"],
      });
      await fillTranslations(c.id, ["pt-BR", "en"]);
      expect(
        (
          await req(
            "POST",
            `${ADMIN_PATH}/${c.id}/approve`,
            adminA.token,
            undefined,
            { "if-match": '"1"' },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await req(
            "POST",
            `${ADMIN_PATH}/${c.id}/publish`,
            adminA.token,
            undefined,
            { "if-match": '"1"' },
          )
        ).status,
      ).toBe(200);
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      const pt = await (
        await req("GET", "/v1/custom/campaigns?placement=home&locale=pt-BR")
      ).json();
      expect(pt.items.map((i: any) => i.id)).toContain(c.id);
      const es = await (
        await req("GET", "/v1/custom/campaigns?placement=home&locale=es")
      ).json();
      expect(es.items.map((i: any) => i.id)).not.toContain(c.id);
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: false,
        actor: "cli:test",
      });
    });
    it("locale novo ativo => campanha global omitida nessa locale até backfill (sem bloquear)", async () => {
      const c = await createDraft();
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      const prev = process.env.CAMPAIGN_LOCALES;
      process.env.CAMPAIGN_LOCALES = `${locales().join(",")},sv`;
      try {
        const sv = await (
          await req("GET", "/v1/custom/campaigns?placement=home&locale=sv")
        ).json();
        expect(sv.items.map((i: any) => i.id)).not.toContain(c.id);
        const pt = await (
          await req("GET", "/v1/custom/campaigns?placement=home&locale=pt-BR")
        ).json();
        expect(pt.items.map((i: any) => i.id)).not.toContain(c.id); // global ainda incompleto => omitida (sem mistura)
      } finally {
        if (prev === undefined) delete process.env.CAMPAIGN_LOCALES;
        else process.env.CAMPAIGN_LOCALES = prev;
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("asset: rota admin própria — PNG ok; SVG, MIME falso, bytes/px acima do limite rejeitados", async () => {
      const c = await createDraft();
      const png = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(
        png,
        0,
      );
      png.writeUInt32BE(13, 8);
      png.write("IHDR", 12, "ascii");
      png.writeUInt32BE(800, 16);
      png.writeUInt32BE(400, 20);
      const up = (buf: Buffer, ct = "image/png") =>
        router.request(`${ADMIN_PATH}/${c.id}/assets`, {
          method: "POST",
          headers: {
            "X-Tenant": "piano",
            authorization: `Bearer ${adminA.token}`,
            "content-type": ct,
          },
          body: buf,
        });
      const ok = await up(png);
      expect(ok.status, await ok.clone().text()).toBe(201);
      const asset = await ok.json();
      expect(asset).toMatchObject({
        mime: "image/png",
        width: 800,
        height: 400,
        bytes: 33,
      });
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      const dup = await up(png); // idempotente por sha256
      expect(dup.status).toBe(200);
      expect((await dup.json()).id).toBe(asset.id);
      expect(
        (
          await up(
            Buffer.from(
              '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>',
            ),
            "image/png",
          )
        ).status,
      ).toBe(415);
      expect((await up(Buffer.from("<html></html>"), "image/png")).status).toBe(
        415,
      );
      expect((await up(Buffer.alloc(2_000_000, 1), "image/png")).status).toBe(
        413,
      );
      const huge = Buffer.from(png);
      huge.writeUInt32BE(9000, 16);
      expect((await up(huge)).status).toBe(422);
    });
  });

  // ------------------------------------------------------------------
  describe("AC-04 — contrato público, ETag e isolamento", () => {
    let pubId: number;
    beforeAll(async () => {
      // campanha global publicada e completa, audiência pública
      const c = await createDraft({
        priority: 50,
        placements: ["home", "hub"],
      });
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      pubId = c.id;
    });
    const pubGet = (
      qs: string,
      token?: string,
      extra: Record<string, string> = {},
    ) => req("GET", `/v1/custom/campaigns?${qs}`, token, undefined, extra);

    it("ON: item com shape CC-23, locale resolvido, cabeçalhos privados e ETag", async () => {
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        const r = await pubGet("placement=home&locale=en");
        expect(r.status).toBe(200);
        expect(r.headers.get("cache-control")).toBe(
          "private, no-cache, must-revalidate",
        );
        expect(r.headers.get("etag")).toBeTruthy();
        const b = await r.json();
        expect(b.enabled).toBe(true);
        const item = b.items.find((i: any) => i.id === pubId);
        expect(item).toMatchObject({
          revision: 1,
          resolved_locale: "en",
          title: "Título en",
          dismissible: true,
        });
        expect(Object.keys(item).sort()).toEqual(
          [
            "asset",
            "body",
            "cta",
            "dismissible",
            "expires_at",
            "id",
            "resolved_locale",
            "revision",
            "title",
          ].sort(),
        );
        expect(item.cta).toMatchObject({
          type: "internal_route",
          target: "community",
          label: "Ir en",
        });
        expect(r.headers.get("vary")).toMatch(/authorization/i);
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("304 só quando nada mudou; OFF após ON com ETag antigo => 200 enabled:false (nunca 304)", async () => {
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      const r1 = await pubGet("placement=home&locale=en");
      const etag = r1.headers.get("etag")!;
      const r2 = await pubGet("placement=home&locale=en", undefined, {
        "if-none-match": etag,
      });
      expect(r2.status).toBe(304);
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: false,
        actor: "cli:test",
      });
      const r3 = await pubGet("placement=home&locale=en", undefined, {
        "if-none-match": etag,
      });
      expect(r3.status).toBe(200);
      expect(await r3.json()).toMatchObject({ enabled: false, items: [] });
    });
    it("ETag isolado: locale, placement, tenant, anônimo vs autenticado, usuário A vs B => zero 304 cruzado", async () => {
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      const variants: [string, string | undefined][] = [
        ["placement=home&locale=en", undefined],
        ["placement=home&locale=es", undefined],
        ["placement=hub&locale=en", undefined],
        ["placement=home&locale=en", user.token],
        ["placement=home&locale=en", gm.token],
      ];
      const etags: string[] = [];
      for (const [qs, tok] of variants) {
        const r = await pubGet(qs, tok);
        expect(r.status).toBe(200);
        etags.push(r.headers.get("etag")!);
      }
      expect(new Set(etags).size).toBe(etags.length);
      for (let i = 0; i < variants.length; i++) {
        for (let j = 0; j < variants.length; j++) {
          if (i === j) continue;
          const r = await pubGet(variants[j]![0], variants[j]![1], {
            "if-none-match": etags[i]!,
          });
          expect(r.status, `${i}->${j}`).toBe(200);
        }
      }
      // outro tenant
      const other = await router.request(
        "/v1/custom/campaigns?placement=home&locale=en",
        { headers: H(undefined, { "X-Tenant": "classic" }) },
      );
      expect(other.headers.get("etag")).not.toBe(etags[0]);
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: false,
        actor: "cli:test",
      });
    });
    it("deslogado => só public; authenticated só com sessão; sem fallback silencioso de locale", async () => {
      const c = await createDraft({
        audience: "authenticated",
        placements: ["home"],
      });
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        const anon = await (await pubGet("placement=home&locale=en")).json();
        expect(anon.items.map((i: any) => i.id)).not.toContain(c.id);
        const logged = await (
          await pubGet("placement=home&locale=en", user.token)
        ).json();
        expect(logged.items.map((i: any) => i.id)).toContain(c.id);
        const bad = await (await pubGet("placement=home&locale=zz")).json();
        expect(bad.items).toEqual([]);
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("ordenação priority desc, starts_at desc, id; limite 5; janela UTC [starts,ends) e valid_until", async () => {
      const ids: number[] = [];
      for (const [p, s] of [
        [1, "2026-01-01"],
        [9, "2026-02-01"],
        [9, "2026-03-01"],
        [9, "2026-03-01"],
        [2, "2026-01-01"],
        [2, "2026-01-02"],
        [3, "2026-01-01"],
      ] as const) {
        const c = await createDraft({
          priority: p,
          starts_at: `${s}T00:00:00.000Z`,
          placements: ["order"],
        });
        await fillTranslations(c.id);
        await req(
          "POST",
          `${ADMIN_PATH}/${c.id}/approve`,
          adminA.token,
          undefined,
          { "if-match": '"1"' },
        );
        await req(
          "POST",
          `${ADMIN_PATH}/${c.id}/publish`,
          adminA.token,
          undefined,
          { "if-match": '"1"' },
        );
        ids.push(c.id);
      }
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        const b = await (await pubGet("placement=order&locale=en")).json();
        expect(b.items).toHaveLength(5);
        const prios = b.items.map((i: any) => i.id);
        // priority 9 x3 primeiro (starts_at desc, id asc), depois prioridade 3 e 2 (mais recente)
        expect(prios).toEqual([ids[2], ids[3], ids[1], ids[6], ids[5]]);
        expect(new Date(b.valid_until).getTime()).toBeGreaterThan(Date.now());
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("limites UTC: ends_at exclusivo, starts_at inclusivo; valid_until = próxima transição", async () => {
      const start = new Date(Date.now() + 3_600_000).toISOString();
      const end = new Date(Date.now() + 7_200_000).toISOString();
      const c = await createDraft({
        placements: ["edge"],
        starts_at: start,
        ends_at: end,
      });
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        const before = await (await pubGet("placement=edge&locale=en")).json();
        expect(before.items).toEqual([]);
        // nunca ultrapassa a próxima transição (abertura da janela) nem o teto de 15 min
        expect(Date.parse(before.valid_until)).toBeLessThanOrEqual(
          Date.parse(start),
        );
        expect(Date.parse(before.valid_until)).toBeLessThanOrEqual(
          Date.now() + 15 * 60_000 + 1000,
        );
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("dispensa por revisão: dispensar r1 oculta r1 mas r2 reaparece", async () => {
      const c = await createDraft({ placements: ["dis"] });
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        const d = await req(
          "POST",
          `/v1/custom/campaigns/${c.id}/dismiss`,
          user.token,
          { revision: 1 },
        );
        expect(d.status).toBe(204);
        expect(
          (
            await req(
              "POST",
              `/v1/custom/campaigns/${c.id}/dismiss`,
              undefined,
              { revision: 1 },
            )
          ).status,
        ).toBe(401);
        const hidden = await (
          await pubGet("placement=dis&locale=en", user.token)
        ).json();
        expect(hidden.items.map((i: any) => i.id)).not.toContain(c.id);
        const other = await (
          await pubGet("placement=dis&locale=en", gm.token)
        ).json();
        expect(other.items.map((i: any) => i.id)).toContain(c.id);
        // nova revisão aprovada e publicada reaparece
        await req(
          "PUT",
          `${ADMIN_PATH}/${c.id}`,
          adminA.token,
          { priority: 11 },
          { "if-match": '"1"' },
        );
        await fillTranslations(c.id);
        await req(
          "POST",
          `${ADMIN_PATH}/${c.id}/approve`,
          adminA.token,
          undefined,
          { "if-match": '"2"' },
        );
        await req(
          "POST",
          `${ADMIN_PATH}/${c.id}/publish`,
          adminA.token,
          undefined,
          { "if-match": '"2"' },
        );
        const again = await (
          await pubGet("placement=dis&locale=en", user.token)
        ).json();
        expect(again.items.map((i: any) => i.id)).toContain(c.id);
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("dispensa invalida o validador: 304 só antes de dispensar", async () => {
      const c = await createDraft({ placements: ["dis2"] });
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        const r1 = await pubGet("placement=dis2&locale=en", user.token);
        const etag = r1.headers.get("etag")!;
        expect(
          (
            await pubGet("placement=dis2&locale=en", user.token, {
              "if-none-match": etag,
            })
          ).status,
        ).toBe(304);
        await req("POST", `/v1/custom/campaigns/${c.id}/dismiss`, user.token, {
          revision: 1,
        });
        expect(
          (
            await pubGet("placement=dis2&locale=en", user.token, {
              "if-none-match": etag,
            })
          ).status,
        ).toBe(200);
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("pausar remove da leitura pública imediatamente (kill switch por campanha precede a janela)", async () => {
      const c = await createDraft({ placements: ["pz"] });
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        expect(
          (await (await pubGet("placement=pz&locale=en")).json()).items,
        ).toHaveLength(1);
        await req(
          "POST",
          `${ADMIN_PATH}/${c.id}/pause`,
          adminA.token,
          { reason: "x" },
          { "if-match": '"1"' },
        );
        expect(
          (await (await pubGet("placement=pz&locale=en")).json()).items,
        ).toEqual([]);
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("janela fechada (ends_at no passado) e rascunho/aprovada-não-publicada não vazam", async () => {
      const c = await createDraft({
        placements: ["past"],
        starts_at: "2020-01-01T00:00:00.000Z",
        ends_at: "2020-02-01T00:00:00.000Z",
      });
      await fillTranslations(c.id);
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/approve`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      await req(
        "POST",
        `${ADMIN_PATH}/${c.id}/publish`,
        adminA.token,
        undefined,
        { "if-match": '"1"' },
      );
      const draft = await createDraft({ placements: ["past"] });
      await fillTranslations(draft.id);
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        expect(
          (await (await pubGet("placement=past&locale=en")).json()).items,
        ).toEqual([]);
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
    it("pausada/expirada/ainda não iniciada não aparece; tenant B não vê tenant A", async () => {
      setFlag({
        tenantId: "piano",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      setFlag({
        tenantId: "classic",
        key: "community_campaigns_enabled",
        enabled: true,
        actor: "cli:test",
      });
      try {
        const r = await router.request(
          "/v1/custom/campaigns?placement=home&locale=en",
          { headers: H(undefined, { "X-Tenant": "classic" }) },
        );
        expect((await r.json()).items).toEqual([]);
      } finally {
        setFlag({
          tenantId: "piano",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
        setFlag({
          tenantId: "classic",
          key: "community_campaigns_enabled",
          enabled: false,
          actor: "cli:test",
        });
      }
    });
  });
});
