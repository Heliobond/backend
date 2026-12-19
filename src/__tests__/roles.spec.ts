import request from "supertest";
import express, { Express } from "express";
import rolesRouter from "../routes/roles";
import { errorHandler } from "../middleware/errors";
import { assignRole } from "../lib/roles";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use("/api/roles", rolesRouter);
  app.use(errorHandler);
  return app;
}

describe("roles routes", () => {
  let app: Express;

  beforeEach(() => {
    app = buildApp();
    jest.replaceProperty(process, "env", { ...process.env, ADMIN_API_KEY: "test-key" });
  });

  afterEach(() => jest.restoreAllMocks());

  it("POST /api/roles — admin can assign a role", async () => {
    const res = await request(app)
      .post("/api/roles")
      .set("Authorization", "Bearer test-key")
      .send({ userId: "alice", role: "operator" })
      .expect(201);
    expect(res.body).toEqual({ userId: "alice", role: "operator" });
  });

  it("POST /api/roles — rejects invalid role", async () => {
    await request(app)
      .post("/api/roles")
      .set("Authorization", "Bearer test-key")
      .send({ userId: "bob", role: "superuser" })
      .expect(400);
  });

  it("POST /api/roles — viewer identity alone cannot assign roles", async () => {
    assignRole("viewer-user", "viewer");
    const res = await request(app)
      .post("/api/roles")
      .set("X-User-Id", "viewer-user")
      .send({ userId: "bob", role: "viewer" })
      .expect(401);
    expect(res.body).toEqual({
      error: {
        code: "unauthorized",
        message: "Missing or invalid bearer token",
      },
    });
  });

  it("POST /api/roles — unauthenticated request returns 401", async () => {
    const res = await request(app)
      .post("/api/roles")
      .send({ userId: "bob", role: "viewer" })
      .expect(401);
    expect(res.body).toEqual({
      error: { code: "unauthorized", message: "Missing or invalid bearer token" },
    });
  });

  it("GET /api/roles — admin lists all roles", async () => {
    assignRole("listed-user", "viewer");
    const res = await request(app)
      .get("/api/roles")
      .set("Authorization", "Bearer test-key")
      .expect(200);
    expect(res.body.roles).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: "listed-user", role: "viewer" })]),
    );
  });

  it("DELETE /api/roles/:userId — admin can revoke a role", async () => {
    assignRole("to-remove", "viewer");
    await request(app)
      .delete("/api/roles/to-remove")
      .set("Authorization", "Bearer test-key")
      .expect(200)
      .expect({ removed: true });
  });

  it("DELETE /api/roles/:userId — 404 for non-existent user", async () => {
    await request(app)
      .delete("/api/roles/ghost")
      .set("Authorization", "Bearer test-key")
      .expect(404);
  });

  describe("RBAC Role-Based Access Control (Issue #273)", () => {
    it("valid admin bearer allows privileged operations", async () => {
      const res = await request(app)
        .post("/api/roles")
        .set("Authorization", "Bearer test-key")
        .send({ userId: "charlie", role: "operator" });
      expect(res.status).toBe(201);
    });

    it("viewer identity alone fails bearer authentication", async () => {
      assignRole("read-viewer", "viewer");
      const res = await request(app)
        .post("/api/roles")
        .set("X-User-Id", "read-viewer")
        .send({ userId: "dave", role: "operator" });
      expect(res.status).toBe(401);
    });

    it("no key / unauthenticated user -> 401 rejected", async () => {
      const res = await request(app).post("/api/roles").send({ userId: "eve", role: "operator" });
      expect(res.status).toBe(401);
    });

    it("invalid bearer is rejected", async () => {
      const res = await request(app)
        .post("/api/roles")
        .set("Authorization", "Bearer invalid")
        .send({ userId: "eve", role: "operator" });
      expect(res.status).toBe(401);
    });
  });
});
