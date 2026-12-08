/**
 * Cobertura de src/lib/otel.ts — caminho com endpoint (NodeSDK mockado para
 * não registrar tracer provider global nem abrir sockets).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const start = vi.fn();
const shutdown = vi.fn();
const ctorArgs: unknown[] = [];
const exporterArgs: unknown[] = [];

function mockSdk(opts: { throwOnStart?: boolean } = {}) {
  vi.doMock("@opentelemetry/sdk-node", () => ({
    NodeSDK: class {
      constructor(arg: unknown) {
        ctorArgs.push(arg);
      }
      start() {
        start();
        if (opts.throwOnStart) throw new Error("start boom");
      }
      shutdown() {
        return shutdown();
      }
    },
  }));
  vi.doMock("@opentelemetry/exporter-trace-otlp-http", () => ({
    OTLPTraceExporter: class {
      constructor(arg: unknown) {
        exporterArgs.push(arg);
      }
    },
  }));
}

describe("otel lib — com endpoint", () => {
  const saved = {
    ep: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    name: process.env.OTEL_SERVICE_NAME,
  };

  beforeEach(() => {
    vi.resetModules();
    start.mockReset();
    shutdown.mockReset();
    ctorArgs.length = 0;
    exporterArgs.length = 0;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://tempo:4318";
    delete process.env.OTEL_SERVICE_NAME;
  });

  afterEach(() => {
    vi.doUnmock("@opentelemetry/sdk-node");
    vi.doUnmock("@opentelemetry/exporter-trace-otlp-http");
    vi.restoreAllMocks();
    if (saved.ep === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = saved.ep;
    if (saved.name === undefined) delete process.env.OTEL_SERVICE_NAME;
    else process.env.OTEL_SERVICE_NAME = saved.name;
  });

  it("inicia o SDK uma única vez (singleton) com serviceName padrão e url /v1/traces", async () => {
    mockSdk();
    const { initOtel, otelEnabled } = await import("../../src/lib/otel.js");
    expect(otelEnabled()).toBe(true);
    const a = await initOtel();
    const b = await initOtel();
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(start).toHaveBeenCalledTimes(1);
    expect(ctorArgs).toHaveLength(1);
    expect(ctorArgs[0]).toMatchObject({ serviceName: "piano-api" });
    expect(exporterArgs[0]).toEqual({ url: "http://tempo:4318/v1/traces" });
  });

  it("respeita OTEL_SERVICE_NAME", async () => {
    mockSdk();
    process.env.OTEL_SERVICE_NAME = "meu-servico";
    const { initOtel } = await import("../../src/lib/otel.js");
    await initOtel();
    expect(ctorArgs[0]).toMatchObject({ serviceName: "meu-servico" });
  });

  it("falha na inicialização nunca propaga: loga JSON de erro e retorna null (nome padrão)", async () => {
    mockSdk({ throwOnStart: true });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { initOtel } = await import("../../src/lib/otel.js");
    await expect(initOtel()).resolves.toBeNull();
    const rec = JSON.parse(err.mock.calls[0]?.[0] as string);
    expect(rec).toMatchObject({
      level: "error",
      service: "piano-api",
      msg: "otel_init_failed",
    });
    expect(rec.error).toContain("start boom");
  });

  it("falha na inicialização usa OTEL_SERVICE_NAME no log", async () => {
    mockSdk({ throwOnStart: true });
    process.env.OTEL_SERVICE_NAME = "svc-x";
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { initOtel } = await import("../../src/lib/otel.js");
    await initOtel();
    expect(JSON.parse(err.mock.calls[0]?.[0] as string).service).toBe("svc-x");
  });

  it("shutdownOtel faz flush e libera o singleton", async () => {
    mockSdk();
    shutdown.mockResolvedValue(undefined);
    const { initOtel, shutdownOtel } = await import("../../src/lib/otel.js");
    const first = await initOtel();
    await shutdownOtel();
    expect(shutdown).toHaveBeenCalledTimes(1);
    // singleton liberado: nova init cria outro SDK
    const second = await initOtel();
    expect(second).not.toBe(first);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("shutdownOtel libera o singleton mesmo se o shutdown do SDK falhar", async () => {
    mockSdk();
    shutdown.mockRejectedValue(new Error("flush falhou"));
    const { initOtel, shutdownOtel } = await import("../../src/lib/otel.js");
    await initOtel();
    await expect(shutdownOtel()).rejects.toThrow("flush falhou");
    await shutdownOtel(); // sdk já nulo → no-op, não chama de novo
    expect(shutdown).toHaveBeenCalledTimes(1);
  });
});
