/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'standalone',

  // ── Backend API proxy ──────────────────────────────────────────────────────
  // Rewrites /api/v1/* → backend at NEXT_PUBLIC_API_URL.
  // This solves the SameSite=strict cookie problem: the backend sets the
  // httpOnly refreshToken cookie with SameSite=strict, which the browser
  // only sends to the same origin. By proxying auth/refresh through the
  // Next.js server (same origin as the frontend), the cookie is forwarded
  // correctly on page reload — allowing silent token refresh to work.
  async rewrites() {
    // Use BACKEND_URL (server-side only) for the rewrite destination.
    // NEXT_PUBLIC_API_URL is baked into the browser bundle and must be
    // '/api/v1' (relative) so browser XHR goes through this proxy.
    // BACKEND_URL is a server-side env var not exposed to the browser.
    const backendUrl = (process.env.BACKEND_URL || 'http://localhost:5000').replace(/\/$/, '')
    return [
      {
        source: '/api/v1/:path*',
        destination: `${backendUrl}/api/v1/:path*`,
      },
      {
        source: '/uploads/:path*',
        destination: `${backendUrl}/uploads/:path*`,
      },
      // DR9-F8/F9 fix: proxy Socket.IO polling and upgrade handshake through
      // the same-origin Next.js server so the production CSP 'self' covers it.
      // Without this rewrite, socket.ts connects directly to NEXT_PUBLIC_SOCKET_URL
      // (http://localhost:5001) which is blocked by connect-src 'self' in production.
      //
      // Two entries are required:
      //   1. Base path (/socket.io, /socket.io/) — covers the initial polling handshake
      //      GET /socket.io/?EIO=4&transport=polling (no path segment, only query params).
      //      Next.js compiles :path* as an optional segment but its regex only matches
      //      when a segment is present; the base path falls through without this entry.
      //   2. Sub-paths (/socket.io/:path*) — covers all subsequent requests that include
      //      a session ID or sub-path (e.g. /socket.io/abc123/?...).
      // Socket.IO requires a trailing slash on the initial handshake
      // (/socket.io/?EIO=4&transport=polling). Next.js trailing-slash
      // normalisation redirects /socket.io/ → /socket.io before the rewrite
      // runs, so the destination must include the trailing slash to restore it.
      {
        source: '/socket.io',
        destination: `${backendUrl}/socket.io/`,
      },
      {
        source: '/socket.io/:path*',
        destination: `${backendUrl}/socket.io/:path*`,
      },
    ]
  },
  images: {
    // REQ-14.5: Explicit R2 / Cloudflare remote patterns so Next.js Image
    // does not emit "hostname not configured" warnings for those domains.
    remotePatterns: [
      // R2 public bucket URLs
      { protocol: 'https', hostname: '*.r2.cloudflarestorage.com' },
      // Cloudflare Images / CDN
      { protocol: 'https', hostname: '*.cloudflare.com' },
      // Custom public hostname configured per deployment (e.g. cdn.example.com)
      ...(process.env.NEXT_PUBLIC_R2_PUBLIC_HOSTNAME
        ? [{ protocol: 'https', hostname: process.env.NEXT_PUBLIC_R2_PUBLIC_HOSTNAME }]
        : []),
      // Wildcard fallback for any other HTTPS sources
      { protocol: 'https', hostname: '**' },
    ].filter(p => p.hostname),
  },
  env: {
    NEXT_PUBLIC_API_URL:     process.env.NEXT_PUBLIC_API_URL     || '/api/v1',
    NEXT_PUBLIC_SOCKET_URL:  process.env.NEXT_PUBLIC_SOCKET_URL  || 'http://localhost:5000',
    NEXT_PUBLIC_LIVEKIT_URL: process.env.NEXT_PUBLIC_LIVEKIT_URL || '',
  },
  // Performance optimizations
  compress: true,
  // Code splitting
  // Fix Turbopack workspace-root detection in worktree (multiple lockfiles confuse it)
  turbopack: {
    root: __dirname,
  },
  experimental: {
    optimizePackageImports: ['lucide-react', '@radix-ui/react-icons'],
    // Raise the Next.js rewrite proxy body limit so audio uploads up to 50 MB
    // can pass through the /api/v1/* → backend rewrite without being killed
    // by Next.js's default ~4 MB body cap.
    serverActions: {
      bodySizeLimit: '52mb',
    },
  },
  // Raise the global HTTP body limit for ALL Next.js routes/handlers.
  // Default is 10MB — this was silently truncating multipart uploads above that.
  // See: https://nextjs.org/docs/app/api-reference/config/next-config-js/middlewareClientMaxBodySize
  middlewareClientMaxBodySize: 52 * 1024 * 1024, // 52 MB in bytes
  // ── Permissions-Policy header ────────────────────────────────────────────────
  // AUDIT-043-SEC FIX: Removed the duplicate headers() block that was setting
  // Permissions-Policy from next.config.js.
  //
  // This caused TWO Permissions-Policy headers to be delivered to the browser:
  //   1. next.config.js headers(): camera=*, microphone=*, display-capture=*
  //   2. frontend/src/proxy.ts:  camera=*, microphone=*, geolocation=()
  //
  // The canonical Permissions-Policy is now set exclusively in
  // frontend/src/proxy.ts so there is one authoritative source and
  // no risk of conflicting values accumulating across layers.
  //
  // The policy required by LiveKit (camera=*, microphone=*) is preserved there.
  // display-capture=* is included in proxy.ts if screen sharing is needed.
};

module.exports = nextConfig;
