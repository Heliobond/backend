import express from "express";
import cors from "cors";
import cron, { ScheduledTask } from "node-cron";
import * as grpc from "@grpc/grpc-js";
import { config, initEnv, resolveMetadataPinnerConfig } from "./config";
import { getTotalProjects } from "./lib/registry";
import swaggerUi from "swagger-ui-express";
import iotRouter from "./routes/iot";
import adminRouter from "./routes/admin";
import projectsRouter from "./routes/projects";
import portfolioRouter from "./routes/portfolio";
import rolesRouter from "./routes/roles";
import batchRouter from "./routes/batch";
import webhooksRouter from "./routes/webhooks";
import { startWebhookCleanup, stopWebhookCleanup } from "./lib/webhooks";
import historyRouter from "./routes/history";
import priceHistoryRouter from "./routes/priceHistory";
import panelsRouter from "./routes/panels";
import metadataRouter from "./routes/metadata";
import dashboardRouter from "./routes/dashboard";
import emailRouter, { publicEmailRouter } from "./routes/email";
import anomalyRouter from "./routes/anomaly";
import anomalyAdminRouter from "./routes/anomaly-admin";
import scoringFormulasRouter from "./routes/scoring-formulas";
import chainsRouter from "./routes/chains";
import satelliteSourcesRouter from "./routes/satellite-sources";
import aggregateRouter from "./routes/aggregate";
import comparisonRouter from "./routes/comparison";
import benchmarkingRouter from "./routes/benchmarking";
import financialRouter from "./routes/financial";
import forecastRouter from "./routes/forecast";
import maintenanceRouter from "./routes/maintenance";
import investorRouter from "./routes/investor";
import investorActivityRouter from "./routes/investorActivity";
import apiKeysRouter from "./routes/apiKeys";
import notificationsRouter, { publicNotificationsRouter } from "./routes/notifications";
import { creatorApplicationsRouter, creatorAdminRouter } from "./routes/creatorApplications";
import oracleStatusRouter from "./routes/oracle-status";
import { createHandler } from "graphql-http/lib/use/express";
import { graphqlSchema, graphqlRoot, createGraphQLContext } from "./graphql/schema";
import { validateGraphQLDocument } from "./graphql/security";
import { createRequestTimeout } from "./middleware/requestTimeout";
import { startGrpcServer } from "./grpc/server";
import { assignRole } from "./lib/roles";
import { runHourlyScoreUpdate } from "./lib/scoreUpdateCron";
import { runTxQueueRetry } from "./lib/txQueueRetryCron";
import { isErrorRateLimited } from "./lib/error-limiter";
import { isRpcOutageExtended, getRpcStatus } from "./lib/stellar";
import { indexer } from "./lib/indexer";
import { getHealth, getReadiness, recordCronRun } from "./lib/health";
import { getMetrics } from "./lib/metrics";
import { register } from "./lib/prometheus";
import { prometheusMiddleware } from "./middleware/prometheusMiddleware";
import { attachWebSocketServer } from "./lib/websocket";
import { rpcPool } from "./lib/stellar";
import { openApiSpec } from "./lib/swagger";
import { requestLogger } from "./middleware/requestLogger";
import { errorHandler, notFoundHandler, errorBody } from "./middleware/errors";
import { sanitizeInputs } from "./middleware/sanitize";
import { securityHeaders, permissionsHeaders } from "./middleware/securityHeaders";
import { publicLimiter, adminLimiter, parseTrustProxy } from "./middleware/rateLimit";
import {
  versionHeaders,
  acceptVersion,
  deprecationHeaders,
  legacyApiUsage,
} from "./middleware/versioning";
import { runWithCorrelationId, generateCorrelationId } from "./lib/correlation";
import { logger } from "./lib/logger";
import { getTraces, getTraceSummary } from "./lib/tracer";
import { tracingMiddleware } from "./middleware/tracing";
import { checkScheduledRotations } from "./lib/apiKeys";
import { ipWhitelist } from "./middleware/ipWhitelist";
import { apiKeyAuth } from "./middleware/apiKeyAuth";
import { requestSigning } from "./middleware/requestSigning";
import { requireAdminBearer } from "./middleware/requireAdminBearer";
import { initApm } from "./lib/apm";
import { csrfProtection } from "./middleware/csrf";
import { startSecretRotation, stopSecretRotation, getSecretsStatus } from "./lib/secrets";
import { setLogLevel, getLogLevel } from "./lib/logger";
import { getMigrationStatus, runMigrations, rollbackMigration } from "./lib/migrations";
import { featureFlagContext, registerFlagRoutes } from "./middleware/featureFlags";
import { getFlagAnalytics } from "./lib/feature-flags";
import { compressionMiddleware, getCompressionMetrics } from "./middleware/compression";
import { handleListenError } from "./lib/listen-errors";
import { initBenchmarkSamples } from "./lib/benchmarking";
import { createBenchmarkSampleInitializer } from "./lib/benchmarkStartup";
import { createCronRunTracker, createShutdownSteps, runShutdownSequence } from "./lib/shutdown";
import { getImpactCertificatePublicKey } from "./lib/impactCertificate";
import telemetryRouter, { telemetryJsonParser } from "./routes/telemetry";
import { TELEMETRY_PATHS } from "./lib/telemetry";

