import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("score_idempotency_keys", (table) => {
    table.text("key").primary();
    table.uuid("reservation").notNullable();
    table.bigInteger("recorded_at").notNullable();
    table.bigInteger("expires_at").notNullable().index();
    table.boolean("completed").notNullable().defaultTo(false);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("score_idempotency_keys");
}
