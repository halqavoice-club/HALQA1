/**
 * @jest-environment node
 */
/**
 * security-headers.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Security-header regression tests — frontend security-header configuration.
 *
 * Originally written as AUDIT-043-SEC regression tests (Report-Only stage).
 * Updated by RB-013 (CSP Hardening) to reflect promotion to enforcing CSP.
 *
 * Verifies:
 *   • Permissions-Policy is set exclusively in proxy.ts (single source).
 *   • The policy includes camera=*, microphone=*, display-capture=* for LiveKit.
 *   • next.config.js does NOT contain a duplicate headers() that sets
 *     Permissions-Policy (the deduplication fix — duplicate caused conflicting
 *     values in production; browsers take the intersection, so camera=() would
 *     win over camera=*, breaking LiveKit camera access).
 *   • nginx.conf does NOT set Permissions-Policy (same conflict reason).
 *   • CSP is present as enforcing Content-Security-Policy (RB-013 promotion).
 *   • No Report-Only CSP header remains (it has been replaced by enforcing).
 *   • CSP connect-src includes LiveKit, Google OAuth, and Aladhan API domains.
 *   • CSP does NOT contain 'unsafe-eval' (removed in RB-013).
 *   • CSP includes frame-ancestors 'self' (added in RB-013).
 *   • Other required security headers are present (X-Frame-Options,
 *     X-Content-Type-Options, Referrer-Policy, HSTS).
 *
 * Test strategy: source-code inspection via fs.readFileSync — no running server
 * required. Mirrors the pattern used by quiz-socket-auth.test.js.
 *
 * Run via: npm test (frontend Jest)
 * ─────────────────────────────────────────────────────────────────────────────
 */

import * as fs   from 'fs'
import * as path from 'path'

// __dirname = frontend/src/__tests__
const FRONTEND_ROOT   = path.join(__dirname, '../..')          // frontend/
const REPO_ROOT       = path.join(__dirname, '../../..')       // repo root
const PROXY_TS        = path.join(FRONTEND_ROOT, 'src/proxy.ts')
const NEXT_CONFIG_JS  = path.join(FRONTEND_ROOT, 'next.config.js')
const NGINX_CONF      = path.join(REPO_ROOT, 'nginx/nginx.conf')

