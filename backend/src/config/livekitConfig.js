'use strict';
/**
 * livekitConfig.js — LiveKit URL validation and RoomServiceClient factory
 * ─────────────────────────────────────────────────────────────────────────────
 * Standalone configuration module for LiveKit local-dev and production setup.
 *
 * Phase 6A: This module is not yet wired into the running backend. It exists
 * for validation, testing, and future startup call sites. See Phase 6B for
 * production integration.
 *
 * Exports:
 *  - validateLiveKitUrl(url, options)   — pure validation, no side effects
 *  - createRoomServiceClient()          — env-var-driven factory, returns null if unconfigured
 *  - assertLiveKitUrl(url, options)     — startup-time warn helper (Phase 6A: warn only)
 */

const { RoomServiceClient } = require('livekit-server-sdk');
const logger = require('../utils/logger');

/** Placeholder patterns that indicate an unconfigured value. */
const PLACEHOLDER_PATTERNS = /CHANGE_ME|REPLACE_WITH|example\.com/i;

/** Hostname suffix that identifies LiveKit Cloud. */
const LIVEKIT_CLOUD_SUFFIX = '.livekit.cloud';

/**
 * Validate a LiveKit URL for a given runtime profile.
 *
 * @param {string|null|undefined} url - The URL to validate.
 * @param {{ profile?: 'development' | 'production' | 'test' }} [options]
 * @returns {{ valid: boolean, reason?: string }}
 */
function validateLiveKitUrl(url, options) {
  const profile =
    (options && options.profile) || process.env.NODE_ENV || 'development';

  // Test profile: accept any non-empty string without Cloud rejection.
  if (profile === 'test') {
    if (!url || typeof url !== 'string' || url.trim() === '') {
      return { valid: false, reason: 'URL must be a non-empty string' };
    }
    return { valid: true };
  }

  // All other profiles: reject empty / null.
  if (!url || typeof url !== 'string' || url.trim() === '') {
    return { valid: false, reason: 'URL must be a non-empty string' };
  }

  // Reject placeholder / example values.
  if (PLACEHOLDER_PATTERNS.test(url)) {
    return { valid: false, reason: 'URL contains a placeholder value and has not been configured' };
  }

  if (profile === 'production') {
    // Production must use wss:// or ws:// — reject http:// and https://.
    if (/^https?:\/\//i.test(url)) {
      return { valid: false, reason: 'Production LiveKit URL must use wss:// or ws://, not http:// or https://' };
    }

    // Extract hostname for Cloud suffix check.
    let hostname;
    try {
      // new URL() requires a full URL — provide a dummy protocol if ws:// is used
      // since URL() handles ws:// natively in modern Node.
      hostname = new URL(url).hostname;
    } catch {
      return { valid: false, reason: 'URL is not a valid URL' };
    }

    // Reject *.livekit.cloud (case-insensitive suffix check on hostname).
    if (hostname.toLowerCase().endsWith(LIVEKIT_CLOUD_SUFFIX)) {
      return { valid: false, reason: 'Production profile rejects LiveKit Cloud (*.livekit.cloud) hostnames; use a self-hosted server' };
    }
  }

  // Development profile: accepts ws://localhost and ws://127.0.0.1 — no Cloud rejection.
  return { valid: true };
}

/**
 * Create a RoomServiceClient from environment variables.
 *
 * Reads the three LiveKit env vars. Returns null if any are absent.
 * Returns null if any are absent (LiveKit not configured in this environment).
 * Converts wss:// → https:// and ws:// → http:// for the Twirp HTTP host,
 * consistent with livekitService.js:getLivekitRoomService().
 *
 * Does NOT call process.exit(). Does NOT log. Pure construction.
 *
 * @returns {import('livekit-server-sdk').RoomServiceClient | null}
 */
function createRoomServiceClient() {
  const url    = process.env.LIVEKIT_URL;
  const key    = process.env.LIVEKIT_API_KEY;
  const secret = process.env.LIVEKIT_API_SECRET;

  if (!url || !key || !secret) return null;

  // Convert wss:// → https:// and ws:// → http:// for the REST/Twirp API host.
  const host = url
    .replace(/^wss:\/\//i, 'https://')
    .replace(/^ws:\/\//i, 'http://');

  return new RoomServiceClient(host, key, secret);
}

/**
 * Assert that a LiveKit URL is valid for the given profile.
 *
 * Phase 6A behaviour:
 *  - development: logs logger.warn if invalid; does not throw.
 *  - production:  logs logger.warn if invalid; does not throw (process.exit(1) is Phase 6B).
 *  - test:        does nothing.
 *
 * This function is provided for future startup call sites but is NOT called
 * from any existing file in Phase 6A.
 *
 * @param {string|null|undefined} url
 * @param {{ profile?: 'development' | 'production' | 'test' }} [options]
 */
function assertLiveKitUrl(url, options) {
  const profile =
    (options && options.profile) || process.env.NODE_ENV || 'development';

  if (profile === 'test') return;

  const result = validateLiveKitUrl(url, options);
  if (!result.valid) {
    logger.warn(`[livekitConfig] Invalid LIVEKIT_URL for profile "${profile}": ${result.reason}`);
  }
}

module.exports = { validateLiveKitUrl, createRoomServiceClient, assertLiveKitUrl };
