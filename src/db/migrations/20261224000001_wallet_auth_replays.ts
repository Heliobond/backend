import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("wallet_auth_replays", (table) => {
    table.text("challenge_key").primary();
    table.text("wallet_address").notNullable();
    table.uuid("reservation").notNullable();
    table.bigInteger("recorded_at").notNullable();
    table.bigInteger("expires_at").notNullable().index();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("wallet_auth_replays");
}
