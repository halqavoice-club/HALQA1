/**
 * Streaming audio upload proxy
 * ─────────────────────────────────────────────────────────────────────────────
 * Next.js rewrites buffer the entire multipart body before forwarding it,
 * imposing an effective ~10 MB ceiling regardless of serverActions.bodySizeLimit.
 * This API route reads the body as an ArrayBuffer (no Next.js body-parser limit
 * applies to App Router route handlers) then forwards it to the backend via
 * Node.js http.request, bypassing fetch's duplex streaming limitations.
 *
 * The 50 MB multer limit on the backend is the only effective ceiling.
 */

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const fetchCache = 'force-no-store'

import http from 'http'
import https from 'https'

const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:5000'

export async function POST(request: Request) {
  try {
    // Read the full body as ArrayBuffer — no body-parser limit applies to App Router route handlers
    const bodyBuffer = Buffer.from(await request.arrayBuffer())

    const authHeader  = request.headers.get('authorization') || ''
    const schoolId    = request.headers.get('x-school-id')   || ''
    const contentType = request.headers.get('content-type')  || ''
    const claimedLen  = Number(request.headers.get('content-length') || '0')

    // Log for diagnostics — remove after confirmed working
    console.log(`[upload-proxy] received body=${bodyBuffer.length} bytes, claimed=${claimedLen} bytes`)

    if (claimedLen > 0 && bodyBuffer.length < claimedLen * 0.9) {
      console.error(`[upload-proxy] body truncated: got ${bodyBuffer.length} of ${claimedLen} bytes`)
      return Response.json(
        { success: false, message: `Upload body was truncated by the proxy layer (${bodyBuffer.length} of ${claimedLen} bytes received). Try uploading directly.` },
        { status: 413 }
      )
    }

    // Forward to backend via Node.js http module (no fetch size limits)
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const url = new URL('/api/v1/audio/lessons', BACKEND_URL)
      const lib = url.protocol === 'https:' ? https : http

      const reqHeaders: Record<string, string> = {
        'content-type':   contentType,
        'content-length': String(bodyBuffer.length),
      }
      if (authHeader) reqHeaders['authorization'] = authHeader
      if (schoolId)   reqHeaders['x-school-id']   = schoolId

      const req = lib.request({
        hostname: url.hostname,
        port:     url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
        path:     url.pathname,
        method:   'POST',
        headers:  reqHeaders,
      }, res => {
        let body = ''
        res.on('data', (chunk: Buffer) => { body += chunk.toString() })
        res.on('end', () => resolve({ status: res.statusCode ?? 500, body }))
      })

      req.on('error', reject)
      req.write(bodyBuffer)
      req.end()
    })

    return new Response(result.body, {
      status: result.status,
      headers: { 'content-type': 'application/json' },
    })
  } catch (err: any) {
    console.error('[upload-proxy] Error:', err.message)
    return Response.json(
      { success: false, message: 'Upload proxy error: ' + err.message },
      { status: 502 }
    )
  }
}
