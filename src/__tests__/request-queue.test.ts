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

  it("serializes heterogeneous callers for the full lifetime of the first handler", async () => {
    jest.useFakeTimers();
    try {
      const started = deferred<void>();
      const gate = deferred<void>();
      const adminResult = { skipped: false, tx_hash: "admin" };
      const batchResult = { project_id: 1, results: ["batch"] };
      const admin = withProjectLock(1, async () => {
        started.resolve();
        await gate.promise;
        return adminResult;
      });
      await started.promise;

      const batchHandler = jest.fn(async () => batchResult);
      const batch = withProjectLock(1, batchHandler);
      await jest.advanceTimersByTimeAsync(31_000);
      const cronHandler = jest.fn(async () => "cron");
      const cron = withProjectLock(1, cronHandler);
      await jest.advanceTimersByTimeAsync(0);

      expect(batchHandler).not.toHaveBeenCalled();
      expect(cronHandler).not.toHaveBeenCalled();
      gate.resolve();
      await expect(Promise.all([admin, batch, cron])).resolves.toEqual([
        adminResult,
        batchResult,
        "cron",
      ]);
      expect(batchHandler).toHaveBeenCalledTimes(1);
      expect(cronHandler).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("releases a failed handler and runs the next caller independently", async () => {
    const failure = new Error("test error");
    const results = await Promise.allSettled([
      withProjectLock(1, async () => {
        throw failure;
      }),
      withProjectLock(1, async () => "next"),
    ]);

    expect(results).toEqual([
      { status: "rejected", reason: failure },
      { status: "fulfilled", value: "next" },
    ]);
  });

  it("should allow different projects concurrently", async () => {
    let callCount = 0;
    const handler = async () => {
      callCount++;
      await Promise.resolve();
      return "result";
    };

    const [r1, r2] = await Promise.all([withProjectLock(1, handler), withProjectLock(2, handler)]);

    expect(r1).toBe("result");
    expect(r2).toBe("result");
    expect(callCount).toBe(2);
  });

  it("should allow new requests after completion", async () => {
    const r1 = await withProjectLock(1, async () => "first");
    const r2 = await withProjectLock(1, async () => "second");

    expect(r1).toBe("first");
    expect(r2).toBe("second");
  });
});
