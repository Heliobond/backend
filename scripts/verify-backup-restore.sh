#!/usr/bin/env bash
# Isolated backup-and-restore check for the migrated schema.
# Runs against throwaway CI databases only; never point it at production.
set -euo pipefail

: "${PGHOST:?PGHOST is required}"
: "${PGPORT:=5432}"
: "${PGUSER:?PGUSER is required}"
: "${PGPASSWORD:?PGPASSWORD is required}"
export PGHOST PGPORT PGUSER PGPASSWORD

SOURCE_DB="${SOURCE_DB:-heliobond_backup_source}"
RESTORE_DB="${RESTORE_DB:-heliobond_backup_restore}"
DUMP_FILE="$(mktemp -t heliobond-backup-XXXXXX.dump)"
trap 'rm -f "$DUMP_FILE"' EXIT

psql_admin() { psql -v ON_ERROR_STOP=1 -d postgres "$@"; }

psql_admin -c "DROP DATABASE IF EXISTS \"$SOURCE_DB\""
psql_admin -c "DROP DATABASE IF EXISTS \"$RESTORE_DB\""
psql_admin -c "CREATE DATABASE \"$SOURCE_DB\""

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
INSERT INTO projects (id, name, wallet_address, chain)
  VALUES (1, 'Backup check project', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', 'stellar');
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
pg_restore --no-owner --no-privileges -d "$RESTORE_DB" "$DUMP_FILE"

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

# Constraints still bite after restore: FK, unique wallet, unique vault event.
expect_failure() {
  if psql -v ON_ERROR_STOP=1 -d "$RESTORE_DB" -c "$1" >/dev/null 2>&1; then
    echo "expected constraint failure but statement succeeded: $1" >&2
    exit 1
  fi
}
expect_failure "INSERT INTO score_history (project_id, credit_quality, green_impact, timestamp) VALUES (999, 1, 1, 1)"
expect_failure "INSERT INTO projects (name, wallet_address) VALUES ('dupe', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF')"
expect_failure "INSERT INTO vault_events (ledger, tx_hash, event_index, type, address, ts, source_key) VALUES (101, 'vault-backup-tx', 0, 'deposit', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', 1767225600, 'backup-check')"

echo "backup/restore verification passed"
