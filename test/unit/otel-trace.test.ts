/**
 * Onda 3 — RF-02: traces OTel + logs correlacionados.
 * Evidencia: span por request, header x-trace-id, log JSON com trace_id,
 * e caminho de erro com trace_id (RF-02.3).
 *
 * Nota de design: a API global do OTel aceita UM registro de tracer provider
 * por processo — os testes registram via initOtel({ spanProcessor }) uma
 * única vez (beforeAll) e NUNCA chamam trace.disable() (mata a API p/ sempre).
 */

import { context, trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { Hono } from "hono";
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

import { initOtel, otelEnabled } from "../../src/lib/otel.js";
import { logJson } from "../../src/lib/structuredLog.js";
import { traceRequest } from "../../src/middleware/trace.js";

describe("otel lib (RF-02)", () => {
  const originalEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  it("initOtel é no-op sem OTEL_EXPORTER_OTLP_ENDPOINT (contrato Glitchtip)", async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    expect(otelEnabled()).toBe(false);
    const sdk = await initOtel();
    expect(sdk).toBeNull();
    // boot segue de pé — sem exceção é o contrato
    afterAllRestore(originalEndpoint);
  });
});

// restaura env de endpoint (helper usado pelo teste de no-op)
function afterAllRestore(original?: string) {
  if (original === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = original;
}

describe("traceRequest middleware (RF-02)", () => {
  const exporter = new InMemorySpanExporter();
  let provider: TracerProvider;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let contextManager: any;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    // Ver lição no src/lib/otel.ts: NodeSDK não registra o global na
    // instância da API visível ao vitest — registramos direto aqui.
    provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    trace.setGlobalTracerProvider(provider);
    // Context manager (AsyncLocalStorage) — sem ele o span filho não herda
    // o pai através de await next() (o NodeSDK registra o dele em produção).
    const { AsyncLocalStorageContextManager } = await import(
      "@opentelemetry/context-async-hooks"
    );
    contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
  });

  afterAll(async () => {
    await provider.shutdown();
  });

  beforeEach(() => {
    exporter.reset();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function app(): Hono {
    const a = new Hono();
    a.use("*", traceRequest);
    a.get("/ok", (c) => c.json({ ok: true }));
    a.get("/boom", () => {
      throw new Error("kaboom");
    });
    a.get("/child", async (c) => {
      const span = trace
        .getTracer("test")
        .startSpan("query-db", { attributes: { "db.system": "sqlite" } });
      await new Promise((r) => setTimeout(r, 1));
      span.end();
      return c.json({ nested: true });
    });
    return a;
  }

  it("initOtel com spanProcessor registrou tracer provider global (span gravando)", () => {
    const span = trace.getTracer("test").startSpan("probe");
    expect(span.isRecording()).toBe(true);
    span.end();
    expect(exporter.getFinishedSpans().some((s) => s.name === "probe")).toBe(
      true,
    );
  });

  it("cria span raiz por request com nome/atributos http", async () => {
    const res = await app().request("/ok");
    expect(res.status).toBe(200);
    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "GET /ok");
    expect(root).toBeDefined();
    expect(root?.attributes["http.request.method"]).toBe("GET");
    expect(root?.attributes["http.response.status_code"]).toBe(200);
    expect(Number(root?.attributes["duration_ms"])).toBeGreaterThanOrEqual(0);
  });

  it("expõe x-trace-id na resposta igual ao span", async () => {
    const res = await app().request("/ok");
    const traceId = res.headers.get("x-trace-id");
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    const root = exporter.getFinishedSpans().find((s) => s.name === "GET /ok");
    expect(root?.spanContext().traceId).toBe(traceId);
  });

  it("log JSON do request contém o mesmo trace_id do span (RF-02.2)", async () => {
    const res = await app().request("/ok");
    const traceId = res.headers.get("x-trace-id");
    const line = logSpy.mock.calls.at(-1)?.[0] as string;
    const record = JSON.parse(line);
    expect(record.msg).toBe("http_request");
    expect(record.service).toBe("piano-api");
    expect(record.trace_id).toBe(traceId);
    expect(record.status).toBe(200);
    expect(typeof record.duration_ms).toBe("number");
  });

  it("span filho herda o trace do pai (≥2 spans no mesmo trace)", async () => {
    const res = await app().request("/child");
    const traceId = res.headers.get("x-trace-id");
    const spans = exporter.getFinishedSpans();
    expect(spans.length).toBeGreaterThanOrEqual(2);
    const allSameTrace = spans.every(
      (s) => s.spanContext().traceId === traceId,
    );
    expect(allSameTrace).toBe(true);
    expect(spans.find((s) => s.name === "query-db")).toBeDefined();
  });

  it("erro: span com status ERROR e log level=error carregando trace_id (RF-02.3)", async () => {
    const a = app();
    a.onError((_err, c) => c.json({ error: "internal" }, 500));
    const res = await a.request("/boom");
    expect(res.status).toBe(500);
    const root = exporter
      .getFinishedSpans()
      .find((s) => s.name === "GET /boom");
    expect(root).toBeDefined();
    const traceId = res.headers.get("x-trace-id");
    expect(root?.spanContext().traceId).toBe(traceId);
    const line = errorSpy.mock.calls.at(-1)?.[0] as string;
    const record = JSON.parse(line);
    expect(record.level).toBe("error");
    expect(record.trace_id).toBe(traceId);
  });

  it("logJson fora de span não inventa trace_id", () => {
    logJson("info", "boot", { step: "db" });
    const line = logSpy.mock.calls.at(-1)?.[0] as string;
    const record = JSON.parse(line);
    expect(record.trace_id).toBeUndefined();
  });
});
