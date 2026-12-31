import { serveStatic } from "@hono/node-server/serve-static";
import { createNodeWebSocket } from "@hono/node-ws";
import { OpenAPIHono } from "@hono/zod-openapi";
import { apiReference } from "@scalar/hono-api-reference";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { getDbStats } from "./db/connection.js";
import { receiverIdentityScript } from "./lib/receiverIdentity.js";
import { reportError } from "./lib/telemetry.js";
import { APP_VERSION } from "./lib/version.js";
import { antiBotMiddleware } from "./middleware/antiBot.js";
import { infraTokenAuth } from "./middleware/infraToken.js";
import { metricsHandler, metricsMiddleware } from "./middleware/metrics.js";
import { partnerKey } from "./middleware/partnerKey.js";
import { rateLimit } from "./middleware/rateLimit.js";
// SEC-6 Fase 0: telemetria log-only por IP/min (api#127) — nunca bloqueia
import { telemetryMiddleware } from "./middleware/telemetry.js";
import { tenantMiddleware } from "./middleware/tenant.middleware.js";
import { traceRequest } from "./middleware/trace.js";
import { compatRoutes } from "./routes/compat.js";
import { albumsRoutes } from "./v1/albums/albums.routes.js";
import { appRoutes } from "./v1/app/app.routes.js";
import { bibleRoutes } from "./v1/bible/bible.routes.js";
import { catalogRoutes } from "./v1/catalog/catalog.routes.js";
import { categoriesRoutes } from "./v1/categories/categories.routes.js";
import { communityReviewRoutes } from "./v1/custom/community-review.routes.js";
import { customRoutes } from "./v1/custom/custom.routes.js";
import { memberAreaRoutes } from "./v1/custom/member-area.routes.js";
import { membersRoutes } from "./v1/custom/members.routes.js";
import { syncRoutes } from "./v1/custom/sync.routes.js";
import { geoTimeseriesRoutes } from "./v1/geo/geo-timeseries.routes.js";
import { geoVisitRoutes } from "./v1/geo/geo-visit.routes.js";
// Domínio instituições (SPEC PG-019 v1.1.0 M2) — módulo novo fora de custom
import { institutionsRoutes } from "./v1/institutions/institutions.routes.js";
// Rotas OpenAPI (V1)
import { liturgyRoutes } from "./v1/liturgy/liturgy.routes.js";
import { musicsRoutes } from "./v1/musics/musics.routes.js";
import {
  getPalcoWs,
  palcoRoutes,
  registerPalcoWs,
  setPalcoWs,
} from "./v1/palco/palco.routes.js";
import { rafflesRoutes } from "./v1/raffles/raffles.routes.js";
import { remoteRoutes } from "./v1/remote/remote.routes.js";
import { telemetryRoutes } from "./v1/telemetry/telemetry.routes.js";
// Central de Tickets (B1)
import { buildTicketsRoutes } from "./v1/tickets/tickets.routes.js";

// Rotas compativeis (nao-OpenAPI)

import { createRoute, z } from "@hono/zod-openapi";
import { zodErrorHook } from "./lib/zodErrorHook.js";

