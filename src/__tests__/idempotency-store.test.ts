import { randomUUID } from "node:crypto";
import knex, { Knex } from "knex";
import { up, down } from "../db/migrations/20261221000002_score_idempotency";
import { pool } from "../lib/db";
import { markCompleted, release, reserve } from "../lib/idempotency-store";

jest.unmock("../lib/idempotency-store");
jest.mock("../lib/db", () => {
  const { Pool } = jest.requireActual<typeof import("pg")>("pg");
  return { pool: new Pool({ connectionString: process.env.TEST_IDEMPOTENCY_DATABASE_URL }) };
});

const describePostgres = process.env.TEST_IDEMPOTENCY_DATABASE_URL ? describe : describe.skip;

describePostgres("PostgreSQL score idempotency store", () => {
  let db: Knex;

  beforeAll(async () => {
    db = knex({ client: "pg", connection: process.env.TEST_IDEMPOTENCY_DATABASE_URL });
    await up(db);
  });

  afterAll(async () => {
    await pool.end();
    if (db) {
      await down(db);
      await db.destroy();
    }
  });

  it("preserves the winning reservation across concurrent clients and reports completion", async () => {
    const key = "score:1:0";
    const first = randomUUID();
    const second = randomUUID();
    const [left, right] = await Promise.all([
      reserve(key, first, 1_000, 500),
      reserve(key, second, 1_000, 500),
    ]);
    expect(left).toEqual(right);
    expect(left.completed).toBe(false);
    await markCompleted(key, left.reservation);
    expect(await reserve(key, randomUUID(), 1_500, 500)).toEqual({ ...left, completed: true });
  });

  it("cannot release a replacement reservation using an expired token", async () => {
    const key = "score:2:0";
    const first = randomUUID();
    const replacement = randomUUID();
    await reserve(key, first, 1_000, 500);
    expect((await reserve(key, replacement, 1_501, 500)).reservation).toBe(replacement);
    await release(key, first);
    expect(await reserve(key, randomUUID(), 1_502, 500)).toEqual({
      reservation: replacement,
      recordedAt: 1_501,
      completed: false,
    });
  });
});
