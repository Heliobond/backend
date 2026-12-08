import { withProjectLock } from "../lib/request-queue";

describe("withProjectLock", () => {
  function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("should execute handler for first request", async () => {
    const result = await withProjectLock(1, async () => "test");
    expect(result).toBe("test");
  });

  it("serializes heterogeneous concurrent callers and returns each caller's own result shape (#866)", async () => {
    const events: string[] = [];
    const gate = deferred<void>();

    const adminCall = withProjectLock(1, async () => {
      events.push("admin:start");
      await gate.promise;
      events.push("admin:end");
      return { route: "admin" as const, updated: true };
    });

    const batchCall = withProjectLock(1, async () => {
      events.push("batch:start");
      events.push("batch:end");
      return { route: "batch" as const, items: [1, 2, 3] };
    });

    await Promise.resolve();
    expect(events).toEqual(["admin:start"]);

    gate.resolve();

    const [adminResult, batchResult] = await Promise.all([adminCall, batchCall]);
    expect(events).toEqual(["admin:start", "admin:end", "batch:start", "batch:end"]);
    expect(adminResult).toEqual({ route: "admin", updated: true });
    expect(batchResult).toEqual({ route: "batch", items: [1, 2, 3] });
  });

  it("does not poison or deadlock queued callers when an earlier caller throws", async () => {
    const gate = deferred<void>();
    const first = withProjectLock(1, async () => {
      await gate.promise;
      throw new Error("first failed");
    });
    const second = withProjectLock(1, async () => "second succeeded");

    gate.resolve();

    const [r1, r2] = await Promise.allSettled([first, second]);
    expect(r1.status).toBe("rejected");
    expect(r2).toEqual({ status: "fulfilled", value: "second succeeded" });
  });

  it("keeps serialization active beyond 30 seconds for slow submissions (#866)", async () => {
    jest.useFakeTimers();
    try {
      let active = 0;
      let maxConcurrent = 0;
      const order: string[] = [];

      const slowFirst = withProjectLock(42, async () => {
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        order.push("slow:start");
        await new Promise<void>((resolve) => setTimeout(resolve, 45_000));
        order.push("slow:end");
        active--;
        return "slow-result";
      });

      await jest.advanceTimersByTimeAsync(35_000);

      const second = withProjectLock(42, async () => {
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        order.push("second:start");
        active--;
        return "second-result";
      });

      await Promise.resolve();
      expect(order).toEqual(["slow:start"]);
      expect(maxConcurrent).toBe(1);

      await jest.advanceTimersByTimeAsync(15_000);

      const [r1, r2] = await Promise.all([slowFirst, second]);
      expect(r1).toBe("slow-result");
      expect(r2).toBe("second-result");
      expect(order).toEqual(["slow:start", "slow:end", "second:start"]);
      expect(maxConcurrent).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("should allow different projects concurrently", async () => {
    const gate1 = deferred<void>();
    const gate2 = deferred<void>();
    let active = 0;
    let maxConcurrent = 0;

    const p1 = withProjectLock(1, async () => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      await gate1.promise;
      active--;
      return "p1";
    });
    const p2 = withProjectLock(2, async () => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      await gate2.promise;
      active--;
      return "p2";
    });

    await Promise.resolve();
    expect(maxConcurrent).toBe(2);

    gate1.resolve();
    gate2.resolve();
    expect(await Promise.all([p1, p2])).toEqual(["p1", "p2"]);
  });

  it("should allow new requests after completion", async () => {
    const r1 = await withProjectLock(1, async () => "first");
    const r2 = await withProjectLock(1, async () => "second");

    expect(r1).toBe("first");
    expect(r2).toBe("second");
  });
});
