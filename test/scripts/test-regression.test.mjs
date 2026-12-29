// RED-GREEN — Regression Gate (scripts/test-regression.mjs)
// Testa a lógica de decisão do --baseline e --compare com stubs de npx/npm
// (não roda vitest/typecheck/build reais — seriam lentos e instáveis no runner).
// Rodar: node test/scripts/test-regression.test.mjs

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const SCRIPT = join(REPO, "scripts/test-regression.mjs");

let passed = 0,
  failed = 0;
function check(name, cond, detail = "") {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name} — ${detail}`);
  }
}

// ---- stubs de npx/npm com resultados hardcoded por cenário ----
// Padrões de case são tokens únicos (dash/sh não aceita multi-word sem aspas).
function setupStubs(d, { vitestJson, vitestExit, tcExit, buildExit }) {
  const bin = join(d, "bin");
  mkdirSync(bin, { recursive: true });

  const npxStub =
    "#!/bin/sh\ncase \"$*\" in\n  *vitest*)\n    printf '%s' '" +
    vitestJson +
    "' > .vitest-results.json; exit " +
    vitestExit +
    ";;\n  *)\n    exit 0;;\nesac\n";
  writeFileSync(join(bin, "npx"), npxStub, { mode: 0o755 });

  const npmStub =
    '#!/bin/sh\ncase "$*" in\n  *typecheck*)\n    exit ' +
    tcExit +
    ";;\n  *build*)\n    exit " +
    buildExit +
    ";;\n  *)\n    exit 0;;\nesac\n";
  writeFileSync(join(bin, "npm"), npmStub, { mode: 0o755 });

  return bin;
}

function runScript(d, args, bin) {
  return spawnSync("node", [SCRIPT, ...args], {
    cwd: d,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
}

function freshDir() {
  const d = mkdtempSync(join(tmpdir(), "regression-gate-"));
  writeFileSync(join(d, "package.json"), JSON.stringify({ name: "t" }));
  return d;
}

function writeBaseline(d, content) {
  writeFileSync(join(d, ".regression-baseline.json"), content, "utf8");
}

const ok = {
  vitestJson: '{"numPassedTests":10,"numFailedTests":0,"numTotalTests":10}',
  vitestExit: 0,
  tcExit: 0,
  buildExit: 0,
};
const oneFail = {
  vitestJson: '{"numPassedTests":9,"numFailedTests":1,"numTotalTests":10}',
  vitestExit: 1,
  tcExit: 0,
  buildExit: 0,
};
const vitestFailNoJson = { ...ok, vitestExit: 1, vitestJson: "" };
const twoFail = {
  vitestJson: '{"numPassedTests":8,"numFailedTests":2,"numTotalTests":10}',
  vitestExit: 1,
  tcExit: 0,
  buildExit: 0,
};

async function main() {
  // ============ Caso 1: baseline com 1 falha de teste (relatório válido) → exit 0 ============
  {
    console.log("1 baseline com 1 falha de teste → exit 0");
    const d = freshDir();
    const bin = setupStubs(d, oneFail);
    const r = runScript(d, ["--baseline"], bin);
    check(
      "1a exit 0 com falha de teste registrada",
      r.status === 0,
      `status=${r.status} stderr=${r.stderr} stdout=${r.stdout}`,
    );
    rmSync(d, { recursive: true, force: true });
  }

  // ============ Caso 2: relatório de teste inválido (sem JSON de vitest) → exit 1 ============
  {
    console.log("2 relatório inválido → exit 1");
    const d = freshDir();
    const bin = setupStubs(d, vitestFailNoJson);
    const r = runScript(d, ["--baseline"], bin);
    check(
      "2a exit 1 sem relatório válido",
      r.status === 1,
      `status=${r.status}`,
    );
    rmSync(d, { recursive: true, force: true });
  }

  // ============ Caso 3: typecheck falho na base → exit 1 ============
  {
    console.log("3 typecheck falho na base → exit 1");
    const d = freshDir();
    const bin = setupStubs(d, { ...ok, tcExit: 1 });
    const r = runScript(d, ["--baseline"], bin);
    check("3a exit 1 typecheck falho", r.status === 1, `status=${r.status}`);
    rmSync(d, { recursive: true, force: true });
  }

  // ============ Caso 4: build falho na base → exit 1 ============
  {
    console.log("4 build falho na base → exit 1");
    const d = freshDir();
    const bin = setupStubs(d, { ...ok, buildExit: 1 });
    const r = runScript(d, ["--baseline"], bin);
    check("4a exit 1 build falho", r.status === 1, `status=${r.status}`);
    rmSync(d, { recursive: true, force: true });
  }

  // ============ Caso 5: --compare sem baseline → exit 1 ============
  {
    console.log("5 compare sem baseline → exit 1");
    const d = freshDir();
    const bin = setupStubs(d, ok);
    const r = runScript(d, ["--compare"], bin);
    check("5a exit 1 baseline ausente", r.status === 1, `status=${r.status}`);
    rmSync(d, { recursive: true, force: true });
  }

  // ============ Caso 6: --compare baseline JSON corrompido → exit 1 ============
  {
    console.log("6 baseline JSON corrompido → exit 1");
    const d = freshDir();
    const bin = setupStubs(d, ok);
    writeFileSync(
      join(d, ".regression-baseline.json"),
      "{ not valid json",
      "utf8",
    );
    const r = runScript(d, ["--compare"], bin);
    check("6a exit 1 JSON corrompido", r.status === 1, `status=${r.status}`);
    rmSync(d, { recursive: true, force: true });
  }

  // ============ Caso 7: compare com mais falhas que a base → exit 1 ============
  {
    console.log("7 compare regressão (mais falhas) → exit 1");
    const d = freshDir();
    const bin = setupStubs(d, twoFail);
    writeBaseline(
      d,
      JSON.stringify({
        tests: { passed: 9, failed: 1, total: 10 },
        typecheck: { ok: true },
        build: { ok: true },
      }),
    );
    const r = runScript(d, ["--compare"], bin);
    check(
      "7a exit 1 regressão de testes",
      r.status === 1,
      `status=${r.status}`,
    );
    rmSync(d, { recursive: true, force: true });
  }

  // ============ Caso 8: compare sem regressão (mesma/menos falhas) → exit 0 ============
  {
    console.log("8 compare sem regressão → exit 0");
    const d = freshDir();
    const bin = setupStubs(d, oneFail);
    writeBaseline(
      d,
      JSON.stringify({
        tests: { passed: 9, failed: 1, total: 10 },
        typecheck: { ok: true },
        build: { ok: true },
      }),
    );
    const r = runScript(d, ["--compare"], bin);
    check("8a exit 0 sem regressão", r.status === 0, `status=${r.status}`);
    rmSync(d, { recursive: true, force: true });
  }

  console.log(`\nCasos: ${passed} ok, ${failed} falha(s)`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
