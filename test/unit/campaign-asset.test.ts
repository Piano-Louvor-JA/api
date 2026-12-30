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
});
