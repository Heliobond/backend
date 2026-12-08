import { logger } from "./logger";

const tails = new Map<number, Promise<void>>();

/**
 * Serialize concurrent requests for the same project using a FIFO per-project
 * async mutex (#866).
 *
 * Each caller runs its own handler exclusively after prior callers for the
 * same projectId settle, and receives its own result (or error). Serialization
 * holds for the entire lifetime of the critical section regardless of duration,
 * while different projectIds run concurrently.
 */
export async function withProjectLock<T>(projectId: number, handler: () => Promise<T>): Promise<T> {
  const existing = tails.get(projectId);
  const previous = existing ?? Promise.resolve();

  if (existing) {
    logger.debug("Request queued, waiting for in-flight project lock", { projectId });
  }

  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });

  const tail = previous.then(() => current);
  tails.set(projectId, tail);

  await previous;
  try {
    return await handler();
  } finally {
    release();
    if (tails.get(projectId) === tail) {
      tails.delete(projectId);
    }
  }
}
