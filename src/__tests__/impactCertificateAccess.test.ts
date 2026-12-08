import request from "supertest";
import express, { Express } from "express";
import { Keypair } from "@stellar/stellar-sdk";
import investorRouter from "../routes/investor";
import { errorHandler } from "../middleware/errors";
import { walletChallenge } from "../middleware/walletAuth";

jest.mock("../lib/registry", () => ({
  getTotalProjects: jest.fn().mockResolvedValue(2),
}));

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use("/v1/investor", investorRouter);
  app.use(errorHandler);
  return app;
}

describe("impact certificate access control (#978)", () => {
  let app: Express;
  const originalAdminKey = process.env.ADMIN_API_KEY;
  const owner = Keypair.random();
  const attacker = Keypair.random();

  beforeEach(() => {
    process.env.ADMIN_API_KEY = "super-secret-admin-key";
    app = buildApp();
  });

  afterEach(() => {
    if (originalAdminKey === undefined) {
      delete process.env.ADMIN_API_KEY;
    } else {
      process.env.ADMIN_API_KEY = originalAdminKey;
    }
  });

  it("rejects spoofed x-wallet-address header without signature with 403", async () => {
    const res = await request(app)
      .get(`/v1/investor/${owner.publicKey()}/impact-certificate?period=2026-Q1`)
      .set("x-wallet-address", owner.publicKey())
      .expect(403);
    expect(res.body.error.code).toBe("forbidden");
  });

  it("rejects spoofed x-admin-api-key header with 403", async () => {
    const res = await request(app)
      .get(`/v1/investor/${owner.publicKey()}/impact-certificate?period=2026-Q1`)
      .set("x-admin-api-key", "super-secret-admin-key")
      .expect(403);
    expect(res.body.error.code).toBe("forbidden");
  });

  it("rejects signature produced by a different wallet with 403", async () => {
    const path = `/v1/investor/${owner.publicKey()}/impact-certificate`;
    const ts = String(Date.now());
    const challenge = walletChallenge(ts, "GET", path, "");
    const badSig = Buffer.from(attacker.sign(Buffer.from(challenge, "utf8"))).toString("base64");

    const res = await request(app)
      .get(`${path}?period=2026-Q1`)
      .set("x-wallet-address", owner.publicKey())
      .set("x-wallet-timestamp", ts)
      .set("x-wallet-signature", badSig)
      .expect(403);
    expect(res.body.error.code).toBe("forbidden");
  });

  it("allows authenticated owner with valid Ed25519 wallet signature (200)", async () => {
    const path = `/v1/investor/${owner.publicKey()}/impact-certificate`;
    const ts = String(Date.now());
    const challenge = walletChallenge(ts, "GET", path, "");
    const sig = Buffer.from(owner.sign(Buffer.from(challenge, "utf8"))).toString("base64");

    const res = await request(app)
      .get(`${path}?period=2026-Q1`)
      .set("x-wallet-address", owner.publicKey())
      .set("x-wallet-timestamp", ts)
      .set("x-wallet-signature", sig)
      .expect(200);
    expect(res.body.investor_address).toBe(owner.publicKey());
    expect(res.body.period).toBe("2026-Q1");
  });

  it("allows admin bearer request verified with timingSafeCompare (200)", async () => {
    const res = await request(app)
      .get(`/v1/investor/${owner.publicKey()}/impact-certificate?period=2026-Q1`)
      .set("Authorization", "Bearer super-secret-admin-key")
      .expect(200);
    expect(res.body.investor_address).toBe(owner.publicKey());
  });

  it("rejects wrong admin bearer token with 403", async () => {
    const res = await request(app)
      .get(`/v1/investor/${owner.publicKey()}/impact-certificate?period=2026-Q1`)
      .set("Authorization", "Bearer wrong-admin-key")
      .expect(403);
    expect(res.body.error.code).toBe("forbidden");
  });
});
