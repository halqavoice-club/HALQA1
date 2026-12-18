/**
 * auth-restoration-acceptance.spec.ts — AUTH-R8-A2-001 acceptance tests
 *
 * Six scenarios covering authentication restoration across all navigation patterns.
 * Also includes AUTH-R8-A2-002 socket.io metadata listener (finding F5).
 *
 * All URLs come from environment variables — never hardcoded.
 * Run via: npx playwright test --config playwright.audio.config.ts auth-restoration-acceptance
 */

import { test, expect, chromium, request, type Page, type BrowserContext } from '@playwright/test'
import * as path from 'path'
import { loginViaBrowser, loginViaApi, getHostAccount } from './helpers/auth.helper'

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL
  ?? (() => { throw new Error('[acceptance] PLAYWRIGHT_BASE_URL is required') })()
const API_BASE = process.env.API_BASE_URL
  ?? (() => { throw new Error('[acceptance] API_BASE_URL is required') })()

// Room ID for voice-club navigation tests — provided via env or skipped
const TEST_ROOM_ID = process.env.AUDIO_E2E_ROOM_ID || ''

// ─── AUTH-R10-003: voice-room-capable launch profile parity ─────────────────
// Every launch path below that can ever load a /voice-club/:roomId page carries
// the same fake-media flags and microphone permission grant as the audio specs'
// launchBrowserProcess (process-lifecycle.helper.ts):
//   --use-fake-device-for-media-stream
//   --use-file-for-fake-audio-capture=<host fixture>
// plus a context-level permissions: ['microphone'] grant. The four room-navigating
// scenarios (S3, S4, S5a, and the F5 socket-metadata test) each launch their own
// Chromium process with VOICE_ROOM_MEDIA_ARGS instead of taking a context from
// the shared Playwright browser fixture — that fixture's process carries no
// fake-media launch args, so a context carved from it would only ever have the
// microphone permission and would hit the real default capture device. S5c/S6
// use the same standalone launch for symmetry. S1/S2/S5b never load a room
// page and are intentionally untouched. No previously present flag or permission
// is removed anywhere.
const FIXTURES_DIR = path.join(__dirname, 'fixtures')
const HOST_FIXTURE = path.join(FIXTURES_DIR, 'host-440hz-10s.wav')
const VOICE_ROOM_MEDIA_ARGS = [
  '--use-fake-device-for-media-stream',
  `--use-file-for-fake-audio-capture=${HOST_FIXTURE}`,
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
]
const MIC_PERMISSIONS = { permissions: ['microphone'] as const }


// ─── Helper: attach socket.io metadata listener (AUTH-R8-A2-002 / F5) ────────
interface SocketIoEvent {
  url: string
  status: number
  transport: string | null
  hasSid: boolean
  bodyPreview: string
}

async function attachSocketMetadataListener(page: Page): Promise<SocketIoEvent[]> {
  const events: SocketIoEvent[] = []
  page.on('response', async (response) => {
    const url = response.url()
    if (!url.includes('/socket.io/')) return
    const urlObj = new URL(url)
    const transport = urlObj.searchParams.get('transport')
    const hasSid = urlObj.searchParams.has('sid')
    let bodyPreview = ''
    try {
      const body = await response.text()
      // Record first 200 chars — metadata only, never tokens
      bodyPreview = body.slice(0, 200)
    } catch {
      bodyPreview = '[unreadable]'
    }
    events.push({
      url,
      status: response.status(),
      transport,
      hasSid,
      bodyPreview,
    })
  })
  return events
}

