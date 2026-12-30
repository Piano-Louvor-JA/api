import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  baseHash,
  MAX_EDIT_BYTES,
  parseSlides,
} from "../../src/v1/custom/edits-validate.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("edits-validate › baseHash (R1)", () => {
  it("vetor fixo [a,b] bate com a constante congelada (cliente e API)", () => {
    // sha256("2\u001fa\u001eb") — mesma constante no app (Builder B)
    const expected = sha("2\u001fa\u001eb");
    expect(baseHash(["a", "b"])).toBe(expected);
    // constante literal congelada — o app (Builder B) usa o MESMO vetor
    expect(baseHash(["a", "b"])).toBe(
      "74e4c61495838f5ddd021c6893ebe874d19458f55c091e75ee4acb96359c75a3",
    );
  });

  it("normaliza NFC e faz trim; só texto + contagem (timing não entra)", () => {
    expect(baseHash(["e\u0301 "])).toBe(baseHash(["\u00e9"]));
    expect(baseHash(["a", "b"])).not.toBe(baseHash(["ab"]));
    expect(baseHash(["a"])).not.toBe(baseHash(["a", ""]));
  });
});

describe("edits-validate › parseSlides", () => {
  const ok = JSON.stringify([
    { lyric: "um", time: 0 },
    { lyric: "dois", time: 4.5, timeEnd: 9 },
  ]);

  it("aceita lista válida e devolve estrofes", () => {
    const r = parseSlides(ok);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.slides).toHaveLength(2);
  });

  it("aceita time/timeEnd no formato textual MM:SS.mmm do app", () => {
    const r = parseSlides(
      JSON.stringify([
        { lyric: "um", time: "00:00.000" },
        { lyric: "dois", time: "00:12.400", timeEnd: "00:20.000" },
      ]),
    );
    expect(r.ok).toBe(true);
  });

  it("rejeita time não monotônico", () => {
    const r = parseSlides(
      JSON.stringify([
        { lyric: "um", time: 5 },
        { lyric: "dois", time: 5 },
      ]),
    );
    expect(r).toEqual({ ok: false, error: "invalid slides" });
  });

  it("rejeita lyric vazia", () => {
    const r = parseSlides(JSON.stringify([{ lyric: "  ", time: 0 }]));
    expect(r.ok).toBe(false);
  });

  it("rejeita timeEnd <= time", () => {
    const r = parseSlides(
      JSON.stringify([{ lyric: "x", time: 3, timeEnd: 3 }]),
    );
    expect(r.ok).toBe(false);
  });

  it("rejeita JSON inválido, não-array e array vazio", () => {
    expect(parseSlides("{nope").ok).toBe(false);
    expect(parseSlides(JSON.stringify({ a: 1 })).ok).toBe(false);
    expect(parseSlides("[]").ok).toBe(false);
  });

  it("rejeita > 100 kB", () => {
    const big = JSON.stringify([
      { lyric: "x".repeat(MAX_EDIT_BYTES), time: 0 },
    ]);
    expect(parseSlides(big).ok).toBe(false);
  });

  it("rejeita número não finito, tipo inválido e item nulo", () => {
    expect(
      parseSlides(JSON.stringify([{ lyric: "x", time: Number.NaN }])).ok,
    ).toBe(false);
    expect(
      parseSlides(
        JSON.stringify([{ lyric: "x", time: Number.POSITIVE_INFINITY }]),
      ).ok,
    ).toBe(false);
    expect(parseSlides(JSON.stringify([{ lyric: "x", time: -1 }])).ok).toBe(
      false,
    );
    expect(parseSlides(JSON.stringify([{ lyric: "x", time: true }])).ok).toBe(
      false,
    );
    expect(parseSlides(JSON.stringify([null])).ok).toBe(false);
    expect(parseSlides(JSON.stringify(["nao-objeto"])).ok).toBe(false);
    expect(
      parseSlides(JSON.stringify([{ lyric: "x", time: "nao-e-tempo" }])).ok,
    ).toBe(false);
  });
});
