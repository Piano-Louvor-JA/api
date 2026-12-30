/**
 * CC-22 — validação de assets de campanha. MIME REAL por magic bytes (nunca o
 * Content-Type/extensão declarados), limites de bytes e dimensões, sha256.
 * SVG/HTML/qualquer coisa fora de PNG/JPEG/WebP é rejeitado (sem SVG ativo).
 */
import { createHash } from "node:crypto";

export const ASSET_LIMITS = {
  maxBytes: 1_048_576, // 1 MiB
  maxDim: 4096,
  minDim: 1,
} as const;

export type AssetMime = "image/png" | "image/jpeg" | "image/webp";

export type InspectResult =
  | {
      ok: true;
      mime: AssetMime;
      width: number;
      height: number;
      bytes: number;
      sha256: string;
    }
  | {
      ok: false;
      reason:
        | "empty"
        | "too_large"
        | "unsupported_type"
        | "corrupt"
        | "bad_dimensions";
    };

function dims(buf: Buffer): { mime: AssetMime; w: number; h: number } | null {
  // PNG
  if (
    buf.length >= 24 &&
    buf
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
    buf.toString("ascii", 12, 16) === "IHDR"
  ) {
    return {
      mime: "image/png",
      w: buf.readUInt32BE(16),
      h: buf.readUInt32BE(20),
    };
  }
  // JPEG: varre segmentos até um SOFn
  if (
    buf.length >= 4 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1] ?? 0;
      if (
        marker === 0xd8 ||
        (marker >= 0xd0 && marker <= 0xd7) ||
        marker === 0x01
      ) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof) {
        return {
          mime: "image/jpeg",
          h: buf.readUInt16BE(i + 5),
          w: buf.readUInt16BE(i + 7),
        };
      }
      if (len < 2) return null;
      i += 2 + len;
    }
    return null;
  }
  // WebP
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const fmt = buf.toString("ascii", 12, 16);
    if (fmt === "VP8X") {
      return {
        mime: "image/webp",
        w: buf.readUIntLE(24, 3) + 1,
        h: buf.readUIntLE(27, 3) + 1,
      };
    }
    if (fmt === "VP8 " && buf.length >= 30) {
      return {
        mime: "image/webp",
        w: buf.readUInt16LE(26) & 0x3fff,
        h: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    if (fmt === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const b = buf.readUInt32LE(21);
      return {
        mime: "image/webp",
        w: (b & 0x3fff) + 1,
        h: ((b >> 14) & 0x3fff) + 1,
      };
    }
    return null;
  }
  return null;
}

export function inspectImage(buf: Buffer): InspectResult {
  if (buf.length === 0) return { ok: false, reason: "empty" };
  if (buf.length > ASSET_LIMITS.maxBytes)
    return { ok: false, reason: "too_large" };
  let d: ReturnType<typeof dims>;
  try {
    d = dims(buf);
  } catch {
    return { ok: false, reason: "corrupt" };
  }
  if (!d) {
    const looksKnown =
      buf[0] === 0x89 ||
      (buf[0] === 0xff && buf[1] === 0xd8) ||
      buf.toString("ascii", 0, 4) === "RIFF";
    return { ok: false, reason: looksKnown ? "corrupt" : "unsupported_type" };
  }
  const { w, h } = d;
  if (
    w < ASSET_LIMITS.minDim ||
    h < ASSET_LIMITS.minDim ||
    w > ASSET_LIMITS.maxDim ||
    h > ASSET_LIMITS.maxDim
  ) {
    return { ok: false, reason: "bad_dimensions" };
  }
  return {
    ok: true,
    mime: d.mime,
    width: w,
    height: h,
    bytes: buf.length,
    sha256: createHash("sha256").update(buf).digest("hex"),
  };
}
