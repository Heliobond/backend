import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("vault_events", (t) => {
    // Existing rows have no trustworthy source. Retain them outside all source scopes.
    t.string("source_key", 128).nullable();
    t.dropUnique(["tx_hash", "event_index"]);
    t.unique(["source_key", "tx_hash", "event_index"], {
      indexName: "vault_events_source_event_unique",
    });
    t.index(
      ["source_key", "address", "ts", "tx_hash", "event_index"],
      "vault_events_source_activity_idx",
    );
  });
  await knex.raw("ALTER TABLE indexer_cursor ALTER COLUMN name TYPE varchar(128)");
}

export async function down(knex: Knex): Promise<void> {
  // Refuse to collapse separate histories if their legacy keys would collide.
  await knex.schema.alterTable("vault_events", (t) => {
    t.unique(["tx_hash", "event_index"]);
    t.dropUnique(["source_key", "tx_hash", "event_index"], "vault_events_source_event_unique");
    t.dropIndex(
      ["source_key", "address", "ts", "tx_hash", "event_index"],
      "vault_events_source_activity_idx",
    );
    t.dropColumn("source_key");
  });
}
