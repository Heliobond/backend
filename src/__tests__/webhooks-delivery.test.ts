/**
 * Webhook delivery hardening (#864): permanent 4xx responses are not retried,
 * each attempt has a fetch timeout, and fan-out is capped.
 */

jest.mock("../lib/ssrf", () => ({
  validatePublicUrl: jest.fn(async (url: string) => url),
}));

import { config } from "../config";
import { isTransientError } from "../lib/retry";
import {
  WebhookDeliveryError,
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
const originalTimeoutMs = config.WEBHOOK_DELIVERY_TIMEOUT_MS;
const originalConcurrency = config.WEBHOOK_MAX_CONCURRENT_DELIVERIES;
const createdIds: string[] = [];

function register(maxRetries = 3): string {
  const wh = registerWebhook("https://example.com/hook", SECRET, maxRetries, 0);
  createdIds.push(wh.id);
  return wh.id;
}

function respond(status: number): Promise<Response> {
  return Promise.resolve(new Response(null, { status }));
}

beforeAll(() => {
  global.fetch = fetchMock;
});

afterEach(() => {
  for (const id of createdIds.splice(0)) removeWebhook(id);
  fetchMock.mockReset();
  config.WEBHOOK_DELIVERY_TIMEOUT_MS = originalTimeoutMs;
  config.WEBHOOK_MAX_CONCURRENT_DELIVERIES = originalConcurrency;
});

afterAll(() => {
  global.fetch = originalFetch;
  stopWebhookCleanup();
});

describe("WebhookDeliveryError", () => {
  it("carries the HTTP status so 4xx is classified as permanent", () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      expect(isTransientError(new WebhookDeliveryError(status, new Headers()))).toBe(false);
    }
  });

  it("keeps 5xx and 429 transient", () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect(isTransientError(new WebhookDeliveryError(status, new Headers()))).toBe(true);
    }
  });
});

describe("deliverWebhooks", () => {
  it("does not retry a permanent 4xx rejection", async () => {
    const id = register(3);
    fetchMock.mockImplementation(() => respond(404));

    await deliverWebhooks({ event: "test" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getWebhook(id)?.consecutive_failures).toBe(1);
  });

  it("retries a transient 5xx up to max_retries", async () => {
    const id = register(3);
    fetchMock.mockImplementation(() => respond(503));

    await deliverWebhooks({ event: "test" });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(getWebhook(id)?.consecutive_failures).toBe(1);
  });

  it("records success and resets the failure counter", async () => {
    const id = register(3);
    const stored = getWebhook(id);
    if (!stored) throw new Error("webhook was not registered");
    stored.consecutive_failures = 2;
    fetchMock.mockImplementation(() => respond(204));

    await deliverWebhooks({ event: "test" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stored.consecutive_failures).toBe(0);
    expect(stored.last_triggered_at).toBeDefined();
  });

  it("passes an AbortSignal to fetch", async () => {
    register(0);
    fetchMock.mockImplementation(() => respond(200));

    await deliverWebhooks({ event: "test" });

    const init = fetchMock.mock.calls[0][1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts an attempt that exceeds the delivery timeout", async () => {
    config.WEBHOOK_DELIVERY_TIMEOUT_MS = 20;
    const id = register(0);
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
    expect(getWebhook(id)?.consecutive_failures).toBe(1);
  });

  it("caps the number of concurrent deliveries", async () => {
    config.WEBHOOK_MAX_CONCURRENT_DELIVERIES = 2;
    for (let i = 0; i < 5; i++) register(0);

    let inFlight = 0;
    let maxInFlight = 0;
    fetchMock.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      return new Response(null, { status: 200 });
    });

    await deliverWebhooks({ event: "test" });

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(maxInFlight).toBe(2);
    expect(getWebhookDeliveryQueueStats()).toEqual({ active: 0, queued: 0 });
  });
});
