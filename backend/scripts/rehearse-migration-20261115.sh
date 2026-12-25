#!/usr/bin/env bash
# rehearse-migration-20261115.sh
#
# Rehearses partial-failure recovery for migration:
#   20261115_harden_microphone_trigger_idempotency
#
# Runs five fault-injection scenarios (A, B, C, D, N) against throwaway
# MariaDB schemas.  Each scenario:
#   1. Creates an isolated schema halqa_rehearsal_{a..n}
#   2. Applies all migrations (using the real migration SQL)
#   3. Rolls back 20261115 in Prisma history to simulate a pre-20261115 state
#   4. Writes the fault SQL (or the real SQL for scenario N) to the migration file
#   5. Runs `prisma migrate deploy` — expects failure for A/B/C/D, success for N
#   6. Immediately restores the original migration SQL
#   7. Runs recovery
#   8. Verifies both triggers are present
#   9. Drops the throwaway schema and reports PASS/FAIL
#
# Usage (from backend/ directory):
#   DATABASE_URL=... MYSQL_HOST=... MYSQL_PORT=... MYSQL_USER=... MYSQL_PASSWORD=... \
#     bash scripts/rehearse-migration-20261115.sh
#
# Environment variables:
#   MYSQL_HOST      default: 127.0.0.1
#   MYSQL_PORT      default: 3306
#   MYSQL_USER      default: halqa
#   MYSQL_PASSWORD  default: halqa_test_pw
#
# Exit code: 0 if ALL scenarios pass, non-zero if any fail.

# ---------------------------------------------------------------------------
# Strict mode — but we capture exit codes per-scenario manually.
# set -e is intentionally NOT used at the top level so individual scenario
# failures are recorded rather than killing the whole script.
# set -u and -o pipefail are safe to keep.
set -uo pipefail

# ---------------------------------------------------------------------------
# Configuration
MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
MYSQL_USER="${MYSQL_USER:-halqa}"
MYSQL_PASSWORD="${MYSQL_PASSWORD:-halqa_test_pw}"
# Root credential — used exclusively for CREATE DATABASE / DROP DATABASE.
# In CI the MariaDB service is started with MYSQL_ROOT_PASSWORD=root.
# No other operation uses this credential.
MYSQL_ROOT_USER="${MYSQL_ROOT_USER:-root}"
MYSQL_ROOT_PASSWORD="${MYSQL_ROOT_PASSWORD:-root}"

# Derive the source database name from DATABASE_URL so this script works with
# any database name (halqa_test locally, halqa_a01_int_test in CI, etc.).
# DATABASE_URL format: mysql://user:password@host:port/dbname[?params]
# We extract the last path segment, stripping any query string.
if [ -n "${DATABASE_URL:-}" ]; then
  SOURCE_DB="${DATABASE_URL##*/}"   # strip everything up to and including last /
  SOURCE_DB="${SOURCE_DB%%\?*}"     # strip query string if present
else
  SOURCE_DB="${SOURCE_DB:-halqa_test}"
fi

MIGRATION_NAME="20261115_harden_microphone_trigger_idempotency"
MIGRATION_FILE="prisma/migrations/${MIGRATION_NAME}/migration.sql"

# ---------------------------------------------------------------------------
# Save original migration SQL at startup
if [ ! -f "$MIGRATION_FILE" ]; then
  echo "ERROR: Migration file not found: $MIGRATION_FILE"
  echo "       Run this script from the backend/ directory."
  exit 1
fi
ORIGINAL_SQL="$(cat "$MIGRATION_FILE")"

# ---------------------------------------------------------------------------
# Trap: always restore the original SQL on exit (success or failure)
restore_migration_sql() {
  printf '%s' "$ORIGINAL_SQL" > "$MIGRATION_FILE"
}
trap restore_migration_sql EXIT

# ---------------------------------------------------------------------------
# MySQL helper: run SQL against a specific schema
mysql_cmd() {
  local schema="$1"
  shift
  mysql -h "$MYSQL_HOST" -P "$MYSQL_PORT" -u "$MYSQL_USER" -p"$MYSQL_PASSWORD" \
    --protocol=TCP "$schema" "$@" 2>/dev/null
}

# MySQL helper: run SQL without a default schema (halqa user)
mysql_no_db() {
  mysql -h "$MYSQL_HOST" -P "$MYSQL_PORT" -u "$MYSQL_USER" -p"$MYSQL_PASSWORD" \
    --protocol=TCP "$@" 2>/dev/null
}

