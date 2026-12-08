import request from "supertest";
import express from "express";
import cookieParser from "cookie-parser";
import {
  csrfProtection,
  resetCsrfStore,
  getCsrfStoreSize,
  MAX_CSRF_TOKENS,
  generateCsrfToken,
} from "../middleware/csrf";

describe("CSRF protection middleware", () => {
  let app: express.Express;

  beforeEach(() => {
    resetCsrfStore();
    app = express();
    app.use(cookieParser());
    app.use(express.json());
    app.use(csrfProtection);
    app.get("/test", (_req, res) => res.json({ ok: true }));
    app.post("/test", (_req, res) => res.json({ ok: true }));
  });

  it("allows GET requests without CSRF token", async () => {
    const res = await request(app).get("/test");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("sets XSRF-TOKEN cookie on GET requests", async () => {
    const res = await request(app).get("/test");
    expect(res.headers["set-cookie"]).toBeDefined();
    const cookies = Array.isArray(res.headers["set-cookie"])
      ? res.headers["set-cookie"]
      : [res.headers["set-cookie"]];
    const cookie = cookies.find((c: string) => c.startsWith("XSRF-TOKEN="));
    expect(cookie).toBeDefined();
  });

  it("rejects POST requests without CSRF token", async () => {
    const res = await request(app).post("/test");
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: {
        code: "csrf_token_missing",
        message: "CSRF Token is required for this request",
      },
    });
  });

  it("accepts POST requests with valid CSRF token in header", async () => {
    // Use an agent so the CSRF session + XSRF-TOKEN cookies set on GET are
    // carried on the subsequent POST (the store is keyed by session cookie).
    const agent = request.agent(app);
    const getRes = await agent.get("/test");
    const cookies = Array.isArray(getRes.headers["set-cookie"])
      ? getRes.headers["set-cookie"]
      : [getRes.headers["set-cookie"]];
    const cookie = cookies.find((c: string) => c.startsWith("XSRF-TOKEN="));
    const token = cookie?.split("=")[1]?.split(";")[0];

    const postRes = await agent
      .post("/test")
      .set("Origin", "http://localhost:3000")
      .set("X-CSRF-Token", token!)
      .send({});
    expect(postRes.status).toBe(200);
  });

  it("rejects POST requests with invalid CSRF token", async () => {
    const agent = request.agent(app);
    const getRes = await agent.get("/test");
    const cookies = Array.isArray(getRes.headers["set-cookie"])
      ? getRes.headers["set-cookie"]
      : [getRes.headers["set-cookie"]];
    const cookie = cookies.find((c: string) => c.startsWith("XSRF-TOKEN="));

    const postRes = await agent.post("/test").set("X-CSRF-Token", "invalid-token").send({});
    expect(postRes.status).toBe(403);
    expect(postRes.body).toEqual({
      error: {
        code: "csrf_token_invalid",
        message: "CSRF token does not match the cookie token",
      },
    });
  });

  it("accepts POST requests with CSRF token in body", async () => {
    const agent = request.agent(app);
    const getRes = await agent.get("/test");
    const cookies = Array.isArray(getRes.headers["set-cookie"])
      ? getRes.headers["set-cookie"]
      : [getRes.headers["set-cookie"]];
    const cookie = cookies.find((c: string) => c.startsWith("XSRF-TOKEN="));
    const token = cookie?.split("=")[1]?.split(";")[0];

    const postRes = await agent
      .post("/test")
      .set("Origin", "http://localhost:3000")
      .send({ _csrf: token });
    expect(postRes.status).toBe(200);
  });

  it("rejects unsafe POST with missing Origin and Referer headers with 403 (#854)", async () => {
    const agent = request.agent(app);
    const getRes = await agent.get("/test");
    const cookies = Array.isArray(getRes.headers["set-cookie"])
      ? getRes.headers["set-cookie"]
      : [getRes.headers["set-cookie"]];
    const cookie = cookies.find((c: string) => c.startsWith("XSRF-TOKEN="));
    const token = cookie?.split("=")[1]?.split(";")[0];

    const postRes = await agent.post("/test").set("X-CSRF-Token", token!).send({});
    expect(postRes.status).toBe(403);
    expect(postRes.body.error.code).toBe("csrf_origin_missing");
  });

  it("rejects scheme-mismatched Origin with 403 (#854)", async () => {
    const agent = request.agent(app);
    const getRes = await agent.get("/test");
    const cookies = Array.isArray(getRes.headers["set-cookie"])
      ? getRes.headers["set-cookie"]
      : [getRes.headers["set-cookie"]];
    const cookie = cookies.find((c: string) => c.startsWith("XSRF-TOKEN="));
    const token = cookie?.split("=")[1]?.split(";")[0];

    const postRes = await agent
      .post("/test")
      .set("Origin", "https://localhost:3000")
      .set("X-CSRF-Token", token!)
      .send({});
    expect(postRes.status).toBe(403);
    expect(postRes.body.error.code).toBe("csrf_origin_invalid");
  });

  it("rejects malformed garbage Origin with 403 instead of 500 (#854)", async () => {
    const agent = request.agent(app);
    const getRes = await agent.get("/test");
    const cookies = Array.isArray(getRes.headers["set-cookie"])
      ? getRes.headers["set-cookie"]
      : [getRes.headers["set-cookie"]];
    const cookie = cookies.find((c: string) => c.startsWith("XSRF-TOKEN="));
    const token = cookie?.split("=")[1]?.split(";")[0];

    const postRes = await agent
      .post("/test")
      .set("Origin", "not-a-valid-origin://bad")
      .set("X-CSRF-Token", token!)
      .send({});
    expect(postRes.status).toBe(403);
    expect(postRes.body.error.code).toBe("csrf_origin_invalid");
  });

  it("keeps tokenStore bounded at MAX_CSRF_TOKENS (#854)", () => {
    const mockRes = { cookie: jest.fn() } as unknown as express.Response;
    for (let i = 0; i < MAX_CSRF_TOKENS + 25; i++) {
      const mockReq = {
        cookies: { "CSRF-SESSION": `sess-${i}` },
      } as unknown as express.Request;
      generateCsrfToken(mockReq, mockRes);
    }
    expect(getCsrfStoreSize()).toBeLessThanOrEqual(MAX_CSRF_TOKENS);
  });
});
