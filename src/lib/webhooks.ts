import { createHmac } from "crypto";
import { isTransientError, withRetry } from "./retry";
import { logger } from "./logger";
import { validatePublicUrl } from "./ssrf";
import { parseContractError, isRecord } from "./contractErrors";
import { config } from "../config";
import {
  deleteStaleWebhooks,
  insertWebhook,
  listWebhooks,
  recordWebhookDelivery,
  type WebhookConfig,
} from "./webhook-store";

export { getWebhook, listWebhooks, removeWebhook } from "./webhook-store";

/**
 * SSRF guard for webhook URLs — see {@link validatePublicUrl}.
 */
export const validateWebhookUrl = validatePublicUrl;

/** Drop a webhook after this many consecutive failed delivery attempts. */
export const WEBHOOK_MAX_CONSECUTIVE_FAILURES = 10;

/** Hard cap on registered webhooks. The oldest registration is evicted first. */
export const WEBHOOK_MAX_STORE_SIZE = 1000;

export async function cleanupStaleWebhooks(): Promise<void> {
  const cutoff = new Date(Date.now() - config.WEBHOOK_STALE_THRESHOLD_MS);
  const removed = await deleteStaleWebhooks(cutoff, WEBHOOK_MAX_CONSECUTIVE_FAILURES);
  for (const id of removed) logger.warn(`[webhooks] removed stale or failing webhook ${id}`);
}

let cleanupTimer: NodeJS.Timeout | null = null;

export function startWebhookCleanup(): void {
  if (cleanupTimer || config.WEBHOOK_CLEANUP_INTERVAL_MS <= 0) return;
  cleanupTimer = setInterval(() => {
    void cleanupStaleWebhooks().catch((err) => {
      logger.error("[webhooks] cleanup failed", logger.formatError(err));
    });
  }, config.WEBHOOK_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();
}

export function stopWebhookCleanup(): void {
  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = null;
}

export async function registerWebhook(
  url: string,
  secret: string,
  maxRetries = 3,
  retryDelayMs = 2000,
  owner?: string,
): Promise<WebhookConfig> {
  const { webhook, evictedIds } = await insertWebhook(
    url,
    secret,
    maxRetries,
    retryDelayMs,
    owner,
    WEBHOOK_MAX_STORE_SIZE,
  );
  for (const id of evictedIds) logger.warn(`[webhooks] store at capacity, evicted webhook ${id}`);
  return webhook;
}

function sign(payload: string, secret: string): string {
  return "sha256=" + createHmac("sha256", secret).update(payload).digest("hex");
}

/** Retains the response status and Retry-After header for the retry policy. */
class WebhookDeliveryError extends Error {
  readonly status: number;
  readonly headers: Headers;

  constructor(status: number, headers: Headers) {
    super(`Webhook delivery failed: HTTP ${status}`);
    this.name = "WebhookDeliveryError";
    this.status = status;
    this.headers = headers;
  }
}

async function deliverOnce(url: string, body: string, signature: string): Promise<void> {
  // Re-validate immediately before sending to avoid DNS rebinding attacks after registration.
  await validateWebhookUrl(url);
  // Bound each attempt so a slow or silent receiver cannot pin a delivery (and
  // its retry chain) forever. A timeout is a transient error and is retried.
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Heliobond-Signature": signature,
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(config.WEBHOOK_DELIVERY_TIMEOUT_MS),
  });
  // The receiver's body is unused, including on success.
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    throw new WebhookDeliveryError(response.status, response.headers);
  }
}

function enrichWebhookPayload(payload: unknown): unknown {
  if (isRecord(payload) && typeof payload.error === "string" && !payload.contract_error_name) {
    const decoded = parseContractError(payload.error);
    if (decoded) {
      return {
        ...payload,
        contract_error_name: decoded.name,
        contract_error_code: decoded.code,
      };
    }
  }
  return payload;
}

async function deliverConfig(wh: WebhookConfig, payload: unknown): Promise<void> {
  const body = JSON.stringify(enrichWebhookPayload(payload));
  const signature = sign(body, wh.secret);
  let delivered = false;
  try {
    await withRetry(() => deliverOnce(wh.url, body, signature), {
      maxAttempts: wh.max_retries + 1,
      baseDelayMs: wh.retry_delay_ms,
      shouldRetry: (err) =>
        err instanceof WebhookDeliveryError
          ? err.status === 408 || err.status === 429 || err.status >= 500
          : isTransientError(err),
    });

    delivered = true;
  } catch (err) {
    logger.error(
      `[webhook] ${wh.id} failed after ${wh.max_retries + 1} attempt(s)`,
      logger.formatError(err),
    );
  }
  await recordWebhookDelivery(wh.id, delivered);
}

/*
 * Delivery concurrency cap. Every delivery (including its retries and
 * backoff) holds one slot; the rest wait in FIFO order. The cap is shared
 * across triggerWebhooks() calls so a burst of events cannot fan out into an
 * unbounded number of in-flight requests.
 */
let activeDeliveries = 0;
const queuedDeliveries: Array<() => void> = [];

function releaseDeliverySlot(): void {
  activeDeliveries--;
  const next = queuedDeliveries.shift();
  if (next) next();
}

function runWithDeliverySlot(task: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const start = (): void => {
      activeDeliveries++;
      void Promise.resolve().then(task).finally(releaseDeliverySlot).then(resolve, reject);
    };
    if (activeDeliveries < config.WEBHOOK_MAX_CONCURRENT_DELIVERIES) {
      start();
    } else {
      queuedDeliveries.push(start);
    }
  });
}

/** Current number of in-flight and queued deliveries (for metrics and tests). */
export function getWebhookDeliveryQueueStats(): { active: number; queued: number } {
  return { active: activeDeliveries, queued: queuedDeliveries.length };
}

/**
 * Deliver `payload` to every registered webhook, at most
 * `WEBHOOK_MAX_CONCURRENT_DELIVERIES` at a time. Resolves once every delivery
 * has finished (successfully or after exhausting its retries); never rejects.
 */
export async function deliverWebhooks(payload: unknown): Promise<void> {
  try {
    const targets = await listWebhooks();
    await Promise.all(
      targets.map((wh) =>
        runWithDeliverySlot(() => deliverConfig(wh, payload)).catch((err) => {
          logger.error(
            `[webhooks] could not record delivery for ${wh.id}`,
            logger.formatError(err),
          );
        }),
      ),
    );
  } catch (err) {
    logger.error("[webhooks] could not load delivery targets", logger.formatError(err));
  }
}

export function triggerWebhooks(payload: unknown): void {
  void deliverWebhooks(payload);
}
