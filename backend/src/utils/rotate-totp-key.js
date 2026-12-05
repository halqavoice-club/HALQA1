#!/usr/bin/env node
'use strict';
/**
 * TOTP Encryption Key Rotation Utility (AUTH-002)
 * ─────────────────────────────────────────────────────────────────────────────
 * Re-encrypts every stored TOTP secret from TOTP_OLD_KEY → TOTP_ENCRYPTION_KEY.
 *
 * Usage:
 *   TOTP_OLD_KEY=<old key> TOTP_ENCRYPTION_KEY=<new key> node src/utils/rotate-totp-key.js
 *   TOTP_OLD_KEY=<old key> TOTP_ENCRYPTION_KEY=<new key> node src/utils/rotate-totp-key.js --dry-run
 *
 * This script is NOT run automatically. Run it manually during a planned key
 * rotation window, then remove TOTP_OLD_KEY from your environment.
 */

const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');

const DRY_RUN = process.argv.includes('--dry-run');

// ─── Helpers ─────────────────────────────────────────────────────────────────
function encryptWithKey(plaintext, rawKey) {
  const iv  = crypto.randomBytes(16);
  const key = crypto.scryptSync(rawKey, 'halqa-totp-salt', 32);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptWithKey(ciphertext, rawKey) {
  const [ivHex, dataHex] = ciphertext.split(':');
  const key = crypto.scryptSync(rawKey, 'halqa-totp-salt', 32);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(ivHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const oldKey = process.env.TOTP_OLD_KEY;
  const newKey = process.env.TOTP_ENCRYPTION_KEY;

  if (!oldKey) {
    console.error('ERROR: TOTP_OLD_KEY environment variable is required');
    process.exit(1);
  }
  if (!newKey) {
    console.error('ERROR: TOTP_ENCRYPTION_KEY environment variable is required');
    process.exit(1);
  }
  if (oldKey === newKey) {
    console.error('ERROR: TOTP_OLD_KEY and TOTP_ENCRYPTION_KEY are identical — nothing to rotate');
    process.exit(1);
  }

  if (DRY_RUN) {
    console.log('[dry-run] TOTP key rotation simulation — no database writes will occur');
  }

  const prisma = new PrismaClient();

  let users;
  try {
    users = await prisma.$queryRaw`
      SELECT id, twoFactorSecret
      FROM User
      WHERE twoFactorSecret IS NOT NULL AND twoFactorEnabled = true
    `;
  } catch (err) {
    console.error('ERROR: Failed to query users:', err.message);
    await prisma.$disconnect();
    process.exit(1);
  }

  console.log(`Found ${users.length} user(s) with active 2FA to rotate`);

  let successCount = 0;
  let failCount = 0;

  for (const user of users) {
    try {
      const plaintext = decryptWithKey(user.twoFactorSecret, oldKey);
      const reencrypted = encryptWithKey(plaintext, newKey);

      if (!DRY_RUN) {
        await prisma.$executeRaw`
          UPDATE User SET twoFactorSecret = ${reencrypted} WHERE id = ${user.id}
        `;
      } else {
        console.log(`[dry-run] Would re-encrypt secret for user ${user.id}`);
      }
      successCount++;
    } catch (err) {
      console.error(`FAILED for user ${user.id}: ${err.message}`);
      failCount++;
    }
  }

  await prisma.$disconnect();

  const mode = DRY_RUN ? 'Dry-run' : 'Rotation';
  console.log(`\n${mode} complete. Success: ${successCount}, Failed: ${failCount}`);

  if (failCount > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Unexpected error:', err.message);
  process.exit(1);
});