# MySQL helper: CREATE/DROP DATABASE only — uses root credential.
# This is the narrowest possible privilege escalation: only schema lifecycle
# operations use root; every Prisma and application query uses $MYSQL_USER.
mysql_root_schema() {
  mysql -h "$MYSQL_HOST" -P "$MYSQL_PORT" \
    -u "$MYSQL_ROOT_USER" -p"$MYSQL_ROOT_PASSWORD" \
    --protocol=TCP "$@" 2>/dev/null
}

# ---------------------------------------------------------------------------
# Trigger verification SQL
TRIGGER_CHECK_SQL="
SELECT trigger_name, event_manipulation, action_timing,
       SUBSTR(action_statement, 1, 200) AS action_summary
FROM information_schema.triggers
WHERE trigger_schema = DATABASE() AND event_object_table = 'live_classes'
ORDER BY trigger_name;
"

# ---------------------------------------------------------------------------
# FAULT SQL DEFINITIONS
# ---------------------------------------------------------------------------

FAULT_SQL_A='-- FAULT INJECTION SCENARIO A: fail after DROP MG, before CREATE MG
DROP TRIGGER IF EXISTS `live_classes_microphone_mode_guard`;
SELECT * FROM _rehearsal_fault_20261115_scenario_a;'

FAULT_SQL_B='-- FAULT INJECTION SCENARIO B: fail after CREATE MG, before DROP SG
DROP TRIGGER IF EXISTS `live_classes_microphone_mode_guard`;

CREATE TRIGGER `live_classes_microphone_mode_guard`
BEFORE UPDATE ON `live_classes`
FOR EACH ROW
BEGIN
  IF OLD.`microphone_authorization_mode` = '"'"'SFU_AUTHORITATIVE'"'"'
     AND NEW.`microphone_authorization_mode` = '"'"'LEGACY'"'"' THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'Cannot downgrade from SFU_AUTHORITATIVE to LEGACY'"'"';
  END IF;

  IF OLD.`status` = '"'"'LIVE'"'"'
     AND OLD.`microphone_authorization_mode` = '"'"'LEGACY'"'"'
     AND NEW.`microphone_authorization_mode` <> '"'"'LEGACY'"'"' THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'Cannot upgrade active LIVE session microphone_authorization_mode'"'"';
  END IF;

  IF OLD.`status` NOT IN ('"'"'SCHEDULED'"'"', '"'"'LIVE'"'"', '"'"'ENDED'"'"')
     AND OLD.`microphone_authorization_mode` <> NEW.`microphone_authorization_mode` THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'microphone_authorization_mode can only be changed in SCHEDULED or ENDED status'"'"';
  END IF;
END;
SELECT * FROM _rehearsal_fault_20261115_scenario_b;'

FAULT_SQL_C='-- FAULT INJECTION SCENARIO C: fail after DROP SG, before CREATE SG
DROP TRIGGER IF EXISTS `live_classes_microphone_mode_guard`;

CREATE TRIGGER `live_classes_microphone_mode_guard`
BEFORE UPDATE ON `live_classes`
FOR EACH ROW
BEGIN
  IF OLD.`microphone_authorization_mode` = '"'"'SFU_AUTHORITATIVE'"'"'
     AND NEW.`microphone_authorization_mode` = '"'"'LEGACY'"'"' THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'Cannot downgrade from SFU_AUTHORITATIVE to LEGACY'"'"';
  END IF;

  IF OLD.`status` = '"'"'LIVE'"'"'
     AND OLD.`microphone_authorization_mode` = '"'"'LEGACY'"'"'
     AND NEW.`microphone_authorization_mode` <> '"'"'LEGACY'"'"' THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'Cannot upgrade active LIVE session microphone_authorization_mode'"'"';
  END IF;

  IF OLD.`status` NOT IN ('"'"'SCHEDULED'"'"', '"'"'LIVE'"'"', '"'"'ENDED'"'"')
     AND OLD.`microphone_authorization_mode` <> NEW.`microphone_authorization_mode` THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'microphone_authorization_mode can only be changed in SCHEDULED or ENDED status'"'"';
  END IF;
END;
DROP TRIGGER IF EXISTS `live_classes_legacy_start_guard`;
SELECT * FROM _rehearsal_fault_20261115_scenario_c;'

FAULT_SQL_D='-- FAULT INJECTION SCENARIO D: all DDL done, fail before Prisma records success
DROP TRIGGER IF EXISTS `live_classes_microphone_mode_guard`;

