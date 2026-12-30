import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("src/index.ts — recuperação de runs órfãos no boot", () => {
  afterEach(() => {
    vi.doUnmock("@hono/node-server");
    vi.doUnmock("../../src/v1/custom/sync-admin.service.js");
    vi.doUnmock("../../src/v1/custom/community-roles.service.js");
    vi.resetModules();
    delete process.env.DB_PATH;
  });

  it.each([
    ["reclassifica", 2],
    ["falha", -1],
  ])("órfãos: %s", async (_name, orphans) => {
    const tmp = mkdtempSync(join(tmpdir(), "index-orphans-"));
    process.env.DB_PATH = join(tmp, "catalog.db");
    const { register } = await import("prom-client");
    register.clear();
    vi.resetModules();
    const serve = vi.fn(() => ({ close: () => {}, on: () => {} }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("@hono/node-server", () => ({ serve }));
    vi.doMock("../../src/v1/custom/sync-admin.service.js", async () => ({
      ...(await vi.importActual("../../src/v1/custom/sync-admin.service.js")),
      recoverOrphanRuns: () => {
        if (orphans < 0) throw new Error("recover unavailable");
        return orphans;
      },
    }));
    try {
      await import("../../src/index.js");
      expect(serve).toHaveBeenCalledTimes(1);
      if (orphans < 0)
        expect(error).toHaveBeenCalledWith(
          "[sync] recuperação de órfãos falhou (não-fatal):",
          expect.any(Error),
        );
      else
        expect(log).toHaveBeenCalledWith(
          "[sync] runs órfãos re-classificados como failed: 2",
        );
      const { closeDb } = await import("../../src/db/connection.js");
      closeDb();
    } finally {
      log.mockRestore();
      error.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falha ao iniciar o job de mandato não impede o servidor", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "index-roles-"));
    process.env.DB_PATH = join(tmp, "catalog.db");
    const { register } = await import("prom-client");
    register.clear();
    vi.resetModules();
    const serve = vi.fn(() => ({ close: () => {}, on: () => {} }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("@hono/node-server", () => ({ serve }));
    vi.doMock("../../src/v1/custom/community-roles.service.js", async () => ({
      ...(await vi.importActual(
        "../../src/v1/custom/community-roles.service.js",
      )),
      startRoleExpiryJob: () => {
        throw new Error("roles unavailable");
      },
    }));
    try {
      await import("../../src/index.js");
      expect(serve).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(
        "[roles] job de mandato não iniciou (não-fatal):",
        expect.any(Error),
      );
      const { closeDb } = await import("../../src/db/connection.js");
      closeDb();
    } finally {
      log.mockRestore();
      error.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
