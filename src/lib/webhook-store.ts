import { randomUUID } from "node:crypto";
import { pool } from "./db";

export interface WebhookConfig {
  id: string;
  url: string;
  secret: string;
  max_retries: number;
  retry_delay_ms: number;
  created_at: string;
  owner?: string;
  last_triggered_at?: string;
  consecutive_failures: number;
}

type WebhookRow = Omit<WebhookConfig, "created_at" | "last_triggered_at" | "owner"> & {
  created_at: Date;
  last_triggered_at: Date | null;
  owner: string | null;
};

function fromRow(row: WebhookRow): WebhookConfig {
  return {
    id: row.id,
    url: row.url,
    secret: row.secret,
    max_retries: row.max_retries,
    retry_delay_ms: row.retry_delay_ms,
    created_at: row.created_at.toISOString(),
    owner: row.owner ?? undefined,
    last_triggered_at: row.last_triggered_at?.toISOString(),
    consecutive_failures: row.consecutive_failures,
  };
}

export async function insertWebhook(
  url: string,
  secret: string,
  maxRetries: number,
  retryDelayMs: number,
  owner: string | undefined,
  capacity: number,
): Promise<{ webhook: WebhookConfig; evictedIds: string[] }> {
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    // Serialize capacity checks with other registrations across replicas.
    await connection.query("LOCK TABLE webhook_registrations IN SHARE ROW EXCLUSIVE MODE");
    const inserted = await connection.query<WebhookRow>(
      `INSERT INTO webhook_registrations (id, url, secret, max_retries, retry_delay_ms, owner)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [`wh_${randomUUID()}`, url, secret, maxRetries, retryDelayMs, owner],
    );
    const removed = await connection.query<{ id: string }>(
      `DELETE FROM webhook_registrations WHERE registration_order IN (
         SELECT registration_order FROM webhook_registrations
         ORDER BY registration_order DESC OFFSET $1
       ) RETURNING id`,
      [capacity],
    );
    await connection.query("COMMIT");
    return { webhook: fromRow(inserted.rows[0]), evictedIds: removed.rows.map((row) => row.id) };
  } catch (err) {
    await connection.query("ROLLBACK");
    throw err;
  } finally {
    connection.release();
  }
}

export async function listWebhooks(owner?: string): Promise<WebhookConfig[]> {
  const result = await pool.query<WebhookRow>(
    `SELECT * FROM webhook_registrations
     WHERE $1::text IS NULL OR owner IS NULL OR owner = $1
     ORDER BY registration_order`,
    [owner ?? null],
  );
  return result.rows.map(fromRow);
}

export async function getWebhook(id: string): Promise<WebhookConfig | undefined> {
  const result = await pool.query<WebhookRow>("SELECT * FROM webhook_registrations WHERE id = $1", [
    id,
  ]);
  return result.rows[0] && fromRow(result.rows[0]);
}

export async function removeWebhook(id: string, owner?: string): Promise<boolean> {
  const result = await pool.query(
    `DELETE FROM webhook_registrations
     WHERE id = $1 AND ($2::text IS NULL OR owner IS NULL OR owner = $2)`,
    [id, owner ?? null],
  );
  return result.rowCount === 1;
}

export async function deleteStaleWebhooks(cutoff: Date, failureLimit: number): Promise<string[]> {
  const result = await pool.query<{ id: string }>(
    `DELETE FROM webhook_registrations
     WHERE COALESCE(last_triggered_at, created_at) < $1 OR consecutive_failures >= $2
     RETURNING id`,
    [cutoff, failureLimit],
  );
  return result.rows.map((row) => row.id);
}

export async function recordWebhookDelivery(id: string, delivered: boolean): Promise<void> {
  await pool.query(
    `UPDATE webhook_registrations
     SET last_triggered_at = CASE WHEN $2 THEN now() ELSE last_triggered_at END,
         consecutive_failures = CASE WHEN $2 THEN 0 ELSE consecutive_failures + 1 END
     WHERE id = $1`,
    [id, delivered],
  );
}
