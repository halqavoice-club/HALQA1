'use strict';
/**
 * Two-Factor Authentication Controller (2FA / TOTP)
 * ─────────────────────────────────────────────────────────────────────────────
 * Implements RFC 6238 TOTP using the `otplib` package (already installed).
 *
 * Flow:
 *   1. POST /auth/2fa/setup    — generate secret + QR code URI (stored encrypted)
 *   2. POST /auth/2fa/verify   — confirm TOTP code to activate 2FA
 *   3. POST /auth/2fa/disable  — disable 2FA (requires current password)
 *   4. POST /auth/login        — if twoFactorEnabled, login returns { requiresTOTP: true }
 *                                 client then calls POST /auth/2fa/authenticate
 *   5. POST /auth/2fa/authenticate — validates TOTP code, returns tokens
 *   6. POST /auth/2fa/recover  — recover access using a backup code (AUTH-001)
 *   7. POST /auth/2fa/backup-codes/regenerate — regenerate backup codes (AUTH-001)
 *
 * Security notes:
 *   - Secret is stored encrypted in DB (AES-256 via Node crypto)
 *   - Backup codes are single-use and hashed in DB
 *   - Rate limited to 5 attempts per 15min per account
 *
 * Database fields used (already in schema):
 *   User.twoFactorEnabled      Boolean @default(false)
 *   User.twoFactorSecret       String? @db.Text  (AES-encrypted TOTP secret)
 *   User.twoFactorBackupCodes  String? @db.Text  (JSON array of bcrypt-hashed codes)
 */

const { authenticator } = require('otplib');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const prisma = require('../utils/prisma');
const { generateAccessToken, generateRefreshToken } = require('../utils/jwt');
const { isMobileClient } = require('../utils/clientPlatform');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');
const { checkFailedAttempts, recordFailedAttempt, clearFailedAttempts } = require('../utils/twoFactorAttempts');

// ─── Secret encryption/decryption ────────────────────────────────────────────
// The TOTP secret is stored AES-256-CBC encrypted so a DB dump alone is not
// enough to reconstruct the secret — the TOTP_ENCRYPTION_KEY env var is required.
function getToTpKey() {
  const key = process.env.TOTP_ENCRYPTION_KEY;
  if (!key) throw new Error('[twoFactor] TOTP_ENCRYPTION_KEY environment variable is required');
  if (key === process.env.JWT_SECRET) {
    logger.warn('[security] TOTP_ENCRYPTION_KEY and JWT_SECRET share the same value — set a distinct key in production');
  }
  return key;
}

