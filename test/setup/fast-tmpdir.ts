import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Os bancos temporários dos testes gravam muito em disco (dezenas de migrations
// por banco). Em Linux usamos a memória (/dev/shm); nos demais, o tmp padrão.
// Uma pasta por arquivo de teste, apagada no fim.
const base = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
const dir = mkdtempSync(join(base, "piano-api-test-"));
process.env.TMPDIR = dir;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