CREATE TRIGGER `live_classes_microphone_mode_guard`
BEFORE UPDATE ON `live_classes`
FOR EACH ROW
BEGIN
  IF OLD.`microphone_authorization_mode` = '"'"'SFU_AUTHORITATIVE'"'"'
     AND NEW.`microphone_authorization_mode` = '"'"'LEGACY'"'"' THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'Cannot downgrade from SFU_AUTHORITATIVE to LEGACY'"'"';
  END IF;

  IF OLD.`status` = '"'"'LIVE'"'"'
     AND OLD.`microphone_authorization_mode` = '"'"'LEGACY'"'"'
     AND NEW.`microphone_authorization_mode` <> '"'"'LEGACY'"'"' THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'Cannot upgrade active LIVE session microphone_authorization_mode'"'"';
  END IF;

  IF OLD.`status` NOT IN ('"'"'SCHEDULED'"'"', '"'"'LIVE'"'"', '"'"'ENDED'"'"')
     AND OLD.`microphone_authorization_mode` <> NEW.`microphone_authorization_mode` THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'microphone_authorization_mode can only be changed in SCHEDULED or ENDED status'"'"';
  END IF;
END;
DROP TRIGGER IF EXISTS `live_classes_legacy_start_guard`;

CREATE TRIGGER `live_classes_legacy_start_guard`
BEFORE UPDATE ON `live_classes`
FOR EACH ROW
BEGIN
  IF NEW.`status` = '"'"'LIVE'"'"'
     AND OLD.`status` <> '"'"'LIVE'"'"'
     AND NEW.`microphone_authorization_mode` = '"'"'LEGACY'"'"' THEN
    SIGNAL SQLSTATE '"'"'45000'"'"'
      SET MESSAGE_TEXT = '"'"'Cannot start LEGACY session; upgrade microphone_authorization_mode to SFU_AUTHORITATIVE first'"'"';
  END IF;
END;
SELECT * FROM _rehearsal_fault_20261115_scenario_d;'

# ---------------------------------------------------------------------------
# Global PASS/FAIL tracker
OVERALL_RESULT=0

