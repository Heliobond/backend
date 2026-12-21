import request from "supertest";
import express, { Express } from "express";
import adminRouter from "../routes/admin";
import iotRouter from "../routes/iot";
import apiKeysRouter from "../routes/apiKeys";
import batchRouter from "../routes/batch";
import chainsRouter from "../routes/chains";
import { publicEmailRouter } from "../routes/email";
import maintenanceRouter from "../routes/maintenance";
import metadataRouter from "../routes/metadata";
import { publicNotificationsRouter } from "../routes/notifications";
import panelsRouter from "../routes/panels";
import rolesRouter from "../routes/roles";
import satelliteSourcesRouter from "../routes/satellite-sources";
import scoringFormulasRouter from "../routes/scoring-formulas";
import webhooksRouter from "../routes/webhooks";
import { errorHandler } from "../middleware/errors";
import { requireAdminBearer } from "../middleware/requireAdminBearer";
import { requireApiKeyRole } from "../middleware/requireApiKeyRole";
import { getHealth } from "../lib/health";
import { pool as dbPool } from "../lib/db";

jest.mock("../lib/registry", () => ({
  updateImpactScore: jest.fn(),
  getTotalProjects: jest.fn(),
  RpcDegradedError: class RpcDegradedError extends Error {
    constructor(message?: string) {
      super(message ?? "RPC is degraded");
      this.name = "RpcDegradedError";
    }
  },
}));
// Note: the IoT router is deliberately NOT mocked — this suite verifies the
// real validation path returns structured errors, which an auto-mock router
// would bypass (requests would fall through to the error handler).
jest.mock("../lib/scoring");
jest.mock("../lib/webhook-store", () => ({ getWebhook: jest.fn().mockResolvedValue(undefined) }));
// Keep the real config (getHealth needs the RPC pool settings) and only
// override the admin key.
jest.mock("../config", () => {
  const actual = jest.requireActual("../config");
  return { config: { ...actual.config, ADMIN_API_KEY: "test-key" } };
});

function buildAdminApp(): Express {
  const app = express();
  app.use(express.json());
  app.use("/api/admin", adminRouter);
  app.use(errorHandler);
  return app;
}

function buildIotApp(): Express {
  const app = express();
  app.use("/api/iot", iotRouter);
  app.use(errorHandler);
  return app;
}

describe("error response consistency", () => {
  it("returns a structured error body for IoT validation failures", async () => {
    const app = buildIotApp();

    const res = await request(app).get("/api/iot/solar/not-a-number").expect(400);

    expect(res.body).toEqual({
      error: {
        code: "bad_request",
        message: expect.stringContaining("positive integer"),
      },
    });
  });

  it("returns a structured error body for admin authentication failures", async () => {
    const app = buildAdminApp();

    const res = await request(app).post("/api/admin/update-scores").send({}).expect(401);

    expect(res.body).toEqual({
      error: {
        code: "unauthorized",
        message: "Missing or invalid bearer token",
      },
    });
  });

  it("returns a structured error body for admin server misconfiguration failures", async () => {
    const app = buildAdminApp();
    const configModule = jest.requireMock("../config") as { config: { ADMIN_API_KEY: string } };
    const original = configModule.config.ADMIN_API_KEY;
    configModule.config.ADMIN_API_KEY = "";

    try {
      const res = await request(app).post("/api/admin/update-scores").send({}).expect(500);
      expect(res.body).toEqual({
        error: {
          code: "server_misconfigured",
          message: "Admin API key is not configured",
        },
      });
    } finally {
      configModule.config.ADMIN_API_KEY = original;
    }
  });

  it("returns a structured error when shared admin bearer auth lacks a key", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ADMIN_API_KEY: "" });
    try {
      const app = express();
      app.get("/", requireAdminBearer, (_req, res) => res.sendStatus(204));
      const res = await request(app).get("/").expect(500);
      expect(res.body).toEqual({
        error: { code: "server_misconfigured", message: "ADMIN_API_KEY is not set" },
      });
    } finally {
      env.restore();
    }
  });

  it.each([
    ["get", "/webhooks/unknown", "/webhooks", webhooksRouter],
    ["delete", "/api-keys/unknown", "/api-keys", apiKeysRouter],
    ["get", "/batch/unknown/status", "/batch", batchRouter],
    ["delete", "/roles/unknown", "/roles", rolesRouter],
    ["get", "/metadata/99999", "/metadata", metadataRouter],
    ["get", "/panels/99999", "/panels", panelsRouter],
    ["get", "/maintenance/tasks/unknown", "/maintenance", maintenanceRouter],
    ["get", "/notifications/confirm?token=unknown", "/notifications", publicNotificationsRouter],
    ["get", "/email/unsubscribe?token=invalid", "/email", publicEmailRouter],
    ["get", "/chains/unknown", "/chains", chainsRouter],
    ["get", "/scoring-formulas/unknown", "/scoring-formulas", scoringFormulasRouter],
    ["patch", "/satellite-sources/unknown", "/satellite-sources", satelliteSourcesRouter],
  ] as const)("returns the shared envelope for %s %s", async (method, endpoint, mount, router) => {
    const app = express();
    app.use(express.json());
    app.use(mount, router);
    app.use(errorHandler);

    const env = jest.replaceProperty(process, "env", { ...process.env, ADMIN_API_KEY: "test-key" });
    try {
      const call = request(app)[method](endpoint).set("Authorization", "Bearer test-key");
      if (method === "patch") call.send({ enabled: false });
      const res = await call.expect(404);
      expect(res.body).toEqual({ error: { code: "not_found", message: expect.any(String) } });
    } finally {
      env.restore();
    }
  });

  it("returns the shared envelope for insufficient API key roles", async () => {
    const app = express();
    app.get("/", requireApiKeyRole("admin:write"), (_req, res) => res.sendStatus(204));
    const res = await request(app).get("/").expect(403);
    expect(res.body).toEqual({ error: { code: "forbidden", message: expect.any(String) } });
  });

  it("returns a snake-case error code for unexpected failures", async () => {
    const app = express();
    app.get("/", () => {
      throw new Error("unexpected");
    });
    app.use(errorHandler);
    const res = await request(app).get("/").expect(500);
    expect(res.body).toEqual({ error: { code: "internal_error", message: expect.any(String) } });
  });

  it("does not add an error property to the health check payload", async () => {
    // getHealth pings PostgreSQL; stub it so the payload reflects a healthy DB.
    const query = jest.spyOn(dbPool, "query").mockResolvedValue({ rows: [] } as never);
    const app = express();
    app.get("/health", async (_req, res) => res.json(await getHealth()));

    const res = await request(app).get("/health").expect(200);

    expect(res.body).not.toHaveProperty("error");
    expect(res.body.status).toBe("ok");
    query.mockRestore();
  });
});
