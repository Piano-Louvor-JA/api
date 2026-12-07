/**
 * OpenTelemetry — traces OTLP (Onda 3, RF-02; ADR-O3-2).
 *
 * Sem `OTEL_EXPORTER_OTLP_ENDPOINT`: 100% inativo (nenhuma inicialização,
 * nenhum envio) — mesmo contrato do lib/telemetry.ts (Glitchtip): telemetria
 * nunca bloqueia o boot nem derruba a API.
 *
 * Com endpoint: NodeSDK com auto-instrumentação http (spans de servidor) +
 * middleware manual (src/middleware/trace.ts) que cria span raiz por request
 * e expõe trace_id (header x-trace-id + logs JSON correlacionados).
 *
 * Nota de teste (lição real): NodeSDK registra o tracer provider global numa
 * instância CJS de @opentelemetry/api distinta da instância transformada pelo
 * vitest — spans do middleware sairiam non-recording. Por isso os testes
 * unitários registram BasicTracerProvider direto via
 * `trace.setGlobalTracerProvider()`; a validação do caminho OTLP real
 * (NodeSDK + exporter) é feita contra o Tempo em staging (evidência de
 * execução, não teste unitário).
 */
export function otelEnabled(): boolean {
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
}

/** Singleton do SDK (evita dupla inicialização). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sdk: any = null;

/**
 * Inicializa OTel (NodeSDK + auto-instrumentações). Retorna o SDK (para
 * shutdown gracioso) ou `null` quando desativado. Nunca lança — falha de
 * telemetria não derruba o boot (contrato Glitchtip).
 */
export async function initOtel() {
  if (!otelEnabled()) return null;
  if (sdk) return sdk;
  try {
    const { NodeSDK } = await import("@opentelemetry/sdk-node");
    const { OTLPTraceExporter } = await import(
      "@opentelemetry/exporter-trace-otlp-http"
    );

    // Nota (ADR-O3-2): sem auto-instrumentações — getNodeAutoInstrumentations()
    // não emitiu spans http neste stack (verificado contra o Tempo em 06/12).
    // Os spans vêm do middleware traceRequest: raiz + handler (≥2/request).
    sdk = new NodeSDK({
      serviceName: process.env.OTEL_SERVICE_NAME ?? "piano-api",
      traceExporter: new OTLPTraceExporter({
        url: `${process.env.OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`,
      }),
    });
    sdk.start();
    return sdk;
  } catch (error) {
    // Nunca propaga: telemetria é opcional.
    console.error(
      JSON.stringify({
        level: "error",
        service: process.env.OTEL_SERVICE_NAME ?? "piano-api",
        msg: "otel_init_failed",
        error: String(error),
      }),
    );
    return null;
  }
}

/** Shutdown gracioso (flush dos spans pendentes). Seguro sem SDK. */
export async function shutdownOtel(): Promise<void> {
  if (!sdk) return;
  try {
    await sdk.shutdown();
  } finally {
    sdk = null;
  }
}
