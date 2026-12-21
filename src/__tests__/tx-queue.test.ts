import {
  enqueue,
  dequeue,
  remove,
  incrementRetry,
  hasExceededMaxRetries,
  getQueueSize,
  getQueueSnapshot,
} from "../lib/tx-queue";

// tx-queue holds module-level singleton state (a `Map`), so drain it before
// every test to keep tests independent of run order and of each other.
async function drainQueue(): Promise<void> {
  while ((await getQueueSize()) > 0) {
    await dequeue();
  }
}

describe("tx-queue", () => {
  beforeEach(async () => {
    await drainQueue();
  });

  describe("enqueue / dequeue / remove", () => {
    it("dequeues items in FIFO order and removes them from the queue", async () => {
      await enqueue(1, 10, 20, "low satellite confidence");
      await enqueue(2, 30, 40, "RPC unavailable");

      expect(await getQueueSize()).toBe(2);

      const first = await dequeue();
      expect(first?.projectId).toBe(1);
      expect(await getQueueSize()).toBe(1);

      const second = await dequeue();
      expect(second?.projectId).toBe(2);
      expect(await getQueueSize()).toBe(0);
    });

    it("returns undefined when dequeuing an empty queue", async () => {
      expect(await dequeue()).toBeUndefined();
    });

    it("upserts on re-enqueue: refreshes scores/reason but preserves retryCount", async () => {
      await enqueue(1, 10, 20, "RPC unavailable");
      await incrementRetry(1, "timeout");
      await incrementRetry(1, "timeout");

      await enqueue(1, 99, 88, "RPC unavailable again");

      const [item] = await getQueueSnapshot();
      expect(item.creditQuality).toBe(99);
      expect(item.greenImpact).toBe(88);
      expect(item.reason).toBe("RPC unavailable again");
      expect(item.retryCount).toBe(2);
    });

    it("await remove() deletes only the targeted item", async () => {
      await enqueue(1, 10, 20, "reason");
      await enqueue(2, 10, 20, "reason");

      await remove(1);

      expect(await getQueueSize()).toBe(1);
      expect((await getQueueSnapshot())[0].projectId).toBe(2);
    });
  });

  describe("incrementRetry / hasExceededMaxRetries", () => {
    it("is a no-op for a projectId that isn't queued", async () => {
      await enqueue(1, 10, 20, "reason");
      await incrementRetry(999, "not queued");

      expect((await getQueueSnapshot())[0].retryCount).toBe(0);
    });

    it("returns false for a projectId that isn't queued", async () => {
      expect(await hasExceededMaxRetries(999)).toBe(false);
    });

    it("returns false while retryCount is below MAX_RETRIES (default 10)", async () => {
      await enqueue(1, 10, 20, "reason");
      for (let i = 0; i < 9; i++) await incrementRetry(1, "still failing");

      expect((await getQueueSnapshot())[0].retryCount).toBe(9);
      expect(await hasExceededMaxRetries(1)).toBe(false);
    });

    it("returns true once retryCount reaches MAX_RETRIES (default 10)", async () => {
      await enqueue(1, 10, 20, "reason");
      for (let i = 0; i < 10; i++) await incrementRetry(1, "still failing");

      expect((await getQueueSnapshot())[0].retryCount).toBe(10);
      expect(await hasExceededMaxRetries(1)).toBe(true);
    });

    it("records the last error message", async () => {
      await enqueue(1, 10, 20, "reason");
      await incrementRetry(1, "RPC timeout");
      await incrementRetry(1, "RPC timeout again");

      expect((await getQueueSnapshot())[0].lastError).toBe("RPC timeout again");
    });
  });

  describe("getQueueSnapshot", () => {
    it("returns queued items without removing them", async () => {
      await enqueue(1, 10, 20, "reason");
      await enqueue(2, 10, 20, "reason");

      const snapshot = await getQueueSnapshot();

      expect(snapshot.map((i) => i.projectId)).toEqual([1, 2]);
      expect(await getQueueSize()).toBe(2);
    });
  });

  it("evicts the oldest dead letter only after the configured cap is exceeded", async () => {
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      TX_QUEUE_DEAD_LETTER_MAX: "2",
    });
    const clock = jest.spyOn(Date, "now").mockReturnValue(1000);
    try {
      await jest.isolateModulesAsync(async () => {
        const queue = await import("../lib/tx-queue");
        const recordFailure = async (projectId: number) => {
          await queue.enqueue(projectId, 10, 20, "RPC unavailable");
          await queue.incrementRetry(projectId, `timeout for ${projectId}`);
          await queue.moveToDeadLetter(projectId);
        };

        await recordFailure(30);
        await recordFailure(10);
        expect((await queue.getDeadLetterItems()).map((item) => item.projectId)).toEqual([30, 10]);

        await recordFailure(20);
        const retained = await queue.getDeadLetterItems();
        expect(retained.map((item) => item.projectId)).toEqual([10, 20]);
        expect(retained[1]).toMatchObject({ attempts: 1, lastError: "timeout for 20" });
      });
    } finally {
      clock.mockRestore();
      env.restore();
    }
  });

  describe("regression: retry-and-drop after one failed attempt (#532)", () => {
    it("BUG (pinned): dequeue()-then-catch silently drops a retry — incrementRetry and hasExceededMaxRetries become no-ops once the item is dequeued", async () => {
      await enqueue(1, 10, 20, "RPC unavailable");

      const item = await dequeue(); // <-- removes it immediately, as the old cron did
      expect(item?.projectId).toBe(1);
      expect(await getQueueSize()).toBe(0);

      await incrementRetry(item!.projectId, "RPC timeout");
      expect(await hasExceededMaxRetries(item!.projectId)).toBe(false);

      expect(await getQueueSize()).toBe(0);
      expect(await getQueueSnapshot()).toEqual([]);
    });

    it("FIX: reading via await getQueueSnapshot() (no removal) lets a failed attempt stay queued and its retry count accumulate", async () => {
      await enqueue(1, 10, 20, "RPC unavailable");

      const [item] = await getQueueSnapshot(); // <-- does NOT remove it
      expect(item.projectId).toBe(1);
      expect(await getQueueSize()).toBe(1);

      await incrementRetry(item.projectId, "RPC timeout");

      expect(await getQueueSize()).toBe(1);
      expect(await hasExceededMaxRetries(item.projectId)).toBe(false);
      expect((await getQueueSnapshot())[0].retryCount).toBe(1);
      expect((await getQueueSnapshot())[0].lastError).toBe("RPC timeout");
    });

    it("FIX: an item that keeps failing is only removed once it exceeds MAX_RETRIES, not after one attempt", async () => {
      await enqueue(1, 10, 20, "RPC unavailable");

      for (let attempt = 1; attempt <= 10; attempt++) {
        const [item] = await getQueueSnapshot();
        expect(item).toBeDefined();

        await incrementRetry(item.projectId, `attempt ${attempt} failed`);

        if (await hasExceededMaxRetries(item.projectId)) {
          await remove(item.projectId);
        }
      }

      expect(await getQueueSize()).toBe(0);
    });
  });
});
