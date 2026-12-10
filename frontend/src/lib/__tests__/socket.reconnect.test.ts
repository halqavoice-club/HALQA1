/**
 * Tests for FIX-2: frontend socket reconnect guards.
 * DISC-002: reconnectionAttempts cap + connect_error token-refresh guard +
 *           updateSocketToken active-socket fix.
 *
 * Also includes D8-A-01 regression tests (T1–T4): hard-reload socket init,
 * SPA double-init guard, refreshToken failure, and logout teardown regression.
 */

// ── socket.io-client mock ─────────────────────────────────────────────────────
const mockSocket = {
  connected: false,
  active: false,
  id: 'test-socket-id',
  auth: {} as Record<string, unknown>,
  on: jest.fn(),
  off: jest.fn(),
  emit: jest.fn(),
  connect: jest.fn(),
  disconnect: jest.fn(),
  removeAllListeners: jest.fn(),
  io: { engine: { transport: { name: 'polling' } } },
}

const mockIo = jest.fn(() => mockSocket)
jest.mock('socket.io-client', () => ({ io: mockIo }))

// ── auth store mock ───────────────────────────────────────────────────────────
// Supports both useAuthStore.getState() (used by ClientOnly and socket.ts)
// and useAuthStore() as a React hook (used by Providers).
//
// jest.mock factories are hoisted above const/let declarations, so we cannot
// close over const variables from this module in the factory body. Instead,
// the factory returns a module whose functions delegate to a shared state
// object that is populated after hoisting completes.
const _authMockState = {
  isAuthenticated: false,
  refreshToken: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
  getAccessToken: jest.fn<string | null, []>().mockReturnValue(null),
  persistRehydrate: jest.fn(),
}

// Convenience aliases used throughout the test file
const mockRefreshToken = _authMockState.refreshToken
const mockGetAccessToken = _authMockState.getAccessToken
const mockPersistRehydrate = _authMockState.persistRehydrate

jest.mock('@/store/auth.store', () => ({
  useAuthStore: Object.assign(
    // Hook usage: Providers calls useAuthStore() to get { isAuthenticated, getAccessToken }
    () => ({
      isAuthenticated: _authMockState.isAuthenticated,
      getAccessToken: _authMockState.getAccessToken,
    }),
    {
      // Static method usage: ClientOnly calls useAuthStore.getState()
      getState: () => ({
        isAuthenticated: _authMockState.isAuthenticated,
        refreshToken: _authMockState.refreshToken,
        getAccessToken: _authMockState.getAccessToken,
      }),
      persist: { rehydrate: () => _authMockState.persistRehydrate() },
    },
  ),
}))

// ── @/lib/socket mock (for component-level D8-A-01 tests) ────────────────────
// The existing FIX-2 tests use require('@/lib/socket') directly (not via this
// mock). The D8-A-01 component tests (T1–T4) need to spy on initSocket,
// getSocket, and disconnectSocket as imported by ClientOnly and Providers.
// We use jest.mock at module level so it applies to all tests in this file.
//
// Same hoisting constraint as _authMockState: the factory body cannot close
// over const/let variables declared outside it. Delegate via a shared object.
const _socketMockState = {
  initSocket: jest.fn(),
  getSocket: jest.fn().mockReturnValue(null),
  disconnectSocket: jest.fn(),
  updateSocketToken: jest.fn(),
}

// Convenience aliases used throughout the test file
const mockInitSocket = _socketMockState.initSocket
const mockGetSocket = _socketMockState.getSocket
const mockDisconnectSocket = _socketMockState.disconnectSocket

jest.mock('@/lib/socket', () => ({
  // FIX-2 tests call jest.resetModules() then require('@/lib/socket') directly,
  // which bypasses this mock and loads the real module. No conflict.
  initSocket: (...args: unknown[]) => _socketMockState.initSocket(...args),
  getSocket: () => _socketMockState.getSocket(),
  disconnectSocket: () => _socketMockState.disconnectSocket(),
  updateSocketToken: (...args: unknown[]) => _socketMockState.updateSocketToken(...args),
  joinClass: jest.fn(),
  leaveClass: jest.fn(),
}))

// ── Additional mocks required by Providers ────────────────────────────────────
jest.mock('@tanstack/react-query', () => ({
  QueryClient: jest.fn(() => ({})),
  QueryClientProvider: ({ children }: { children: React.ReactNode }) => children,
}))
jest.mock('@/store/theme.store', () => ({
  useThemeStore: () => ({ theme: 'light', language: 'en' }),
  applyTheme: jest.fn(),
  applyLanguage: jest.fn(),
}))
jest.mock('@/hooks/useSocket', () => ({
  useSocketEvents: jest.fn(),
}))
jest.mock('@/lib/analytics', () => ({
  analytics: { initialize: jest.fn() },
}))

