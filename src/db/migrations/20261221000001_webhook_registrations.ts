import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("webhook_registrations", (table) => {
    table.bigIncrements("registration_order");
    table.string("id", 48).unique().notNullable();
    table.text("url").notNullable();
    table.text("secret").notNullable();
    table.integer("max_retries").notNullable();
    table.integer("retry_delay_ms").notNullable();
    table.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.text("owner");
    table.timestamp("last_triggered_at", { useTz: true });
    table.integer("consecutive_failures").notNullable().defaultTo(0);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("webhook_registrations");
}
