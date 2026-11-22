/**
 * infisical.js — Optional Infisical Cloud secrets integration
 *
 * This module is entirely opt-in. When INFISICAL_CLIENT_ID is not set,
 * every exported function falls back gracefully to process.env.
 *
 * Usage in app.js (already added):
 *   if (process.env.INFISICAL_CLIENT_ID) {
 *     const { initializeInfisical, validateCriticalSecrets } = require('./utils/infisical');
 *     initializeInfisical().then(() => validateCriticalSecrets()).catch(...);
 *   }
 *
 * SECURITY RULES:
 *  - Never log secret values, only names.
 *  - Always fall back to process.env on any Infisical error.
 *  - In production, missing critical secrets cause process.exit(1).
 */

'use strict';

let InfisicalSDK = null;
try {
  // Optional dependency — only installed if the team chooses to use Infisical.
  // The require is wrapped so the app starts normally without the package.
  InfisicalSDK = require('@infisical/sdk');
} catch (_) {
  // Package not installed — all calls fall back to process.env silently.
}

/** @type {import('@infisical/sdk').InfisicalClient | null} */
let _client = null;

/**
 * Initialize the Infisical client using Universal Auth machine identity
 * credentials from environment variables.
 *
 * Required env vars:
 *   INFISICAL_CLIENT_ID     — machine identity client ID
 *   INFISICAL_CLIENT_SECRET — machine identity client secret
 *
 * Optional env vars:
 *   INFISICAL_SITE_URL — override for self-hosted Infisical (default: https://app.infisical.com)
 *
 * @returns {Promise<void>}
 */
async function initializeInfisical() {
  if (!InfisicalSDK) {
    console.warn('[Infisical] @infisical/sdk not installed — skipping initialization, using process.env');
    return;
  }

  const clientId     = process.env.INFISICAL_CLIENT_ID;
  const clientSecret = process.env.INFISICAL_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.warn('[Infisical] INFISICAL_CLIENT_ID or INFISICAL_CLIENT_SECRET not set — using process.env');
    return;
  }

  try {
    const siteUrl = process.env.INFISICAL_SITE_URL || 'https://app.infisical.com';

    _client = new InfisicalSDK.InfisicalClient({ siteUrl });

    await _client.auth().universalAuth.login({
      clientId,
      clientSecret,
    });

    console.info('[Infisical] Client initialized (Universal Auth)');
  } catch (err) {
    // Log the error type/message but never log credential values.
    console.error('[Infisical] Initialization failed:', err.message);
    _client = null;
    throw err;
  }
}

/**
 * Retrieve a secret by name.
 *
 * Resolution order:
 *  1. If INFISICAL_CLIENT_ID is not set → return process.env[name]
 *  2. If Infisical client is initialized → fetch from Infisical
 *  3. On any Infisical error → fall back to process.env[name]
 *
 * SECURITY: This function logs the secret NAME at debug level only.
 *           It never logs the secret value under any circumstances.
 *
 * @param {string} name   Secret name (e.g. 'JWT_SECRET')
 * @param {{ environment?: string, path?: string }} [options]
 * @returns {Promise<string | undefined>}
 */
async function getSecret(name, options = {}) {
  // Opt-out path: Infisical not configured → use process.env directly.
  if (!process.env.INFISICAL_CLIENT_ID) {
    return process.env[name];
  }

  if (!_client) {
    // Client not yet initialized or initialization failed — fall back.
    if (process.env.NODE_ENV !== 'test') {
      console.debug('[Infisical] Client not ready — falling back to process.env for secret:', name);
    }
    return process.env[name];
  }

  const environment = options.environment
    || process.env.INFISICAL_ENVIRONMENT
    || 'dev';
  const secretPath = options.path || process.env.INFISICAL_SECRET_PATH || '/';
  const projectId  = process.env.INFISICAL_PROJECT_ID;

  if (!projectId) {
    console.warn('[Infisical] INFISICAL_PROJECT_ID not set — falling back to process.env for secret:', name);
    return process.env[name];
  }

  try {
    if (process.env.NODE_ENV !== 'test') {
      console.debug('[Infisical] Fetching secret:', name);
    }

    const result = await _client.secrets().getSecret({
      secretName:  name,
      projectId,
      environment,
      secretPath,
    });

    // Return the secret value — never log it.
    return result?.secret?.secretValue ?? process.env[name];
  } catch (err) {
    // Log name (acceptable) but never the value.
    console.warn('[Infisical] Failed to fetch secret', name, '— falling back to process.env. Error:', err.message);
    return process.env[name];
  }
}

/**
 * Validate that critical secrets are present and non-empty.
 *
 * In production (NODE_ENV === 'production'), any missing critical secret
 * causes an error to be thrown with the secret NAME (never value).
 *
 * In development/test, missing secrets are logged as warnings only.
 *
 * Critical secrets checked:
 *  - JWT_SECRET
 *  - DATABASE_URL
 *  - STRIPE_SECRET_KEY
 *
 * @returns {Promise<void>}
 * @throws {Error} In production when any critical secret is missing.
 */
async function validateCriticalSecrets() {
  const CRITICAL = ['JWT_SECRET', 'DATABASE_URL', 'STRIPE_SECRET_KEY'];
  const missing  = [];

  for (const name of CRITICAL) {
    // Use getSecret so this works whether Infisical is active or not.
    const value = await getSecret(name);
    if (!value || value.trim() === '') {
      missing.push(name);
    }
  }

  if (missing.length === 0) {
    console.info('[Infisical] Critical secrets validated:', CRITICAL.join(', '));
    return;
  }

  const message = `Missing critical secrets: ${missing.join(', ')}`;

  if (process.env.NODE_ENV === 'production') {
    throw new Error(`[Infisical] ${message}`);
  } else {
    console.warn('[Infisical] WARNING —', message, '(non-fatal in dev/test)');
  }
}

module.exports = {
  initializeInfisical,
  getSecret,
  validateCriticalSecrets,
};
