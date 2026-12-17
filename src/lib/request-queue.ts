const queues = new Map<number, Promise<void>>();

/** Serialize handlers for each project until they settle, preserving each caller's result. */
export async function withProjectLock<T>(projectId: number, handler: () => Promise<T>): Promise<T> {
  const previous = queues.get(projectId) ?? Promise.resolve();
  const result = previous.then(handler);
  // A failed handler releases the lock while its original caller sees the error.
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  queues.set(projectId, tail);

  try {
    return await result;
  } finally {
    if (queues.get(projectId) === tail) queues.delete(projectId);
  }
}
