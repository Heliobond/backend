#!/usr/bin/env bash
# Isolated backup-and-restore check for the migrated schema.
# Runs against throwaway CI databases only; never point it at production.
set -euo pipefail

: "${PGHOST:?PGHOST is required}"
: "${PGPORT:=5432}"
: "${PGUSER:?PGUSER is required}"
: "${PGPASSWORD:?PGPASSWORD is required}"
export PGHOST PGPORT PGUSER PGPASSWORD

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/heliobond-backup.XXXXXXXX")"
DUMP_FILE="$WORK_DIR/backup.dump"
SOURCE_DB="heliobond_backup_${WORK_DIR##*.}_source"
RESTORE_DB="heliobond_backup_${WORK_DIR##*.}_restore"
source_created=false
restore_created=false

psql_admin() { psql -X -v ON_ERROR_STOP=1 -d postgres "$@"; }

cleanup() {
  local status=$?
  if "$restore_created"; then
    psql_admin -c "DROP DATABASE \"$RESTORE_DB\"" || status=1
  fi
  if "$source_created"; then
    psql_admin -c "DROP DATABASE \"$SOURCE_DB\"" || status=1
  fi
  rm -f "$DUMP_FILE"
  rmdir "$WORK_DIR"
  exit "$status"
}
trap cleanup EXIT

psql_admin -c "CREATE DATABASE \"$SOURCE_DB\""
source_created=true

# Migrate the source database with the compiled migrations.
NODE_ENV=test DB_HOST="$PGHOST" DB_PORT="$PGPORT" DB_NAME="$SOURCE_DB" \
  DB_USER="$PGUSER" DB_PASSWORD="$PGPASSWORD" node -e '
const { runMigrations, closeKnexInstance } = require("./dist/lib/migrations");
runMigrations()
  .then(() => closeKnexInstance())
  .catch(async (err) => { console.error(err); await closeKnexInstance(); process.exit(1); });
'

# Representative records across the migrated tables.
psql -v ON_ERROR_STOP=1 -d "$SOURCE_DB" <<'SQL'
INSERT INTO projects (name, wallet_address, chain)
  VALUES ('Backup check project', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', 'stellar');
INSERT INTO score_history (project_id, credit_quality, green_impact, tx_hash, timestamp)
  VALUES (1, 80, 90, 'backup-check-tx', 1767225600);
INSERT INTO vault_events (ledger, tx_hash, event_index, type, address, usdc, shares, ts, source_key)
  VALUES (100, 'vault-backup-tx', 0, 'deposit', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', 10, 5, 1767225600, 'backup-check');
INSERT INTO webhook_registrations (id, url, secret, max_retries, retry_delay_ms)
  VALUES ('wh_backup_check', 'https://example.com/hook', 'ci-only-secret', 3, 1000);
INSERT INTO score_idempotency_keys (key, reservation, recorded_at, expires_at, completed)
  VALUES ('backup-check-key', '11111111-1111-4111-8111-111111111111', 1767225600, 1767312000, true);
INSERT INTO deferred_score_queue (project_id, revision, credit_quality, green_impact, reason, enqueued_at)
  VALUES (1, '22222222-2222-4222-8222-222222222222', 80, 90, 'backup-check', 1767225600);
SQL

pg_dump --format=custom --no-owner --no-privileges -d "$SOURCE_DB" -f "$DUMP_FILE"
psql_admin -c "CREATE DATABASE \"$RESTORE_DB\""
restore_created=true
pg_restore --exit-on-error --no-owner --no-privileges -d "$RESTORE_DB" "$DUMP_FILE"

# Records and migrated state survived the restore.
psql -v ON_ERROR_STOP=1 -d "$RESTORE_DB" <<'SQL'
DO $$
BEGIN
  IF (SELECT count(*) FROM knex_migrations) < 6 THEN
    RAISE EXCEPTION 'migration history missing after restore';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM projects WHERE id = 1 AND name = 'Backup check project') THEN
    RAISE EXCEPTION 'project row missing after restore';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM score_history WHERE project_id = 1 AND credit_quality = 80 AND green_impact = 90) THEN
    RAISE EXCEPTION 'score_history row missing after restore';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vault_events WHERE tx_hash = 'vault-backup-tx' AND source_key = 'backup-check') THEN
    RAISE EXCEPTION 'vault_events row missing after restore';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM webhook_registrations WHERE id = 'wh_backup_check') THEN
    RAISE EXCEPTION 'webhook_registrations row missing after restore';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM score_idempotency_keys WHERE key = 'backup-check-key' AND completed) THEN
    RAISE EXCEPTION 'score_idempotency_keys row missing after restore';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM deferred_score_queue WHERE project_id = 1 AND reason = 'backup-check') THEN
    RAISE EXCEPTION 'deferred_score_queue row missing after restore';
  END IF;
END $$;
SQL

# Check the SQLSTATE and named constraint so unrelated errors fail the test.
psql -X -v ON_ERROR_STOP=1 -d "$RESTORE_DB" <<'SQL'
DO $$
DECLARE
  violated_constraint text;
BEGIN
  BEGIN
    INSERT INTO score_history (project_id, credit_quality, green_impact, timestamp)
      VALUES (999, 1, 1, 1);
    RAISE EXCEPTION 'expected score_history project foreign key violation';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint IS DISTINCT FROM 'score_history_project_id_foreign' THEN
      RAISE;
    END IF;
  END;

  BEGIN
    INSERT INTO projects (name, wallet_address)
      VALUES ('dupe', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');
    RAISE EXCEPTION 'expected projects wallet uniqueness violation';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint IS DISTINCT FROM 'projects_wallet_address_unique' THEN
      RAISE;
    END IF;
  END;

  BEGIN
    INSERT INTO vault_events (ledger, tx_hash, event_index, type, address, usdc, shares, ts, source_key)
      VALUES (101, 'vault-backup-tx', 0, 'deposit', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', 10, 5, 1767225600, 'backup-check');
    RAISE EXCEPTION 'expected vault event uniqueness violation';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint IS DISTINCT FROM 'vault_events_source_event_unique' THEN
      RAISE;
    END IF;
  END;
END $$;
SQL

echo "backup/restore verification passed"
