import type { Context } from "hono";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/lib/telemetry.js", () => ({ reportError: vi.fn() }));

import { createApp } from "../../src/app.js";
import { reportError } from "../../src/lib/telemetry.js";

afterEach(() => vi.restoreAllMocks());
it("erro sem rota registrada mantém resposta genérica e contexto unmatched", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const app = createApp();
  const handler = (
    app as unknown as { errorHandler: (err: Error, c: Context) => unknown }
  ).errorHandler;
  const json = vi.fn();
  handler!(new Error("sensitive database failure"), {
    req: { routePath: undefined, method: "GET" },
    json,
  } as unknown as Context);
  expect(json).toHaveBeenCalledWith({ error: "Internal Server Error" }, 500);
  expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
    route: "unmatched",
    method: "GET",
  });
});

it("QA D4: HTTPException 4xx (ex.: JSON malformado) mantém o status do cliente, sem 500 nem telemetria", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { HTTPException } = await import("hono/http-exception");
  const app = createApp();
  const handler = (
    app as unknown as { errorHandler: (err: Error, c: Context) => unknown }
  ).errorHandler;
  const json = vi.fn();
  vi.mocked(reportError).mockClear();
  handler!(new HTTPException(400, { message: "Malformed JSON in request body" }), {
    req: { routePath: "/v1/custom/edits", method: "POST" },
    json,
  } as unknown as Context);
  expect(json).toHaveBeenCalledWith({ error: "Malformed JSON in request body" }, 400);
  expect(reportError).not.toHaveBeenCalled();
});

it("QA D4: HTTPException 5xx continua genérica (não vaza a mensagem)", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { HTTPException } = await import("hono/http-exception");
  const app = createApp();
  const handler = (
    app as unknown as { errorHandler: (err: Error, c: Context) => unknown }
  ).errorHandler;
  const json = vi.fn();
  handler!(new HTTPException(500, { message: "db password is hunter2" }), {
    req: { routePath: "/x", method: "GET" },
    json,
  } as unknown as Context);
  expect(json).toHaveBeenCalledWith({ error: "Internal Server Error" }, 500);
});
