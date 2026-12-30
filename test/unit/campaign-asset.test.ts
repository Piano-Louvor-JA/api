import { describe, expect, it } from "vitest";

/** CC-22: MIME real por magic bytes, limites de bytes/dimensões, sha256, sem SVG ativo. */
const { inspectImage, ASSET_LIMITS } = await import(
  "../../src/lib/campaignAsset.js"
);

function png(w: number, h: number, extra = 0): Buffer {
  const b = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
function jpeg(w: number, h: number): Buffer {
  // SOI + APP0 mínimo + SOF0
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08]),
    Buffer.from([h >> 8, h & 255, w >> 8, w & 255]),
    Buffer.from([0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]),
  ]);
}
function webp(w: number, h: number): Buffer {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(22, 4);
  b.write("WEBPVP8X", 8, "ascii");
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(w - 1, 24, 3);
  b.writeUIntLE(h - 1, 27, 3);
  return b;
}

describe("campaignAsset.inspectImage", () => {
  it("PNG válido: mime/dim/sha256/bytes", () => {
    const r = inspectImage(png(800, 400));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.mime).toBe("image/png");
      expect([r.width, r.height]).toEqual([800, 400]);
      expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(r.bytes).toBe(33);
    }
  });
  it("JPEG e WebP válidos", () => {
    const j = inspectImage(jpeg(640, 360));
    expect(j.ok && j.mime).toBe("image/jpeg");
    expect(j.ok && [j.width, j.height]).toEqual([640, 360]);
    const w = inspectImage(webp(1000, 500));
    expect(w.ok && w.mime).toBe("image/webp");
    expect(w.ok && [w.width, w.height]).toEqual([1000, 500]);
  });
  it("SVG (ativo ou não) é rejeitado, mesmo com Content-Type declarado imagem", () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    const r = inspectImage(svg);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toBe("unsupported_type");
  });
  it("MIME falso: texto/HTML com extensão de imagem é rejeitado", () => {
    expect(inspectImage(Buffer.from("<html>oi</html>")).ok).toBe(false);
    expect(inspectImage(Buffer.alloc(0)).ok).toBe(false);
  });
  it("limite de bytes", () => {
    const r = inspectImage(png(100, 100, ASSET_LIMITS.maxBytes));
    expect(!r.ok && r.reason).toBe("too_large");
  });
  it("limite de dimensões (máx e mín)", () => {
    expect(inspectImage(png(ASSET_LIMITS.maxDim + 1, 100)).ok === false).toBe(
      true,
    );
    expect(inspectImage(png(100, ASSET_LIMITS.maxDim + 1)).ok).toBe(false);
    expect(inspectImage(png(0, 0)).ok).toBe(false);
    const r = inspectImage(png(ASSET_LIMITS.maxDim, ASSET_LIMITS.maxDim));
    expect(r.ok).toBe(true);
  });
  it("cabeçalho truncado é rejeitado sem lançar", () => {
    expect(inspectImage(Buffer.from([0x89, 0x50, 0x4e, 0x47])).ok).toBe(false);
    expect(inspectImage(Buffer.from([0xff, 0xd8, 0xff])).ok).toBe(false);
  });

  it("JPEG com marcador RST e segmento curto demais", () => {
    const withRst = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xd0]),
      Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08]),
      Buffer.from([0x00, 0x64, 0x00, 0xc8]),
      Buffer.from([0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]),
    ]);
    const ok = inspectImage(withRst);
    expect(ok.ok && [ok.width, ok.height]).toEqual([200, 100]);
    const badMarker = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x11,
    ]);
    expect(inspectImage(badMarker).ok).toBe(false);
    const shortLen = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
    ]);
    const r = inspectImage(shortLen);
    expect(!r.ok && r.reason).toBe("corrupt");
  });

  it("WebP VP8 e VP8L válidos; formato desconhecido é corrupto", () => {
    const vp8 = Buffer.alloc(30);
    vp8.write("RIFF", 0, "ascii");
    vp8.writeUInt32LE(22, 4);
    vp8.write("WEBPVP8 ", 8, "ascii");
    vp8.writeUInt16LE(320, 26);
    vp8.writeUInt16LE(180, 28);
    const a = inspectImage(vp8);
    expect(a.ok && a.mime).toBe("image/webp");
    expect(a.ok && [a.width, a.height]).toEqual([320, 180]);

    const vp8l = Buffer.alloc(30);
    vp8l.write("RIFF", 0, "ascii");
    vp8l.writeUInt32LE(22, 4);
    vp8l.write("WEBPVP8L", 8, "ascii");
    vp8l[20] = 0x2f;
    // width-1 = 99, height-1 = 49
    vp8l.writeUInt32LE(99 | (49 << 14), 21);
    const b = inspectImage(vp8l);
    expect(b.ok && [b.width, b.height]).toEqual([100, 50]);

    const unknown = Buffer.alloc(30);
    unknown.write("RIFF", 0, "ascii");
    unknown.write("WEBPXXXX", 8, "ascii");
    const c = inspectImage(unknown);
    expect(!c.ok && c.reason).toBe("corrupt");
  });

  it("leitura que estoura o buffer vira corrupt", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
    const r = inspectImage(jpeg);
    expect(r.ok).toBe(false);
  });

  it("JPEG com marcador fora de 0xFF e segmento curto no meio da varredura", () => {
    const bad = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0x11, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ]);
    expect(inspectImage(bad).ok).toBe(false);
    const short = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    const r = inspectImage(short);
    expect(!r.ok && r.reason).toBe("corrupt");
  });

  it("exceção na leitura das dimensões vira corrupt", () => {
    const fake = {
      length: 20,
      0: 0xff,
      1: 0xd8,
      2: 0xff,
      subarray: () => Buffer.alloc(0),
      toString: () => "",
      readUInt16BE: () => {
        throw new Error("jpeg");
      },
    };
    const r = inspectImage(fake as unknown as Buffer);
    expect(!r.ok && r.reason).toBe("corrupt");
  });
});
