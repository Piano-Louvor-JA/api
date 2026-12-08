/**
 * Cobertura de structuredLog (níveis, trace id inválido) e do middleware
 * traceRequest (erro lançado por next, contexto sem res).
 * Registra UM tracer provider global (nunca trace.disable()).
 */
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { Context } from "hono";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { currentTraceIds, logJson } from "../../src/lib/structuredLog.js";
import { traceRequest } from "../../src/middleware/trace.js";

const exporter = new InMemorySpanExporter();
let provider: TracerProvider;

beforeAll(() => {
  provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  trace.setGlobalTracerProvider(provider);
  const cm = new AsyncLocalStorageContextManager();
  cm.enable();
  context.setGlobalContextManager(cm);
});

afterAll(async () => {
  await provider.shutdown();
});

beforeEach(() => exporter.reset());
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.OTEL_SERVICE_NAME;
  delete process.env.TELEMETRY_DISABLED;
});

describe("structuredLog", () => {
  it("logJson usa console.warn para warn e console.log para info/debug", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    logJson("warn", "aviso", { a: 1 });
    logJson("debug", "dbg");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0]?.[0] as string)).toMatchObject({
      level: "warn",
      msg: "aviso",
      a: 1,
    });
    expect(JSON.parse(log.mock.calls[0]?.[0] as string).level).toBe("debug");
  });

  it("logJson usa OTEL_SERVICE_NAME e inclui trace_id/span_id do span ativo", () => {
    process.env.OTEL_SERVICE_NAME = "svc-log";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const span = trace.getTracer("t").startSpan("s");
    context.with(trace.setSpan(context.active(), span), () =>
      logJson("info", "dentro"),
    );
    span.end();
    const rec = JSON.parse(log.mock.calls[0]?.[0] as string);
    expect(rec.service).toBe("svc-log");
    expect(rec.trace_id).toBe(span.spanContext().traceId);
    expect(rec.span_id).toBe(span.spanContext().spanId);
  });

  it("currentTraceIds ignora span com trace id zerado", () => {
    const invalid = trace.wrapSpanContext({
      traceId: "0".repeat(32),
      spanId: "0".repeat(16),
      traceFlags: 0,
    });
    const ids = context.with(trace.setSpan(context.active(), invalid), () =>
      currentTraceIds(),
    );
    expect(ids).toEqual({});
  });

  it("currentTraceIds ignora span sem traceId", () => {
    const fake = trace.wrapSpanContext({
      traceId: "",
      spanId: "",
      traceFlags: 0,
    });
    const ids = context.with(trace.setSpan(context.active(), fake), () =>
      currentTraceIds(),
    );
    expect(ids).toEqual({});
  });

  it("logJson nunca lança (campo não serializável)", () => {
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(() => logJson("info", "x", { circ })).not.toThrow();
  });
});

function fakeCtx(res?: unknown): Context {
  return {
    req: { method: "GET", path: "/x", routePath: "/*" },
    res,
  } as unknown as Context;
}

describe("traceRequest — caminhos diretos", () => {
  it("next lança: span handler e raiz ficam com ERROR, log level=error e erro repropagado", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error("falha-next");
    await expect(
      traceRequest(fakeCtx(), async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    const spans = exporter.getFinishedSpans();
    const handler = spans.find((s) => s.name.startsWith("handler "));
    const root = spans.find((s) => s.name === "GET /x");
    expect(handler?.status.code).toBe(2);
    expect(handler?.status.message).toContain("falha-next");
    expect(handler?.events.some((e) => e.name === "exception")).toBe(true);
    expect(root?.status.code).toBe(2);
    expect(root?.status.message).toContain("falha-next");
    expect(root?.events.some((e) => e.name === "exception")).toBe(true);
    const rec = JSON.parse(errSpy.mock.calls.at(-1)?.[0] as string);
    expect(rec).toMatchObject({
      level: "error",
      msg: "http_request",
      status: 500, // c.res indefinido → 500 no log
    });
    expect(rec.trace_id).toBe(root?.spanContext().traceId);
  });

  it("sem c.res: status assumido 200 no span, sem header e log com status 500 de fallback", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await traceRequest(fakeCtx(), async () => undefined);
    expect(result).toBeUndefined();
    const root = exporter.getFinishedSpans().find((s) => s.name === "GET /x");
    expect(root?.attributes["http.response.status_code"]).toBe(200);
    const rec = JSON.parse(log.mock.calls.at(-1)?.[0] as string);
    expect(rec.status).toBe(500);
    expect(rec.level).toBe("info");
  });

  it("status >= 500 marca o span raiz como ERROR e loga level=error", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = new Response("x", { status: 503 });
    await traceRequest(fakeCtx(res), async () => undefined);
    const root = exporter.getFinishedSpans().find((s) => s.name === "GET /x");
    expect(root?.status.code).toBe(2);
    expect(res.headers.get("x-trace-id")).toBe(root?.spanContext().traceId);
    expect(JSON.parse(errSpy.mock.calls.at(-1)?.[0] as string).status).toBe(
      503,
    );
  });

  it("header x-trace-id imutável é engolido (best-effort)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const res = Response.redirect("http://localhost/y", 302); // headers imutáveis
    await expect(
      traceRequest(fakeCtx(res), async () => undefined),
    ).resolves.toBeUndefined();
  });

  it("TELEMETRY_DISABLED=true suprime o log do request", async () => {
    process.env.TELEMETRY_DISABLED = "true";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await traceRequest(fakeCtx(new Response("ok")), async () => undefined);
    expect(log).not.toHaveBeenCalled();
  });

  it("usa routePath resolvido como nome do span quando diferente de /*", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const c = {
      req: { method: "GET", path: "/items/7", routePath: "/items/:id" },
      res: new Response("ok"),
    } as unknown as Context;
    await traceRequest(c, async () => undefined);
    expect(
      exporter.getFinishedSpans().some((s) => s.name === "GET /items/:id"),
    ).toBe(true);
  });

  it("tracer non-recording (trace id zerado): sem header e log sem trace_id", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const invalid = trace.wrapSpanContext({
      traceId: "0".repeat(32),
      spanId: "0".repeat(16),
      traceFlags: 0,
    });
    vi.spyOn(trace, "getTracer").mockReturnValue({
      startSpan: () => invalid,
      startActiveSpan: () => undefined,
    } as unknown as ReturnType<typeof trace.getTracer>);
    const res = new Response("ok");
    await traceRequest(fakeCtx(res), async () => undefined);
    expect(res.headers.get("x-trace-id")).toBeNull();
    const rec = JSON.parse(log.mock.calls.at(-1)?.[0] as string);
    expect(rec.msg).toBe("http_request");
    expect(rec.trace_id).toBeUndefined();
  });
});
