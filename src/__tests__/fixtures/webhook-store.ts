import type { WebhookConfig } from "../../lib/webhook-store";

export function createWebhookTestStore() {
  const records = new Map<string, WebhookConfig>();
  let nextId = 0;
  return {
    async insertWebhook(
      url: string,
      secret: string,
      maxRetries: number,
      retryDelayMs: number,
      owner: string | undefined,
      capacity: number,
    ) {
      const webhook: WebhookConfig = {
        id: `wh_${++nextId}`,
        url,
        secret,
        max_retries: maxRetries,
        retry_delay_ms: retryDelayMs,
        owner,
        created_at: new Date().toISOString(),
        consecutive_failures: 0,
      };
      records.set(webhook.id, webhook);
      const evictedIds = [...records.keys()].slice(0, Math.max(0, records.size - capacity));
      evictedIds.forEach((id) => records.delete(id));
      return { webhook, evictedIds };
    },
    async listWebhooks(owner?: string) {
      return [...records.values()].filter(
        (record) => !owner || !record.owner || record.owner === owner,
      );
    },
    async getWebhook(id: string) {
      return records.get(id);
    },
    async removeWebhook(id: string, owner?: string) {
      const record = records.get(id);
      return Boolean(
        record && (!owner || !record.owner || record.owner === owner) && records.delete(id),
      );
    },
    async deleteStaleWebhooks(cutoff: Date, failureLimit: number) {
      const ids = [...records.values()]
        .filter(
          (record) =>
            new Date(record.last_triggered_at ?? record.created_at) < cutoff ||
            record.consecutive_failures >= failureLimit,
        )
        .map((record) => record.id);
      ids.forEach((id) => records.delete(id));
      return ids;
    },
    async recordWebhookDelivery(id: string, delivered: boolean) {
      const record = records.get(id);
      if (!record) return;
      record.consecutive_failures = delivered ? 0 : record.consecutive_failures + 1;
      if (delivered) record.last_triggered_at = new Date().toISOString();
    },
  };
}
