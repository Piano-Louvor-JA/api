// T5: tickets convive com o app Firebase default já inicializado (401 em prod).
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getFirebaseApp } from "../../src/v1/custom/firebase-auth.middleware.js";
import { verifyToken } from "../../src/v1/tickets/tickets.auth.js";

vi.mock("firebase-admin/auth", () => ({
  getAuth: () => ({ verifyIdToken: async () => ({ uid: "u5" }) }),
}));

describe("tickets.auth com app Firebase compartilhado", () => {
  it("T5: verifyToken retorna o uid após getFirebaseApp", async () => {
    vi.stubEnv("TICKETS_AUTH_TEST_MODE", "");
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    vi.stubEnv(
      "FIREBASE_SERVICE_ACCOUNT",
      JSON.stringify({
        project_id: "demo",
        client_email: "t@demo.iam.gserviceaccount.com",
        private_key: privateKey,
      }),
    );
    await getFirebaseApp();
    await expect(verifyToken("a.b.c")).resolves.toBe("u5");
    vi.unstubAllEnvs();
  });
});