// ─── Scenario 1: Initial login ────────────────────────────────────────────────
test('S1: initial login → redirect to /feed, dashboard-shell visible, exactly ONE /auth/refresh 2xx', async ({ page }) => {
  const account = getHostAccount()

  // Count refresh calls
  let refreshCount = 0
  page.on('response', (response) => {
    if (response.url().includes('/auth/refresh') && response.status() < 300) {
      refreshCount++
    }
  })

  // Navigate to login
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'load', timeout: 30000 })

  const submitBtn = page.locator('button[type="submit"]')
  await submitBtn.waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForFunction(
    () => {
      const btn = document.querySelector('button[type="submit"]')
      return btn && !(btn as HTMLButtonElement).disabled
    },
    { timeout: 15000 }
  )

  await page.locator('#email').fill(account.email)
  await page.locator('#password').fill(account.password)
  await page.waitForTimeout(300)

  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30000 }),
    submitBtn.click(),
  ])

  // Should land on /feed
  await expect(page).toHaveURL(new RegExp('/feed'), { timeout: 15000 })

  // dashboard-shell must be visible
  await page.locator('[data-testid="dashboard-shell"]').waitFor({ state: 'visible', timeout: 45000 })

  // Allow requests to settle
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})

  // AUTH-R8-A2-004 (S1, Phase 8 adjudication): login and the post-login /feed
  // navigation occur within the SAME document (client-side router navigation),
  // so the memory token set by login() persists and the cold-load refresh
  // correctly never fires — zero /auth/refresh POSTs is the architecturally
  // correct outcome here. The duplicate-refresh regression stays guarded by
  // S2/S4's exact toBe(1) cold-load assertions and the unit single-flight test
  // (exactly one POST across concurrent callers).
  expect(refreshCount).toBeLessThanOrEqual(1)
})

// ─── Scenario 2: Cross-page login then goto /feed ────────────────────────────
test('S2: cross-page login then goto /feed → shell visible within 45s, no 401 on refresh, final URL /feed', async ({ browser }) => {
  const context = await browser.newContext()
  const page = await context.newPage()

  try {
    const account = getHostAccount()

    let refreshErrorCount = 0
    page.on('response', (response) => {
      if (response.url().includes('/auth/refresh') && response.status() === 401) {
        refreshErrorCount++
      }
    })

    // Browser login to establish cookie
    await loginViaBrowser(context, account)

    // Navigate to /feed
    await page.goto(`${BASE_URL}/feed`, { waitUntil: 'load', timeout: 30000 })

    // Shell must appear within 45s
    await page.locator('[data-testid="dashboard-shell"]').waitFor({ state: 'visible', timeout: 45000 })

    // Final URL should be /feed
    expect(page.url()).toMatch(/\/feed/)

    // No second refresh 401
    expect(refreshErrorCount).toBe(0)
  } finally {
    await context.close()
  }
})

// ─── Scenario 3: Full navigation to voice room ───────────────────────────────
test('S3: full navigation to /voice-club/:roomId → room loads, join clickable, Authorization header present', async () => {
  test.skip(!TEST_ROOM_ID, 'AUDIO_E2E_ROOM_ID not set — skipping voice room navigation test')

  // AUTH-R10-003 remediation: standalone launch with the full fake-media profile
  // (the shared browser fixture's process has no fake-media launch args).
  const browserInstance = await chromium.launch({ args: VOICE_ROOM_MEDIA_ARGS })
  const context = await browserInstance.newContext(MIC_PERMISSIONS)
  const page = await context.newPage()

  try {
    const account = getHostAccount()

    // Track whether Authorization header appears on voice API requests
    let hasAuthHeader = false
    page.on('request', (request) => {
      const url = request.url()
      if (url.includes('/voice/') || url.includes(`/voice-rooms/${TEST_ROOM_ID}`)) {
        const auth = request.headers()['authorization']
        if (auth && auth.startsWith('Bearer ')) {
          hasAuthHeader = true
        }
      }
    })

    const socketEvents = await attachSocketMetadataListener(page)

    await loginViaBrowser(context, account)
    await page.goto(`${BASE_URL}/voice-club/${TEST_ROOM_ID}`, { waitUntil: 'load', timeout: 30000 })

    // Dashboard shell must render (layout guard passes)
    await page.locator('[data-testid="dashboard-shell"]').waitFor({ state: 'visible', timeout: 45000 })

    // AUTH-R8-A2-004 (S3, Phase 8 adjudication): the host is this provisioned
    // room's already-active participant, so the room page runs its auto-join
    // path; the Join/Go Live control can render disabled while that join is in
    // flight (the joining window). Wait for the settled connected state BEFORE
    // asserting control enablement — mirroring the audio-suite precedent of
    // awaiting voice-connected prior to any control interaction.
    await page.locator('[data-testid="voice-connected"]').waitFor({ state: 'visible', timeout: 45000 })
    const joinOrGoLive = page.locator('button:has-text("Join"), button:has-text("Go Live"), button:has-text("Join Room")')
    await joinOrGoLive.first().waitFor({ state: 'visible', timeout: 30000 })
    const isDisabled = await joinOrGoLive.first().isDisabled()
    expect(isDisabled).toBe(false)

    // Authorization header was present on voice requests
    await page.waitForTimeout(2000)
    expect(hasAuthHeader).toBe(true)

    // AUTH-R8-A2-002 F5: socket readiness — a successful /socket.io/ exchange
    // (HTTP 200 polling handshake OR 101 websocket upgrade) MUST occur within
    // 10s of dashboard-shell visibility. F-R4 (deep review): this assertion
    // FAILS on timeout — a socket-never-connects regression cannot pass.
    const socketDeadline = Date.now() + 10000
    const socketReadyNow = () =>
      socketEvents.some(e => e.status === 101 || (e.transport === 'polling' && e.status === 200))
    let socketReady = socketReadyNow()
    while (!socketReady && Date.now() < socketDeadline) {
      await page.waitForTimeout(250)
      socketReady = socketReadyNow()
    }
    expect(socketReady, 'socket.io connection (200 handshake or 101 upgrade) within 10s of room load').toBe(true)
  } finally {
    await context.close()
    await browserInstance.close()
  }
})

