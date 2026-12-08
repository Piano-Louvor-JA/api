import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

/** Monta um tar (ustar mínimo) em memória; `sizeField` força o campo size cru. */
export function buildTar(
  entries: Array<{ name: string; data: string; sizeField?: string }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data, "utf-8");
    const header = Buffer.alloc(512);
    header.write(e.name, 0, "utf-8");
    header.write(
      e.sizeField ?? `${data.length.toString(8).padStart(11, "0")}\0`,
      124,
      "latin1",
    );
    chunks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

export function writeTarball(
  dir: string,
  lang: string,
  entries: Array<{ name: string; data: string; sizeField?: string }>,
): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${lang}_bible_chapters.tar.gz`);
  writeFileSync(file, gzipSync(buildTar(entries)));
  return file;
}