// Startup side effects (env validation, process handlers, APM, cron jobs,
// HTTP/gRPC binding) live in `bootstrap()` at the bottom of this file and run
// only outside a test runner. Importing `app` (e.g. from tests) therefore
// constructs the real Express app without binding any port.

const app = express();
const PORT = config.PORT;

function parseTimeoutMs(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const REQUEST_TIMEOUT_MS = parseTimeoutMs(process.env.REQUEST_TIMEOUT_MS, 30000);
const ADMIN_REQUEST_TIMEOUT_MS = parseTimeoutMs(process.env.ADMIN_REQUEST_TIMEOUT_MS, 60000);

// Trust proxy configuration — required for Express to parse X-Forwarded-For
// via req.ip / req.ips.  Without this, ipWhitelist must hand-parse headers,
// which is vulnerable to spoofing.
//
// TRUST_PROXY values:
//  - "false"  (default) — no proxy; req.ip is the direct peer address
//  - "true"            — trust all proxies (single hop)
//  - "loopback"        — trust loopback (127.0.0.1/8, ::1) only
//  - a CIDR or IP      — trust specific proxy IP(s)
//  - a number N         — trust the first N hops in X-Forwarded-For
const trustProxy = process.env.TRUST_PROXY || config.TRUST_PROXY || "false";
app.set("trust proxy", parseTrustProxy(trustProxy));

// Validate CORS origin
function validateCorsOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;

  if (origin === "*") {
    logger.warn("[startup] WARNING: CORS origin is wildcard ('*'), allowing all origins");
    return origin;
  }

  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      logger.warn(`[startup] WARNING: CORS origin has invalid protocol: ${origin}`);
    }
  } catch {
    throw new Error(
      `Invalid FRONTEND_URL format: "${origin}". Must be a valid URL (e.g., http://localhost:3000)`,
    );
  }

  if (origin === "http://localhost:3000" && config.NODE_ENV === "production") {
    logger.warn(
      "[startup] WARNING: CORS origin is localhost default in production. Set FRONTEND_URL properly.",
    );
  }

  return origin;
}

const corsOrigin = validateCorsOrigin(config.FRONTEND_URL);

// Timezone for all cron schedules. Defaults to UTC so behaviour is identical
// across servers regardless of OS locale. Override with e.g. CRON_TIMEZONE=America/New_York.
const CRON_TIMEZONE = config.CRON_TIMEZONE;

app.use(prometheusMiddleware);
app.use(tracingMiddleware);
app.use(securityHeaders);
app.use(permissionsHeaders);
app.use(cors({ origin: corsOrigin, exposedHeaders: ["Idempotent-Replayed"] }));
app.use(
  compressionMiddleware({
    threshold: parseInt(process.env.COMPRESSION_THRESHOLD ?? "1024", 10),
    level: parseInt(process.env.COMPRESSION_LEVEL ?? "6", 10),
  }),
);
app.use(createRequestTimeout(REQUEST_TIMEOUT_MS));
app.use("/v1/admin", createRequestTimeout(ADMIN_REQUEST_TIMEOUT_MS));
app.use("/api/admin", createRequestTimeout(ADMIN_REQUEST_TIMEOUT_MS));
app.post(TELEMETRY_PATHS, telemetryJsonParser);
app.use(express.json({ limit: config.BODY_SIZE_LIMIT }));
app.use(sanitizeInputs);
app.use(csrfProtection);
app.use(requestLogger);
app.use(featureFlagContext);

// ── Liveness ────────────────────────────────────────────────────────────────
app.get("/health", async (_req, res) => res.json(await getHealth()));

app.get("/.well-known/heliobond-impact-key", (_req, res) => {
  res.json({ algorithm: "Ed25519", public_key: getImpactCertificatePublicKey() });
});