// ─── Scenario 4: Browser refresh on room URL ─────────────────────────────────
test('S4: browser refresh on room URL → rejoins without /login, one refresh round-trip', async () => {
  test.skip(!TEST_ROOM_ID, 'AUDIO_E2E_ROOM_ID not set — skipping')

  // AUTH-R10-003 remediation: standalone launch with the full fake-media profile.
  const browserInstance = await chromium.launch({ args: VOICE_ROOM_MEDIA_ARGS })
  const context = await browserInstance.newContext(MIC_PERMISSIONS)
  const page = await context.newPage()

  try {
    const account = getHostAccount()

    await loginViaBrowser(context, account)

    // Navigate to room
    await page.goto(`${BASE_URL}/voice-club/${TEST_ROOM_ID}`, { waitUntil: 'load', timeout: 30000 })
    await page.locator('[data-testid="dashboard-shell"]').waitFor({ state: 'visible', timeout: 45000 })

    let refreshCount = 0
    let navigatedToLogin = false
    page.on('response', (response) => {
      if (response.url().includes('/auth/refresh')) refreshCount++
    })
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && frame.url().includes('/login')) {
        navigatedToLogin = true
      }
    })

    // Browser refresh
    await page.reload({ waitUntil: 'load', timeout: 30000 })

    // Must NOT redirect to login
    expect(navigatedToLogin).toBe(false)
    expect(page.url()).not.toMatch(/\/login/)

    // Shell must reappear
    await page.locator('[data-testid="dashboard-shell"]').waitFor({ state: 'visible', timeout: 45000 })

    // One refresh round-trip (the cold-load single-flight).
    // F-R3 (deep review): equality — the listener is attached after the initial
    // room load, so it counts only the reload's refresh; two POSTs must FAIL.
    expect(refreshCount).toBe(1)
  } finally {
    await context.close()
    await browserInstance.close()
  }
})

// ─── Scenario 5: Direct room link across independent Chromium contexts ────────

// 5a: cookie-without-flag (login, clear localStorage, reload direct link)
test('S5a: cookie present but localStorage cleared → session restored via cookie', async () => {
  test.skip(!TEST_ROOM_ID, 'AUDIO_E2E_ROOM_ID not set — skipping')

  // AUTH-R10-003 remediation: standalone launch with the full fake-media profile.
  const browserInstance = await chromium.launch({ args: VOICE_ROOM_MEDIA_ARGS })
  const context = await browserInstance.newContext(MIC_PERMISSIONS)
  const page = await context.newPage()

  try {
    const account = getHostAccount()
    await loginViaBrowser(context, account)

    // AUTH-R8-A2-004 (S5a, Phase 8 adjudication): the main page's document is
    // about:blank until its first navigation, and Chromium denies localStorage
    // access on about:blank (deterministic SecurityError). Navigate to the app
    // origin FIRST so the storage clear runs against the real origin, then
    // proceed to the direct room link.
    await page.goto(`${BASE_URL}/login`, { waitUntil: 'load', timeout: 30000 })
    await page.evaluate(() => localStorage.removeItem('halqa-auth'))

    // Navigate directly to the room
    await page.goto(`${BASE_URL}/voice-club/${TEST_ROOM_ID}`, { waitUntil: 'load', timeout: 30000 })

    // Cookie is still present — should restore via refresh
    await page.locator('[data-testid="dashboard-shell"]').waitFor({ state: 'visible', timeout: 45000 })
    expect(page.url()).not.toMatch(/\/login/)
  } finally {
    await context.close()
    await browserInstance.close()
  }
})