function encryptSecret(plaintext) {
  const totpKey = getToTpKey();
  const iv  = crypto.randomBytes(16);
  const key = crypto.scryptSync(totpKey, 'halqa-totp-salt', 32);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(ciphertext) {
  const totpKey = getToTpKey();
  const [ivHex, dataHex] = ciphertext.split(':');
  const key = crypto.scryptSync(totpKey, 'halqa-totp-salt', 32);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(ivHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}

// ─── Backup code helpers ──────────────────────────────────────────────────────
function generateBackupCodes(count = 8) {
  return Array.from({ length: count }, () =>
    crypto.randomBytes(4).toString('hex').toUpperCase()
  );
}

// ─── POST /auth/2fa/setup ────────────────────────────────────────────────────
/**
 * Generate a TOTP secret and QR code URI for the authenticated user.
 * Does NOT activate 2FA — user must verify the code first via /2fa/verify.
 */
async function setup2FA(req, res) {
  try {
    const user = await prisma.user.findUnique({
      where:  { id: req.user.id },
      select: { id: true, email: true, twoFactorEnabled: true }
    });

    if (user.twoFactorEnabled) {
      return errorResponse(res, '2FA is already enabled. Disable it first.', 400);
    }

    const secret = authenticator.generateSecret(20);
    const otpAuthUrl = authenticator.keyuri(user.email, 'HALQA', secret);

    // Store the secret (encrypted) as a pending setup — not yet activated
    await prisma.user.update({
      where: { id: user.id },
      data:  { twoFactorSecret: encryptSecret(`pending:${secret}`) }
    });

    return successResponse(res, {
      secret,       // shown to user once so they can enter it manually
      otpAuthUrl,   // URI for QR code library (frontend generates QR from this)
      message:      'Scan the QR code with your authenticator app, then call /2fa/verify to activate.'
    });
  } catch (err) {
    logger.error('[2fa:setup]', err.message);
    return errorResponse(res, 'Failed to set up 2FA', 500);
  }
}

// ─── POST /auth/2fa/verify ───────────────────────────────────────────────────
/**
 * Verify the first TOTP code after setup. Activates 2FA and returns backup codes.
 */
async function verify2FA(req, res) {
  try {
    const { code } = req.body;
    if (!code) return errorResponse(res, 'TOTP code is required', 400);

    const user = await prisma.user.findUnique({
      where:  { id: req.user.id },
      select: { id: true, twoFactorSecret: true, twoFactorEnabled: true }
    });

    if (user.twoFactorEnabled) {
      return errorResponse(res, '2FA is already active', 400);
    }
    if (!user.twoFactorSecret) {
      return errorResponse(res, 'No 2FA setup in progress. Call /2fa/setup first.', 400);
    }

    const raw = decryptSecret(user.twoFactorSecret);
    if (!raw.startsWith('pending:')) {
      return errorResponse(res, '2FA is already active', 400);
    }

    const secret = raw.replace('pending:', '');
    const isValid = authenticator.verify({ token: code, secret });
    if (!isValid) {
      return errorResponse(res, 'Invalid TOTP code. Please try again.', 400);
    }

    // Activate 2FA — store secret without "pending:" prefix
    const backupCodes = generateBackupCodes(8);
    const hashedCodes = await Promise.all(backupCodes.map(c => bcrypt.hash(c, 10)));

    await prisma.user.update({
      where: { id: user.id },
      data:  {
        twoFactorEnabled:    true,
        twoFactorSecret:     encryptSecret(secret),
        twoFactorBackupCodes: JSON.stringify(hashedCodes),
      }
    });

    logger.info(`[2fa] Activated for user ${user.id}`);

    return successResponse(res, {
      message:     '2FA activated successfully.',
      backupCodes, // shown ONCE — user must save these
    });
  } catch (err) {
    logger.error('[2fa:verify]', err.message);
    return errorResponse(res, 'Failed to verify 2FA code', 500);
  }
}

// ─── POST /auth/2fa/disable ──────────────────────────────────────────────────
/**
 * Disable 2FA. Requires the current password for confirmation.
 */
async function disable2FA(req, res) {
  try {
    const { password } = req.body;
    if (!password) return errorResponse(res, 'Password is required to disable 2FA', 400);

    const user = await prisma.user.findUnique({
      where:  { id: req.user.id },
      select: { id: true, passwordHash: true, twoFactorEnabled: true }
    });

    if (!user.twoFactorEnabled) {
      return errorResponse(res, '2FA is not enabled', 400);
    }

    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) return errorResponse(res, 'Incorrect password', 401);

    await prisma.user.update({
      where: { id: user.id },
      data:  {
        twoFactorEnabled:    false,
        twoFactorSecret:     null,
        twoFactorBackupCodes: null,
      }
    });

    logger.info(`[2fa] Disabled for user ${user.id}`);
    return successResponse(res, null, '2FA has been disabled.');
  } catch (err) {
    logger.error('[2fa:disable]', err.message);
    return errorResponse(res, 'Failed to disable 2FA', 500);
  }
}

// ─── POST /auth/2fa/authenticate ─────────────────────────────────────────────
/**
 * Complete login for a 2FA-enabled account.
 *
 * SECURITY FIX (C-1): The old implementation accepted userId directly from
 * req.body, allowing an attacker to attempt TOTP brute-force against any
 * known userId. The fix issues a short-lived signed "2FA challenge token"
 * (valid 5 minutes, single-use) during the password-verified login step,
 * and validates it here instead of trusting a client-supplied userId.
 *
 * Body: { challengeToken, code }
 *   challengeToken — short-lived JWT issued by auth.controller.js after
 *                    password verification succeeds and twoFactorEnabled=true.
 *   code           — 6-digit TOTP code from the authenticator app.
 *
 * Backward-compat: if a legacy client sends `userId` with no `challengeToken`,
 * we reject with a clear 400 (do not fall back to the insecure path).
 */
async function authenticate2FA(req, res) {
  try {
    const { challengeToken, code } = req.body;

    // C-1 FIX: reject legacy userId-based requests entirely
    if (!challengeToken) {
      return errorResponse(res,
        'challengeToken is required. Obtain it from the login response when 2FA is required.',
        400
      );
    }
    if (!code) return errorResponse(res, 'code is required', 400);

    // Verify and decode the challenge token
    let challengePayload;
    try {
      const { verifyAccessToken } = require('../utils/jwt');
      challengePayload = verifyAccessToken(challengeToken);
    } catch (e) {
      return errorResponse(res, 'Invalid or expired 2FA challenge token. Please log in again.', 401);
    }

    // The challenge token must have been issued for the 2FA step (type guard)
    if (challengePayload.type !== '2fa_challenge') {
      return errorResponse(res, 'Invalid challenge token type', 401);
    }

    const { userId, jti } = challengePayload;

    // AUTH-005: replay protection — atomic SET NX EX marks the challenge JTI
    // as used. Fail-closed: if Redis is unavailable we CANNOT prove the
    // challenge is one-time, so we reject instead of proceeding.
    const { isRedisReady, getRedis } = require('../utils/redis');
    if (!isRedisReady()) {
      logger.error('[2fa:authenticate] Redis unavailable — cannot verify challenge one-time use; rejecting for security');
      return errorResponse(res, 'Authentication service temporarily unavailable. Please try again.', 503);
    }

    let wasNew;
    try {
      // Atomic SET NX EX: succeeds ('OK') only if the key does not exist yet
      wasNew = await getRedis().set(`auth:2fa:used:${jti}`, '1', 'NX', 'EX', 360);
    } catch (redisErr) {
      logger.error('[2fa:authenticate] Redis unavailable — cannot verify challenge one-time use; rejecting for security', redisErr.message);
      return errorResponse(res, 'Authentication service temporarily unavailable. Please try again.', 503);
    }
    if (!wasNew) {
      return errorResponse(res, 'Challenge already used. Please log in again.', 401);
    }

    const user = await prisma.user.findUnique({
      where:  { id: userId },
      include: { school: { select: { id: true, name: true, slug: true } } }
    });

    if (!user || !user.twoFactorEnabled || !user.twoFactorSecret) {
      return errorResponse(res, 'Invalid request', 400);
    }

    if (user.status === 'SUSPENDED') return errorResponse(res, 'Account suspended', 403);
    if (user.status === 'BANNED') return errorResponse(res, 'Your account has been banned. Please contact support.', 403);
    if (user.status === 'INACTIVE')  return errorResponse(res, 'Account inactive', 403);
    if (user.deletedAt)              return errorResponse(res, 'Account not found', 401);

    const secret  = decryptSecret(user.twoFactorSecret);
    const isValid = authenticator.verify({ token: code, secret });

    if (!isValid) {
      return errorResponse(res, 'Invalid or expired TOTP code', 401);
    }

    // Issue full tokens
    const tokenPayload = { userId: user.id, role: user.role, schoolId: user.schoolId };
    const accessToken  = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);

    await prisma.refreshToken.create({
      data: {
        userId:    user.id,
        token:     refreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent']
      }
    });

    await prisma.user.update({
      where: { id: user.id },
      data:  { lastLoginAt: new Date() }
    });

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure:   process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      path:     '/',
      maxAge:   7 * 24 * 60 * 60 * 1000
    });

    const { passwordHash, twoFactorSecret, twoFactorBackupCodes, ...safeUser } = user;

    // AUTH-004: refresh token in body only for mobile clients (see
    // utils/clientPlatform). Browsers use the HttpOnly cookie exclusively.
    const responseBody = {
      user: safeUser,
      accessToken,
      expiresIn: process.env.JWT_EXPIRES_IN || '15m'
    };
    if (isMobileClient(req)) responseBody.refreshToken = refreshToken;

    return successResponse(res, responseBody, 'Login successful');
  } catch (err) {
    logger.error('[2fa:authenticate]', err.message);
    return errorResponse(res, 'Authentication failed', 500);
  }
}