// ── Prometheus metrics ──────────────────────────────────────────────────────
app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

// ── Readiness ────────────────────────────────────────────────────────────────
app.get("/ready", async (_req, res) => {
  const readiness = await getReadiness();
  res.status(readiness.status === "ready" ? 200 : 503).json(readiness);
});

// ── Metrics dashboard ────────────────────────────────────────────────────────
app.get("/v1/metrics", adminLimiter, requireAdminBearer, (_req, res) => {
  res.json(getMetrics());
});

// ── Compression metrics ────────────────────────────────────────────────────
app.get("/v1/admin/compression", ipWhitelist, adminLimiter, (_req, res) => {
  res.json(getCompressionMetrics());
});

// ── Trace export ─────────────────────────────────────────────────────────────
app.get("/v1/traces", adminLimiter, requireAdminBearer, (req, res) => {
  const correlationId = req.query.correlation_id as string | undefined;
  const limit = Math.min(parseInt((req.query.limit as string) || "100", 10), 500);
  const since = req.query.since ? parseInt(req.query.since as string, 10) : undefined;
  res.json({
    summary: getTraceSummary(),
    spans: getTraces({ correlationId, limit, since }),
  });
});

// ── Swagger UI at /docs ─────────────────────────────────────────────────────
// Swagger UI bootstraps with an inline script, which the global CSP blocks.
app.use("/docs", (_req, res, next) => {
  res.removeHeader("Content-Security-Policy");
  next();
});
app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));
// Raw OpenAPI spec for tooling
app.get("/docs.json", (_req, res) => res.json(openApiSpec));

// ── Secrets status endpoint ─────────────────────────────────────────────────
app.get("/v1/admin/secrets/status", ipWhitelist, adminLimiter, requireAdminBearer, (_req, res) => {
  res.json(getSecretsStatus());
});

// ── Migration management ──────────────────────────────────────────────────
app.get(
  "/v1/admin/migrations",
  ipWhitelist,
  adminLimiter,
  requireAdminBearer,
  async (_req, res, next) => {
    try {
      const status = await getMigrationStatus();
      res.json(status);
    } catch (err) {
      next(err);
    }
  },
);

