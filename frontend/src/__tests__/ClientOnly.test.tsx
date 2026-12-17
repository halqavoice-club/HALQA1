/**
 * AUTH-R9-003 — ClientOnly StrictMode double-init guard
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies:
 *   Test 1 — a completed init followed by a remount (StrictMode unmount/remount
 *     simulation) does NOT invoke refreshToken a second time; the second mount
 *     still flips to mounted (children render).
 *   Test 2 — when memory token is null (logout cleared it), the guard does not
 *     fire and a remount DOES call refreshToken — the unauthenticated cold-load
 *     path is preserved.
 *
 * Strategy: mock the auth store and socket singleton at their module boundaries.
 * jest.mock factories are hoisted above this file's const declarations, so any
 * mock referenced inside a factory is created inline there and its handle is
 * fetched afterwards via require() — never referenced before initialization.
 */
import React from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { ClientOnly, _resetForTesting } from '@/components/client-only'

let memoryToken: string | null = null

jest.mock('@/store/auth.store', () => ({
  useAuthStore: {
    persist: { rehydrate: jest.fn() },
    getState: () => ({
      getAccessToken: () => memoryToken,
      refreshToken: jest.fn(async () => {
        mockRefreshToken()
        memoryToken = 'access-token-memory'
      }),
    }),
  },
}))

jest.mock('@/lib/socket', () => ({
  getSocket: jest.fn(() => null),
  initSocket: jest.fn(),
}))

// Handles fetched AFTER the hoisted factories exist. Refresh calls are counted
// through this wrapper (the store mock's refreshToken delegates to it lazily,
// so no before-initialization reference occurs).
const mockRefreshToken = jest.fn()

const authStoreModule = require('@/store/auth.store')
const socketModule = require('@/lib/socket')
const mockInitSocket = socketModule.initSocket as jest.Mock

const Probe = () => <div data-testid="children-mounted">ready</div>

beforeEach(() => {
  jest.clearAllMocks()
  _resetForTesting()
  memoryToken = null
})

afterEach(cleanup)

describe('AUTH-R9-003 — ClientOnly double-init guard', () => {
  test('1. remount after completed init does not re-invoke refreshToken', async () => {
    // First mount: cold load — refresh runs, populates the memory token.
    const first = render(
      <ClientOnly>
        <Probe />
      </ClientOnly>
    )
    await waitFor(() => expect(screen.getByTestId('children-mounted')).toBeTruthy())
    expect(mockRefreshToken).toHaveBeenCalledTimes(1)
    expect(memoryToken).toBe('access-token-memory')

    // StrictMode unmount/remount simulation
    first.unmount()
    const second = render(
      <ClientOnly>
        <Probe />
      </ClientOnly>
    )
    await waitFor(() => expect(screen.getByTestId('children-mounted')).toBeTruthy())

    // The latch + present token must have suppressed the second refresh.
    expect(mockRefreshToken).toHaveBeenCalledTimes(1)
    expect(mockInitSocket).toHaveBeenCalledTimes(1)
    second.unmount()
  })

  test('2. logout-then-remount (token null) still refreshes', async () => {
    // First mount completes init and establishes a token.
    const first = render(
      <ClientOnly>
        <Probe />
      </ClientOnly>
    )
    await waitFor(() => expect(screen.getByTestId('children-mounted')).toBeTruthy())
    expect(mockRefreshToken).toHaveBeenCalledTimes(1)
    first.unmount()

    // Logout clears the memory token while the module latch stays true.
    memoryToken = null

    const second = render(
      <ClientOnly>
        <Probe />
      </ClientOnly>
    )
    await waitFor(() => expect(screen.getByTestId('children-mounted')).toBeTruthy())

    // Guard must NOT have fired: a real refresh attempt is expected.
    expect(mockRefreshToken).toHaveBeenCalledTimes(2)
    second.unmount()
  })
})