// ─── POST /auth/2fa/recover ──────────────────────────────────────────────────
/**
 * Recover account access using a one-time backup code.
 * Uses the same challengeToken flow as authenticate2FA.
 * The used backup code is permanently removed from the stored array.
 *
 * Body: { challengeToken, backupCode }
 */
async function recoverWith2FABackupCode(req, res) {
  try {
    const { challengeToken, backupCode } = req.body;

    if (!challengeToken) {
      return errorResponse(res,
        'challengeToken is required. Obtain it from the login response when 2FA is required.',
        400
      );
    }
    if (!backupCode) return errorResponse(res, 'backupCode is required', 400);

    // Verify and decode the challenge token
    let challengePayload;
    try {
      const { verifyAccessToken } = require('../utils/jwt');
      challengePayload = verifyAccessToken(challengeToken);
    } catch (e) {
      return errorResponse(res, 'Invalid or expired 2FA challenge token. Please log in again.', 401);
    }

    if (challengePayload.type !== '2fa_challenge') {
      return errorResponse(res, 'Invalid challenge token type', 401);
    }

    const { userId } = challengePayload;

    // Check rate-limit for failed backup-code attempts (AUTH-022 — real module,
    // no soft import: a missing util is a deploy error, not a silent bypass)
    const attemptCheck = await checkFailedAttempts(userId, 'backup');
    if (attemptCheck.blocked) {
      return errorResponse(res, 'Too many failed attempts. Please try again later.', 429);
    }

    const user = await prisma.user.findUnique({
      where:   { id: userId },
      include: { school: { select: { id: true, name: true, slug: true } } }
    });

    if (!user) {
      return errorResponse(res, 'Invalid request', 400);
    }

    // Status checks
    if (user.status === 'BANNED')     return errorResponse(res, 'Your account has been banned. Please contact support.', 403);
    if (user.status === 'SUSPENDED')  return errorResponse(res, 'Account suspended', 403);
    if (user.status === 'INACTIVE')   return errorResponse(res, 'Account inactive', 403);
    if (user.deletedAt)               return errorResponse(res, 'Account not found', 401);

    if (!user.twoFactorBackupCodes) {
      return errorResponse(res, 'No backup codes registered for this account', 400);
    }

    let codes;
    try {
      codes = JSON.parse(user.twoFactorBackupCodes);
    } catch {
      return errorResponse(res, 'Backup code data is corrupt', 500);
    }

    // Find a matching code
    let matchIndex = -1;
    for (let i = 0; i < codes.length; i++) {
      const matches = await bcrypt.compare(backupCode, codes[i]);
      if (matches) {
        matchIndex = i;
        break;
      }
    }

    if (matchIndex === -1) {
      await recordFailedAttempt(userId, 'backup');
      return errorResponse(res, 'Invalid backup code', 401);
    }

    // Remove the used code atomically (AUTH-021 — optimistic concurrency).
    // The WHERE clause matches the codes array we just read, so a concurrent
    // request that consumed the same code first will make this affect 0 rows.
    const updatedCodes = codes.filter((_, i) => i !== matchIndex);
    const result = await prisma.$executeRaw`
      UPDATE users
      SET twoFactorBackupCodes = ${JSON.stringify(updatedCodes)}
      WHERE id = ${user.id}
      AND twoFactorBackupCodes = ${user.twoFactorBackupCodes}
    `;
    if (result === 0) {
      await recordFailedAttempt(userId, 'backup');
      return errorResponse(res, 'Backup code already used or invalid', 401);
    }

    await clearFailedAttempts(userId, 'backup');

    // Issue full tokens
    const tokenPayload = { userId: user.id, role: user.role, schoolId: user.schoolId };
    const accessToken  = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);

    await prisma.refreshToken.create({
      data: {
        userId:    user.id,
        token:     refreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent']
      }
    });

    await prisma.user.update({
      where: { id: user.id },
      data:  { lastLoginAt: new Date() }
    });

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure:   process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      path:     '/',
      maxAge:   7 * 24 * 60 * 60 * 1000
    });

    const { passwordHash, twoFactorSecret, twoFactorBackupCodes, ...safeUser } = user;

    logger.info(`[2fa:recover] Backup code used for user ${user.id} — ${updatedCodes.length} codes remaining`);

    // AUTH-004: refresh token in body only for mobile clients (see
    // utils/clientPlatform). Browsers use the HttpOnly cookie exclusively.
    const responseBody = {
      user: safeUser,
      accessToken,
      expiresIn:       process.env.JWT_EXPIRES_IN || '15m',
      codesRemaining:  updatedCodes.length,
    };
    if (isMobileClient(req)) responseBody.refreshToken = refreshToken;

    return successResponse(res, responseBody, 'Login successful via backup code');
  } catch (err) {
    logger.error('[2fa:recover]', err.message);
    return errorResponse(res, 'Recovery failed', 500);
  }
}

