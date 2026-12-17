import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

// Public routes that don't require authentication
const PUBLIC_ROUTES = ['/login', '/forgot-password', '/reset-password', '/register', '/change-password']

// ─── Security headers ─────────────────────────────────────────────────────────
// FE-007: Add security headers to every response.
// Note: 'unsafe-inline' is required by Next.js for styled-jsx and inline scripts.
// A nonce-based CSP would be stronger but requires custom Next.js server setup.
const SECURITY_HEADERS: Record<string, string> = {
  // Prevent MIME type sniffing (FE-006, BE-013)
  'X-Content-Type-Options': 'nosniff',
  // Block clickjacking
  'X-Frame-Options': 'SAMEORIGIN',
  // Prevent XSS reflection in older browsers
  'X-XSS-Protection': '1; mode=block',
  // Enforce HTTPS for 1 year (only in production)
  ...(process.env.NODE_ENV === 'production' && {
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  }),
  // Restrict Referer leakage on cross-origin navigations
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // Control browser feature access
  // camera=*          — required for LiveKit camera in Live Class (top-level page)
  // microphone=*      — required for LiveKit audio in Voice Club and Live Class
  // display-capture=* — required for screen sharing in Live Class
  // geolocation=()    — not used by HALQA, deny it
  //
  // AUDIT-043-SEC: This is the SINGLE authoritative source for Permissions-Policy.
  // The duplicate in next.config.js headers() has been removed, and the nginx
  // Permissions-Policy directive has been removed, to prevent conflicting values.
  // Browsers take the intersection of duplicate headers — camera=() would have
  // won over camera=*, breaking LiveKit camera access.
  'Permissions-Policy': 'camera=*, microphone=*, display-capture=*, geolocation=()',
  // RB-013: Content Security Policy (enforcing).
  //
  // Promoted from Content-Security-Policy-Report-Only to enforcing. Policy was
  // designed by auditing actual browser resource usage across the HALQA codebase:
  //
  //   default-src 'self'
  //     Catch-all for any directive not listed below.
  //
  //   script-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/client
  //     'unsafe-inline' is required: layout.tsx injects an inline <script> for
  //     service worker registration via dangerouslySetInnerHTML, and Next.js App
  //     Router emits inline hydration chunks at build time. Removing 'unsafe-inline'
  //     requires a per-request nonce threaded from Next.js server → all layout
  //     components — a separate infrastructure change (see Future Work below).
  //     'unsafe-eval' has been REMOVED from the original Report-Only policy: Next.js
  //     production builds (output: 'standalone') do not use eval(); it was an
  //     overly broad allowance. Keep watch for violations in production logs.
  //     accounts.google.com/gsi/client — Google Sign-In library (@react-oauth/google).
  //
  //   style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style
  //     Tailwind and Radix UI inject styles via <style> tags at runtime; removing
  //     'unsafe-inline' requires CSS-in-JS nonce support (future work).
  //     accounts.google.com/gsi/style — Google Sign-In button stylesheet.
  //
  //   img-src 'self' data: blob: https:
  //     Remains broad because next.config.js allows hostname: '**' for Image
  //     optimization. Cloudflare R2 (*.r2.cloudflarestorage.com), user avatars
  //     from arbitrary HTTPS CDNs, and data-URI thumbnails all require this.
  //     Acceptable risk: images cannot exfiltrate credentials or execute code.
  //
  //   font-src 'self' data:
  //     next/font/google self-hosts Inter and Noto_Sans_Arabic at build time;
  //     no browser requests to fonts.googleapis.com or fonts.gstatic.com are
  //     made at runtime. data: covers any inline font embeddings.
  //
  //   connect-src 'self' wss: ws:
  //              https://accounts.google.com/gsi/
  //              https://halqa-web-app-v1rlzxh0.livekit.cloud
  //              wss://halqa-web-app-v1rlzxh0.livekit.cloud
  //              https://api.aladhan.com
  //     'self' — Next.js API proxy (/api/v1/*) and Socket.IO (/socket.io/) are
  //             same-origin (proxied through Next.js at port 3000).
  //     wss: ws: — Socket.IO upgrade from polling to WebSocket (same origin);
  //             kept as scheme-only because LiveKit signaling URL is injected at
  //             runtime from env (NEXT_PUBLIC_LIVEKIT_URL), and self-hosted
  //             LiveKit deployments use the specific hostname below.
  //             NOTE: WebRTC ICE/TURN/media channels are NOT controlled by CSP
  //             connect-src; they are controlled by browser WebRTC permissions
  //             and firewall policy. CSP only governs XHR/fetch/WebSocket.
  //     accounts.google.com/gsi/ — Google OAuth token exchange.
  //     halqa-web-app-v1rlzxh0.livekit.cloud — LiveKit Cloud signaling (HTTPS + WSS).
  //             If you migrate to self-hosted LiveKit, replace this with your
  //             own hostname and add the HTTPS API origin.
  //     api.aladhan.com — Prayer times API called directly from the browser
  //             by PrayerTimesWidget (frontend/src/components/islamic/prayer-times.tsx).
  //
  //   media-src 'self' blob: https:
  //     blob: — required for LiveKit WebRTC local audio/video preview.
  //     https: — user-uploaded audio lessons and video content served from R2.
  //
  //   frame-src 'none' https://accounts.google.com/gsi/
  //     Google Sign-In renders a one-tap iframe from accounts.google.com/gsi/.
  //     All other embedding is denied.
  //
  //   frame-ancestors 'self'
  //     ADDED (was missing in Report-Only policy). Prevents HALQA pages from
  //     being embedded in third-party iframes (clickjacking defence). 'self'
  //     permits same-origin embedding (e.g. admin preview iframes). This
  //     supersedes the X-Frame-Options: SAMEORIGIN header for CSP-aware browsers;
  //     both are retained for older browser compatibility.
  //
  //   object-src 'none'    — no Flash/plugins.
  //   base-uri 'self'      — prevents base-tag hijacking.
  //   form-action 'self'   — prevents form submissions to third-party origins.
  //
  // report-uri: No /csp-report endpoint exists in backend/src/routes/.
  // Add one before enabling; then append: report-uri /api/v1/csp-report
  // See Future Work in RB-013-CSP-HARDENING-REPORT.md.
  'Content-Security-Policy': [
    "default-src 'self'",
    // 'unsafe-inline' required (Next.js hydration + service-worker inline script);
    // 'unsafe-eval' required in development (React dev mode uses eval() for
    // stack trace reconstruction and hot reload). Removed in production.
    `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV !== 'production' ? " 'unsafe-eval'" : ''} https://accounts.google.com/gsi/client`,
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
    // img-src: broad https: retained — Next.js Image serves from arbitrary HTTPS CDNs
    "img-src 'self' data: blob: https:",
    // font-src: next/font/google self-hosts at build time; no runtime google font requests
    "font-src 'self' data:",
    // connect-src: removed bare https: wildcard; explicit domains only
    // DEV-ONLY: localhost origins added in development for direct backend
    // API calls (fetch) and Socket.IO polling transport. Uses new URL(...).origin
    // to extract scheme://host:port precisely from BACKEND_URL — the previous
    // .replace(/\/.*$/, '') regex stripped everything from the first '/' onward,
    // turning 'http://localhost:5001' into the bare scheme 'http:' which is
    // overly broad. new URL().origin produces the exact origin string.
    // Both the default dev origin (http://localhost:5000) and the configured
    // BACKEND_URL origin are included so the standard dev backend and the
    // isolated test backend on port 5001 both work without hardcoding ports.
    // Excluded from production.
    (() => {
      if (process.env.NODE_ENV !== 'development') {
        return `connect-src 'self' wss: ws: https://accounts.google.com/gsi/ https://halqa-web-app-v1rlzxh0.livekit.cloud wss://halqa-web-app-v1rlzxh0.livekit.cloud https://api.aladhan.com https://api.alquran.cloud`;
      }
      const defaultOrigin = 'http://localhost:5000';
      const backendRaw    = process.env.BACKEND_URL || defaultOrigin;
      let   backendOrigin = defaultOrigin;
      try { backendOrigin = new URL(backendRaw).origin; } catch { /* keep default */ }
      // De-duplicate: only add backendOrigin separately if it differs from default
      const extraOrigin = backendOrigin !== defaultOrigin ? ` ${backendOrigin}` : '';
      return `connect-src 'self' wss: ws: ${defaultOrigin}${extraOrigin} https://accounts.google.com/gsi/ https://halqa-web-app-v1rlzxh0.livekit.cloud wss://halqa-web-app-v1rlzxh0.livekit.cloud https://api.aladhan.com https://api.alquran.cloud`;
    })(),
    "media-src 'self' blob: https:",
    "frame-src 'none' https://accounts.google.com/gsi/",
    // frame-ancestors: ADDED — missing from Report-Only policy
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // report-uri /api/v1/csp-report  ← uncomment once endpoint is deployed (RB-013 future work)
  ].join('; '),
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl

  // Allow public routes
  if (PUBLIC_ROUTES.some(r => pathname.startsWith(r))) {
    const response = NextResponse.next()
    applySecurityHeaders(response)
    return response
  }

  // Allow static files, API routes, and Socket.IO proxy path
  // /socket.io must be excluded so Next.js rewrites handle it; middleware
  // calling NextResponse.next() on this path would short-circuit the rewrite
  // engine and result in a 404 instead of proxying to the backend.
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/api') ||
    pathname.startsWith('/uploads') ||
    pathname.startsWith('/socket.io') ||
    pathname.includes('.') // static files
  ) {
    return NextResponse.next()
  }

  // Check for auth token in cookies (set by the backend)
  // Note: Full role-based access control is handled client-side in the layout
  // This proxy only handles the basic auth redirect
  const token = request.cookies.get('refreshToken')

  // If accessing any dashboard route without a token, redirect to login
  const isDashboardRoute =
    !PUBLIC_ROUTES.some(r => pathname.startsWith(r)) &&
    !pathname.startsWith('/_next') &&
    !pathname.startsWith('/api') &&
    !pathname.startsWith('/uploads') &&
    !pathname.includes('.')

  if (!token && isDashboardRoute) {
    const loginUrl = new URL('/login', request.url)
    loginUrl.searchParams.set('from', pathname)
    return NextResponse.redirect(loginUrl)
  }

  // Redirect root to feed
  if (pathname === '/') {
    const response = NextResponse.redirect(new URL('/feed', request.url))
    applySecurityHeaders(response)
    return response
  }

  const response = NextResponse.next()
  applySecurityHeaders(response)
  return response
}

function applySecurityHeaders(response: NextResponse) {
  Object.entries(SECURITY_HEADERS).forEach(([key, value]) => {
    response.headers.set(key, value)
  })
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|manifest.json|sw.js|workbox-.*|icon-.*|apple-touch-icon).*)',
  ],
}
