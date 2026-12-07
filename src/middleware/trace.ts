/**
 * Middleware de trace — span raiz por request (Onda 3, RF-02).
 *
 * - Span "METHOD path" com atributos http.* e duração.
 * - Header de resposta `x-trace-id` (rastreio suporte/depuração).
 * - Log JSON pós-request com status/duração (structuredLog) — trace_id dentro.
 * - Erro: status ERROR no span + log level=error com trace_id (RF-02.3).
 *
 * Nunca bloqueia nem altera a resposta; falha interna do trace é engolida
 * (try/catch em tudo que não é o next()).
 */

import type { Span } from "@opentelemetry/api";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Context, Next } from "hono";
import { logJson } from "../lib/structuredLog.js";

const tracer = () => trace.getTracer("piano-api/http");

/** Rota de baixa cardinalidade quando o router resolve; path cru senão. */
function routeLabel(c: Context): string {
  const matched = c.req.routePath;
  const path = matched && matched !== "/*" ? matched : c.req.path;
  return `${c.req.method} ${path}`;
}

function attachTraceHeader(c: Context, span: Span) {
  const { traceId } = span.spanContext();
  if (traceId && traceId !== "0".repeat(32) && c.res?.headers) {
    try {
      c.res.headers.set("x-trace-id", traceId);
    } catch {
      /* header é best-effort */
    }
  }
}

export async function traceRequest(c: Context, next: Next) {
  const span = tracer().startSpan(routeLabel(c), {
    kind: 1, // SpanKind.SERVER
    attributes: {
      "http.request.method": c.req.method,
      "http.route": routeLabel(c),
      "url.path": c.req.path,
    },
  });
  const startedAt = Date.now();
  let level: "info" | "error" = "info";
  try {
    const ctx = trace.setSpan(context.active(), span);
    const res = await context.with(ctx, async () => {
      // Span filho determinístico (RF-02: ≥2 spans/request com tempos reais).
      // A auto-instrumentação http não emite spans neste stack (verificado
      // contra o Tempo em 06/12 — ADR-O3-2); span manual = garantia.
      const handler = tracer().startSpan(`handler ${routeLabel(c)}`, {
        kind: 1,
        attributes: { "http.route": routeLabel(c) },
      });
      try {
        return await next();
      } catch (error) {
        handler.setStatus({
          code: SpanStatusCode.ERROR,
          message: String(error),
        });
        handler.recordException(error as Error);
        throw error;
      } finally {
        handler.end();
      }
    });
    const status = c.res?.status ?? 200;
    span.setAttribute("http.response.status_code", status);
    if (status >= 500) {
      level = "error";
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    attachTraceHeader(c, span);
    return res;
  } catch (error) {
    level = "error";
    span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
    span.recordException(error as Error);
    throw error;
  } finally {
    span.setAttribute("duration_ms", Date.now() - startedAt);
    const { traceId } = span.spanContext();
    span.end();
    // SEC-6: mesmo kill switch da telemetria log-only — sem logs de request
    // quando TELEMETRY_DISABLED=true (contrato de silêncio do sec6 test).
    if (process.env.TELEMETRY_DISABLED !== "true") {
      logJson(level, "http_request", {
        method: c.req.method,
        path: c.req.path,
        status: c.res?.status ?? 500,
        duration_ms: Date.now() - startedAt,
        trace_id: traceId && traceId !== "0".repeat(32) ? traceId : undefined,
      });
    }
  }
}
