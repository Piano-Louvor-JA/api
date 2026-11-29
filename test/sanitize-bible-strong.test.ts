import { describe, expect, it } from "vitest";

import { sanitizeBibleChapter } from "../src/routes/compat";

/**
 * Repro Rafael 29/11/2026: WEB en (100) e es (101) — bundles v1 entregues
 * cru com anotações Strong (`In|strong="H8064"* the|...`) no app.
 * O sanitizador da API precisa cobrir o formato da fonte v1, não só <J>.
 */
describe("sanitizeBibleChapter — anotações Strong (repro v1 100/101)", () => {
  it("remove |strong=\"…\"* e |strong=\"…\" de cada palavra", () => {
    const raw = {
      "1": 'In|strong="H8064"* the|strong="H1254"* beginning|strong="H7225"*, God|strong="H430" created the heavens.',
    };
    expect(sanitizeBibleChapter(raw)["1"]).toBe(
      "In the beginning, God created the heavens.",
    );
  });

  it("mantém a palavra quando a anotação vem sem asterisco", () => {
    expect(sanitizeBibleChapter({ "3": "and God|strong=\"H430\" said" })["3"]).toBe(
      "and God said",
    );
  });

  it("não come texto legítimo com pipe (poesia/hebraico transliterado)", () => {
    expect(sanitizeBibleChapter({ "8": "Selá | paused" })["8"]).toBe(
      "Selá | paused",
    );
  });

  it("mantém o comportamento anterior (<J>, marcador de fala, trim)", () => {
    expect(
      sanitizeBibleChapter({
        "1": "<J>Jesus</J> disse:\n  -  \n segue",
        "2": "",
      }),
    ).toEqual({ "1": "Jesus disse:\n\n segue" });
  });
});
