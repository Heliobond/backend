import { randomUUID } from "node:crypto";
import { config } from "../config";
import { logger } from "./logger";
import { markCompleted, pruneExpired, release, reserve } from "./idempotency-store";

/** The same project gets the same score submission key within a clock hour. */
export function generateIdempotencyKey(projectId: number): string {
  return `score:${projectId}:${Math.floor(Date.now() / 3_600_000)}`;
}

type IdempotencyDecision =
  | { isDuplicate: false; reservation: string }
  | { isDuplicate: true; recordedAt: number; completed: boolean };

export async function checkIdempotency(key: string): Promise<IdempotencyDecision> {
  const now = Date.now();
  const reservation = randomUUID();
  await pruneExpired(now);
  const result = await reserve(key, reservation, now, config.IDEMPOTENCY_TTL_MS);
  if (result.reservation === reservation) return { isDuplicate: false, reservation };

  logger.warn(`[idempotency] duplicate submission for ${key}`, { recordedAt: result.recordedAt });
  return { isDuplicate: true, recordedAt: result.recordedAt, completed: result.completed };
}

/** Once submitted, keep the reservation even if recording completion fails. */
export async function completeIdempotencyKey(key: string, reservation: string): Promise<void> {
  try {
    await markCompleted(key, reservation);
  } catch (err) {
    logger.error("[idempotency] could not record completed submission", {
      key,
      ...logger.formatError(err),
    });
  }
}

/** Release only the reservation acquired by the caller. */
export function removeIdempotencyKey(key: string, reservation: string): Promise<void> {
  return release(key, reservation);
}