// ─── POST /auth/2fa/backup-codes/regenerate ──────────────────────────────────
/**
 * Regenerate backup codes for the authenticated user.
 * Requires a valid current TOTP code to prevent unauthorized regeneration.
 * Returns 8 new plaintext codes — shown ONCE.
 *
 * Body: { totp }
 */
async function regenerateBackupCodes(req, res) {
  try {
    const { totp } = req.body;
    if (!totp) return errorResponse(res, 'Current TOTP code is required', 400);

    const user = await prisma.user.findUnique({
      where:  { id: req.user.id },
      select: { id: true, twoFactorEnabled: true, twoFactorSecret: true }
    });

    if (!user || !user.twoFactorEnabled || !user.twoFactorSecret) {
      return errorResponse(res, '2FA is not enabled on this account', 400);
    }

    const secret  = decryptSecret(user.twoFactorSecret);
    const isValid = authenticator.verify({ token: totp, secret });
    if (!isValid) {
      return errorResponse(res, 'Invalid TOTP code', 401);
    }

    const backupCodes = generateBackupCodes(8);
    const hashedCodes = await Promise.all(backupCodes.map(c => bcrypt.hash(c, 10)));

    await prisma.user.update({
      where: { id: user.id },
      data:  { twoFactorBackupCodes: JSON.stringify(hashedCodes) }
    });

    logger.info(`[2fa:regenerate] Backup codes regenerated for user ${user.id}`);

    return successResponse(res, {
      message:     'Backup codes regenerated. Store these in a safe place — they will not be shown again.',
      backupCodes, // shown ONCE
    });
  } catch (err) {
    logger.error('[2fa:regenerate]', err.message);
    return errorResponse(res, 'Failed to regenerate backup codes', 500);
  }
}

module.exports = {
  setup2FA,
  verify2FA,
  disable2FA,
  authenticate2FA,
  recoverWith2FABackupCode,
  regenerateBackupCodes,
};
