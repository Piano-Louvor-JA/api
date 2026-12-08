/**
 * Cobertura de member-auth.service: Firebase Admin e SMTP padrão (sem
 * override), classificação de user-not-found e propagação de erros.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAuth: vi.fn(),
  getFirebaseApp: vi.fn(async () => ({ name: "app-fake" })),
  sendEmail: vi.fn(async () => true),
}));

vi.mock("firebase-admin/auth", () => ({ getAuth: mocks.getAuth }));
vi.mock("../../src/v1/custom/firebase-auth.middleware.js", () => ({
  getFirebaseApp: mocks.getFirebaseApp,
}));
vi.mock("../../src/v1/custom/mail.service.js", () => ({
  sendEmail: mocks.sendEmail,
}));

import {
  createMemberAccountWithInvite,
  hasAuthUser,
  isUserNotFound,
  sendInviteEmail,
  setMemberAdminForTests,
  setMemberMailForTests,
} from "../../src/v1/custom/member-auth.service.js";

afterEach(() => {
  setMemberAdminForTests(null);
  setMemberMailForTests(null);
  vi.clearAllMocks();
});

describe("isUserNotFound", () => {
  it("reconhece code, mensagens do Firebase e rejeita o resto", () => {
    expect(
      isUserNotFound(
        Object.assign(new Error("x"), { code: "auth/user-not-found" }),
      ),
    ).toBe(true);
    expect(isUserNotFound(new Error("auth/user-not-found: x"))).toBe(true);
    expect(isUserNotFound(new Error("There is no user record for x"))).toBe(
      true,
    );
    expect(isUserNotFound(new Error("outro erro"))).toBe(false);
    expect(isUserNotFound("user-not-found")).toBe(false);
    expect(isUserNotFound(null)).toBe(false);
  });
});

describe("Firebase Admin padrão (sem override)", () => {
  it("hasAuthUser usa getAuth(app) e normaliza o e-mail", async () => {
    const getUserByEmail = vi.fn(async () => ({ uid: "u1" }));
    mocks.getAuth.mockReturnValue({ getUserByEmail });
    expect(await hasAuthUser("  Fulano@T.com ")).toBe(true);
    expect(mocks.getAuth).toHaveBeenCalledWith({ name: "app-fake" });
    expect(getUserByEmail).toHaveBeenCalledWith("fulano@t.com");
  });

  it("hasAuthUser: user-not-found → false; outro erro propaga", async () => {
    setMemberAdminForTests({
      getUserByEmail: async () => {
        throw Object.assign(new Error("nf"), { code: "auth/user-not-found" });
      },
      createUser: async () => ({ uid: "u" }),
      generatePasswordResetLink: async () => "l",
    });
    expect(await hasAuthUser("a@t.com")).toBe(false);
    setMemberAdminForTests({
      getUserByEmail: async () => {
        throw new Error("quota excedida");
      },
      createUser: async () => ({ uid: "u" }),
      generatePasswordResetLink: async () => "l",
    });
    await expect(hasAuthUser("a@t.com")).rejects.toThrow("quota excedida");
  });
});

describe("createMemberAccountWithInvite — erro inesperado do Firebase", () => {
  it("propaga o erro e não cria conta nem envia email", async () => {
    const createUser = vi.fn(async () => ({ uid: "u" }));
    setMemberAdminForTests({
      getUserByEmail: async () => {
        throw new Error("auth indisponível");
      },
      createUser,
      generatePasswordResetLink: async () => "l",
    });
    await expect(
      createMemberAccountWithInvite("a@t.com", "https://site.test"),
    ).rejects.toThrow("auth indisponível");
    expect(createUser).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

describe("sendInviteEmail com SMTP padrão", () => {
  it("delega a mail.service.sendEmail com o link no corpo", async () => {
    setMemberAdminForTests({
      getUserByEmail: async () => ({ uid: "u" }),
      createUser: async () => ({ uid: "u" }),
      generatePasswordResetLink: async (e) => `https://reset.test/${e}`,
    });
    mocks.sendEmail.mockResolvedValueOnce(false);
    const sent = await sendInviteEmail("a@t.com", "https://site.test");
    expect(sent).toBe(false);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html, text] = mocks.sendEmail.mock
      .calls[0] as unknown as string[];
    expect(to).toBe("a@t.com");
    expect(subject).toMatch(/Defina sua senha/);
    expect(html).toContain("https://reset.test/a@t.com");
    expect(html).toContain("https://site.test/minha-area");
    expect(text).toContain("https://reset.test/a@t.com");
  });
});
