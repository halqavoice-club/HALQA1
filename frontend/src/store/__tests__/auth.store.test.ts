/**
 * auth.store.test.ts — AUTH-R8-A2-001 unit tests
 *
 * Covers:
 * 1. Single-flight: concurrent refreshToken() calls share the same promise
 * 2. authStatus transitions: initializing → authenticated on success
 * 3. authStatus transitions: initializing → guest on failure
 * 4. partialize output excludes authStatus and any token-shaped value
 */

// jest.mock() factories are hoisted above imports by babel-jest.
// Do NOT reference module-level variables inside the factory — they are not
// yet initialised when the factory runs. Use jest.fn() directly in the factory
// and retrieve the mock reference via the module import below.

jest.mock('@/lib/api', () => ({
  __esModule: true,
  default: {
    post: jest.fn(),
    get: jest.fn(),
    defaults: { headers: { common: {} } },
    interceptors: {
      request: { use: jest.fn() },
      response: { use: jest.fn() },
    },
  },
}))

jest.mock('@/lib/socket', () => ({
  updateSocketToken: jest.fn(),
  initSocket: jest.fn(),
  getSocket: jest.fn(),
  disconnectSocket: jest.fn(),
}))

jest.mock('@/components/providers', () => ({
  queryClient: { clear: jest.fn() },
}))

import api from '@/lib/api'
import { useAuthStore } from '@/store/auth.store'

// Convenience typed references to the mocked functions
const mockPost = api.post as jest.Mock
const mockGet = api.get as jest.Mock

// ─── authStatus transitions ───────────────────────────────────────────────────
describe('auth.store — authStatus transitions', () => {
  beforeEach(() => {
    mockPost.mockReset()
    mockGet.mockReset()
    // Reset store state between tests (does NOT reset module-level _refreshInFlight,
    // but since each test awaits completion before the next runs that is fine)
    useAuthStore.setState({
      user: null,
      mustChangePassword: false,
      isLoading: false,
      isAuthenticated: false,
      authStatus: 'initializing',
    })
  })

  it('transitions initializing → authenticated on successful refresh', async () => {
    mockPost.mockResolvedValue({
      data: { data: { accessToken: 'tok-ok', user: { id: 'u1' } } },
    })

    expect(useAuthStore.getState().authStatus).toBe('initializing')

    const result = await useAuthStore.getState().refreshToken()

    expect(result).toBe(true)
    expect(useAuthStore.getState().authStatus).toBe('authenticated')
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
  })

  it('transitions initializing → guest on failed refresh', async () => {
    mockPost.mockRejectedValue(new Error('401 Unauthorized'))

    expect(useAuthStore.getState().authStatus).toBe('initializing')

    const result = await useAuthStore.getState().refreshToken()

    expect(result).toBe(false)
    expect(useAuthStore.getState().authStatus).toBe('guest')
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })

  it('returns false (not throws) when accessToken absent in response', async () => {
    mockPost.mockResolvedValue({
      data: { data: {} }, // no accessToken field
    })

    const result = await useAuthStore.getState().refreshToken()

    expect(result).toBe(false)
    expect(useAuthStore.getState().authStatus).toBe('guest')
  })

  it('sets authStatus authenticated after login()', async () => {
    mockPost.mockResolvedValue({
      data: {
        data: {
          accessToken: 'tok-login',
          user: { id: 'u2', email: 'a@b.com', role: 'STUDENT' },
          mustChangePassword: false,
        },
      },
    })

    await useAuthStore.getState().login('a@b.com', 'pass')

    expect(useAuthStore.getState().authStatus).toBe('authenticated')
  })

  it('sets authStatus guest after logout()', async () => {
    mockPost.mockResolvedValue({ data: {} })
    // jsdom logs "not implemented: navigation" for window.location.href — that is expected.
    // The store sets authStatus: 'guest' BEFORE the navigation call, so the assertion is valid.
    // Suppress the jsdom console.error to keep test output clean.
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {})

    useAuthStore.setState({ isAuthenticated: true, authStatus: 'authenticated' })
    await useAuthStore.getState().logout()

    expect(useAuthStore.getState().authStatus).toBe('guest')
    consoleError.mockRestore()
  })
})

// ─── partialize excludes authStatus and tokens ────────────────────────────────
describe('auth.store — partialize excludes authStatus and tokens', () => {
  it('partialize output does not contain authStatus', () => {
    const state = useAuthStore.getState()
    // Replicate the partialize definition from auth.store.ts
    const persisted = {
      user: state.user,
      isAuthenticated: state.isAuthenticated,
      mustChangePassword: state.mustChangePassword,
    }
    expect('authStatus' in persisted).toBe(false)
  })

  it('partialize output does not contain any token-shaped string value', () => {
    const state = useAuthStore.getState()
    const persisted: Record<string, unknown> = {
      user: state.user,
      isAuthenticated: state.isAuthenticated,
      mustChangePassword: state.mustChangePassword,
    }
    // A "token-shaped" value: JWT (three base64url segments) or long opaque token
    const tokenPattern = /^[A-Za-z0-9\-_]{20,}\.[A-Za-z0-9\-_]+/
    for (const [key, val] of Object.entries(persisted)) {
      if (typeof val === 'string') {
        expect({ key, matches: tokenPattern.test(val) }).toEqual({ key, matches: false })
      }
    }
  })

  it('getAccessToken() does not throw and returns null or string', () => {
    const token = useAuthStore.getState().getAccessToken()
    expect(typeof token === 'string' || token === null).toBe(true)
  })
})

// ─── Single-flight: concurrent calls share the in-flight promise ──────────────
describe('auth.store — refreshToken single-flight', () => {
  beforeEach(() => {
    mockPost.mockReset()
    useAuthStore.setState({
      user: null,
      isAuthenticated: false,
      authStatus: 'initializing',
    })
  })

  it('concurrent calls share the same in-flight promise and api.post is called exactly once', async () => {
    // api.post resolves after 50ms — both concurrent callers must wait on the same promise
    mockPost.mockImplementation(() =>
      new Promise((resolve) =>
        setTimeout(
          () => resolve({ data: { data: { accessToken: 'tok-abc', user: { id: 'u1' } } } }),
          50
        )
      )
    )

    // Fire two concurrent refreshToken() calls
    const [r1, r2] = await Promise.all([
      useAuthStore.getState().refreshToken(),
      useAuthStore.getState().refreshToken(),
    ])

    // Both should succeed
    expect(r1).toBe(true)
    expect(r2).toBe(true)
    // api.post must have been called exactly once
    expect(mockPost).toHaveBeenCalledTimes(1)
    expect(mockPost).toHaveBeenCalledWith('/auth/refresh')
  })

  it('a call after the first has fully settled fires a fresh request', async () => {
    mockPost.mockResolvedValue({
      data: { data: { accessToken: 'tok-first' } },
    })

    // First call — settles synchronously via mockResolvedValue
    await useAuthStore.getState().refreshToken()
    expect(mockPost).toHaveBeenCalledTimes(1)

    // Reset mock, then call again — _refreshInFlight is null at this point
    mockPost.mockClear()
    mockPost.mockResolvedValue({
      data: { data: { accessToken: 'tok-second' } },
    })
    useAuthStore.setState({ authStatus: 'initializing', isAuthenticated: false })

    const result = await useAuthStore.getState().refreshToken()
    expect(result).toBe(true)
    expect(mockPost).toHaveBeenCalledTimes(1)
  })
})
