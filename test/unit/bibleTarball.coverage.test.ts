import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  _resetTarballIndexForTest,
  multilingueLangForVersion,
  readBibleCatalogFile,
  readBibleChapterEntry,
  resolveBibleTarballDir,
  tarballStamp,
} from "../../src/lib/bibleTarball.js";
import { writeTarball } from "../helpers/tarball.js";

const original = process.env.BIBLE_TARBALL_DIR;
const dirs: string[] = [];

function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), "piano-tarball-"));
  dirs.push(d);
  process.env.BIBLE_TARBALL_DIR = d;
  return d;
}

beforeEach(() => _resetTarballIndexForTest());
afterEach(() => {
  if (original === undefined) delete process.env.BIBLE_TARBALL_DIR;
  else process.env.BIBLE_TARBALL_DIR = original;
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("bibleTarball — tarball ausente ou ilegível", () => {
  it("sem tarball: entry, stamp e catálogo devolvem null", () => {
    freshDir();
    expect(readBibleChapterEntry("en", "bible_100_1_1.json")).toBeNull();
    expect(tarballStamp("en")).toBeNull();
    expect(readBibleCatalogFile("en", "bible_book")).toBeNull();
  });

  it("tarball corrompido (gzip inválido): entry null, mas stamp existe", () => {
    const dir = freshDir();
    writeFileSync(join(dir, "fr_bible_chapters.tar.gz"), "isto nao e gzip");
    expect(readBibleChapterEntry("fr", "bible_101_1_1.json")).toBeNull();
    expect(tarballStamp("fr")).toMatch(/^[\d.]+:15$/);
  });

  it("sem BIBLE_TARBALL_DIR usa data/json_db/bible_multilingue do cwd", () => {
    delete process.env.BIBLE_TARBALL_DIR;
    expect(resolveBibleTarballDir()).toBe(
      join(process.cwd(), "data", "json_db", "bible_multilingue"),
    );
  });
});

describe("bibleTarball — leitura de membros", () => {
  it("extrai membro existente, null para inexistente e size inválido vira vazio", () => {
    const dir = freshDir();
    writeTarball(dir, "en", [
      { name: "x/bible_100_1_1.json", data: '{"1":"In the beginning"}' },
      // campo size ilegível => parseInt NaN => tamanho 0
      { name: "bible_100_1_2.json", data: "", sizeField: "zzzz\0" },
      { name: "bible_100_1_3.json", data: '{"1":"After"}' },
    ]);
    expect(readBibleChapterEntry("en", "bible_100_1_1.json")).toBe(
      '{"1":"In the beginning"}',
    );
    expect(readBibleChapterEntry("en", "bible_100_1_2.json")).toBe("");
    expect(readBibleChapterEntry("en", "bible_100_1_3.json")).toBe(
      '{"1":"After"}',
    );
    expect(readBibleChapterEntry("en", "bible_100_9_9.json")).toBeNull();
    expect(tarballStamp("en")).toMatch(/^[\d.]+:\d+$/);
  });

  it("trocar o tarball (mtime/size) invalida o índice em cache", () => {
    const dir = freshDir();
    const file = writeTarball(dir, "en", [
      { name: "bible_100_1_1.json", data: '{"1":"v1"}' },
    ]);
    expect(readBibleChapterEntry("en", "bible_100_1_1.json")).toBe(
      '{"1":"v1"}',
    );
    const stamp1 = tarballStamp("en");

    writeTarball(dir, "en", [
      { name: "bible_100_1_1.json", data: '{"1":"versao nova"}' },
    ]);
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(tarballStamp("en")).not.toBe(stamp1);
    expect(readBibleChapterEntry("en", "bible_100_1_1.json")).toBe(
      '{"1":"versao nova"}',
    );
  });
});

describe("bibleTarball — mapa versão → idioma", () => {
  it("resolve versões conhecidas e devolve null para desconhecidas", () => {
    expect(multilingueLangForVersion("100")).toBe("en");
    expect(multilingueLangForVersion("206")).toBe("es");
    expect(multilingueLangForVersion("999")).toBeNull();
  });
});

describe("bibleTarball — catálogo empacotado", () => {
  it("lê o JSON do catálogo ao lado do tarball", () => {
    const dir = freshDir();
    writeFileSync(join(dir, "en_bible_version.json"), '[{"id":100}]');
    expect(readBibleCatalogFile("en", "bible_version")).toBe('[{"id":100}]');
    expect(readBibleCatalogFile("en", "bible_book")).toBeNull();
  });
});
