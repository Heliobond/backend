import type { IdempotencyRecord } from "../../lib/idempotency-store";

const entries = new Map<string, IdempotencyRecord & { expiresAt: number }>();

export const resetIdempotencyState = () => entries.clear();
export const getIdempotencyStoreSize = () => entries.size;

export async function reserve(key: string, reservation: string, now: number, ttl: number) {
  const current = entries.get(key);
  if (current && current.expiresAt >= now) return current;
  const entry = { reservation, recordedAt: now, expiresAt: now + ttl, completed: false };
  entries.set(key, entry);
  return entry;
}

export async function markCompleted(key: string, reservation: string) {
  const entry = entries.get(key);
  if (entry?.reservation === reservation) entry.completed = true;
}

export async function release(key: string, reservation: string) {
  if (entries.get(key)?.reservation === reservation) entries.delete(key);
}

export async function pruneExpired(now: number) {
  for (const [key, entry] of entries) {
    if (entry.expiresAt < now) entries.delete(key);
  }
}
