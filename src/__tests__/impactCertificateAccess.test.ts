import express from "express";
import request from "supertest";
import { Keypair } from "@stellar/stellar-sdk";
import { errorHandler } from "../middleware/errors";
import { walletChallenge } from "../middleware/walletAuth";
import investorRouter from "../routes/investor";

jest.mock("../lib/registry", () => ({ getTotalProjects: jest.fn().mockResolvedValue(0) }));

const app = express();
app.use("/v1/investor", investorRouter);
app.use(errorHandler);
const owner = Keypair.random();
const path = `/v1/investor/${owner.publicKey()}/impact-certificate`;

beforeEach(() => {
  jest.replaceProperty(process, "env", {
    ...process.env,
    WALLET_AUTH_REQUIRE_SIGNATURE: "false",
    ADMIN_API_KEY: "admin-fixture",
    IMPACT_CERTIFICATE_PRIVATE_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
});
afterEach(() => jest.restoreAllMocks());

it.each(["json", "pdf"])("requires signed ownership or an admin bearer for %s", async (format) => {
  const url = `${path}?period=2026-Q1&format=${format}`;
  await request(app).get(url).set("x-wallet-address", owner.publicKey()).expect(403);
  await request(app).get(url).set("x-admin-api-key", "admin-fixture").expect(403);
  const timestamp = String(Date.now());
  const challenge = Buffer.from(walletChallenge(timestamp, "GET", path, ""));
  const sendSigned = (signer: Keypair) =>
    request(app)
      .get(url)
      .set("x-wallet-address", owner.publicKey())
      .set("x-wallet-timestamp", timestamp)
      .set("x-wallet-signature", Buffer.from(signer.sign(challenge)).toString("base64"));
  await sendSigned(Keypair.random()).expect(403);
  await sendSigned(owner).expect(200);
  await request(app).get(url).set("authorization", "Bearer admin-fixture").expect(200);
});
