import { loadEnvFile } from "node:process";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { validateEnv } from "./config/env.js";
import { initDb } from "./db/connection.js";
import { getPalcoWs } from "./v1/palco/palco.routes.js";

// Carrega `.env` no próprio processo. Cobre `node dist/index.js` direto,
// não apenas `npm start` — sem a chave o relay criava sala e recusava WS 4404.
try {
  loadEnvFile(".env");
} catch {
  /* .env é opcional fora de dev */
}

// RF-04: fail fast se env inválida
validateEnv(process.env as Record<string, string | undefined>);

// Telemetria Glitchtip: no-op sem SENTRY_DSN; nunca bloqueia o boot
const { initTelemetry } = await import("./lib/telemetry.js");
initTelemetry();

// Onda 3 RF-02 (ADR-O3-2): OTel traces — no-op sem OTEL_EXPORTER_OTLP_ENDPOINT
const { initOtel } = await import("./lib/otel.js");
await initOtel();

const app = createApp();
const port = Number(process.env.PORT ?? 3100);

initDb();

// Purge de tombstones >30d no boot (B5) — falha aqui não derruba o servidor
try {
  const { purgeTombstones } = await import("./v1/custom/quota.service.js");
  const purged = purgeTombstones(30);
  if (purged.collections || purged.musics) {
    console.log(`[purge] tombstones removidos: ${JSON.stringify(purged)}`);
  }
} catch (e) {
  console.error("[purge] falhou (não-fatal):", e);
}

// Telemetria de dispositivos online: repõe o estado e grava em lote (não-fatal).
const { bootPresence } = await import("./lib/bootPresence.js");
await bootPresence();

// SPEC piano-admin-sync-manual RF-08/D8: re-classifica runs 'running' órfãos
// (perdidos por restart) como 'failed'. Falha aqui não derruba o servidor.
try {
  const { recoverOrphanRuns } = await import(
    "./v1/custom/sync-admin.service.js"
  );
  const orphans = recoverOrphanRuns();
  if (orphans > 0)
    console.log(`[sync] runs órfãos re-classificados como failed: ${orphans}`);
} catch (e) {
  console.error("[sync] recuperação de órfãos falhou (não-fatal):", e);
}

// F5 AC-11: mandato de GM vencido ⇒ paused (varredura diária + boot; não-fatal)
try {
  const { startRoleExpiryJob } = await import(
    "./v1/custom/community-roles.service.js"
  );
  const { getDb } = await import("./db/connection.js");
  startRoleExpiryJob(getDb);
} catch (e) {
  console.error("[roles] job de mandato não iniciou (não-fatal):", e);
}

// Sorteio online: dados pessoais vencidos (24 h) não ficam no banco (não-fatal).
const { purgeExpiredRaffles } = await import("./v1/raffles/raffles.service.js");
const purgeRaffles = () => {
  try {
    purgeExpiredRaffles();
  } catch (e) {
    console.error("[raffles] limpeza falhou (não-fatal):", e);
  }
};
purgeRaffles();
setInterval(purgeRaffles, 10 * 60 * 1000).unref();

const server = serve(
  { fetch: app.fetch, port, hostname: "0.0.0.0" },
  (info) => {
    console.log(`piano-api rodando na porta ${info.port}`);
  },
);

// WT-5a: injeta suporte a WebSocket no servidor HTTP (relay do Palco)
getPalcoWs().injectWebSocket(server);
