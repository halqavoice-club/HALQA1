const jwt = require('jsonwebtoken');
const crypto = require('crypto');

function generateAccessToken(payload) {
  return jwt.sign(
    { ...payload, jti: crypto.randomBytes(16).toString('hex') },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '15m' }
  );
}

function generateRefreshToken(payload) {
  return jwt.sign(
    { ...payload, jti: crypto.randomBytes(16).toString('hex') },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d' }
  );
}

/**
 * Generate a short-lived 2FA challenge token.
 * Issued after password verification succeeds for a 2FA-enabled account.
 * Contains only the userId and a type flag — no role or permissions.
 * Expires in 5 minutes and is single-use (jti tracked in Redis by the handler).
 *
 * Security (C-1 fix): The /auth/2fa/authenticate endpoint must verify this
 * token instead of trusting a client-supplied userId in the request body.
 */
function generate2FAChallengeToken(userId) {
  return jwt.sign(
    {
      userId,
      type: '2fa_challenge',          // type guard — validates this is a challenge token
      jti:  crypto.randomBytes(16).toString('hex')  // for one-time-use tracking in Redis
    },
    process.env.JWT_SECRET,
    { expiresIn: '5m' }               // 5-minute window to complete 2FA
  );
}

function verifyAccessToken(token) {
  // REM-006: Explicit algorithm restriction prevents algorithm confusion attacks
  // (e.g. RS256 with the public key used as the HMAC secret).
  return jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
}

function verifyRefreshToken(token) {
  // REM-006: Same algorithm lock for refresh tokens.
  return jwt.verify(token, process.env.JWT_REFRESH_SECRET, { algorithms: ['HS256'] });
}

function decodeToken(token) {
  return jwt.decode(token);
}

module.exports = {
  generateAccessToken,
  generateRefreshToken,
  generate2FAChallengeToken,
  verifyAccessToken,
  verifyRefreshToken,
  decodeToken
};
