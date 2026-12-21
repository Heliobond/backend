jest.mock("../lib/webhook-store", () =>
  jest
    .requireActual<typeof import("./fixtures/webhook-store")>("./fixtures/webhook-store")
    .createWebhookTestStore(),
);

/**
 * Webhook delivery hardening (#864): permanent 4xx responses are not retried,
 * each attempt has a fetch timeout, and fan-out is capped.
 */

jest.mock("../lib/ssrf", () => ({
  validatePublicUrl: jest.fn(async (url: string) => url),
}));

jest.mock("../config", () => {
  const actual = jest.requireActual<typeof import("../config")>("../config");
  return {
    ...actual,
    config: {
      ...actual.config,
      WEBHOOK_DELIVERY_TIMEOUT_MS: 20,
      WEBHOOK_STALE_THRESHOLD_MS: 60_000,
      WEBHOOK_MAX_CONCURRENT_DELIVERIES: 2,
    },
  };
});
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  cleanupStaleWebhooks,
  deliverWebhooks,
  getWebhook,
  getWebhookDeliveryQueueStats,
  registerWebhook,
  removeWebhook,
  stopWebhookCleanup,
} from "../lib/webhooks";

const SECRET = "my-super-secret-key";
const originalFetch = global.fetch;
const fetchMock = jest.fn() as jest.MockedFunction<typeof fetch>;
const createdIds: string[] = [];

async function register(maxRetries = 3): Promise<string> {
  const wh = await registerWebhook("https://example.com/hook", SECRET, maxRetries, 0);
  createdIds.push(wh.id);
  return wh.id;
}

function respond(status: number): Promise<Response> {
  return Promise.resolve(new Response(null, { status }));
}

beforeAll(() => {
  global.fetch = fetchMock;
});

afterEach(async () => {
  for (const id of createdIds.splice(0)) await removeWebhook(id);
  fetchMock.mockReset();
});

afterAll(() => {
  global.fetch = originalFetch;
  stopWebhookCleanup();
});

describe("deliverWebhooks", () => {
  it("delivers a signature a receiver can verify against the exact UTF-8 body", async () => {
    const id = await register(0);
    let receivedBody: Buffer | undefined;
    fetchMock.mockImplementation(async (url, init) => {
      const request = new Request(url, init);
      receivedBody = Buffer.from(await request.arrayBuffer());
      const signature = request.headers.get("X-Heliobond-Signature") ?? "";
      const expected = `sha256=${createHmac("sha256", SECRET).update(receivedBody).digest("hex")}`;
      const actualBytes = Buffer.from(signature);
      const expectedBytes = Buffer.from(expected);
      const verified =
        actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
      return new Response(null, { status: verified ? 204 : 401 });
    });

    await deliverWebhooks({ event: "score.updated", project: "Énergie solaire" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(receivedBody).toEqual(
      Buffer.from('{"event":"score.updated","project":"Énergie solaire"}'),
    );
    expect((await getWebhook(id))?.consecutive_failures).toBe(0);
    expect((await getWebhook(id))?.last_triggered_at).toBeDefined();
  });

  it.each([400, 401, 403, 404, 405, 409, 410, 422])(
    "does not retry a permanent HTTP %i rejection",
    async (status) => {
      const id = await register(3);
      fetchMock.mockImplementation(() => respond(status));

      await deliverWebhooks({ event: "test" });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((await getWebhook(id))?.consecutive_failures).toBe(1);
    },
  );

  it.each([408, 429, 503])("retries transient HTTP %i up to max_retries", async (status) => {
    const id = await register(3);
    fetchMock.mockImplementation(() => respond(status));

    await deliverWebhooks({ event: "test" });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect((await getWebhook(id))?.consecutive_failures).toBe(1);
  });

  it("treats redirects as failed deliveries and does not follow them", async () => {
    const id = await register(3);
    fetchMock.mockResolvedValue(
      new Response(null, { status: 307, headers: { Location: "https://example.org/hook" } }),
    );

    await deliverWebhooks({ event: "test" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual");
    expect((await getWebhook(id))?.consecutive_failures).toBe(1);
  });

  it.each([200, 404])("cancels the unused HTTP %i response body", async (status) => {
    await register(0);
    const cancel = jest.fn();
    fetchMock.mockResolvedValue(new Response(new ReadableStream({ cancel }), { status }));

    await deliverWebhooks({ event: "test" });

    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("records success and resets the failure counter", async () => {
    const id = await register(3);
    const stored = await getWebhook(id);
    if (!stored) throw new Error("webhook was not registered");
    stored.consecutive_failures = 2;
    fetchMock.mockImplementation(() => respond(204));

    await deliverWebhooks({ event: "test" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stored.consecutive_failures).toBe(0);
    expect(stored.last_triggered_at).toBeDefined();
  });

  it("passes an AbortSignal to fetch", async () => {
    await register(0);
    fetchMock.mockImplementation(() => respond(200));

    await deliverWebhooks({ event: "test" });

    const init = fetchMock.mock.calls[0][1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts an attempt that exceeds the delivery timeout", async () => {
    const id = await register(0);
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );

    const started = Date.now();
    await deliverWebhooks({ event: "test" });

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getWebhook(id))?.consecutive_failures).toBe(1);
  });

  it.each([204, 503])(
    "keeps a stale registration deleted when in-flight delivery returns HTTP %i",
    async (status) => {
      const id = await register(0);
      const webhook = await getWebhook(id);
      if (!webhook) throw new Error("webhook was not registered");
      webhook.created_at = new Date(Date.now() - 120_000).toISOString();

      let finishFetch!: (response: Response) => void;
      const pendingResponse = new Promise<Response>((resolve) => {
        finishFetch = resolve;
      });
      const fetchStarted = new Promise<void>((resolve) => {
        fetchMock.mockImplementationOnce(() => {
          resolve();
          return pendingResponse;
        });
      });

      const delivery = deliverWebhooks({ event: "test" });
      await fetchStarted;
      try {
        expect(getWebhookDeliveryQueueStats()).toEqual({ active: 1, queued: 0 });
        await cleanupStaleWebhooks();
        expect(await getWebhook(id)).toBeUndefined();
        expect(getWebhookDeliveryQueueStats()).toEqual({ active: 1, queued: 0 });
      } finally {
        finishFetch(new Response(null, { status }));
        await delivery;
      }

      expect(await getWebhook(id)).toBeUndefined();
      expect(getWebhookDeliveryQueueStats()).toEqual({ active: 0, queued: 0 });
      await deliverWebhooks({ event: "next" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("caps the number of concurrent deliveries", async () => {
    for (let i = 0; i < 5; i++) await register(0);

    let inFlight = 0;
    let maxInFlight = 0;
    fetchMock.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      return new Response(null, { status: 200 });
    });

    await Promise.all([deliverWebhooks({ event: "first" }), deliverWebhooks({ event: "second" })]);

    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(maxInFlight).toBe(2);
    expect(getWebhookDeliveryQueueStats()).toEqual({ active: 0, queued: 0 });
  });
});
