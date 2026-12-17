import request from "supertest";
import express, { Request, Response } from "express";
import cookieParser from "cookie-parser";
import { csrfProtection, generateCsrfToken, resetCsrfStore } from "../middleware/csrf";

const allowedOrigin = "http://localhost:3000";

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

  async function startSession() {
    const agent = request.agent(app);
    const response = await agent.get("/test").expect(200);
    const rawCookies = response.headers["set-cookie"];
    const cookies = Array.isArray(rawCookies) ? rawCookies : [rawCookies];
    const cookie = cookies.find((value: string) => value.startsWith("XSRF-TOKEN="));
    if (!cookie) throw new Error("Missing CSRF token cookie");
    return { agent, token: cookie.split(";")[0].slice("XSRF-TOKEN=".length) };
  }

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
    const { agent, token } = await startSession();
    const postRes = await agent
      .post("/test")
      .set("Origin", allowedOrigin)
      .set("X-CSRF-Token", token)
      .send({});
    expect(postRes.status).toBe(200);
  });

  it("rejects POST requests with invalid CSRF token", async () => {
    const { agent } = await startSession();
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
    const { agent, token } = await startSession();
    const postRes = await agent
      .post("/test")
      .set("Referer", allowedOrigin + "/dashboard")
      .send({ _csrf: token });
    expect(postRes.status).toBe(200);
  });
  it.each([
    undefined,
    "https://localhost:3000",
    "http://localhost:3001",
    allowedOrigin + "/path",
    "garbage",
  ])("rejects a request with a valid token and disallowed origin %s", async (origin) => {
    const { agent, token } = await startSession();
    const post = agent.post("/test").set("X-CSRF-Token", token);
    if (origin !== undefined) post.set("Origin", origin).set("Referer", allowedOrigin);

    const res = await post.send({}).expect(403);
    expect(res.body.error.code).toBe("csrf_origin_invalid");
  });

  it("evicts the oldest live session when issuing tokens at capacity", async () => {
    const { agent: oldest, token } = await startSession();
    const req = { cookies: {} } as Request;
    const res = { cookie: () => undefined } as unknown as Response;
    for (let i = 0; i < 10_000; i++) generateCsrfToken(req, res);

    const blocked = await oldest
      .post("/test")
      .set("Origin", allowedOrigin)
      .set("X-CSRF-Token", token)
      .send({})
      .expect(403);
    expect(blocked.body.error.code).toBe("csrf_token_invalid");
  });
});
