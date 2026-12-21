import knex, { Knex } from "knex";
import { pool } from "../lib/db";
import { up, down } from "../db/migrations/20261221000003_deferred_score_queue";
import {
  dequeue,
  enqueue,
  getDeadLetterItems,
  getQueueSnapshot,
  incrementRetry,
  isCurrentQueueItem,
  moveToDeadLetter,
  remove,
  replayDeadLetterItem,
} from "../lib/tx-queue-store";

jest.unmock("../lib/tx-queue-store");
jest.mock("../lib/db", () => {
  const { Pool } = jest.requireActual<typeof import("pg")>("pg");
  return { pool: new Pool({ connectionString: process.env.TEST_QUEUE_DATABASE_URL }) };
});

const describePostgres = process.env.TEST_QUEUE_DATABASE_URL ? describe : describe.skip;

describePostgres("PostgreSQL deferred score queue", () => {
  let db: Knex;

  beforeAll(async () => {
    db = knex({ client: "pg", connection: process.env.TEST_QUEUE_DATABASE_URL });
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
    await db("deferred_score_queue").delete();
    await db("deferred_score_dead_letters").delete();
  });

  it("persists work across connections and rejects stale retry and removal operations", async () => {
    await enqueue(1, 10, 20, "initial");
    const [snapshot] = await getQueueSnapshot();
    expect(await db("deferred_score_queue").first()).toMatchObject({ reason: "initial" });

    await incrementRetry(1, "retry error", snapshot.revision);
    await enqueue(1, 30, 40, "refreshed");
    expect(await isCurrentQueueItem(snapshot)).toBe(false);

    await Promise.all([
      incrementRetry(1, "stale worker", snapshot.revision),
      remove(1, snapshot.revision),
      moveToDeadLetter(1, snapshot.revision),
    ]);
    expect(await getQueueSnapshot()).toEqual([
      expect.objectContaining({
        projectId: 1,
        creditQuality: 30,
        reason: "refreshed",
        retryCount: 1,
        lastError: "retry error",
      }),
    ]);
    expect(await getDeadLetterItems()).toEqual([]);
  });

  it("moves a current queue item to the durable dead-letter table and replays it once", async () => {
    await enqueue(2, 10, 20, "deferred");
    const [current] = await getQueueSnapshot();
    await incrementRetry(2, "retry error", current.revision);
    await moveToDeadLetter(2, current.revision);
    expect(await getQueueSnapshot()).toEqual([]);
    expect(await getDeadLetterItems()).toEqual([
      expect.objectContaining({ projectId: 2, attempts: 1, lastError: "retry error" }),
    ]);

    const results = await Promise.all([replayDeadLetterItem(2), replayDeadLetterItem(2)]);
    expect(results.sort()).toEqual([false, true]);
    expect(await getDeadLetterItems()).toEqual([]);
    expect(await dequeue()).toMatchObject({ projectId: 2, retryCount: 0, reason: "deferred" });
    expect(await dequeue()).toBeUndefined();
  });
});
