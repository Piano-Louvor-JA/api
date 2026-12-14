import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { type SeededDb, setupSeededDb } from "../helpers/seeded-db.js";

const { registerUser } = await import("./helpers/custom-auth-helpers.js");

describe("cobertura residual 1.23.0 — sync", () => {
  let app: SeededDb;
  let token: string;
  let userId: number;

  const auth = () => ({
    authorization: `Bearer ${token}`,
    "user-agent": "piano-e2e/1.0",
    "content-type": "application/json",
  });

  beforeAll(async () => {
    app = await setupSeededDb();
    const user = registerUser("sync-rel@test.local", "SenhaForte1!");
    token = user.token;
    userId = user.id_user;
  });

  afterAll(() => app.cleanup());

  it("manifest trata nome nulo do catálogo como texto vazio", async () => {
    const { buildCatalogManifest } = await import(
      "../../src/v1/custom/sync.service.js"
    );
    app
      .getDb()
      .prepare("UPDATE musics SET name = NULL WHERE id_music = 1")
      .run();
    const manifest = buildCatalogManifest(app.getDb());
    expect(manifest.languages.pt.musics.count).toBeGreaterThan(0);
  });

  it("diff com since inclui item_errors quando um item falha", async () => {
    const { runSync } = await import("../../src/v1/custom/sync.service.js");
    app.getDb().exec(`
      CREATE TRIGGER trg_rel_boom
      BEFORE INSERT ON operator_state
      WHEN NEW.key = 'boom'
      BEGIN SELECT RAISE(ABORT, 'boom'); END;
    `);
    try {
      const result = runSync(userId, {
        collections: [],
        since: "0",
        operator_state: [
          {
            client_uuid: "rel-boom-0001",
            namespace: "prefs",
            key: "boom",
            value_json: "{}",
            updated_at: Date.now(),
          },
        ],
      });
      expect(result.item_errors?.[0]?.error).toBe("boom");
      expect(result.cursor).toBeDefined();
    } finally {
      app.getDb().exec("DROP TRIGGER trg_rel_boom");
    }
  });

  it("falha não-Error no apply vira item_errors com String(error)", async () => {
    const { runSync } = await import("../../src/v1/custom/sync.service.js");
    const db = app.getDb();
    const original = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = original(sql);
      if (String(sql).includes("INSERT INTO operator_state")) {
        stmt.run = (() => {
          throw "falha-texto";
        }) as typeof stmt.run;
      }
      return stmt;
    });
    try {
      const result = runSync(userId, {
        collections: [],
        operator_state: [
          {
            client_uuid: "rel-text-0001",
            namespace: "prefs",
            key: "k",
            value_json: "{}",
            updated_at: Date.now(),
          },
        ],
      });
      expect(result.item_errors?.[0]?.error).toBe("falha-texto");
    } finally {
      spy.mockRestore();
    }
  });

  it("erro não tratado no POST /sync responde 500 canônico", async () => {
    const sync = await import("../../src/v1/custom/sync.service.js");
    const spy = vi.spyOn(sync, "runSync").mockImplementation(() => {
      throw new Error("falha interna");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await app.router.request("/v1/custom/sync", {
        method: "POST",
        headers: auth(),
        body: JSON.stringify({ collections: [] }),
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Erro interno no sync" });
    } finally {
      spy.mockRestore();
      error.mockRestore();
    }
  });

  it("falha no manifest responde 500", async () => {
    const sync = await import("../../src/v1/custom/sync.service.js");
    const spy = vi
      .spyOn(sync, "buildCatalogManifest")
      .mockImplementation(() => {
        throw new Error("manifest");
      });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await app.router.request("/v1/custom/sync/catalog-manifest", {
        headers: auth(),
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Erro interno no manifest" });
    } finally {
      spy.mockRestore();
      error.mockRestore();
    }
  });
});
