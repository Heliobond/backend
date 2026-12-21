import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("deferred_score_queue", (table) => {
    table.bigIncrements("id");
    table.bigInteger("project_id").notNullable().unique();
    table.uuid("revision").notNullable();
    table.float("credit_quality", 53).notNullable();
    table.float("green_impact", 53).notNullable();
    table.text("reason").notNullable();
    table.integer("retry_count").notNullable().defaultTo(0);
    table.text("last_error");
    table.bigInteger("enqueued_at").notNullable();
  });
  await knex.schema.createTable("deferred_score_dead_letters", (table) => {
    table.bigIncrements("id");
    table.bigInteger("project_id").notNullable().index();
    table.float("credit_quality", 53).notNullable();
    table.float("green_impact", 53).notNullable();
    table.text("reason").notNullable();
    table.integer("attempts").notNullable();
    table.text("last_error").notNullable();
    table.bigInteger("failed_at").notNullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("deferred_score_dead_letters");
  await knex.schema.dropTable("deferred_score_queue");
}
