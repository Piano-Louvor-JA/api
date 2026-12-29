import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { verifyIdTokenMock } = vi.hoisted(() => ({
  verifyIdTokenMock: vi.fn(),
}));

vi.mock("firebase-admin/app", () => ({
  initializeApp: vi.fn(() => ({})),
  cert: vi.fn(() => ({})),
}));

vi.mock("firebase-admin/auth", () => ({
  getAuth: vi.fn(() => ({
    verifyIdToken: verifyIdTokenMock,
  })),
}));

/**
 * F5 — GET /v1/custom/auth/me aceita ID token do Firebase.
 * O site usa esse token em useCommunityRoles; 401 nega /minha-area/gm etc.
 */
describe("GET /auth/me — sessão Firebase (F5)", () => {
  let app: SeededDb;
  let router: any;
  const JWT = "aaa.bbb.ccc";
  const UID_COMMON = "uid-f5-common";
  const UID_GM = "uid-f5-gm";
  const EMAIL_COMMON = "gm-f5@test.local";
  const EMAIL_GM = "admin-f5@test.local";

  beforeAll(async () => {
    app = await setupSeededDb();
    router = app.router;
    process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ project_id: "t" });
    verifyIdTokenMock.mockResolvedValue({
      uid: UID_COMMON,
      email: EMAIL_COMMON,
    });
  });

  afterAll(() => {
    delete process.env.FIREBASE_SERVICE_ACCOUNT;
    app.cleanup();
  });

  it("token Firebase válido, usuário sem papel → 200 com roles []", async () => {
    const db = app.getDb();
    const r = db
      .prepare(
        `INSERT INTO custom_users (email, password_hash, display_name, firebase_uid) VALUES (?, 'x', ?, ?)`,
      )
      .run(EMAIL_COMMON, "GM F5", UID_COMMON);
    const id = Number(r.lastInsertRowid);

    const res = await router.request("/v1/custom/auth/me", {
      headers: { authorization: `Bearer ${JWT}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user.id_user).toBe(id);
    expect(body.user.email).toBe(EMAIL_COMMON);
    expect(body.user.displayName).toBe("GM F5");
    expect(body.roles).toEqual([]);
  });

  it("token Firebase de usuário com gm ativo → 200 com roles [gm active]", async () => {
    const db = app.getDb();
    const r = db
      .prepare(
        `INSERT INTO custom_users (email, password_hash, display_name, firebase_uid) VALUES (?, 'x', ?, ?)`,
      )
      .run(EMAIL_GM, "Admin F5", UID_GM);
    const id = Number(r.lastInsertRowid);
    verifyIdTokenMock.mockResolvedValue({ uid: UID_GM, email: EMAIL_GM });
    db.prepare(
      `INSERT INTO community_roles (tenant_id, user_id, role, status, term_start, term_end, granted_via, created_at) VALUES ('piano', ?, 'gm', 'active', ?, NULL, 'nomination', ?)`,
    ).run(id, new Date().toISOString(), new Date().toISOString());

    const res = await router.request("/v1/custom/auth/me", {
      headers: { authorization: `Bearer ${JWT}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.roles).toEqual([
      { role: "gm", status: "active", term_end: null },
    ]);
  });

  it("token Firebase inválido → 401", async () => {
    verifyIdTokenMock.mockRejectedValue(new Error("invalid token"));

    const res = await router.request("/v1/custom/auth/me", {
      headers: { authorization: `Bearer ${JWT}` },
    });

    expect(res.status).toBe(401);
  });

  it("sem token → 401", async () => {
    const res = await router.request("/v1/custom/auth/me");

    expect(res.status).toBe(401);
  });
});
