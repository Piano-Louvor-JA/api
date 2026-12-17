/**
 * Editor ↔ Catálogo — validação de estrofes e hash canônico (PLAN §1/§3-A).
 * `baseHash` DEVE ser idêntico ao do app (vetor ["a","b"] congelado em teste).
 */
import { createHash } from "node:crypto";

export const MAX_EDIT_BYTES = 100_000;

export interface Slide {
  lyric: string;
  time: number;
  timeEnd?: number;
}

/** sha256 hex de `${n}\u001f` + estrofes (NFC, trim) unidas por \u001e. Só texto + contagem. */
export function baseHash(lyrics: string[]): string {
  const body = lyrics.map((l) => l.normalize("NFC").trim()).join("\u001e");
  return createHash("sha256")
    .update(`${lyrics.length}\u001f${body}`)
    .digest("hex");
}

/** Tempo numérico (s) ou textual `MM:SS(.mmm)` / `HH:MM:SS(.mmm)` do app. */
function toSeconds(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== "string") return null;
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/.exec(v.trim());
  if (!m) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

export type ParseResult =
  | { ok: true; slides: Slide[] }
  | { ok: false; error: "invalid slides" };

const INVALID: ParseResult = { ok: false, error: "invalid slides" };

/** JSON array 1..N de `{lyric, time, timeEnd?}`; time estritamente crescente; ≤100 kB. */
export function parseSlides(raw: string): ParseResult {
  if (Buffer.byteLength(raw, "utf8") > MAX_EDIT_BYTES) return INVALID;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return INVALID;
  }
  if (!Array.isArray(data) || data.length === 0) return INVALID;
  const slides: Slide[] = [];
  let prev = -1;
  for (const item of data) {
    if (typeof item !== "object" || item === null) return INVALID;
    const { lyric, time, timeEnd } = item as Record<string, unknown>;
    if (typeof lyric !== "string" || lyric.trim() === "") return INVALID;
    const t = toSeconds(time);
    if (t === null || t <= prev) return INVALID;
    const slide: Slide = { lyric, time: t };
    if (timeEnd !== undefined) {
      const te = toSeconds(timeEnd);
      if (te === null || te <= t) return INVALID;
      slide.timeEnd = te;
    }
    prev = t;
    slides.push(slide);
  }
  return { ok: true, slides };
}
