import { describe, expect, it } from "vitest";

import {
  MULTILINGUE_LANGS,
  readBibleCatalogFile,
  readBibleChapterEntry,
} from "../../src/lib/bibleTarball.js";

/**
 * Livros da Bíblia publicados nos 15 idiomas: 66 por versão, na ordem certa,
 * com nome próprio e com os capítulos realmente presentes no tarball.
 * Lê os arquivos de produção em data/json_db/bible_multilingue.
 */
type Book = {
  id_bible_book: number;
  book_number: number;
  name: string;
  abbreviation: string;
  chapters: number;
};
type Version = { id_bible_version: number; abbreviation: string };

// Capítulos por livro no cânon de 66 livros (1189 no total).
const CANON = [
  50, 40, 27, 36, 34, 24, 21, 4, 31, 24, 22, 25, 29, 36, 10, 13, 10, 42, 150,
  31, 12, 8, 66, 52, 5, 48, 12, 14, 3, 9, 1, 4, 7, 3, 3, 3, 2, 14, 4, 28, 16,
  24, 21, 28, 16, 16, 13, 6, 6, 4, 4, 5, 3, 6, 4, 3, 1, 13, 5, 5, 3, 5, 1, 1, 1,
  22,
];
// Diferenças conhecidas da fonte, por id do livro. Outra diferença é erro.
const CHAPTER_EXCEPTIONS: Record<number, number> = {
  853: 4, // coreano (KOR): 1 Pedro sem o capítulo 5 na fonte eBible
  2928: 4, // francês (JND): Joel na divisão hebraica
  2938: 3, // francês (JND): Malaquias na divisão hebraica
};

const LANGS = [...MULTILINGUE_LANGS].sort();
const read = <T>(lang: string, kind: "book" | "version") =>
  JSON.parse(readBibleCatalogFile(lang, `bible_${kind}`) ?? "[]") as T[];

const VERSIONS = LANGS.flatMap((lang) =>
  read<Version>(lang, "version").map((v, index) => ({
    lang,
    index,
    id: v.id_bible_version,
    abbreviation: v.abbreviation,
  })),
);

describe("livros da Bíblia nos 15 idiomas", () => {
  it("todos os idiomas têm versão e nenhum livro sobra sem versão", () => {
    expect(LANGS).toHaveLength(15);
    for (const lang of LANGS) {
      const versions = read<Version>(lang, "version").length;
      expect(versions).toBeGreaterThan(0);
      expect(read<Book>(lang, "book")).toHaveLength(66 * versions);
    }
  });

  it.each(VERSIONS)(
    "$lang/$abbreviation ($id): 66 livros certos, na ordem, com capítulos",
    ({ lang, index, id }) => {
      const books = read<Book>(lang, "book").slice(index * 66, index * 66 + 66);
      expect(books.map((b) => b.book_number)).toEqual(
        CANON.map((_, i) => i + 1),
      );
      expect(books.map((b) => b.chapters)).toEqual(
        books.map((b, i) => CHAPTER_EXCEPTIONS[b.id_bible_book] ?? CANON[i]),
      );
      expect(
        books.filter((b) => !b.name.trim() || !b.abbreviation.trim()),
      ).toEqual([]);
      expect(new Set(books.map((b) => b.name)).size).toBe(66);

      // Primeiro e último capítulo de cada livro existem no pacote.
      const missing = books.flatMap((b) =>
        [1, b.chapters]
          .map((c) => `bible_${id}_${b.id_bible_book}_${c}`)
          .filter((name) => !readBibleChapterEntry(lang, `${name}.json`)),
      );
      expect(missing).toEqual([]);
    },
  );

  it("nenhum id de livro se repete entre idiomas e versões", () => {
    const ids = LANGS.flatMap((lang) =>
      read<Book>(lang, "book").map((b) => b.id_bible_book),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });
});