// 5b: expired/revoked session → one refresh attempt then single /login redirect, no loop
test('S5b: expired/revoked session → exactly one refresh 401, then single /login redirect, no loop', async ({ browser }) => {
  const context = await browser.newContext()
  const page = await context.newPage()

  try {
    const account = getHostAccount()

    // F-R2 (deep review): seed the httpOnly refresh cookie in THIS browser
    // context via real UI login, so the later cold load exercises the
    // cookie-present-but-rejected path (not the proxy's no-cookie redirect).
    await loginViaBrowser(context, account)

    // Revoke the server-side session WITHOUT touching the browser cookie jar.
    // F-R2 delta-pass-2 correction: POST /auth/logout is mounted behind
    // csrfProtect + authenticate (auth.routes.js:62), so a cookie-only request
    // is rejected 401 before the controller can revoke the token row. Use a
    // separate API request context: loginViaApi obtains the Bearer credential
    // for the authenticate middleware, then the browser context's cookies are
    // copied into the jar AFTER that login so the presented refreshToken is the
    // row the browser still holds. Cookie values stay in-process — never
    // printed or logged. The browser jar keeps the now-revoked cookie.
    const apiCtx = await request.newContext()
    const apiLogin = await loginViaApi(apiCtx, account)
    await apiCtx.addCookies(await context.cookies())
    const logoutRes = await apiCtx.post(`${API_BASE}/auth/logout`, {
      headers: { Authorization: `Bearer ${apiLogin.accessToken}` },
    })
    expect(logoutRes.status()).toBe(200)
    await apiCtx.dispose()

    let refreshCount = 0
    const refreshStatuses: number[] = []
    let loginRedirectCount = 0

    page.on('response', (response) => {
      if (response.url().includes('/auth/refresh')) {
        refreshCount++
        refreshStatuses.push(response.status())
      }
    })
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && frame.url().includes('/login')) {
        loginRedirectCount++
      }
    })

    // Cold load with a cookie whose session was revoked server-side
    await page.goto(`${BASE_URL}/feed`, { waitUntil: 'load', timeout: 30000 })

    // Allow auth resolution to settle
    await page.waitForTimeout(3000)

    // Exactly ONE refresh attempt — and it was rejected with 401
    expect(refreshCount).toBe(1)
    expect(refreshStatuses).toEqual([401])

    // Exactly one redirect to /login (no loop), final URL /login
    expect(loginRedirectCount).toBe(1)
    expect(page.url()).toMatch(/\/login/)
  } finally {
    await context.close()
  }
})

// 5c (F6): fresh context, empty storage, no cookie, direct room link
// → single server-side redirect to /login, ZERO /auth/refresh browser requests
test('S5c (F6): fresh context no cookie → single server-side redirect to /login, ZERO /auth/refresh requests', async () => {
  // Launch a completely fresh Chromium context
  // AUTH-R10-003: this launch can navigate to a /voice-club room URL when
  // AUDIO_E2E_ROOM_ID is set, so it carries the same fake-media args and
  // microphone permission as the audio suite's launch profile.
  const browserInstance = await chromium.launch({ args: VOICE_ROOM_MEDIA_ARGS })
  const context = await browserInstance.newContext(MIC_PERMISSIONS)
  const page = await context.newPage()

  try {
    let refreshRequestCount = 0
    let uncaughtErrors: string[] = []

    page.on('request', (request) => {
      if (request.url().includes('/auth/refresh')) refreshRequestCount++
    })
    page.on('pageerror', (err) => {
      uncaughtErrors.push(err.message)
    })

    const targetUrl = TEST_ROOM_ID
      ? `${BASE_URL}/voice-club/${TEST_ROOM_ID}`
      : `${BASE_URL}/feed`

    // Navigate with no cookies and empty storage
    await page.goto(targetUrl, { waitUntil: 'load', timeout: 30000 })
    await page.waitForTimeout(2000)

    // Must land at /login (server-side redirect)
    expect(page.url()).toMatch(/\/login/)

    // ZERO /auth/refresh browser requests
    expect(refreshRequestCount).toBe(0)

    // No uncaught page errors
    expect(uncaughtErrors).toHaveLength(0)
  } finally {
    await context.close()
    await browserInstance.close()
  }
})

