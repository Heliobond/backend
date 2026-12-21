export interface QueueItem {
  projectId: number;
  creditQuality: number;
  greenImpact: number;
  reason: string;
  retryCount: number;
  lastError?: string;
  enqueuedAt: number;
  revision?: string;
}

export interface DeadLetterItem {
  projectId: number;
  creditQuality: number;
  greenImpact: number;
  reason: string;
  attempts: number;
  lastError: string;
  failedAt: number;
}

export {
  enqueue,
  dequeue,
  remove,
  incrementRetry,
  hasExceededMaxRetries,
  getQueueSize,
  isCurrentQueueItem,
  getQueueSnapshot,
  moveToDeadLetter,
  getDeadLetterItems,
  replayDeadLetterItem,
} from "./tx-queue-store";
