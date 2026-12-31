import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    // Runners GitHub são mais lentos (disco/rede); default 5s causava timeouts flaky em /file/* e /json_db/*
    testTimeout: 15000,
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: [
      "test/setup/fast-tmpdir.ts",
      "test/setup/isolate-bible-cache.ts",
    ],
    // Arquivos em paralelo: cada um roda em processo próprio (forks + isolate),
    // com banco e pasta temporária próprios. Não grave em data/ ou media/.
    pool: "forks",
    maxWorkers: 4,
    isolate: true,
    // Sem meta de cobertura: a suíte é essencial, não exaustiva.
    // `npm run test:coverage` é só consulta.
    coverage: {
      provider: "istanbul",
      reporter: ["text", "lcov", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/db/migrations/**", "src/types/**", "**/*.d.ts"],
    },
  },
});