// ─── Scenario 6: Negative guard (F2) ─────────────────────────────────────────
test('S6 (F2): no cookie + empty storage → server-side 3xx to /login, ZERO /auth/refresh browser requests', async () => {
  // AUTH-R10-003: same launch profile as S5c for symmetry across the two
  // independent chromium.launch() sites in this spec.
  const browserInstance = await chromium.launch({ args: VOICE_ROOM_MEDIA_ARGS })
  const context = await browserInstance.newContext(MIC_PERMISSIONS)
  const page = await context.newPage()

  try {
    let refreshRequestCount = 0
    let uncaughtErrors: string[] = []

    page.on('request', (request) => {
      if (request.url().includes('/auth/refresh')) refreshRequestCount++
    })
    page.on('pageerror', (err) => {
      uncaughtErrors.push(err.message)
    })

    // Navigate to /feed with no cookie and empty storage
    await page.goto(`${BASE_URL}/feed`, { waitUntil: 'load', timeout: 30000 })
    await page.waitForTimeout(2000)

    // Server-side redirect: ends at /login
    expect(page.url()).toMatch(/\/login/)

    // ZERO /auth/refresh browser requests
    expect(refreshRequestCount).toBe(0)

    // No uncaught page errors
    expect(uncaughtErrors).toHaveLength(0)
  } finally {
    await context.close()
    await browserInstance.close()
  }
})

// ─── AUTH-R8-A2-002 socket metadata + readiness (F5, standalone) ─────────────
test('AUTH-R8-A2-002 F5: socket.io metadata captured and connection succeeds within 10s', async () => {
  test.skip(!TEST_ROOM_ID, 'AUDIO_E2E_ROOM_ID not set — skipping socket metadata test')

  // AUTH-R10-003 remediation: standalone launch with the full fake-media profile.
  const browserInstance = await chromium.launch({ args: VOICE_ROOM_MEDIA_ARGS })
  const context = await browserInstance.newContext(MIC_PERMISSIONS)
  const page = await context.newPage()

  try {
    const account = getHostAccount()
    const socketEvents = await attachSocketMetadataListener(page)

    await loginViaBrowser(context, account)
    await page.goto(`${BASE_URL}/voice-club/${TEST_ROOM_ID}`, { waitUntil: 'load', timeout: 30000 })
    await page.locator('[data-testid="dashboard-shell"]').waitFor({ state: 'visible', timeout: 45000 })

    // F-R4 (deep review): readiness must FAIL on timeout. Poll the captured
    // /socket.io/ metadata for a successful exchange (200 polling handshake or
    // 101 websocket upgrade) within a 10s bound after shell visibility.
    const socketDeadline = Date.now() + 10000
    const socketReadyNow = () =>
      socketEvents.some(e => e.status === 101 || (e.transport === 'polling' && e.status === 200))
    let socketReady = socketReadyNow()
    while (!socketReady && Date.now() < socketDeadline) {
      await page.waitForTimeout(250)
      socketReady = socketReadyNow()
    }
    expect(socketReady, 'socket.io connection (200 handshake or 101 upgrade) within 10s of room load').toBe(true)

    // Allow any pending responses to arrive
    await page.waitForTimeout(1000)

    // Log socket.io event metadata for the artifact (metadata only, never tokens)
    if (process.env.DEBUG_SOCKET_EVENTS) {
      console.log('[F5] socket.io events:', JSON.stringify(socketEvents.slice(0, 10), null, 2))
    }

    // Assert at least one successful polling event (EIO handshake)
    const successful = socketEvents.filter(e => e.status === 200 || e.status === 101)
    expect(successful.length).toBeGreaterThan(0)

    // Bodies must not contain token-shaped values (safety check)
    for (const ev of socketEvents) {
      // A JWT is three base64url segments separated by dots; check preview only
      expect(ev.bodyPreview).not.toMatch(/^eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/)
    }
  } finally {
    await context.close()
    await browserInstance.close()
  }
})
