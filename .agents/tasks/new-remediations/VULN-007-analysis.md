# VULN-007 Analysis: IP Allowlist Enforcement for Admin Routes

## Finding

Investigation of whether the admin IP allowlist middleware is correctly implemented and enforced across all relevant route files.

## Points

1. **Six route files enforcing the allowlist via `router.use(ipAllowlist)`** — The following route files mount the IP allowlist middleware: `admin-actions.routes.js`, `admin-stats.routes.js`, `analytics.routes.js`, `audit.routes.js`, `backup.routes.js`, and `internal.routes.js`. All admin-scoped and sensitive operational routes are covered.

2. **`req.ip` usage and Express trust proxy** — The middleware reads the client IP from `req.ip`. When Express `trust proxy` is enabled, `req.ip` reflects the leftmost untrusted address from `X-Forwarded-For`, stripped of any proxy-added addresses. IPv4-mapped IPv6 addresses (`::ffff:x.x.x.x`) are normalised to plain IPv4 form before comparison against the allowlist.

3. **IPv6 and non-IPv4 rejection** — After stripping the `::ffff:` prefix, the middleware calls `isIPv4(ip)`. Any address that fails this check (pure IPv6, malformed, or empty) causes the middleware to return a `403 Forbidden` response immediately. This prevents IPv6-based allowlist bypass attempts.

4. **Empty config is pass-through** — When `ADMIN_IP_ALLOWLIST` is unset or empty, the middleware calls `next()` unconditionally. This is a development convenience (no allowlist configured = no restriction) and is documented in the JSDoc comment. Production deployments are expected to set a non-empty allowlist.

5. **Test coverage** — `sprint7-security.test.js` and `trust-proxy.test.js` cover the following scenarios: allowed IP is permitted, blocked IP returns 403, empty list passes all addresses, CIDR notation matches correctly, and proxy-trust header stripping removes untrusted forwarded addresses.

6. **Verdict: RESOLVED** — Enforcement exists and is correctly implemented. All six admin/internal route groups mount the allowlist middleware. IPv6 mapping, non-IPv4 rejection, CIDR support, and empty-list behaviour are all handled. Test coverage is present. No code change is required.