export function createApp() {
  const app = new OpenAPIHono({ defaultHook: zodErrorHook });
  // Esquema de auth referenciado por `security` nas rotas protegidas (PG-054 / gap sistêmico).
  app.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
  });

  // Onda 3 RF-02: span raiz + x-trace-id + log JSON correlacionado por request.
  // Primeiro de todos (outermost) para cobrir CORS, rate-limit e rotas.
  app.use("*", traceRequest);

  // Anti-bot/script kiddie (SEC-7): outermost — bloqueia UA de bots antes
  // de qualquer processamento (CORS, rate-limit, rotas)
  // SEC-7 review: escopo real da API é /v1/*. /v1/health excluído do UA-block
  // (healthcheck do container e monitores da Hostinger usam curl e precisam passar).
  app.use("/v1/*", async (c, next) => {
    if (c.req.path === "/v1/health") return next();
    return antiBotMiddleware(c, next);
  });

  // RF-03: CORS configurável via CORS_ORIGINS (default * para compat com apps)
  // allowHeaders explícito: Electron/web mandam X-Partner-Key e X-Client-*
  // (preflight); sem a lista, CORS restrito derruba o OPTIONS.
  // PG-014/F-03: token especial `loopback` na lista aceita origens
  // http(s)://(localhost|127.0.0.1|[::1]):<porta> de QUALQUER porta — o
  // Electron carrega o renderer de um servidor local efêmero
  // (renderer-server.mjs) cuja porta é escolhida pelo SO; `null` continua
  // aceito como entrada literal (Electron empacotado via loadFile/file://).
  const LOOPBACK_ORIGIN_RE =
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
  const buildOriginMatcher = (list: string[]) => {
    const exact = new Set(list.filter((o) => o !== "loopback"));
    const allowLoopback = list.includes("loopback");
    return (origin: string): string | undefined => {
      if (exact.has(origin)) return origin;
      if (allowLoopback && LOOPBACK_ORIGIN_RE.test(origin)) return origin;
      return undefined; // sem ACAO — browser bloqueia
    };
  };
  // PG-014/F-03-followup: fail-closed em produção — CORS_ORIGINS unset no
  // boot derruba a API alto e visível (throw), nunca volta ao wildcard "*"
  // silenciosamente (CAVEAT 1 do review do PR #339). Dev/stg/test mantêm o
  // default "*". Dupla barreira: validateEnv() também lança (index.ts).
  const corsOrigins = process.env.CORS_ORIGINS ?? "*";
  if (
    process.env.NODE_ENV === "production" &&
    !process.env.CORS_ORIGINS?.trim()
  ) {
    throw new Error(
      "CORS_ORIGINS é obrigatória em produção (fail-closed): defina a lista de origens no .env — não subir com wildcard.",
    );
  }
  const allowHeaders = [
    "Content-Type",
    "Authorization",
    "X-Partner-Key",
    "X-Client-Platform",
    "X-Client-Version",
    "X-Tenant",
    "Api-Token",
  ];
  const corsConfig =
    corsOrigins === "*"
      ? { allowHeaders }
      : {
          origin: buildOriginMatcher(
            corsOrigins.split(",").map((o) => o.trim()),
          ),
          allowHeaders,
        };
  app.use("*", cors(corsConfig));
  // SEC-3 (api#124): CSP por rota — a API não serve HTML (default-src 'none'),
  // mas DUAS superfícies servem: /palco (receiver com script inline + WS) e
  // /doc (Scalar via CDN). Override pós-secureHeaders somente nessas rotas.
  // Registrado ANTES do secureHeaders de propósito: ambos aplicam pós-next(),
  // este executa por último e vence.
  const cspOverrides: Array<[RegExp, string]> = [
    [
      // SEC-3 (api#124): media-document — abrir mp3/cover direto na URL no
      // browser faz o player nativo herdar o CSP; default-src 'none' bloqueia
      // o próprio playback. Override só em /file/*; script/object/frame
      // seguem bloqueados (fallback default-src).
      /^\/file\//,
      "media-src 'self'; img-src 'self'",
    ],
    [
      /^\/palco(\/|$)/,
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws: wss:",
    ],
    [
      // Cadastro do sorteio online: página própria, sem nada inline.
      /^\/sorteio\//,
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    ],
    [
      /^\/doc$/,
      // SEC-3: o HTML do @scalar/hono-api-reference injeta <script type="module">
      // inline (371 chars). Hash exato em vez de 'unsafe-inline' — se o pacote
      // Scalar mudar o inline, test/integration/sec3-security-headers.test.ts
      // quebra e o hash abaixo deve ser recalculado do HTML servido.
      // SEC-3: hash do script inline do Scalar, computado no browser (crypto.subtle)
      // sobre o HTML servido. Se o pacote @scalar/hono-api-reference mudar o
      // inline, test/integration/sec3-security-headers.test.ts quebra e o hash
      // abaixo deve ser recalculado do HTML servido.
      "default-src 'self'; script-src 'self' 'sha256-cJJuuIl7sR6XSe3HJ7vUlnJlP9y1BeLiX0XJPjPWRPc=' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://cdn.jsdelivr.net",
    ],
  ];
  app.use("*", async (c, next) => {
    await next();
    const override = cspOverrides.find(([re]) => re.test(c.req.path));
    if (override) c.res.headers.set("content-security-policy", override[1]);
    // PG-014/F-03: com CORS_ORIGINS restrito o secureHeaders global endurece CORP
    // para same-origin — mas /file/* (covers/MP3) é embutida cross-origin no-cors
    // (<img>/<audio>) pelo web PWA e Electron; same-origin aqui quebra a mídia
    // (ERR_BLOCKED_BY_RESPONSE.NotSameOrigin, reproduzido no stg 11/12/2026).
    // Override pós-secureHeaders: só /file/* volta a cross-origin.
    if (corsOrigins !== "*" && /^\/file\//.test(c.req.path)) {
      c.res.headers.set("cross-origin-resource-policy", "cross-origin");
    }
  });
  // RF-01: secure headers globais
  app.use(
    "*",
    secureHeaders({
      referrerPolicy: "strict-origin-when-cross-origin",
      // SEC-3 (api#124): CSP default-src 'none' — API não serve HTML
      contentSecurityPolicy: { defaultSrc: ["'none'"] },
      // CORP: bloqueia subrecursos (img/audio) de origem cruzada. Em dev
      // (CORS_ORIGINS=*) liberamos cross-origin p/ o web na 5173 e o
      // Electron carregarem mídia da API; em prod mantém same-origin.
      crossOriginResourcePolicy:
        corsOrigins === "*" ? "cross-origin" : "same-origin",
      // HSTS só quando HTTPS real estiver ativo (domínio próprio + Tunnel)
      strictTransportSecurity:
        process.env.NODE_ENV === "production"
          ? "max-age=31536000; includeSubDomains"
          : undefined,
    }),
  );
  // Rate limiting Token Bucket (boas práticas louvorja/api)
  app.use("*", rateLimit);

  // X-Partner-Key opcional (.planning/partner-keys): sem header nada muda;
  // token inválido/revogado = 401. Depois do rate limit para que tentativa
  // de token também gaste a cota do IP; o limite continua por IP.
  app.use("*", partnerKey);

  // Prometheus: coleta pós-next, sem derrubar a request. /metrics fica de fora.
  app.use("*", metricsMiddleware);

  // SEC-6 Fase 0 (api#127): contagem por IP/min — LOG-ONLY, nunca bloqueia.
  // Desligável sem deploy: TELEMETRY_DISABLED=true
  app.use("*", telemetryMiddleware);

  // RF-02: error handler global — nunca vaza stack/erro cru do SQLite
  app.onError((err, c) => {
    console.error("[piano-api] unhandled error:", err.message);
    reportError(err, {
      route: c.req.routePath || "unmatched",
      method: c.req.method,
    });
    return c.json({ error: "Internal Server Error" }, 500);
  });
  app.notFound((c) => c.json({ error: "Not Found" }, 404));

  const healthRoute = createRoute({
    method: "get",
    path: "/v1/health",
    tags: ["health"],
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              status: z.string(),
              version: z.string(),
              uptime: z.number(),
              db_size: z.number(),
              tables: z.number(),
            }),
          },
        },
        description: "Healthcheck da API",
      },
    },
  });

  app.openapi(healthRoute, (c) => {
    const stats = getDbStats();
    return c.json(
      {
        status: "ok",
        version: APP_VERSION,
        uptime: Math.floor(process.uptime()),
        db_size: stats.sizeBytes,
        tables: stats.tableCount,
      },
      200,
    );
  });

  app.get(
    "/metrics",
    // PG-014 F-01: gate X-Infra-Token fail-closed (INFRA_TOKEN)
    infraTokenAuth,
    metricsHandler,
  );

  // WT-5J: receiver desktop/TV browser na mesma origem da API/relay.
  // `index: "index.html"` evita redirect que descartaria ?code= e ?api=.
  app.get("/palco/client-identity.js", (c) => {
    c.header("Content-Type", "application/javascript; charset=utf-8");
    c.header("Cache-Control", "no-store");
    return c.body(receiverIdentityScript());
  });
  app.use("/palco", serveStatic({ root: "./static", index: "index.html" }));
  app.use("/palco/", serveStatic({ root: "./static", index: "index.html" }));
  app.use("/palco/*", serveStatic({ root: "./static" }));

  // Cadastro do sorteio online (QR Code): a página lê o código da própria URL.
  app.use("/sorteio/assets/*", serveStatic({ root: "./static" }));
  app.get(
    "/sorteio/:code",
    serveStatic({ path: "./static/sorteio/index.html" }),
  );

  // Anexar roteadores Zod V1
  app.route("/v1/musics", musicsRoutes);
  app.route("/v1/albums", albumsRoutes);
  app.route("/v1/categories", categoriesRoutes);
  app.route("/", compatRoutes);

  app.route("/v1/bible", bibleRoutes);
  app.route("/v1/catalog", catalogRoutes);
  app.route("/v1/liturgy", liturgyRoutes);
  app.route("/v1/remote", remoteRoutes);
  app.route("/v1/raffles", rafflesRoutes);
  app.use("/v1/custom/*", tenantMiddleware);
  app.route("/v1/custom", customRoutes);
  app.route("/v1/custom", syncRoutes);
  app.route("/v1/custom", communityReviewRoutes);
  app.route("/v1/custom", membersRoutes);
  app.route("/v1/custom", memberAreaRoutes);
  app.route("/v1/institutions", institutionsRoutes);
  app.route("/v1/geo", geoVisitRoutes);
  app.route("/v1/geo", geoTimeseriesRoutes);
  app.route("/v1/telemetry", telemetryRoutes);
  app.route("/v1/palco", palcoRoutes);
  // Atualização do apk Android (manifesto + download), sem auth.
  app.route("/v1/app", appRoutes);
  // Central de Tickets (B1) — intake público, portal, triagem, KB, IA
  app.route("/v1/tickets", buildTicketsRoutes());

  // WT-5a: WS do relay do Palco — mesmo app raiz (requisito do @hono/node-ws)
  setPalcoWs(createNodeWebSocket({ app }));
  registerPalcoWs(app, getPalcoWs());

  // SEC-5 (api#126): docs e spec OpenAPI so existem fora de producao.
  // Em producao as rotas nao sao registradas e o notFound global responde 404,
  // sem entregar o mapa das rotas de negocio para enumeracao/IDOR.
  if (process.env.NODE_ENV !== "production") {
    // Registrar especificacao OpenAPI
    // (scheme bearerAuth registrado no topo de createApp — PG-054)
    app.doc("/openapi.json", {
      openapi: "3.0.0",
      info: {
        version: APP_VERSION,
        title: "Piano Louvor JA API",
        description:
          "API propria drop-in replacement para api.louvorja.com.br.\n\nFornece catalogo de musicas, hinos, albuns, categorias e biblia.\n\n**Endpoints de compatibilidade** (`/json_db/*`, `/file/*`, `/db/*`) nao aparecem nesta documentacao pois usam path matching dinamico.",
      },
    });

    // Interface Scalar API Reference (https://scalar.com)
    app.get(
      "/doc",
      apiReference({
        url: "/openapi.json",
        pageTitle: "Piano Louvor JA API",
        theme: "purple",
        layout: "modern",
        defaultHttpClient: {
          targetKey: "js",
          clientKey: "fetch",
        },
      }),
    );
  }

  // Montar rotas compat ao final
  // Bypass temporario de tipagem pro Hono classico

  return app;
}