describe('AUDIT-043-SEC: Frontend security header configuration', () => {

  let proxySrc      : string
  let nextConfigSrc : string
  let nginxSrc      : string

  beforeAll(() => {
    proxySrc      = fs.readFileSync(PROXY_TS, 'utf-8')
    nextConfigSrc = fs.readFileSync(NEXT_CONFIG_JS, 'utf-8')
    nginxSrc      = fs.readFileSync(NGINX_CONF, 'utf-8')
  })

  // ── 1. Permissions-Policy: single source in proxy.ts ─────────────────

  test("1a. proxy.ts sets Permissions-Policy header", () => {
    expect(proxySrc).toContain("Permissions-Policy");
  });

  test('1b. Permissions-Policy includes camera=* (required for LiveKit camera)', () => {
    // Extract the policy value line (accept either single or double quotes)
    const policyMatch = proxySrc.match(
      /['"]Permissions-Policy['"]\s*:\s*['"]([^'"]+)['"]/,
    );
    expect(policyMatch).not.toBeNull();
    expect(policyMatch![1]).toMatch(/camera=\*/);
  });

  test("1c. Permissions-Policy includes microphone=* (required for LiveKit audio)", () => {
    // Extract the policy value line (accept either single or double quotes)
    const policyMatch = proxySrc.match(
      /['"]Permissions-Policy['"]\s*:\s*['"]([^'"]+)['"]/,
    );
    expect(policyMatch).not.toBeNull();
    expect(policyMatch![1]).toMatch(/microphone=\*/);
  });

  test("1d. Permissions-Policy includes display-capture=* (required for screen sharing)", () => {
    // Extract the policy value line (accept either single or double quotes)
    const policyMatch = proxySrc.match(
      /['"]Permissions-Policy['"]\s*:\s*['"]([^'"]+)['"]/,
    );
    expect(policyMatch).not.toBeNull();
    expect(policyMatch![1]).toMatch(/display-capture=\*/);
  });

  test("1e. Permissions-Policy denies geolocation (not used by HALQA)", () => {
    // Extract the policy value line (accept either single or double quotes)
    const policyMatch = proxySrc.match(
      /['"]Permissions-Policy['"]\s*:\s*['"]([^'"]+)['"]/,
    );
    expect(policyMatch).not.toBeNull();
    expect(policyMatch![1]).toMatch(/geolocation=\(\)/);
  });

  // ── 2. Deduplication: next.config.js must NOT set Permissions-Policy ──────
  //
  // The old next.config.js had an async headers() that set Permissions-Policy.
  // Combined with proxy.ts, this produced two conflicting headers.
  // Browsers take the intersection — camera=() (most restrictive) would win,
  // blocking LiveKit camera even though camera=* was intended.

  test('2a. next.config.js does NOT contain an async headers() function', () => {
    // Strip comments before checking to avoid false positives
    const codeOnly = nextConfigSrc.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(codeOnly).not.toMatch(/async\s+headers\s*\(\s*\)/)
  })

  test('2b. next.config.js does NOT set Permissions-Policy in executable code', () => {
    const codeOnly = nextConfigSrc.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(codeOnly).not.toMatch(/Permissions-Policy/)
  })

  // ── 3. Deduplication: nginx.conf must NOT set Permissions-Policy ──────────
  //
  // The old nginx.conf set camera=(), microphone=(self) which conflicted with
  // proxy.ts camera=*, microphone=*. Removed in AUDIT-043-SEC fix.

  test('3. nginx.conf does NOT have an active add_header Permissions-Policy directive', () => {
    // Only check for uncommented add_header lines — comments are fine
    const nginxLines = nginxSrc.split('\n')
    const activeDirectives = nginxLines.filter(line => {
      const trimmed = line.trimStart()
      // Line is active only if it starts with add_header (not #)
      return trimmed.startsWith('add_header') && trimmed.includes('Permissions-Policy')
    })
    expect(activeDirectives).toHaveLength(0)
  })

  // ── 4. CSP: RB-013 enforcing policy ──────────────────────────────────────
  //
  // Promoted from Content-Security-Policy-Report-Only to enforcing in RB-013.
  // Tests updated accordingly: we now require the enforcing header and forbid
  // the Report-Only one (which was the pre-enforcement staging header).

  test('4a. proxy.ts sets enforcing Content-Security-Policy (RB-013 promotion)', () => {
    // Strip comments then check that the enforcing header key is present as a
    // quoted string in executable code.
    const codeOnly = proxySrc.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(codeOnly).toMatch(/'Content-Security-Policy'(?!-Report-Only)/)
  })

  test('4b. proxy.ts does NOT set Content-Security-Policy-Report-Only (staging header removed)', () => {
    // The Report-Only header was the pre-enforcement staging mechanism.
    // After RB-013 it must no longer appear in executable code (comments are fine).
    const codeOnly = proxySrc.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(codeOnly).not.toContain('Content-Security-Policy-Report-Only')
  })

  test('4c. CSP connect-src includes wss: (WebSocket / Socket.IO / LiveKit signaling)', () => {
    expect(proxySrc).toMatch(/connect-src[\s\S]*?wss:/)
  })

  test('4d. CSP script-src includes accounts.google.com (Google OAuth GSI)', () => {
    expect(proxySrc).toMatch(/script-src[\s\S]*?accounts\.google\.com/)
  })

  test('4e. CSP connect-src includes api.aladhan.com (prayer times widget)', () => {
    // PrayerTimesWidget calls https://api.aladhan.com directly from the browser.
    // Verified in frontend/src/components/islamic/prayer-times.tsx.
    expect(proxySrc).toContain('https://api.aladhan.com')
  })

  test('4e2. CSP connect-src includes api.alquran.cloud (Quran panel)', () => {
    // LiveClassQuranPanel calls https://api.alquran.cloud/v1 directly from the browser
    // to fetch surah list, Arabic text, and English translations.
    // Without this, the CSP blocks all Quran API calls in production (browser silently drops them).
    // Verified in frontend/src/components/live-class/LiveClassQuranPanel.tsx.
    expect(proxySrc).toContain('https://api.alquran.cloud')
  })

  test('4f. CSP connect-src includes LiveKit cloud hostname (signaling)', () => {
    expect(proxySrc).toContain('livekit.cloud')
  })

  test('4g. CSP excludes unsafe-eval in production (dev-only via NODE_ENV guard, RB-013)', () => {
    // 'unsafe-eval' was removed from the static CSP in RB-013.
    // Commit d5e0b58 re-introduced it conditionally: only in development
    // (React dev mode uses eval() for stack trace reconstruction and HMR).
    // In production NODE_ENV the ternary evaluates to '' so unsafe-eval is absent.
    //
    // This test verifies the production guard is in place:
    // If 'unsafe-eval' appears in source, it must be guarded by a NODE_ENV check.
    const codeOnly = proxySrc.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')

    if (codeOnly.includes("'unsafe-eval'")) {
      // Must be guarded by a production check — not a bare/unconditional string
      expect(codeOnly).toMatch(/NODE_ENV[^'"]*['"]production['"].*unsafe-eval|unsafe-eval.*NODE_ENV[^'"]*['"]production['"]/)
    }
    // The NODE_ENV guard must be present in proxy.ts
    expect(codeOnly).toContain('NODE_ENV')
  })

  test('4h. CSP includes frame-ancestors (clickjacking defence added in RB-013)', () => {
    expect(proxySrc).toContain("frame-ancestors")
  })

  // ── 5. Other required security headers are present in proxy.ts ────────

  test("5a. X-Frame-Options: SAMEORIGIN is set (clickjacking protection)", () => {
    expect(proxySrc).toContain("X-Frame-Options");
    expect(proxySrc).toMatch(/SAMEORIGIN/);
  });

  test("5b. X-Content-Type-Options: nosniff is set (MIME sniffing protection)", () => {
    expect(proxySrc).toContain("X-Content-Type-Options");
    expect(proxySrc).toMatch(/nosniff/);
  });

  test("5c. Referrer-Policy is set", () => {
    expect(proxySrc).toContain("Referrer-Policy");
  });

  test("5d. X-XSS-Protection is set (legacy browser protection)", () => {
    expect(proxySrc).toContain("X-XSS-Protection");
  });

  // ── 6. applySecurityHeaders is called on every response path ──────────────

  test('6. applySecurityHeaders() is called in all response branches', () => {
    // Count calls — must be at least 3 (public routes, root redirect, authenticated routes)
    const callCount = (proxySrc.match(/applySecurityHeaders\(response\)/g) || []).length
    expect(callCount).toBeGreaterThanOrEqual(3)
  })

  // ── 7. nginx.conf retains other security headers (no regression) ──────────

  test('7a. nginx.conf still sets X-Frame-Options', () => {
    const nginxLines = nginxSrc.split('\n')
    const active = nginxLines.filter(l => l.trimStart().startsWith('add_header') && l.includes('X-Frame-Options'))
    expect(active.length).toBeGreaterThan(0)
  })

  test('7b. nginx.conf still sets X-Content-Type-Options', () => {
    const nginxLines = nginxSrc.split('\n')
    const active = nginxLines.filter(l => l.trimStart().startsWith('add_header') && l.includes('X-Content-Type-Options'))
    expect(active.length).toBeGreaterThan(0)
  })

  test('7c. nginx.conf still sets Strict-Transport-Security', () => {
    const nginxLines = nginxSrc.split('\n')
    const active = nginxLines.filter(l => l.trimStart().startsWith('add_header') && l.includes('Strict-Transport-Security'))
    expect(active.length).toBeGreaterThan(0)
  })
})
