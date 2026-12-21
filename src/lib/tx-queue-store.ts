import { randomUUID } from "node:crypto";
import { pool } from "./db";
import type { DeadLetterItem, QueueItem } from "./tx-queue";

type ScoreColumns = {
  project_id: string;
  credit_quality: number;
  green_impact: number;
  reason: string;
};
type QueueRow = ScoreColumns & {
  retry_count: number;
  last_error: string | null;
  enqueued_at: string;
  revision: string;
};
type DeadLetterRow = ScoreColumns & { attempts: number; last_error: string; failed_at: string };

function scores(row: ScoreColumns) {
  return {
    projectId: Number(row.project_id),
    creditQuality: row.credit_quality,
    greenImpact: row.green_impact,
    reason: row.reason,
  };
}

function queued(row: QueueRow): QueueItem {
  return {
    ...scores(row),
    retryCount: row.retry_count,
    lastError: row.last_error ?? undefined,
    enqueuedAt: Number(row.enqueued_at),
    revision: row.revision,
  };
}

export async function enqueue(
  projectId: number,
  creditQuality: number,
  greenImpact: number,
  reason: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO deferred_score_queue (project_id, credit_quality, green_impact, reason, enqueued_at, revision)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id) DO UPDATE SET credit_quality = EXCLUDED.credit_quality,
       green_impact = EXCLUDED.green_impact, reason = EXCLUDED.reason, revision = EXCLUDED.revision`,
    [projectId, creditQuality, greenImpact, reason, Date.now(), randomUUID()],
  );
}

export async function dequeue(): Promise<QueueItem | undefined> {
  const result = await pool.query<QueueRow>(
    `DELETE FROM deferred_score_queue WHERE id = (
       SELECT id FROM deferred_score_queue ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
     ) RETURNING *`,
  );
  return result.rows[0] && queued(result.rows[0]);
}

export async function remove(projectId: number, revision?: string): Promise<void> {
  await pool.query(
    "DELETE FROM deferred_score_queue WHERE project_id = $1 AND ($2::uuid IS NULL OR revision = $2)",
    [projectId, revision ?? null],
  );
}

export async function incrementRetry(
  projectId: number,
  error?: string,
  revision?: string,
): Promise<void> {
  await pool.query(
    `UPDATE deferred_score_queue SET retry_count = retry_count + 1,
       last_error = COALESCE($2::text, last_error)
     WHERE project_id = $1 AND ($3::uuid IS NULL OR revision = $3)`,
    [projectId, error ?? null, revision ?? null],
  );
}

export async function hasExceededMaxRetries(
  projectId: number,
  revision?: string,
): Promise<boolean> {
  const maxRetries = parseInt(process.env.TX_QUEUE_MAX_RETRIES ?? "10", 10);
  const result = await pool.query(
    `SELECT 1 FROM deferred_score_queue
     WHERE project_id = $1 AND retry_count >= $2 AND ($3::uuid IS NULL OR revision = $3)`,
    [projectId, maxRetries, revision ?? null],
  );
  return result.rows.length > 0;
}

export async function getQueueSize(): Promise<number> {
  const result = await pool.query<{ total: string }>(
    "SELECT COUNT(*) AS total FROM deferred_score_queue",
  );
  return Number(result.rows[0].total);
}

export async function isCurrentQueueItem(item: QueueItem): Promise<boolean> {
  const result = await pool.query(
    "SELECT 1 FROM deferred_score_queue WHERE project_id = $1 AND revision = $2",
    [item.projectId, item.revision],
  );
  return result.rows.length > 0;
}

export async function getQueueSnapshot(): Promise<QueueItem[]> {
  const result = await pool.query<QueueRow>("SELECT * FROM deferred_score_queue ORDER BY id");
  return result.rows.map(queued);
}

export async function moveToDeadLetter(projectId: number, revision?: string): Promise<void> {
  const limit = parseInt(process.env.TX_QUEUE_DEAD_LETTER_MAX ?? "200", 10);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE deferred_score_dead_letters IN SHARE ROW EXCLUSIVE MODE");
    await client.query(
      `WITH exhausted AS (
         DELETE FROM deferred_score_queue
         WHERE project_id = $1 AND ($2::uuid IS NULL OR revision = $2)
         RETURNING *
       )
       INSERT INTO deferred_score_dead_letters
         (project_id, credit_quality, green_impact, reason, attempts, last_error, failed_at)
       SELECT project_id, credit_quality, green_impact, reason, retry_count,
         COALESCE(last_error, ''), $3 FROM exhausted`,
      [projectId, revision ?? null, Date.now()],
    );
    await client.query(
      `DELETE FROM deferred_score_dead_letters WHERE id IN (
         SELECT id FROM deferred_score_dead_letters ORDER BY id DESC OFFSET $1
       )`,
      [limit],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function getDeadLetterItems(): Promise<DeadLetterItem[]> {
  const result = await pool.query<DeadLetterRow>(
    "SELECT * FROM deferred_score_dead_letters ORDER BY id",
  );
  return result.rows.map((row) => ({
    ...scores(row),
    attempts: row.attempts,
    lastError: row.last_error,
    failedAt: Number(row.failed_at),
  }));
}

export async function replayDeadLetterItem(projectId: number): Promise<boolean> {
  const result = await pool.query(
    `WITH replayed AS (
       DELETE FROM deferred_score_dead_letters WHERE id = (
         SELECT id FROM deferred_score_dead_letters WHERE project_id = $1 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
       ) RETURNING *
     )
     INSERT INTO deferred_score_queue (project_id, credit_quality, green_impact, reason, enqueued_at, revision)
     SELECT project_id, credit_quality, green_impact, reason, $2, $3 FROM replayed
     ON CONFLICT (project_id) DO UPDATE SET credit_quality = EXCLUDED.credit_quality,
       green_impact = EXCLUDED.green_impact, reason = EXCLUDED.reason, revision = EXCLUDED.revision,
       retry_count = 0, last_error = NULL`,
    [projectId, Date.now(), randomUUID()],
  );
  return result.rowCount === 1;
}
