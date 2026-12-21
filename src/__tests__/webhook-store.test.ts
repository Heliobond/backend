import knex, { Knex } from "knex";
import { pool } from "../lib/db";
import { up, down } from "../db/migrations/20261221000001_webhook_registrations";
import {
  deleteStaleWebhooks,
  getWebhook,
  insertWebhook,
  listWebhooks,
  recordWebhookDelivery,
  removeWebhook,
} from "../lib/webhook-store";

jest.mock("../lib/db", () => {
  const { Pool } = jest.requireActual<typeof import("pg")>("pg");
  return { pool: new Pool({ connectionString: process.env.TEST_WEBHOOK_DATABASE_URL }) };
});

const describePostgres = process.env.TEST_WEBHOOK_DATABASE_URL ? describe : describe.skip;

describePostgres("PostgreSQL webhook registration store", () => {
  let db: Knex;
  const url = "https://example.com/webhook";
  const secret = "test-only-webhook-secret";

  beforeAll(async () => {
    db = knex({ client: "pg", connection: process.env.TEST_WEBHOOK_DATABASE_URL });
    await up(db);
  });

  afterAll(async () => {
    await pool.end();
    if (db) {
      await down(db);
      await db.destroy();
    }
  });

  beforeEach(async () => {
    await pool.query("DELETE FROM webhook_registrations");
  });

  it("reads registrations across connections and preserves owner checks", async () => {
    const { webhook } = await insertWebhook(url, secret, 3, 2000, "alice", 1000);
    expect(await db("webhook_registrations").where("id", webhook.id).first()).toMatchObject({
      secret,
      owner: "alice",
    });
    expect(await listWebhooks("alice")).toEqual([webhook]);
    expect(await listWebhooks("bob")).toEqual([]);
    expect(await removeWebhook(webhook.id, "bob")).toBe(false);
    expect(await removeWebhook(webhook.id, "alice")).toBe(true);
  });

  it("enforces the cap across concurrent inserts", async () => {
    const { webhook: oldest } = await insertWebhook(url, secret, 3, 2000, undefined, 2);
    const [one, two] = await Promise.all([
      insertWebhook(url, secret, 3, 2000, undefined, 2),
      insertWebhook(url, secret, 3, 2000, undefined, 2),
    ]);
    expect(await getWebhook(oldest.id)).toBeUndefined();
    expect(new Set((await listWebhooks()).map(({ id }) => id))).toEqual(
      new Set([one.webhook.id, two.webhook.id]),
    );
  });

  it("records concurrent failures and prevents a late delivery from recreating a deleted row", async () => {
    const { webhook } = await insertWebhook(url, secret, 3, 2000, undefined, 1000);
    await Promise.all([
      recordWebhookDelivery(webhook.id, false),
      recordWebhookDelivery(webhook.id, false),
    ]);
    expect((await getWebhook(webhook.id))?.consecutive_failures).toBe(2);
    expect(await deleteStaleWebhooks(new Date(0), 2)).toEqual([webhook.id]);
    await recordWebhookDelivery(webhook.id, true);
    expect(await getWebhook(webhook.id)).toBeUndefined();
  });
});
