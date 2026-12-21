import { pool } from "./db";

export interface IdempotencyRecord {
  reservation: string;
  recordedAt: number;
  completed: boolean;
}

export async function reserve(
  key: string,
  reservation: string,
  now: number,
  ttl: number,
): Promise<IdempotencyRecord> {
  // Each key gets a single winner, even across overlapping requests and replicas.
  // Retain the current reservation until its expiry, including the TTL boundary.
  const result = await pool.query<{ reservation: string; recorded_at: string; completed: boolean }>(
    `INSERT INTO score_idempotency_keys (key, reservation, recorded_at, expires_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (key) DO UPDATE SET
       reservation = CASE WHEN score_idempotency_keys.expires_at < $3 THEN EXCLUDED.reservation
                          ELSE score_idempotency_keys.reservation END,
       recorded_at = CASE WHEN score_idempotency_keys.expires_at < $3 THEN EXCLUDED.recorded_at
                          ELSE score_idempotency_keys.recorded_at END,
       completed = CASE WHEN score_idempotency_keys.expires_at < $3 THEN false
                        ELSE score_idempotency_keys.completed END,
       expires_at = CASE WHEN score_idempotency_keys.expires_at < $3 THEN EXCLUDED.expires_at
                         ELSE score_idempotency_keys.expires_at END
     RETURNING reservation, recorded_at, completed`,
    [key, reservation, now, now + ttl],
  );
  const row = result.rows[0];
  return {
    reservation: row.reservation,
    recordedAt: Number(row.recorded_at),
    completed: row.completed,
  };
}

export async function markCompleted(key: string, reservation: string): Promise<void> {
  await pool.query(
    "UPDATE score_idempotency_keys SET completed = true WHERE key = $1 AND reservation = $2",
    [key, reservation],
  );
}

export async function release(key: string, reservation: string): Promise<void> {
  await pool.query("DELETE FROM score_idempotency_keys WHERE key = $1 AND reservation = $2", [
    key,
    reservation,
  ]);
}

export async function pruneExpired(now: number): Promise<void> {
  await pool.query("DELETE FROM score_idempotency_keys WHERE expires_at < $1", [now]);
}
