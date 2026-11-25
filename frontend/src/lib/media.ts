/**
 * media.ts — Shared utility for resolving media/upload URLs
 *
 * Local dev:  files are served from backend at http://localhost:5000/uploads/...
 * Production: files are served from Cloudflare R2 CDN (full https:// URL)
 *
 * Rule: if the stored URL starts with '/', prepend the backend origin.
 *       Otherwise return as-is (already a full URL).
 *
 * IMPORTANT: NEXT_PUBLIC_API_URL must be an absolute URL (e.g. http://localhost:5000/api/v1).
 * If it is set to a relative path like '/api/v1', BACKEND_ORIGIN would resolve to '' and
 * all media URLs would point to the Next.js server (wrong host) causing 404s.
 * As a safety net we fall back to NEXT_PUBLIC_SOCKET_URL which is always absolute.
 */

function resolveBackendOrigin(): string {
  const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000/api/v1'
  // If NEXT_PUBLIC_API_URL is a relative path, it cannot be used as the media origin.
  // Fall back to NEXT_PUBLIC_SOCKET_URL (always absolute) or the default backend URL.
  if (apiUrl.startsWith('/')) {
    const socketUrl = process.env.NEXT_PUBLIC_SOCKET_URL || 'http://localhost:5000'
    return socketUrl.replace(/\/$/, '')
  }
  return apiUrl
    .replace(/\/api\/v\d+\/?$/, '')
    .replace(/\/api\/?$/, '')
    .replace(/\/$/, '')
}

const BACKEND_ORIGIN = resolveBackendOrigin()

/**
 * Resolve a stored media URL to a fully-qualified URL safe for <img src> or <video src>.
 *
 * @param url  - The URL stored in the database (e.g. '/uploads/media/uuid.png'
 *               or 'https://cdn.example.com/uuid.png')
 * @returns    A fully-qualified URL string, or empty string if url is falsy.
 */
export function resolveMediaUrl(url: string | null | undefined): string {
  if (!url) return ''
  if (url.startsWith('/')) return `${BACKEND_ORIGIN}${url}`
  return url
}