// ── Helpers ───────────────────────────────────────────────────────────────────
function resetMocks() {
  jest.resetModules()
  // FIX-2 tests require the real @/lib/socket module (not the component-test
  // mock above). After resetModules the mock registry entry still exists, so
  // explicitly unmock it here so the subsequent require() returns the real module.
  jest.unmock('@/lib/socket')
  mockIo.mockClear()
  mockRefreshToken.mockClear()
  mockSocket.connected = false
  mockSocket.active = false
  mockSocket.auth = {}
  mockSocket.on.mockClear()
  mockSocket.off.mockClear()
  mockSocket.connect.mockClear()
  mockSocket.disconnect.mockClear()
  mockSocket.removeAllListeners.mockClear()
}

// Helper: get the registered handler for a given event from mock socket.on calls
function getHandler(eventName: string): ((...args: any[]) => void) | undefined {
  const call = (mockSocket.on as jest.Mock).mock.calls.find(
    ([evt]: [string]) => evt === eventName
  )
  return call?.[1]
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('FIX-2: reconnectionAttempts is 15', () => {
  test('io() is called with reconnectionAttempts: 15', () => {
    resetMocks()
    const { initSocket } = require('@/lib/socket')
    initSocket('test-token')
    expect(mockIo).toHaveBeenCalledTimes(1)
    const options = (mockIo as jest.Mock).mock.calls[0][1]
    expect(options.reconnectionAttempts).toBe(15)
  })
})

describe('FIX-2: connect_error handler triggers refreshToken on token errors', () => {
  test('connect_error with "Token expired" triggers refreshToken() once', async () => {
    resetMocks()
    const { initSocket } = require('@/lib/socket')
    initSocket('test-token')
    const handler = getHandler('connect_error')
    expect(handler).toBeDefined()
    handler!(new Error('Token expired'))
    // refreshToken is async — wait for microtask queue
    await Promise.resolve()
    expect(mockRefreshToken).toHaveBeenCalledTimes(1)
  })

  test('connect_error with "Invalid token" triggers refreshToken() once', async () => {
    resetMocks()
    const { initSocket } = require('@/lib/socket')
    initSocket('test-token')
    const handler = getHandler('connect_error')
    handler!(new Error('Invalid token'))
    await Promise.resolve()
    expect(mockRefreshToken).toHaveBeenCalledTimes(1)
  })

  test('rapid-fire connect_error calls refreshToken() only once (isRefreshingForSocket guard)', async () => {
    resetMocks()
    // Make refreshToken never resolve so guard stays true
    mockRefreshToken.mockImplementation(() => new Promise(() => {}))
    const { initSocket } = require('@/lib/socket')
    initSocket('test-token')
    const handler = getHandler('connect_error')
    handler!(new Error('Token expired'))
    handler!(new Error('Token expired'))
    handler!(new Error('Token expired'))
    handler!(new Error('Token expired'))
    handler!(new Error('Token expired'))
    await Promise.resolve()
    expect(mockRefreshToken).toHaveBeenCalledTimes(1)
  })

  test('non-token connect_error does NOT trigger refreshToken()', async () => {
    resetMocks()
    const { initSocket } = require('@/lib/socket')
    initSocket('test-token')
    const handler = getHandler('connect_error')
    handler!(new Error('xhr poll error'))
    await Promise.resolve()
    expect(mockRefreshToken).not.toHaveBeenCalled()
  })
})

describe('FIX-2: updateSocketToken handles active-but-not-connected socket', () => {
  test('when socket.active=true and connected=false: calls disconnect() then connect()', () => {
    resetMocks()
    const { initSocket, updateSocketToken } = require('@/lib/socket')
    initSocket('old-token')
    mockSocket.active = true
    mockSocket.connected = false
    updateSocketToken('new-token')
    expect(mockSocket.disconnect).toHaveBeenCalledTimes(1)
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
    expect(mockSocket.auth).toEqual({ token: 'new-token' })
  })

  test('when socket.connected=false and active=false: calls connect() only (no disconnect)', () => {
    resetMocks()
    const { initSocket, updateSocketToken } = require('@/lib/socket')
    initSocket('old-token')
    mockSocket.active = false
    mockSocket.connected = false
    updateSocketToken('new-token')
    expect(mockSocket.disconnect).not.toHaveBeenCalled()
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })

  test('when socket.connected=true: updates auth but does not disconnect or reconnect', () => {
    resetMocks()
    const { initSocket, updateSocketToken } = require('@/lib/socket')
    initSocket('old-token')
    mockSocket.connected = true
    mockSocket.active = true
    updateSocketToken('new-token')
    expect(mockSocket.disconnect).not.toHaveBeenCalled()
    expect(mockSocket.connect).not.toHaveBeenCalled()
    expect(mockSocket.auth).toEqual({ token: 'new-token' })
  })
})

// ── D8-A-01 regression tests ──────────────────────────────────────────────────
// These tests cover the hard-reload socket initialization defect:
// on a hard reload isAuthenticated is restored to true by Zustand rehydration
// before the access token is in memory. The Providers socket effect fires with
// accessToken=null and skips initSocket(). ClientOnly's post-refresh code path
// (the fix) must call initSocket() with the fresh token.
//
// Components under test:
//   ClientOnly  →  frontend/src/components/client-only.tsx
//   Providers   →  frontend/src/components/providers.tsx
// Mocks used:
//   @/lib/socket   →  mockInitSocket, mockGetSocket, mockDisconnectSocket
//   @/store/auth.store → mockRefreshToken, mockGetAccessToken, _mockIsAuthenticated

import React from 'react'
import { render, act } from '@testing-library/react'
import { ClientOnly } from '@/components/client-only'
import { Providers } from '@/components/providers'

function resetComponentMocks() {
  mockInitSocket.mockClear()
  mockGetSocket.mockClear()
  mockGetSocket.mockReturnValue(null)
  mockDisconnectSocket.mockClear()
  mockRefreshToken.mockReset()
  mockRefreshToken.mockResolvedValue(undefined)
  mockGetAccessToken.mockReset()
  mockGetAccessToken.mockReturnValue(null)
  mockPersistRehydrate.mockClear()
  _authMockState.isAuthenticated = false
}

describe('D8-A-01: ClientOnly — hard reload scenario', () => {
  /**
   * T1 — Hard reload: refreshToken resolves → initSocket called with fresh token.
   *
   * Simulates: isAuthenticated=true (Zustand rehydrated from localStorage),
   * getAccessToken() returns null initially (token is memory-only, cleared on
   * reload), refreshToken() resolves and after resolution getAccessToken()
   * returns a fresh token. Asserts initSocket is called exactly once with the
   * fresh token only AFTER refreshToken resolves.
   */
  test('T1: initSocket called once with fresh token after refreshToken resolves', async () => {
    resetComponentMocks()
    _authMockState.isAuthenticated = true

    // refreshToken resolves and then getAccessToken returns the fresh token.
    // We track initSocket call count before and after resolve.
    let resolveRefresh!: () => void
    mockRefreshToken.mockImplementation(
      () => new Promise<void>((resolve) => { resolveRefresh = resolve })
    )
    // After refresh resolves, getAccessToken returns the fresh token
    mockGetAccessToken.mockReturnValue('hard-reload-fresh-token')

    // initSocket must NOT have been called before refreshToken resolves
    render(React.createElement(ClientOnly, null, React.createElement('div', null)))
    expect(mockInitSocket).not.toHaveBeenCalled()

    // Now resolve the refresh
    await act(async () => {
      resolveRefresh()
    })

    expect(mockInitSocket).toHaveBeenCalledTimes(1)
    expect(mockInitSocket).toHaveBeenCalledWith('hard-reload-fresh-token')
  })

  /**
   * T2 — SPA navigation / double-init guard: socket already exists when
   * refreshToken resolves → initSocket is NOT called a second time.
   *
   * Simulates: running session where the Providers socket effect already
   * called initSocket() (SPA navigation, no reload). getSocket() returns the
   * existing mock socket. The !getSocket() guard in ClientOnly must prevent
   * a second initSocket() call.
   */
  test('T2: initSocket NOT called when socket already exists (SPA double-init guard)', async () => {
    resetComponentMocks()
    _authMockState.isAuthenticated = true
    mockRefreshToken.mockResolvedValue(undefined)
    mockGetAccessToken.mockReturnValue('existing-session-token')
    // Socket already exists — getSocket() returns a non-null mock
    mockGetSocket.mockReturnValue(mockSocket)

    await act(async () => {
      render(React.createElement(ClientOnly, null, React.createElement('div', null)))
    })

    expect(mockInitSocket).not.toHaveBeenCalled()
  })

  /**
   * T3 — refreshToken failure: initSocket must NOT be called.
   *
   * Simulates: expired or missing refresh cookie. refreshToken() rejects.
   * The catch block in ClientOnly must not trigger socket initialization.
   */
  test('T3: initSocket NOT called when refreshToken rejects', async () => {
    resetComponentMocks()
    _authMockState.isAuthenticated = true
    mockRefreshToken.mockRejectedValue(new Error('Refresh failed'))

    await act(async () => {
      render(React.createElement(ClientOnly, null, React.createElement('div', null)))
    })

    expect(mockInitSocket).not.toHaveBeenCalled()
  })
})

describe('D8-A-01: Providers — logout regression', () => {
  /**
   * T4 — Logout regression: when isAuthenticated=false, the Providers socket
   * effect must call disconnectSocket() and must NOT call initSocket().
   * This verifies the existing Providers logout teardown path is unaffected
   * by the D8-A-01 fix.
   */
  test('T4: disconnectSocket called and initSocket NOT called when isAuthenticated=false', async () => {
    resetComponentMocks()
    _authMockState.isAuthenticated = false

    await act(async () => {
      render(React.createElement(Providers, null, React.createElement('div', null)))
    })

    expect(mockInitSocket).not.toHaveBeenCalled()
    expect(mockDisconnectSocket).toHaveBeenCalled()
  })
})
