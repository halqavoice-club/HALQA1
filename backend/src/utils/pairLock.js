'use strict';
/**
 * pairLock — InnoDB pair-level serialization for social relationship mutations.
 *
 * Acquires SELECT ... FOR UPDATE locks on both User rows in deterministic
 * (sorted) ID order within an active Prisma interactive transaction.
 * This serializes competing mutations (follow, friendRequest, block) that
 * touch the same user pair, closing the TOCTOU window between a preflight
 * block check and the relationship write.
 *
 * Requirements:
 *  - tx: active Prisma transaction client ($transaction callback argument)
 *  - userAId, userBId: UUID strings from the application — never from raw HTTP input
 *  - Throws if either user does not exist or is soft-deleted
 *  - Uses $queryRaw with Prisma.sql tagged template (parameterized — no string interpolation)
 *  - Lock order is always lower UUID first to prevent deadlocks
 *
 * Table name: `users` (from @@map("users") in schema.prisma)
 * Soft-delete column: `deletedAt` — Prisma for MySQL preserves camelCase field names as-is in the
 * database when no @map annotation is set on the field. The column in the `users` table is literally
 * `deletedAt`, not the snake_case `deleted_at` that Prisma would generate for PostgreSQL.
 *
 * Why this works with InnoDB/MariaDB:
 *  - SELECT ... FOR UPDATE acquires exclusive row locks on the targeted records.
 *  - Any concurrent transaction that attempts to SELECT ... FOR UPDATE the same
 *    rows will block until the first transaction commits or rolls back.
 *  - By always acquiring locks in sorted (lower UUID first) order, two
 *    concurrent transactions touching the same pair always contend in the same
 *    sequence, eliminating the AB/BA deadlock cycle.
 *  - The lock is held until the surrounding $transaction callback returns
 *    (commit) or throws (rollback), so the block check and relationship write
 *    that follow in the same transaction are protected.
 *  - InnoDB default isolation level is REPEATABLE READ; FOR UPDATE upgrades
 *    the rows to exclusive locks and prevents phantoms for the locked rows.
 *  - MariaDB 10.x+ and MySQL 8.x both honour FOR UPDATE row-level locking on
 *    indexed primary key lookups (id column is the PK — single-row lock, no
 *    gap lock needed).
 */
const { Prisma } = require('@prisma/client');

/**
 * Acquire InnoDB row locks on both user records within an active transaction.
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx - Active Prisma tx
 * @param {string} userAId - First user UUID
 * @param {string} userBId - Second user UUID
 * @returns {Promise<[object, object]>} The two locked row objects [firstRow, secondRow]
 * @throws {Error} 404 if either user does not exist or is soft-deleted
 */
async function acquirePairLock(tx, userAId, userBId) {
  // Deterministic order: always lock lower UUID first to prevent AB/BA deadlock.
  const [firstId, secondId] = [userAId, userBId].sort();

  // Lock each row individually to avoid Prisma IN-list parameter issues.
  // Both queries run within the same transaction, holding row locks until commit.
  const row1 = await tx.$queryRaw(
    Prisma.sql`SELECT id FROM users WHERE id = ${firstId} AND deletedAt IS NULL FOR UPDATE`
  );
  const row2 = await tx.$queryRaw(
    Prisma.sql`SELECT id FROM users WHERE id = ${secondId} AND deletedAt IS NULL FOR UPDATE`
  );

  if (row1.length === 0 || row2.length === 0) {
    const err = new Error('One or both users not found or inactive');
    err.status = 404;
    throw err;
  }

  return [row1[0], row2[0]];
}

module.exports = { acquirePairLock };
