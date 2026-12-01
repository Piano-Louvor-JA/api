/**
 * Sanitização de payload de diagnóstico (SPEC-B1.2 RF-01).
 * Limites: 64KB serializado, profundidade 10, strings 8KB, sem funções/prototypes.
 */
const MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 10;
const MAX_STRING = 8 * 1024;

export class DiagnosticsTooLargeError extends Error {
  constructor() {
    super("diagnóstico excede 64KB; compartilhe o arquivo salvo");
  }
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return null;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    return value.length > MAX_STRING ? value.slice(0, MAX_STRING) : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((v) => sanitizeValue(v, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype")
        continue;
      out[k.slice(0, 200)] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return null; // function, symbol, bigint, undefined
}

/** Sanitiza e serializa; lança DiagnosticsTooLargeError se > 64KB. */
export function sanitizeDiagnostics(input: unknown): string {
  const sanitized = sanitizeValue(input, 0);
  const json = JSON.stringify(sanitized);
  if (Buffer.byteLength(json, "utf8") > MAX_BYTES)
    throw new DiagnosticsTooLargeError();
  return json;
}
