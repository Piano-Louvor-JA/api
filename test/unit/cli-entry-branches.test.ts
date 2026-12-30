import { afterEach, describe, it, vi } from "vitest";

describe("entrypoints de CLI com argv incompleto", () => {
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("community-role trata argv[1] ausente", async () => {
    const prev = process.argv[1];
    // @ts-expect-error ramo defensivo do entrypoint
    process.argv[1] = undefined;
    vi.resetModules();
    try {
      await import("../../src/cli/community-role.js");
    } finally {
      process.argv[1] = prev;
    }
  });
});
