/**
 * api.interceptor.test.ts — AUTH-R8-A2-001 unit tests
 *
 * Tests the 401 response interceptor logic in api.ts by exercising the
 * interceptor rejection handler directly (captured when api.ts registers it)
 * rather than via a full HTTP round-trip, which avoids requiring
 * axios-mock-adapter (not installed in this repo).
 *
 * Covers:
 * 1. Interceptor triggers exactly one store refreshToken() on a 401 from a protected route
 * 2. After successful refresh, replays original request with new Authorization header
 * 3. Never recurses: a 401 from /auth/refresh does not trigger another refresh call
 */

// ─── Mock the stores that api.ts lazy-requires ───────────────────────────────
const mockRefreshToken = jest.fn()
const mockGetAccessToken = jest.fn()
const mockLogout = jest.fn()

jest.mock('@/store/auth.store', () => ({
  useAuthStore: {
    getState: () => ({
      refreshToken: mockRefreshToken,
      getAccessToken: mockGetAccessToken,
      logout: mockLogout,
    }),
  },
}))

jest.mock('@/store/school.store', () => ({
  useSchoolStore: {
    getState: () => ({ activeSchoolId: null }),
  },
}))

// ─── Mock axios — everything lives inside the factory ───────────────────────
// jest.mock factories are hoisted above all imports/consts by babel-jest, so
// the fake axios instance must be constructed INSIDE the factory and exported
// through globalThis for the test body to access.
jest.mock('axios', () => {
  // The fake api instance doubles as the replay target: api(originalRequest)
  const fakeApi: any = jest.fn().mockResolvedValue({ status: 200, data: { data: 'replayed' } })
  fakeApi.defaults = { headers: { common: {} } }
  fakeApi.post = jest.fn()
  fakeApi.get = jest.fn()
  fakeApi.interceptors = {
    request: { use: jest.fn() },
    response: {
      use: jest.fn((_onFulfilled: any, onRejected: any) => {
        // Capture the 401 rejection handler that api.ts registers
        ;(globalThis as any).__apiInterceptorHandler = onRejected
      }),
    },
  }

  const axiosMock = {
    create: jest.fn(() => fakeApi),
    defaults: { headers: { common: {} } },
  }

  ;(globalThis as any).__fakeApi = fakeApi
  ;(globalThis as any).__axiosCreateMock = axiosMock.create

  return {
    __esModule: true,
    default: axiosMock,
    create: axiosMock.create,
  }
})

// Import api.ts AFTER mocks so it wires its interceptors onto our fake instance
import '@/lib/api'

// Retrieve the hoisted-factory artifacts
const fakeApi: any = (globalThis as any).__fakeApi
const interceptorHandler: ((error: any) => Promise<any>) | null =
  (globalThis as any).__apiInterceptorHandler ?? null

// ─── Helpers ─────────────────────────────────────────────────────────────────
function makeAxiosError(status: number, url: string, retried = false) {
  const config: any = { url, _retry: retried, headers: {} }
  const response = { status, data: { message: 'error' } }
  const err: any = new Error(`Request failed with status ${status}`)
  err.config = config
  err.response = response
  err.isAxiosError = true
  return err
}

// ─── Tests ───────────────────────────────────────────────────────────────────
describe('api.ts — 401 response interceptor', () => {
  beforeEach(() => {
    mockRefreshToken.mockReset()
    mockGetAccessToken.mockReset()
    mockLogout.mockReset()
    fakeApi.mockClear()
    fakeApi.mockResolvedValue({ status: 200, data: { data: 'replayed' } })
  })

  it('registers the 401 rejection handler (interceptor wired)', () => {
    expect(interceptorHandler).not.toBeNull()
    expect(typeof interceptorHandler).toBe('function')
  })

  it('triggers exactly one refreshToken() call on a 401 from a protected route', async () => {
    mockRefreshToken.mockResolvedValue(true)
    mockGetAccessToken.mockReturnValue('new-token-123')

    const err = makeAxiosError(401, '/protected')
    await interceptorHandler!(err)

    expect(mockRefreshToken).toHaveBeenCalledTimes(1)
  })

  it('replays original request with new Authorization header after successful refresh', async () => {
    mockRefreshToken.mockResolvedValue(true)
    mockGetAccessToken.mockReturnValue('fresh-token-456')
    fakeApi.mockResolvedValueOnce({ status: 200, data: { data: 'value' } })

    const err = makeAxiosError(401, '/resource')
    const result = await interceptorHandler!(err)

    // The replay call api(originalRequest) must have happened exactly once
    expect(fakeApi).toHaveBeenCalledTimes(1)
    // And the replayed config must carry the fresh Bearer token
    const replayedConfig = fakeApi.mock.calls[0][0]
    expect(replayedConfig.headers.Authorization).toBe('Bearer fresh-token-456')
    expect(result).toEqual({ status: 200, data: { data: 'value' } })
  })

  it('calls logout() when refreshToken() returns false', async () => {
    mockRefreshToken.mockResolvedValue(false)
    mockGetAccessToken.mockReturnValue(null)

    const err = makeAxiosError(401, '/protected')
    await expect(interceptorHandler!(err)).rejects.toBeDefined()

    expect(mockRefreshToken).toHaveBeenCalledTimes(1)
    expect(mockLogout).toHaveBeenCalledTimes(1)
  })

  it('does NOT trigger refreshToken() on a 401 from /auth/refresh (no recursion)', async () => {
    const err = makeAxiosError(401, '/auth/refresh')
    await expect(interceptorHandler!(err)).rejects.toBeDefined()

    expect(mockRefreshToken).not.toHaveBeenCalled()
  })

  it('does NOT retry a request that already has _retry=true', async () => {
    const err = makeAxiosError(401, '/protected', true /* retried */)
    await expect(interceptorHandler!(err)).rejects.toBeDefined()

    expect(mockRefreshToken).not.toHaveBeenCalled()
    expect(fakeApi).not.toHaveBeenCalled()
  })

  it('passes through non-401 errors without calling refreshToken()', async () => {
    const err = makeAxiosError(500, '/server-error')
    await expect(interceptorHandler!(err)).rejects.toBeDefined()

    expect(mockRefreshToken).not.toHaveBeenCalled()
    expect(fakeApi).not.toHaveBeenCalled()
  })
})
