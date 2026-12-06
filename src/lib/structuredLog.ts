/**
 * Logs estruturados JSON com correlação de trace (Onda 3, RF-02.2/RF-02.3).
 *
 * Cada linha de log leva `trace_id`/`span_id` do contexto ativo quando há um
 * span em curso — correlação erro→trace consultável no Loki:
 *   {service="piano-api"} | json | trace_id="<id>"
 *
 * Log é fire-and-forget: nunca lança, nunca formata com o request pendente.
 */
import { context, trace } from "@opentelemetry/api";

export type LogLevel = "debug" | "info" | "warn" | "error";

const SERVICE = () => process.env.OTEL_SERVICE_NAME ?? "piano-api";

export interface LogFields {
  [key: string]: unknown;
}

export function currentTraceIds(): {
  trace_id?: string;
  span_id?: string;
} {
  const span = trace.getSpan(context.active());
  if (!span) return {};
  const { traceId, spanId } = span.spanContext();
  // Span inválido (ex.: tracer noop sem SDK): não polui o log com zeros.
  if (!traceId || traceId === "0".repeat(32)) return {};
  return { trace_id: traceId, span_id: spanId };
}

export function logJson(level: LogLevel, msg: string, fields: LogFields = {}) {
  try {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      service: SERVICE(),
      msg,
      ...currentTraceIds(),
      ...fields,
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  } catch {
    /* log nunca derruba o fluxo */
  }
}
