import { evaluateScoreInputs } from "./scoreService";
import { withProjectLock } from "./request-queue";
import { updateImpactScore, DuplicateSubmissionError } from "./registry";
import {
  generateIdempotencyKey,
  checkIdempotency,
  completeIdempotencyKey,
  removeIdempotencyKey,
} from "./idempotency";
import {
  getQueueSize,
  getQueueSnapshot,
  isCurrentQueueItem,
  remove,
  incrementRetry,
  hasExceededMaxRetries,
  moveToDeadLetter,
} from "./tx-queue";
import { isRpcAvailable } from "./stellar";
import { logger } from "./logger";

/**
 * Core logic for the tx-queue retry cron job. Extracted from src/index.ts
 * so it can be unit tested without booting the full Express/cron app.
 *
 * Processes queued transactions that previously failed due to RPC unavailability
 * or transient errors. Each item gets at most one retry attempt per cron tick:
 * - On success (or detected duplicate), the item is removed from the queue
 * - On failure, the retry count is incremented and the item remains queued
 * - Items exceeding MAX_RETRIES are dropped and logged
 *
 * Idempotency checks prevent double-submission of transactions already
 * submitted in the current hour window.
 */
export async function runTxQueueRetry(): Promise<void> {
  const queueSize = await getQueueSize();
  if (queueSize === 0) return;

  if (!isRpcAvailable()) {
    logger.info(`[cron] tx-queue: RPC unavailable, ${queueSize} transactions pending`);
    return;
  }

  logger.info(`[cron] tx-queue: processing ${queueSize} queued transactions`);

  // Read max retries from config instead of hardcoding
  const maxRetries = parseInt(process.env.TX_QUEUE_MAX_RETRIES ?? "10", 10);
  const succeeded: number[] = [];
  const duplicates: number[] = [];
  let skipped = 0;
  const exhausted: { projectId: number; reason: string }[] = [];

  // Snapshot the queue once and make a single pass over it. Each item gets
  // at most one attempt per cron tick: on success (or a detected duplicate)
  // it is removed; on failure it is left in the queue (with its retry
  // count bumped in place) so the *next* 5-minute tick retries it, instead
  // of hot-looping the same failing item synchronously in this run.
  //
  // Items are only ever removed from the queue on success, on a detected
  // duplicate, or once they've exceeded MAX_RETRIES — never merely because
  // an attempt was made (see #532).
  for (const item of await getQueueSnapshot()) {
    await withProjectLock(item.projectId, async () => {
      if (!(await isCurrentQueueItem(item))) return;
      const idempotencyKey = generateIdempotencyKey(item.projectId);
      let reservation: string | undefined;
      try {
        // Generate an idempotency key for this retry so a queued transaction
        // that was already submitted on-chain is not double-submitted.
        const decision = await checkIdempotency(idempotencyKey);
        if (decision.isDuplicate) {
          if (!decision.completed) {
            skipped++;
            return;
          }
          logger.info(
            `[cron] tx-queue: project ${item.projectId} skipped — already submitted this hour (key=${idempotencyKey})`,
          );
          await remove(item.projectId, item.revision);
          duplicates.push(item.projectId);
        } else {
          reservation = decision.reservation;
          const evaluation = await evaluateScoreInputs(item.projectId);
          if ("reason" in evaluation) {
            logger.info(`[cron] tx-queue: project ${item.projectId} skipped: ${evaluation.reason}`);
            await removeIdempotencyKey(idempotencyKey, reservation);
            skipped++;
            return;
          }
          const fresh = evaluation.scores;
          const tx_hash = await updateImpactScore(
            item.projectId,
            fresh.credit_quality,
            fresh.green_impact,
            idempotencyKey,
          );
          await completeIdempotencyKey(idempotencyKey, reservation);
          reservation = undefined;
          await remove(item.projectId, item.revision);
          succeeded.push(item.projectId);
          logger.info(
            `[cron] tx-queue: project ${item.projectId} retried successfully tx=${tx_hash}`,
          );
        }
      } catch (err) {
        if (err instanceof DuplicateSubmissionError) {
          // Belt-and-suspenders: also catch if DuplicateSubmissionError bubbles up.
          logger.info(
            `[cron] tx-queue: project ${item.projectId} skipped (duplicate): ${err.message}`,
          );
          await remove(item.projectId, item.revision);
          duplicates.push(item.projectId);
        } else {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (reservation) await removeIdempotencyKey(idempotencyKey, reservation);
          await incrementRetry(item.projectId, errMsg, item.revision);

          if (await hasExceededMaxRetries(item.projectId, item.revision)) {
            logger.error(
              `[cron] tx-queue: project ${item.projectId} exceeded max retries (${maxRetries}), moving to dead-letter`,
            );
            // Move to dead-letter rather than silently dropping so operators
            // retain the structured project, attempt and last-error record and
            // can trigger an explicit replay (#1055).
            await moveToDeadLetter(item.projectId, item.revision);
            exhausted.push({ projectId: item.projectId, reason: errMsg });
          } else {
            logger.warn(
              `[cron] tx-queue: project ${item.projectId} retry failed (attempt ${item.retryCount + 1}), will retry`,
            );
          }
        }
      }
    });
  }

  logger.info(
    `[cron] tx-queue: run complete — succeeded=${succeeded.length} duplicates=${duplicates.length} exhausted=${exhausted.length} skipped=${skipped}`,
  );
  if (exhausted.length > 0) {
    logger.error(`[cron] tx-queue: exhausted items: ${JSON.stringify(exhausted)}`);
  }
}
