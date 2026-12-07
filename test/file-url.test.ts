/**
 * Testes do fileUrl (compat): URLs de arquivo SEMPRE com barra inicial.
 * Bug real (05/12/2026): coletâneas personalizadas com files.url
 * 'covers/dinheiro.jpg' → app pedia '/filecovers/...' (404, covers sumiram).
 */
import { describe, expect, it } from "vitest";
import { fileUrl } from "../src/routes/compat.js";

describe("fileUrl (normalização de path)", () => {
  it("adiciona barra quando falta", () => {
    expect(fileUrl("covers/dinheiro.jpg")).toBe("/covers/dinheiro.jpg");
    expect(fileUrl("pt/90155.mp3")).toBe("/pt/90155.mp3");
  });

  it("preserva path que já tem barra", () => {
    expect(fileUrl("/covers/1992.bmp")).toBe("/covers/1992.bmp");
    expect(fileUrl("/musics/pt/2006 - Sou de Jesus/Sou de Jesus.mp3")).toBe(
      "/musics/pt/2006 - Sou de Jesus/Sou de Jesus.mp3",
    );
  });

  it("preserva URL absoluta (http/https) sem barra extra", () => {
    expect(fileUrl("https://cdn/alb.jpg")).toBe("https://cdn/alb.jpg");
    expect(fileUrl("http://cdn/img1.jpg")).toBe("http://cdn/img1.jpg");
    expect(fileUrl("HTTPS://cdn/x.mp3")).toBe("HTTPS://cdn/x.mp3");
  });

  it("null/undefined/vazio viram null", () => {
    expect(fileUrl(null)).toBeNull();
    expect(fileUrl(undefined)).toBeNull();
    expect(fileUrl("")).toBeNull();
  });

  it("valor não-string truthy vira string sem normalizar", () => {
    expect(fileUrl(42)).toBe("42");
  });
});