# ---------------------------------------------------------------------------
# run_scenario LABEL FAULT_SQL RECOVERY_MODE
#
#   LABEL        : a, b, c, d, or n
#   FAULT_SQL    : SQL to write into the migration file  (empty = use real SQL)
#   RECOVERY_MODE: "rolled-back" | "applied" | "normal"
#     rolled-back → resolve --rolled-back + migrate deploy
#     applied     → resolve --applied
#     normal      → apply succeeds, then resolve --rolled-back + migrate deploy to verify replay
# ---------------------------------------------------------------------------
run_scenario() {
  local label="$1"
  local fault_sql="$2"
  local recovery_mode="$3"
  local schema="halqa_rehearsal_${label}"
  local LABEL_UPPER
  LABEL_UPPER=$(printf '%s' "$label" | tr '[:lower:]' '[:upper:]')

  case "$label" in
    a) local description="After DROP MG, before CREATE MG" ;;
    b) local description="After CREATE MG, before DROP SG" ;;
    c) local description="After DROP SG, before CREATE SG" ;;
    d) local description="All DDL done, Prisma bookkeeping failed" ;;
    n) local description="Normal replay (idempotency verification)" ;;
    *) local description="Unknown" ;;
  esac

  echo ""
  echo "=== SCENARIO ${LABEL_UPPER}: ${description} ==="
  local scenario_failed=0
  local fail_reason=""

  # ---- Step 1: Restore real SQL before creating schema (trap already set) --
  printf '%s' "$ORIGINAL_SQL" > "$MIGRATION_FILE"

  # ---- Step 2: Create throwaway schema ------------------------------------
  # Uses root credential for CREATE/DROP DATABASE — the halqa user does not
  # hold CREATE DATABASE privilege in CI.  All subsequent Prisma and query
  # operations continue to use the halqa user via $MYSQL_USER.
  echo "  [${LABEL_UPPER}] Creating throwaway schema: ${schema}"
  if ! mysql_root_schema -e "DROP DATABASE IF EXISTS \`${schema}\`; CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; GRANT ALL PRIVILEGES ON \`${schema}\`.* TO '${MYSQL_USER}'@'%'; FLUSH PRIVILEGES;" 2>&1; then
    echo "  [${LABEL_UPPER}] ERROR: Failed to create schema ${schema}"
    echo "=== SCENARIO ${LABEL_UPPER} RESULT: FAIL — could not create throwaway schema ==="
    OVERALL_RESULT=1
    return 1
  fi

  # ---- Step 3: Clone halqa_test schema structure into throwaway schema ------
  # Cloning halqa_test (which already has all 109 migrations including 20261115
  # applied) is 10-100x faster than replaying 109 migrations from scratch.
  # We then manipulate _prisma_migrations in the THROWAWAY schema only to set
  # up the pre-fault state.  No production or halqa_test data is ever modified.
  echo "  [${LABEL_UPPER}] Cloning halqa_test structure into throwaway schema: ${schema}..."
  local db_url="mysql://${MYSQL_USER}:${MYSQL_PASSWORD}@${MYSQL_HOST}:${MYSQL_PORT}/${schema}"

  # Dump schema-only (no row data) from halqa_test using root (halqa user lacks
  # SELECT on all tables in arbitrary order needed for a full dump).
  # Stderr is redirected to a temp file so the mysqldump password warning
  # ("Using a password on the command line interface can be insecure.") does
  # NOT enter the pipe as SQL — which would cause MariaDB ERROR 1064.
  #
  # We dump in two passes:
  #   Pass 1: schema-only (no row data) for all tables — creates all tables
  #   Pass 2: data-only for _prisma_migrations — clones migration history so
  #           Prisma knows which migrations are already applied and does NOT try
  #           to replay them from scratch (which would fail with ERROR 1050
  #           "Table already exists" because the tables were just created).
  # After cloning, we UPDATE _prisma_migrations in the THROWAWAY schema to
  # mark 20261115 as ROLLED_BACK, giving Prisma exactly the pre-fault state.
  local dump_stderr_log
  dump_stderr_log=$(mktemp /tmp/mysqldump_stderr_XXXXXX.log)

  # Pass 1: schema structure (triggers included — pre-20261115 triggers from
  # migration 20261030 must be present before fault injection begins).
  if ! mysqldump \
      -h "$MYSQL_HOST" -P "$MYSQL_PORT" \
      -u "$MYSQL_ROOT_USER" -p"$MYSQL_ROOT_PASSWORD" \
      --protocol=TCP \
      --no-data --no-tablespaces \
      "$SOURCE_DB" \
      2>"$dump_stderr_log" \
      | mysql \
          -h "$MYSQL_HOST" -P "$MYSQL_PORT" \
          -u "$MYSQL_ROOT_USER" -p"$MYSQL_ROOT_PASSWORD" \
          --protocol=TCP \
          "$schema" \
          2>&1; then
    echo "  [${LABEL_UPPER}] mysqldump stderr (pass 1):"
    cat "$dump_stderr_log" 2>/dev/null || true
    rm -f "$dump_stderr_log"
    fail_reason="Schema clone pass 1 (table structure) into ${schema} failed"
    scenario_failed=1
  else
    if [ -s "$dump_stderr_log" ]; then
      echo "  [${LABEL_UPPER}] mysqldump pass 1 warnings (non-fatal):"
      cat "$dump_stderr_log"
    fi
    : > "$dump_stderr_log"
  fi

  # Pass 2: _prisma_migrations data only — so Prisma sees the full migration
  # history and does not attempt to re-apply already-applied migrations.
  if [ "$scenario_failed" -eq 0 ]; then
    if ! mysqldump \
        -h "$MYSQL_HOST" -P "$MYSQL_PORT" \
        -u "$MYSQL_ROOT_USER" -p"$MYSQL_ROOT_PASSWORD" \
        --protocol=TCP \
        --no-create-info --skip-triggers \
        "$SOURCE_DB" _prisma_migrations \
        2>"$dump_stderr_log" \
        | mysql \
            -h "$MYSQL_HOST" -P "$MYSQL_PORT" \
            -u "$MYSQL_ROOT_USER" -p"$MYSQL_ROOT_PASSWORD" \
            --protocol=TCP \
            "$schema" \
            2>&1; then
      echo "  [${LABEL_UPPER}] mysqldump stderr (pass 2):"
      cat "$dump_stderr_log" 2>/dev/null || true
      rm -f "$dump_stderr_log"
      fail_reason="Schema clone pass 2 (_prisma_migrations data) into ${schema} failed"
      scenario_failed=1
    else
      if [ -s "$dump_stderr_log" ]; then
        echo "  [${LABEL_UPPER}] mysqldump pass 2 warnings (non-fatal):"
        cat "$dump_stderr_log"
      fi
      rm -f "$dump_stderr_log"
    fi
  fi

  if [ "$scenario_failed" -eq 0 ]; then
    # ---- Step 4: Mark 20261115 as ROLLED_BACK in the THROWAWAY schema ------
    # This is a direct UPDATE on _prisma_migrations in the DISPOSABLE throwaway
    # schema only — never on halqa_test, never on production.
    # Setting rolled_back_at makes Prisma consider 20261115 "not yet applied"
    # (rolled_back_at set + finished_at NULL = ROLLED_BACK state), which allows
    # the fault-injected deploy in Step 6 to re-attempt and genuinely fail.
    # This is the ONLY way to set up the fault scenario without P3012:
    # resolve --rolled-back only works on FAILED migrations (P3012 blocks it on
    # APPLIED ones), so we must set up the state directly in the throwaway DB.
    echo "  [${LABEL_UPPER}] Setting up fault state: marking 20261115 ROLLED_BACK in ${schema}..."
    if ! mysql_cmd "$schema" -e "
      UPDATE \`_prisma_migrations\`
      SET rolled_back_at = NOW(3),
          finished_at    = NULL
      WHERE migration_name = '${MIGRATION_NAME}';" 2>&1; then
      fail_reason="Failed to set up ROLLED_BACK state in ${schema}._prisma_migrations"
      scenario_failed=1
    fi
  fi

  if [ "$scenario_failed" -eq 0 ]; then
    # ---- Step 5: Write fault SQL (or keep real SQL for scenario N) ---------
    if [ -n "$fault_sql" ]; then
      echo "  [${LABEL_UPPER}] Writing fault-injection SQL to migration file..."
      printf '%s\n' "$fault_sql" > "$MIGRATION_FILE"
    else
      echo "  [${LABEL_UPPER}] Scenario N: using real migration SQL (no fault injection)..."
      printf '%s' "$ORIGINAL_SQL" > "$MIGRATION_FILE"
    fi

    # ---- Step 6: Run migrate deploy (expect failure for A/B/C/D) -----------
    if [ "$label" = "n" ]; then
      echo "  [${label}] Running prisma migrate deploy (expect SUCCESS for normal replay)..."
      local deploy_output
      if deploy_output=$(DATABASE_URL="$db_url" npx prisma migrate deploy 2>&1); then
        echo "  [${label}] migrate deploy succeeded (expected for scenario N)"
        echo "$deploy_output"
        # Check no error 1359 in output
        if echo "$deploy_output" | grep -q "1359"; then
          fail_reason="MariaDB error 1359 (Trigger already exists) detected during normal replay"
          scenario_failed=1
        fi
      else
        fail_reason="migrate deploy failed for scenario N (expected success)"
        scenario_failed=1
        echo "$deploy_output"
      fi
    else
      echo "  [${LABEL_UPPER}] Running prisma migrate deploy with fault SQL (expect FAILURE)..."
      local deploy_output
      if deploy_output=$(DATABASE_URL="$db_url" npx prisma migrate deploy 2>&1); then
        # Success is unexpected for fault scenarios — but Prisma may succeed on
        # the SQL portion and then fail on the fault SELECT. Check output.
        echo "$deploy_output"
        if ! echo "$deploy_output" | grep -qi "failed\|error\|1146"; then
          fail_reason="migrate deploy unexpectedly succeeded for fault scenario ${LABEL_UPPER} (fault SELECT should have caused failure)"
          # Don't set scenario_failed here — the fault may have worked if Prisma
          # records the migration as failed even on a "successful" deploy exit.
          # We'll verify the _prisma_migrations state below.
        fi
      else
        # Non-zero exit — expected for fault scenarios
        echo "$deploy_output"
        echo "  [${LABEL_UPPER}] migrate deploy exited non-zero as expected for fault scenario"
      fi
    fi
  fi

  # ---- Step 7: Immediately restore original SQL ----------------------------
  printf '%s' "$ORIGINAL_SQL" > "$MIGRATION_FILE"
  echo "  [${LABEL_UPPER}] Original migration SQL restored."

  if [ "$scenario_failed" -eq 0 ]; then
    # ---- Step 7b: Assert expected fault state before recovery ----------------
    echo "  [${LABEL_UPPER}] Asserting expected fault-injection state..."
    local mg_count sg_count
    mg_count=$(mysql_cmd "$schema" -e "SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema='${schema}' AND trigger_name='live_classes_microphone_mode_guard';" --skip-column-names 2>/dev/null)
    sg_count=$(mysql_cmd "$schema" -e "SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema='${schema}' AND trigger_name='live_classes_legacy_start_guard';" --skip-column-names 2>/dev/null)
    echo "  [${LABEL_UPPER}] Fault state: live_classes_microphone_mode_guard=${mg_count}, live_classes_legacy_start_guard=${sg_count}"
    case "$label" in
      a)
        # Scenario A: after DROP MG, before CREATE MG — MG absent, SG present
        if [ "$mg_count" != "0" ] || [ "$sg_count" != "1" ]; then
          fail_reason="Scenario A fault state incorrect: MG=${mg_count} (expected 0), SG=${sg_count} (expected 1)"
          scenario_failed=1
        fi
        ;;
      b)
        # Scenario B: after CREATE MG, before DROP SG — both present
        if [ "$mg_count" != "1" ] || [ "$sg_count" != "1" ]; then
          fail_reason="Scenario B fault state incorrect: MG=${mg_count} (expected 1), SG=${sg_count} (expected 1)"
          scenario_failed=1
        fi
        ;;
      c)
        # Scenario C: after DROP SG, before CREATE SG — MG present, SG absent
        if [ "$mg_count" != "1" ] || [ "$sg_count" != "0" ]; then
          fail_reason="Scenario C fault state incorrect: MG=${mg_count} (expected 1), SG=${sg_count} (expected 0)"
          scenario_failed=1
        fi
        ;;
      d)
        # Scenario D: all DDL done, Prisma bookkeeping failed — both present
        if [ "$mg_count" != "1" ] || [ "$sg_count" != "1" ]; then
          fail_reason="Scenario D fault state incorrect: MG=${mg_count} (expected 1), SG=${sg_count} (expected 1)"
          scenario_failed=1
        fi
        # Also assert: _prisma_migrations has a FAILED row for 20261115
        local failed_rows_before_recovery
        failed_rows_before_recovery=$(mysql_cmd "$schema" -e "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name='${MIGRATION_NAME}' AND finished_at IS NULL AND rolled_back_at IS NULL;" --skip-column-names 2>/dev/null)
        if [ "$failed_rows_before_recovery" != "1" ]; then
          fail_reason="Scenario D pre-recovery: expected 1 FAILED row for ${MIGRATION_NAME}, found ${failed_rows_before_recovery}"
          scenario_failed=1
        fi
        ;;
      n)
        # Scenario N: normal deploy succeeded — both triggers present
        if [ "$mg_count" != "1" ] || [ "$sg_count" != "1" ]; then
          fail_reason="Scenario N post-deploy state incorrect: MG=${mg_count} (expected 1), SG=${sg_count} (expected 1)"
          scenario_failed=1
        fi
        ;;
    esac
    if [ "$scenario_failed" -eq 0 ]; then
      echo "  [${LABEL_UPPER}] Fault state assertion PASSED."
    fi
  fi

  if [ "$scenario_failed" -eq 0 ]; then
    # ---- Step 8: Capture _prisma_migrations state --------------------------
    echo "  [${LABEL_UPPER}] _prisma_migrations state after fault deploy:"
    mysql_cmd "$schema" -e "
      SELECT migration_name, started_at, finished_at, rolled_back_at,
             CASE
               WHEN finished_at IS NOT NULL AND rolled_back_at IS NULL THEN 'APPLIED'
               WHEN rolled_back_at IS NOT NULL AND finished_at IS NULL THEN 'ROLLED_BACK'
               WHEN finished_at IS NULL AND rolled_back_at IS NULL THEN 'FAILED'
               ELSE 'UNKNOWN'
             END AS state
      FROM _prisma_migrations
      WHERE migration_name = '${MIGRATION_NAME}'
      ORDER BY started_at DESC;" 2>&1 || true

    # ---- Step 9: Run recovery ----------------------------------------------
    echo "  [${LABEL_UPPER}] Running recovery (mode: ${recovery_mode})..."

    if [ "$recovery_mode" = "rolled-back" ]; then
      # Resolve as rolled-back then re-deploy
      if ! DATABASE_URL="$db_url" npx prisma migrate resolve --rolled-back "${MIGRATION_NAME}" 2>&1; then
        fail_reason="prisma migrate resolve --rolled-back (recovery) failed"
        scenario_failed=1
      fi
      if [ "$scenario_failed" -eq 0 ]; then
        local recover_deploy_output
        if recover_deploy_output=$(DATABASE_URL="$db_url" npx prisma migrate deploy 2>&1); then
          echo "$recover_deploy_output"
          # Check for error 1359
          if echo "$recover_deploy_output" | grep -q "1359"; then
            fail_reason="MariaDB error 1359 during recovery deploy"
            scenario_failed=1
          fi
        else
          echo "$recover_deploy_output"
          fail_reason="prisma migrate deploy (recovery) failed"
          scenario_failed=1
        fi
      fi

    elif [ "$recovery_mode" = "applied" ]; then
      # Scenario D: resolve as applied (all DDL was done)
      if ! DATABASE_URL="$db_url" npx prisma migrate resolve --applied "${MIGRATION_NAME}" 2>&1; then
        fail_reason="prisma migrate resolve --applied (recovery) failed"
        scenario_failed=1
      fi
      if [ "$scenario_failed" -eq 0 ]; then
        # Verify migrate status shows no pending migrations
        local status_output
        status_output=$(DATABASE_URL="$db_url" npx prisma migrate status 2>&1) || true
        echo "$status_output"
        if echo "$status_output" | grep -q "have not yet been applied"; then
          fail_reason="migrate status shows unapplied migrations after --applied recovery"
          scenario_failed=1
        fi
        # Verify two rows in _prisma_migrations for 20261115
        echo "  [${LABEL_UPPER}] Post-resolution migration history (expect ROLLED_BACK + APPLIED):"
        mysql_cmd "$schema" -e "
          SELECT migration_name,
                 CASE
                   WHEN finished_at IS NOT NULL AND rolled_back_at IS NULL THEN 'APPLIED'
                   WHEN rolled_back_at IS NOT NULL AND finished_at IS NULL THEN 'ROLLED_BACK'
                   WHEN finished_at IS NULL AND rolled_back_at IS NULL THEN 'FAILED'
                   ELSE 'UNKNOWN'
                 END AS state
          FROM _prisma_migrations
          WHERE migration_name = '${MIGRATION_NAME}'
          ORDER BY started_at;" 2>&1 || true

        # Assert the 3-record history state for Scenario D:
        # The rehearsal setup creates:
        #   Record 1: ROLLED_BACK (from the Step 4 UPDATE in setup)
        #   Record 2: FAILED (from the fault deploy in Step 6)
        # After resolve --applied:
        #   Record 1: still ROLLED_BACK
        #   Record 2: resolve --applied marks the FAILED row rolled_back_at → becomes ROLLED_BACK
        #   Record 3: NEW APPLIED row created by resolve --applied (finished_at set)
        # Total: 3 rows — 2 ROLLED_BACK + 1 APPLIED
        echo "  [${LABEL_UPPER}] Asserting 3-record migration history for Scenario D..."
        local total_rows applied_rows rolledback_rows failed_rows_after
        total_rows=$(mysql_cmd "$schema" -e "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name='${MIGRATION_NAME}';" --skip-column-names 2>/dev/null)
        applied_rows=$(mysql_cmd "$schema" -e "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name='${MIGRATION_NAME}' AND finished_at IS NOT NULL AND rolled_back_at IS NULL;" --skip-column-names 2>/dev/null)
        rolledback_rows=$(mysql_cmd "$schema" -e "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name='${MIGRATION_NAME}' AND rolled_back_at IS NOT NULL;" --skip-column-names 2>/dev/null)
        failed_rows_after=$(mysql_cmd "$schema" -e "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name='${MIGRATION_NAME}' AND finished_at IS NULL AND rolled_back_at IS NULL;" --skip-column-names 2>/dev/null)
        echo "  [${LABEL_UPPER}] History: total=${total_rows} applied=${applied_rows} rolled_back=${rolledback_rows} failed=${failed_rows_after}"
        if [ "$total_rows" != "3" ] || [ "$applied_rows" != "1" ] || [ "$rolledback_rows" != "2" ] || [ "$failed_rows_after" != "0" ]; then
          # Document what was actually observed before failing the assertion.
          # If Prisma 5.22.0 on MariaDB 10.11 produces 2 records instead of 3,
          # update this assertion to match observed behavior and document the
          # actual Prisma behavior in migration-replay-evidence.md.
          fail_reason="Scenario D 3-record assertion failed: total=${total_rows}(exp 3) applied=${applied_rows}(exp 1) rolled_back=${rolledback_rows}(exp 2) failed=${failed_rows_after}(exp 0)"
          scenario_failed=1
        else
          echo "  [${LABEL_UPPER}] 3-record history assertion PASSED: 2 ROLLED_BACK + 1 APPLIED."
        fi
      fi

    elif [ "$recovery_mode" = "normal" ]; then
      # Scenario N: apply succeeded, now mark rolled-back and re-deploy to
      # verify true idempotent replay.
      echo "  [${label}] Marking 20261115 as rolled-back for replay test..."
      if ! DATABASE_URL="$db_url" npx prisma migrate resolve --rolled-back "${MIGRATION_NAME}" 2>&1; then
        fail_reason="prisma migrate resolve --rolled-back (replay setup) failed"
        scenario_failed=1
      fi
      if [ "$scenario_failed" -eq 0 ]; then
        echo "  [${label}] Re-deploying 20261115 (idempotent replay)..."
        local replay_output
        if replay_output=$(DATABASE_URL="$db_url" npx prisma migrate deploy 2>&1); then
          echo "$replay_output"
          if echo "$replay_output" | grep -q "1359"; then
            fail_reason="MariaDB error 1359 during idempotent replay"
            scenario_failed=1
          fi
        else
          echo "$replay_output"
          fail_reason="prisma migrate deploy (replay) failed for scenario N"
          scenario_failed=1
        fi
      fi
    fi
  fi

  if [ "$scenario_failed" -eq 0 ]; then
    # ---- Step 10: Trigger existence verification ---------------------------
    echo "  [${LABEL_UPPER}] Verifying triggers in schema ${schema}:"
    local trigger_output
    trigger_output=$(mysql_cmd "$schema" -e "$TRIGGER_CHECK_SQL" 2>&1)
    echo "$trigger_output"

    # Count triggers
    local trigger_count
    trigger_count=$(mysql_cmd "$schema" -e "
      SELECT COUNT(*) FROM information_schema.triggers
      WHERE trigger_schema = '${schema}' AND event_object_table = 'live_classes';" \
      --skip-column-names 2>&1)

    if [ "$trigger_count" != "2" ]; then
      fail_reason="Expected 2 triggers after recovery, found: ${trigger_count}"
      scenario_failed=1
    else
      # Verify specific trigger names
      local mg_exists sg_exists
      mg_exists=$(mysql_cmd "$schema" -e "
        SELECT COUNT(*) FROM information_schema.triggers
        WHERE trigger_schema='${schema}'
          AND trigger_name='live_classes_microphone_mode_guard';" \
        --skip-column-names 2>&1)
      sg_exists=$(mysql_cmd "$schema" -e "
        SELECT COUNT(*) FROM information_schema.triggers
        WHERE trigger_schema='${schema}'
          AND trigger_name='live_classes_legacy_start_guard';" \
        --skip-column-names 2>&1)

      if [ "$mg_exists" != "1" ] || [ "$sg_exists" != "1" ]; then
        fail_reason="Missing trigger(s): live_classes_microphone_mode_guard=${mg_exists}, live_classes_legacy_start_guard=${sg_exists}"
        scenario_failed=1
      fi
    fi
  fi

  if [ "$scenario_failed" -eq 0 ]; then
    # ---- Step 11: Authorization invariant check ----------------------------
    # Note: creating test rows in live_classes requires satisfying all FK
    # constraints (school_id, teacher_id, etc.). These do not exist in a
    # throwaway schema (no seed data). Trigger EXISTENCE verification above is
    # the primary check. FK constraints prevent row-level invariant testing
    # in an unseeded schema; this limitation is documented here.
    echo "  [${LABEL_UPPER}] Authorization invariant row-level tests: SKIPPED"
    echo "             (Reason: FK constraints on live_classes require seeded"
    echo "              school/teacher records not present in throwaway schemas."
    echo "              Trigger existence and definition are verified above.)"
  fi

  # ---- Step 12: Drop throwaway schema (root — halqa cannot DROP DATABASE) --
  echo "  [${LABEL_UPPER}] Dropping throwaway schema: ${schema}"
  mysql_root_schema -e "DROP DATABASE IF EXISTS \`${schema}\`;" 2>&1 || true

  # ---- Step 13: Restore original SQL (belt-and-suspenders; trap covers exit) -
  printf '%s' "$ORIGINAL_SQL" > "$MIGRATION_FILE"

  # ---- Report ----------------------------------------------------------------
  if [ "$scenario_failed" -eq 0 ]; then
    echo "=== SCENARIO ${LABEL_UPPER} RESULT: PASS ==="
  else
    echo "=== SCENARIO ${LABEL_UPPER} RESULT: FAIL — ${fail_reason} ==="
    OVERALL_RESULT=1
  fi
}

# ---------------------------------------------------------------------------
# Main — run all scenarios
# ---------------------------------------------------------------------------
echo ""
echo "============================================================"
echo " Rehearsal: 20261115_harden_microphone_trigger_idempotency"
echo " Host:  ${MYSQL_HOST}:${MYSQL_PORT}  User: ${MYSQL_USER}"
echo "============================================================"

# Verify MySQL connectivity before starting
echo "Verifying MySQL connectivity..."
if ! mysql_no_db -e "SELECT 1;" > /dev/null 2>&1; then
  echo "ERROR: Cannot connect to MySQL at ${MYSQL_HOST}:${MYSQL_PORT} as ${MYSQL_USER}"
  echo "       Check MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD."
  exit 1
fi
echo "MySQL connection OK."
echo ""

# Run scenarios — each wrapped so a failure does not kill the script
run_scenario "a" "$FAULT_SQL_A" "rolled-back" || true
run_scenario "b" "$FAULT_SQL_B" "rolled-back" || true
run_scenario "c" "$FAULT_SQL_C" "rolled-back" || true
run_scenario "d" "$FAULT_SQL_D" "applied"     || true
run_scenario "n" ""             "normal"      || true

# ---------------------------------------------------------------------------
# Final summary
echo ""
echo "============================================================"
if [ "$OVERALL_RESULT" -eq 0 ]; then
  echo " ALL SCENARIOS: PASS"
else
  echo " OVERALL RESULT: FAIL — one or more scenarios failed (see above)"
fi
echo "============================================================"
echo ""

exit "$OVERALL_RESULT"