app.post(
  "/v1/admin/migrations/up",
  ipWhitelist,
  adminLimiter,
  requireAdminBearer,
  async (_req, res, next) => {
    try {
      const result = await runMigrations();
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

app.post(
  "/v1/admin/migrations/rollback",
  ipWhitelist,
  adminLimiter,
  requireAdminBearer,
  async (_req, res, next) => {
    try {
      const result = await rollbackMigration();
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── Log level management ───────────────────────────────────────────────────
app.get("/v1/admin/logging/level", ipWhitelist, adminLimiter, requireAdminBearer, (_req, res) => {
  res.json({ level: getLogLevel() });
});

app.put("/v1/admin/logging/level", ipWhitelist, adminLimiter, requireAdminBearer, (req, res) => {
  const { level } = req.body as { level?: string };
  if (!level) {
    res.status(400).json(errorBody("missing_level", "Log level is required"));
    return;
  }
  try {
    setLogLevel(level as any);
    res.json({ level: getLogLevel(), message: "Log level updated successfully" });
  } catch (err) {
    res
      .status(400)
      .json(errorBody("invalid_level", err instanceof Error ? err.message : String(err)));
  }
});

// ── Feature flag analytics ───────────────────────────────────────────────
app.get(
  "/v1/admin/feature-flags/analytics",
  ipWhitelist,
  adminLimiter,
  requireAdminBearer,
  (_req, res) => {
    res.json(getFlagAnalytics());
  },
);

// Register feature flag CRUD routes under /v1/admin
const flagAdminRouter = express.Router();
registerFlagRoutes(flagAdminRouter);
app.use("/v1/admin", ipWhitelist, adminLimiter, requireAdminBearer, flagAdminRouter);

// ── v1 routes (current) ──────────────────────────────────────────────────────
const v1 = express.Router();
v1.use(versionHeaders);
v1.use(acceptVersion);

v1.use("/iot", publicLimiter, apiKeyAuth, iotRouter);
v1.use("/admin", ipWhitelist, adminLimiter, requestSigning, adminRouter);
v1.use("/admin/batch", ipWhitelist, adminLimiter, requestSigning, batchRouter);
// Project sub-routes and the literal `/aggregate` path must be registered
// before the general `/projects` mount below. Otherwise `/projects/aggregate`
// is captured by `projectsRouter`'s `/:id` route (id="aggregate"), which
// `parseProjectId` rejects with 400 (#760).
v1.use("/projects/aggregate", publicLimiter, apiKeyAuth, aggregateRouter);
v1.use("/projects/:id/history", publicLimiter, apiKeyAuth, historyRouter);
v1.use("/projects/:id/price-history", publicLimiter, apiKeyAuth, priceHistoryRouter);
v1.use("/projects", publicLimiter, apiKeyAuth, projectsRouter);
v1.use("/portfolio", publicLimiter, apiKeyAuth, portfolioRouter);
v1.use("/roles", ipWhitelist, adminLimiter, requireAdminBearer, rolesRouter);
v1.use("/webhooks", ipWhitelist, adminLimiter, requestSigning, webhooksRouter);
v1.use("/panels", ipWhitelist, adminLimiter, requestSigning, panelsRouter);
v1.use("/metadata", ipWhitelist, adminLimiter, metadataRouter);
v1.use("/dashboards", publicLimiter, apiKeyAuth, dashboardRouter);
// The public router hosts GET/POST /unsubscribe so mail-client link-follows
// (no admin headers, no IP allowlist) actually work. It MUST be mounted
// before the admin router so Express matches the public handlers first;
// everything else falls through to the admin mount below (#763).
v1.use("/email", publicLimiter, publicEmailRouter);
v1.use("/email", ipWhitelist, adminLimiter, requestSigning, emailRouter);
v1.use("/anomaly", publicLimiter, anomalyRouter);
v1.use(
  "/anomaly",
  ipWhitelist,
  adminLimiter,
  requireAdminBearer,
  requestSigning,
  anomalyAdminRouter,
);
v1.use("/scoring/formulas", ipWhitelist, adminLimiter, requestSigning, scoringFormulasRouter);
v1.use("/chains", publicLimiter, adminLimiter, chainsRouter);
v1.use("/satellite-sources", ipWhitelist, adminLimiter, requestSigning, satelliteSourcesRouter);
v1.use("/comparison", publicLimiter, apiKeyAuth, comparisonRouter);
v1.use("/benchmarking", publicLimiter, apiKeyAuth, benchmarkingRouter);
v1.use("/financial", publicLimiter, apiKeyAuth, financialRouter);
v1.use("/forecast", publicLimiter, apiKeyAuth, forecastRouter);
v1.use("/maintenance", publicLimiter, apiKeyAuth, maintenanceRouter);
v1.use("/investor", publicLimiter, apiKeyAuth, investorRouter);
v1.use("/investors", publicLimiter, investorActivityRouter);
v1.use("/status/oracle", publicLimiter, oracleStatusRouter);
v1.use("/admin/api-keys", ipWhitelist, adminLimiter, requestSigning, apiKeysRouter);
v1.use("/notifications", publicLimiter, publicNotificationsRouter); // email-link targets (confirm/unsubscribe)
v1.use("/notifications", publicLimiter, apiKeyAuth, notificationsRouter);
v1.use("/telemetry", telemetryRouter); // frontend error + web-vitals beacon (#770)
// Creator onboarding (#771): wallet-authenticated creator routes and
// bearer-authenticated admin review routes.
v1.use("/creators", publicLimiter, creatorApplicationsRouter);
v1.use("/admin/creators", ipWhitelist, adminLimiter, creatorAdminRouter);

// Mount the versioned router. Without this every `/v1/*` route registered above
// is unreachable (the request falls through to the JSON 404 handler).
app.use("/v1", v1);

// ── Legacy /api paths (deprecated) ──────────────────────────────────────────
// Kept for backward compatibility; will be removed after 2027-01-01.
app.use("/api", legacyApiUsage(), deprecationHeaders, versionHeaders);
app.use("/api/iot", publicLimiter, apiKeyAuth, iotRouter);
app.use("/api/admin", ipWhitelist, adminLimiter, adminRouter);
app.use("/api/admin/batch", ipWhitelist, adminLimiter, batchRouter);
app.use("/api/projects/aggregate", publicLimiter, apiKeyAuth, aggregateRouter);
app.use("/api/projects/:id/history", publicLimiter, apiKeyAuth, historyRouter);
app.use("/api/projects/:id/price-history", publicLimiter, apiKeyAuth, priceHistoryRouter);
app.use("/api/projects", publicLimiter, apiKeyAuth, projectsRouter);
app.use("/api/portfolio", publicLimiter, apiKeyAuth, portfolioRouter);
app.use("/api/roles", ipWhitelist, adminLimiter, rolesRouter);
app.use("/api/webhooks", ipWhitelist, adminLimiter, requestSigning, webhooksRouter);
app.use("/api/panels", ipWhitelist, adminLimiter, panelsRouter);
app.use("/api/metadata", ipWhitelist, adminLimiter, metadataRouter);
app.use("/api/dashboard", publicLimiter, apiKeyAuth, dashboardRouter);
app.use("/api/email", publicLimiter, publicEmailRouter);
app.use("/api/email", ipWhitelist, adminLimiter, emailRouter);
app.use("/api/comparison", publicLimiter, apiKeyAuth, comparisonRouter);
app.use("/api/benchmarking", publicLimiter, apiKeyAuth, benchmarkingRouter);
app.use("/api/financial", publicLimiter, apiKeyAuth, financialRouter);
app.use("/api/forecast", publicLimiter, apiKeyAuth, forecastRouter);
app.use("/api/maintenance", publicLimiter, apiKeyAuth, maintenanceRouter);
app.use("/api/investor", publicLimiter, apiKeyAuth, investorRouter);
app.use("/api/investors", publicLimiter, apiKeyAuth, investorActivityRouter);
app.use("/api/admin/api-keys", ipWhitelist, adminLimiter, apiKeysRouter);
app.use("/api/telemetry", telemetryRouter); // legacy alias for #770

// JSON 404 for anything unmatched, then the structured error handler.
app.use(notFoundHandler);
app.use(errorHandler);

export { app };

/**
 * Register process-level handlers, validate the environment, and bind the
 * HTTP/gRPC servers. Invoked on startup outside a test runner (see the bottom
 * of the file), so importing `app` from tests constructs the real Express app
 * without side effects such as opening sockets or scheduling cron jobs.
 */
function bootstrap(): void {
  initEnv();
  getImpactCertificatePublicKey();
  const pinnerConfig = resolveMetadataPinnerConfig(process.env);
  if (pinnerConfig.mode === "http" && pinnerConfig.url) {
    logger.info("[startup] creator metadata pinner configured", {
      mode: pinnerConfig.mode,
      timeoutMs: pinnerConfig.timeoutMs,
    });
  } else if (pinnerConfig.mode === "http") {
    logger.warn(
      "[startup] creator approvals are unavailable until METADATA_PINNER_URL is configured",
    );
  } else {
    logger.info("[startup] creator metadata pinner running in local deterministic mode");
  }

  // ── Process-level error handlers (#694) ──────────────────────────────────────
  // These handlers must be registered early (before any async work) to catch
  // unhandled promise rejections and uncaught exceptions that would otherwise
  // crash the process silently or with only a deprecation warning.
  process.on("unhandledRejection", (reason: unknown, promise: Promise<unknown>) => {
    logger.error("[unhandledRejection] Unhandled promise rejection detected", {
      ...logger.formatError(reason),
      promise: String(promise),
    });
    gracefulShutdown("unhandledRejection").catch(() => process.exit(1));
  });

  process.on("uncaughtException", (err: Error) => {
    logger.error("[uncaughtException] Uncaught exception detected", logger.formatError(err));
    process.exit(1);
  });

  // Seed initial admin from env var (RBAC bootstrap)
  const initialAdminUserId = process.env.INITIAL_ADMIN_USER_ID?.trim();
  if (initialAdminUserId) {
    assignRole(initialAdminUserId, "admin");
  }

  // Initialize APM before accepting traffic so auto-instrumentations (e.g. pg)
  // hook modules before the first request; errors are logged and never block startup.
  const apmInitPromise = initApm().catch((err: Error) => {
    logger.error("[startup] APM initialization failed:", { error: err.message });
  });

  if (!process.env.ADMIN_API_KEY) {
    logger.warn(
      "[startup] WARNING: ADMIN_API_KEY is not set. Admin endpoints will return 500 errors.",
    );
  }

  if (!process.env.REQUEST_SIGNING_SECRET) {
    logger.warn(
      "[startup] WARNING: REQUEST_SIGNING_SECRET is not set. Admin endpoints will not verify request signatures.",
    );
  }

  // ── Cron: index contract events every 5 minutes ──────────────────────────────
  // `cronTasks` and `scheduleCron` are declared here (not at the bottom of the
  // file) because the first scheduleCron call below pushes into the array — a
  // const declared later would still be in its temporal dead zone here.
  const cronTasks: ScheduledTask[] = [];

  // Tracks the promise returned by each running cron handler so shutdown can
  // await work that is already in flight (node-cron's stop() only silences
  // future ticks — see #693).
  const cronRunTracker = createCronRunTracker();

  function scheduleCron(
    expression: string,
    fn: () => void | Promise<void>,
    opts?: { timezone?: string },
  ): void {
    const task = cron.schedule(expression, cronRunTracker.wrap(fn), opts);
    cronTasks.push(task);
  }

  scheduleCron(
    "*/5 * * * *",
    async () => {
      if (isShuttingDown) return;
      try {
        logger.info("[cron] indexing new events");
        await indexer.poll();
        recordCronRun("indexer", "success");
      } catch (err) {
        if (!isErrorRateLimited("cron:indexer")) {
          logger.error("[cron] indexer poll failed", logger.formatError(err));
        }
        recordCronRun("indexer", "error");
      }
    },
    { timezone: CRON_TIMEZONE },
  );

  // ── Cron: hourly score update ────────────────────────────────────────────────
  // Guards against overlapping runs: with many projects and sequential Soroban
  // transactions, a run can take longer than the 1-hour schedule interval. Without
  // this lock, an overlapping invocation could submit duplicate on-chain updates.
  let isScoreUpdateRunning = false;

  scheduleCron(
    "0 * * * *",
    async () => {
      if (isShuttingDown) return;
      if (isScoreUpdateRunning) {
        logger.warn("[cron] hourly score update already in progress, skipping this run");
        return;
      }
      isScoreUpdateRunning = true;
      try {
        await runHourlyScoreUpdate();
      } finally {
        isScoreUpdateRunning = false;
      }
    },
    { timezone: CRON_TIMEZONE },
  );

  // ── Cron: retry queued transactions every 5 minutes ──────────────────────────
  scheduleCron(
    "*/5 * * * *",
    async () => {
      if (isShuttingDown) return;
      await runTxQueueRetry();
    },
    { timezone: CRON_TIMEZONE },
  );

  // ── Cron: alert on extended RPC outage (every 5 minutes) ────────────────────
  scheduleCron(
    "*/5 * * * *",
    async () => {
      if (isShuttingDown) return;
      if (isRpcOutageExtended(config.RPC_OUTAGE_THRESHOLD_MS)) {
        const status = getRpcStatus();
        logger.error(
          `[alert] Stellar RPC outage detected: ` +
            `consecutiveFailures=${status.consecutiveFailures}, ` +
            `outageDurationMs=${status.outageDurationMs}, ` +
            `lastSuccessAgoMs=${status.lastSuccessAgoMs}`,
        );
      }
    },
    { timezone: CRON_TIMEZONE },
  );

  // ── Cron: check API key rotations every hour ────────────────────────────────
  scheduleCron(
    "0 * * * *",
    () => {
      if (isShuttingDown) return;
      try {
        const rotated = checkScheduledRotations();
        if (rotated.length > 0) {
          logger.info("[cron] API key rotations executed", {
            count: rotated.length,
            key_ids: rotated.map((k) => k.id),
          });
        }
      } catch (err) {
        if (!isErrorRateLimited("cron:api-key-rotation")) {
          logger.error("[cron] API key rotation check failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        recordCronRun("api-key-rotation", "error");
      }
    },
    { timezone: CRON_TIMEZONE },
  );

  const initializeBenchmarkSamples = createBenchmarkSampleInitializer({
    getTotalProjects,
    seedSamples: initBenchmarkSamples,
    warn: logger.warn,
  });

  // ── Coordinated server startup (#692) ────────────────────────────────────────
  // Start both gRPC and HTTP servers in a coordinated way so that if either fails
  // to bind, the other is properly cleaned up. This prevents half-initialized state
  // where gRPC is running but HTTP isn't (or vice versa).
  let grpcServer: grpc.Server | null = null;

  app.get("/graphql-playground", (req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.send(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>GraphiQL</title>
        <link
          href="https://unpkg.com/graphiql@2.4.7/graphiql.min.css"
          rel="stylesheet"
          integrity="sha384-486GcFFVcFN0yj7LIp/vn7DVsuf2CTytJlNuqjHg0zF2g72zra2gWCNV2HBxJgC6"
          crossorigin="anonymous"
        />
      </head>
      <body style="margin: 0;">
        <div id="graphiql" style="height: 100vh;"></div>
        <script
          crossorigin="anonymous"
          integrity="sha384-DGyLxAyjq0f9SPpVevD6IgztCFlnMF6oW/XQGmfe+IsZ8TqEiDrcHkMLKI6fiB/Z"
          src="https://unpkg.com/react@18.3.1/umd/react.production.min.js"
        ></script>
        <script
          crossorigin="anonymous"
          integrity="sha384-gTGxhz21lVGYNMcdJOyq01Edg0jhn/c22nsx0kyqP0TxaV5WVdsSH1fSDUf5YJj1"
          src="https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js"
        ></script>
        <script
          crossorigin="anonymous"
          integrity="sha384-8da92RVD56z/pbOOnJ4Ud5qlhqEzDtJI6qVZjN88SCbOatpo4xVDeP3T0nmfTf+9"
          src="https://unpkg.com/graphiql@2.4.7/graphiql.min.js"
        ></script>
        <script>
          const fetcher = GraphiQL.createFetcher({ url: '/graphql' });
          ReactDOM.render(
            React.createElement(GraphiQL, { fetcher: fetcher }),
            document.getElementById('graphiql'),
          );
        </script>
      </body>
    </html>
  `);
  });

  // Coordinated HTTP + gRPC startup. The block was previously bare at the
  // top level of `bootstrap` (which is `void`) and parsed with a stray
  // `});` close — tsc reported TS1128 at the next statement and prettier
  // refused to parse the file at all. Wrap it in a self-executing async
  // IIFE so the awaits are inside an async context and the structural
  // mismatch is gone. The resulting promise is held in `serverPromise`
  // so `gracefulShutdown.closeHttpServer` can still await the http
  // server instance.
  const serverPromise: Promise<import("http").Server> = (async () => {
    await apmInitPromise;

    // First, start HTTP server
    const httpServer = await new Promise<import("http").Server>((resolve, reject) => {
      const server = app.listen(PORT, () => {
        logger.info(`[startup] HTTP server listening on port ${PORT}`);
        resolve(server);
      });
      server.on("error", (err: NodeJS.ErrnoException) => {
        handleListenError(err, PORT);
        reject(err);
      });
    });

    // Then start gRPC server
    try {
      grpcServer = await new Promise<grpc.Server>((resolve, reject) => {
        startGrpcServer(
          config.GRPC_PORT,
          (err, port) => {
            logger.error("[startup] gRPC server bind failed", { ...logger.formatError(err), port });
            reject(err);
          },
          resolve,
        );
      });
      logger.info("[startup] gRPC server started successfully");
    } catch (err) {
      logger.error("[startup] coordinated startup failed, exiting", logger.formatError(err));
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
      process.exit(1);
    }

    // Real-time score updates over WebSocket (ws://<host>/ws)
    attachWebSocketServer(httpServer);
    startWebhookCleanup();
    return httpServer;
  })();

  serverPromise.catch((err) => {
    logger.error("[startup] unhandled startup failure", logger.formatError(err));
    process.exit(1);
  });

  // GraphQL endpoint and playground setup
  app.all(
    "/graphql",
    createHandler({
      schema: graphqlSchema,
      rootValue: graphqlRoot,
      context: (req: any) => createGraphQLContext(req.raw) as any,
      validate: validateGraphQLDocument,
    }),
  );

  app.get("/graphql-playground", (req, res) => {
    // Generate a nonce for inline script CSP
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nonce = require("crypto").randomBytes(16).toString("hex");

    res.setHeader("Content-Type", "text/html");
    // Override CSP to allow inline script with nonce
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self' https://unpkg.com 'nonce-${nonce}'; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data:; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; connect-src 'self'`,
    );

    res.send(`
      <!DOCTYPE html>
      <html>
        <head>
          <title>GraphiQL</title>
          <link href="https://unpkg.com/graphiql/graphiql.min.css" rel="stylesheet" />
        </head>
        <body style="margin: 0;">
          <div id="graphiql" style="height: 100vh;"></div>
          <script crossorigin src="https://unpkg.com/react/umd/react.production.min.js"></script>
          <script crossorigin src="https://unpkg.com/react-dom/umd/react-dom.production.min.js"></script>
          <script crossorigin src="https://unpkg.com/graphiql/graphiql.min.js"></script>
          <script nonce="${nonce}">
            const fetcher = GraphiQL.createFetcher({ url: '/graphql' });
            ReactDOM.render(
              React.createElement(GraphiQL, { fetcher: fetcher }),
              document.getElementById('graphiql'),
            );
          </script>
        </body>
      </html>
    `);
  });

  // Periodically clear cached secrets so a rotated/compromised upstream
  // secret doesn't stay cached indefinitely (gated on SECRETS_ROTATION_ENABLED).
  startSecretRotation();

  // ── Graceful shutdown (#57, #693) ────────────────────────────────────────────
  let isShuttingDown = false;

  async function gracefulShutdown(signal: string): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;

    const shutdownTimeoutMs = config.SHUTDOWN_TIMEOUT_MS;
    const shutdownDeadlineMs = shutdownTimeoutMs * 3;
    let shutdownStep = "initializing";
    logger.info(
      `[${signal}] graceful shutdown initiated (step timeout: ${shutdownTimeoutMs}ms, total timeout: ${shutdownDeadlineMs}ms)`,
    );

    // Order is deliberate: stop producing work (cron scheduling, background
    // timers) *before* draining the resources that work uses. Draining HTTP first
    // let a scheduled job start mid-drain and race the teardown (#693). The whole
    // sequence is bounded by the `shutdownDeadlineMs` race below.
    const steps = createShutdownSteps({
      // 1. Stop cron scheduling so no new job is produced.
      stopCronScheduling: async () => {
        stopWebhookCleanup();
        logger.info(`[shutdown] stopping ${cronTasks.length} cron jobs…`);
        await Promise.all(cronTasks.map(async (task) => task.stop()));
        logger.info("[shutdown] cron jobs stopped");
      },
      // 2. Give work already in flight a chance to finish.
      awaitInFlightCron: async () => {
        const pending = cronRunTracker.pending();
        if (pending > 0) {
          logger.info(`[shutdown] awaiting ${pending} in-flight cron job(s)…`);
        }
        await cronRunTracker.drain();
        logger.info("[shutdown] in-flight cron jobs drained");
      },
      // 3. Stop the secret rotation timer so it doesn't fire after shutdown begins.
      stopBackgroundTimers: () => {
        stopSecretRotation();
      },
      // 4. Stop accepting new HTTP requests and drain in-flight ones.
      closeHttpServer: async () => {
        logger.info("[shutdown] closing HTTP server (draining in-flight requests)…");
        const server = await serverPromise;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        logger.info("[shutdown] HTTP server closed");
      },
      // 5. Drain the RPC connection pool (waits up to 10 s for active connections).
      drainRpc: async () => {
        logger.info("[shutdown] draining RPC connection pool…");
        try {
          await rpcPool.shutdown();
          logger.info("[shutdown] connection pool drained");
        } catch (err) {
          logger.error("[shutdown] pool drain error", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      // 6. Gracefully stop the gRPC server, letting in-flight/streaming RPCs
      // (e.g. StreamProjectScores) drain instead of being killed mid-stream.
      drainGrpc: async () => {
        if (!grpcServer) return;
        const server = grpcServer;
        logger.info("[shutdown] draining gRPC server…");
        await new Promise<void>((resolve) => {
          const forceTimer = setTimeout(() => {
            logger.warn("[shutdown] gRPC drain timed out, forcing shutdown");
            server.forceShutdown();
            resolve();
          }, shutdownTimeoutMs);
          server.tryShutdown((err) => {
            clearTimeout(forceTimer);
            if (err) {
              logger.error("[shutdown] gRPC shutdown error", { error: err.message });
            } else {
              logger.info("[shutdown] gRPC server stopped");
            }
            resolve();
          });
        });
      },
      exit: (code) => {
        logger.info("[shutdown] clean exit");
        process.exit(code);
      },
    });

    const shutdownPromise = runShutdownSequence(
      steps.map((step) => ({
        ...step,
        run: () => {
          shutdownStep = step.name;
          return step.run();
        },
      })),
    );

    // Apply overall shutdown timeout — force exit if graceful cleanup takes too long
    const timeoutPromise = new Promise<void>((_, reject) => {
      setTimeout(() => {
        reject(
          new Error(`Shutdown timed out after ${shutdownDeadlineMs}ms during ${shutdownStep}`),
        );
      }, shutdownDeadlineMs);
    });

    try {
      await Promise.race([shutdownPromise, timeoutPromise]);
    } catch (err) {
      logger.error("[shutdown] forced exit", {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
  }

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}

// Start the servers only outside a test runner. Tests import `app` directly
// with supertest, so they must not bind ports or schedule cron jobs.
// `require.main === module` cannot be used here: `process-exit-codes.test.ts`
// boots the real server by `require`-ing this module from a plain Node child
// process, where `require.main` is the `-e` script rather than this module.
// Jest installs an `expect` global (visible to required modules); a plain Node
// process does not have one.
const runningUnderTestRunner = typeof (globalThis as { expect?: unknown }).expect === "function";

if (!runningUnderTestRunner) {
  bootstrap();
}

export default app;
