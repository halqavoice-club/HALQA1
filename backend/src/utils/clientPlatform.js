'use strict';

/**
 * AUTH-004 — Client platform contract for refresh-token delivery.
 *
 * Contract:
 *   - Web (browser) clients receive their refresh token exclusively via the
 *     HttpOnly `refreshToken` cookie. The JSON response body NEVER contains a
 *     refresh token for browser requests.
 *   - Mobile (React Native / Expo) clients cannot use HttpOnly cookies, so
 *     they identify themselves with the `X-Client-Platform: mobile` request
 *     header and receive the refresh token in the JSON body.
 *
 * Hardening:
 *   - User-Agent is deliberately NOT used (freely spoofable, and the original
 *     finding required more than UA-based discrimination).
 *   - A browser request that spoofs the header is still rejected: browsers
 *     always attach an `Origin` header to POST requests, while native mobile
 *     HTTP clients do not. A mobile response therefore requires BOTH the
 *     platform header AND the absence of `Origin`.
 *   - CSRF middleware (origin allow-list) already blocks cross-site browser
 *     POSTs to auth routes; this keeps that defense intact.
 */

function isMobileClient(req) {
  return (
    req.headers['x-client-platform'] === 'mobile' &&
    !req.headers.origin
  );
}

module.exports = { isMobileClient };
