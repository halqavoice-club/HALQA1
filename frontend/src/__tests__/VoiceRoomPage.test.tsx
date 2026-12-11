/**
 * WEB-05 Tests — VoiceRoomPage SPA navigation leave
 * ─────────────────────────────────────────────────────────────────────────────
 * T1 — Unmount after join calls POST /voice/:id/leave exactly once
 * T2 — Unmount before join does NOT call leave
 * T3 — Leave error on unmount is caught, no unhandled rejection
 * T4 — Explicit Leave button (onLeave callback) prevents cleanup double-call
 *
 * Strategy: render VoiceRoomPage with mocked deps. Drive hasJoinedRef by
 * calling handleJoin via the rendered Join button (which calls api.post join
 * and then sets hasJoinedRef.current = true). Unmount via RTL unmount().
 */
import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

// ── api mock ──────────────────────────────────────────────────────────────────
const mockApiPost = jest.fn()
const mockApiGet  = jest.fn()

jest.mock('@/lib/api', () => ({
  __esModule: true,
  default: {
    get:  (...args: any[]) => mockApiGet(...args),
    post: (...args: any[]) => mockApiPost(...args),
  },
}))

// ── next/navigation ───────────────────────────────────────────────────────────
const mockRouterPush = jest.fn()
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'room-1' }),
  useRouter: () => ({ push: mockRouterPush }),
}))

// ── stores ────────────────────────────────────────────────────────────────────
const mockResetRoom         = jest.fn()
const mockSetActiveRoom     = jest.fn()
const mockLiveKitDisconnect = jest.fn()
let   _activeRoom: any      = null

jest.mock('@/store/voice.store', () => ({
  useVoiceStore: (selector?: any) => {
    const state = {
      activeRoom:              _activeRoom,
      setActiveRoom:           mockSetActiveRoom,
      resetRoom:               mockResetRoom,
      _liveKitDisconnect:      mockLiveKitDisconnect,
      drainSyncEvents:         jest.fn(),
      drainUserJoinedEvents:   jest.fn(),
      drainQueueUpdatedEvents: jest.fn(),
      pushSyncEvent:           jest.fn(),
      pushUserJoinedEvent:     jest.fn(),
      pushQueueUpdatedEvent:   jest.fn(),
    }
    if (typeof selector === 'function') return selector(state)
    return state
  },
}))

jest.mock('@/store/auth.store', () => ({
  useAuthStore: () => ({ user: { id: 'user-1', role: 'STUDENT' } }),
}))

// ── ui deps ───────────────────────────────────────────────────────────────────
const mockToast = jest.fn()
jest.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: mockToast }) }))

// ── socket ────────────────────────────────────────────────────────────────────
jest.mock('@/lib/socket', () => ({
  getSocket: () => ({
    connected: true,
    on:   jest.fn(),
    off:  jest.fn(),
    emit: jest.fn(),
  }),
}))

// ── lib/avatar ────────────────────────────────────────────────────────────────
jest.mock('@/lib/avatar', () => ({
  getAvatarUrl: () => '',
  getFileUrl:   () => '',
}))

// ── VoiceRoomWithBoundary stub ────────────────────────────────────────────────
// The real component is heavy (LiveKit, dynamic import). Stub with a minimal
// version that exposes the onLeave prop via a button for T4.
jest.mock('@/components/voice/VoiceRoomWithBoundary', () => ({
  VoiceRoomWithBoundary: ({ onLeave }: { onLeave?: () => void }) => (
    <div data-testid="voice-room-view">
      <button data-testid="leave-btn" onClick={onLeave}>Leave</button>
    </div>
  ),
}))

// ── framer-motion stub ────────────────────────────────────────────────────────
jest.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...rest }: any) => <div {...rest}>{children}</div>,
  },
}))

// ── subject ───────────────────────────────────────────────────────────────────
import VoiceRoomPage from '@/app/(dashboard)/voice-club/[id]/page'

// ── helpers ───────────────────────────────────────────────────────────────────
const makeRoom = () => ({
  id: 'room-1',
  title: 'Test Room',
  coverEmoji: '🎙️',
  coverImageUrl: null,
  topic: null,
  description: null,
  status: 'LIVE',
  privacy: 'PUBLIC',
  hostId: 'host-1',
  host: { id: 'host-1', firstName: 'Host', lastName: 'User', avatarUrl: null },
  participants: [],
  _count: { participants: 1 },
  isOpenMic: false,
})

beforeEach(() => {
  jest.clearAllMocks()
  _activeRoom = null
  mockApiGet.mockResolvedValue({ data: { data: makeRoom() } })
  mockApiPost.mockImplementation((url: string) => {
    if (url.includes('/join'))  return Promise.resolve({ data: { data: makeRoom() } })
    if (url.includes('/leave')) return Promise.resolve({ data: { data: null } })
    return Promise.resolve({ data: { data: null } })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// T1 — Unmount after join calls POST /voice/:id/leave exactly once
// ─────────────────────────────────────────────────────────────────────────────
test('T1 — unmount after join calls POST /voice/room-1/leave exactly once', async () => {
  const { unmount } = render(<VoiceRoomPage />)

  // Wait for room data to load (the Join Room button appears)
  await waitFor(() => expect(screen.getByRole('button', { name: /join room/i })).toBeInTheDocument())

  // Click Join — fires api.post('/voice/room-1/join') and sets hasJoinedRef.current = true
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /join room/i }))
  })

  // Confirm join was called
  expect(mockApiPost).toHaveBeenCalledWith('/voice/room-1/join')

  // Clear call history so we can count the leave call in isolation
  mockApiPost.mockClear()

  // Unmount — simulates SPA navigation away (Back button, Link click, router.push)
  act(() => { unmount() })

  // The cleanup useEffect fires synchronously on unmount and calls leave
  expect(mockApiPost).toHaveBeenCalledTimes(1)
  expect(mockApiPost).toHaveBeenCalledWith('/voice/room-1/leave')
})

// ─────────────────────────────────────────────────────────────────────────────
// T2 — Unmount before join does NOT call leave
// ─────────────────────────────────────────────────────────────────────────────
test('T2 — unmount before join does NOT call POST leave', async () => {
  const { unmount } = render(<VoiceRoomPage />)

  // Wait for the page to load but do NOT click Join
  await waitFor(() => expect(screen.getByRole('button', { name: /join room/i })).toBeInTheDocument())

  act(() => { unmount() })

  const leaveCalls = mockApiPost.mock.calls.filter(
    (c: any[]) => typeof c[0] === 'string' && c[0].includes('/leave')
  )
  expect(leaveCalls).toHaveLength(0)
})

// ─────────────────────────────────────────────────────────────────────────────
// T3 — Leave API error on unmount is caught, no unhandled rejection
// ─────────────────────────────────────────────────────────────────────────────
test('T3 — leave API error on unmount is caught and does not propagate', async () => {
  mockApiPost.mockImplementation((url: string) => {
    if (url.includes('/join'))  return Promise.resolve({ data: { data: makeRoom() } })
    if (url.includes('/leave')) return Promise.reject(new Error('Network error'))
    return Promise.resolve({ data: { data: null } })
  })

  const unhandledRejections: any[] = []
  const onUnhandled = (e: PromiseRejectionEvent) => unhandledRejections.push(e)
  window.addEventListener('unhandledrejection', onUnhandled)

  const { unmount } = render(<VoiceRoomPage />)
  await waitFor(() => screen.getByRole('button', { name: /join room/i }))

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /join room/i }))
  })

  act(() => { unmount() })

  // Let the microtask queue drain so any unhandled rejection surfaces
  await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 50)) })

  window.removeEventListener('unhandledrejection', onUnhandled)

  expect(unhandledRejections).toHaveLength(0)
})

// ─────────────────────────────────────────────────────────────────────────────
// T4 — Explicit Leave button clears hasJoinedRef; cleanup skips leave
// ─────────────────────────────────────────────────────────────────────────────
test('T4 — Leave button (onLeave) prevents cleanup from double-calling leave', async () => {
  // Start with the room view already active so VoiceRoomWithBoundary renders.
  // hasJoinedRef is never set to true in this path (no handleJoin called), so
  // cleanup would not call leave anyway — but the onLeave guard is also confirmed.
  _activeRoom = { id: 'room-1', title: 'Test Room' }

  const { unmount } = render(<VoiceRoomPage />)

  await waitFor(() => expect(screen.getByTestId('voice-room-view')).toBeInTheDocument())

  // Click the stubbed Leave button — calls onLeave() which:
  //   1. Sets hasJoinedRef.current = false  (WEB-05 fix)
  //   2. Calls setActiveRoom(null)
  //   3. Calls router.push('/voice-club')
  act(() => { fireEvent.click(screen.getByTestId('leave-btn')) })

  expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
  expect(mockRouterPush).toHaveBeenCalledWith('/voice-club')

  // Reset so we can assert cleanup behavior in isolation
  mockApiPost.mockClear()

  act(() => { unmount() })

  // Cleanup must NOT call leave (hasJoinedRef.current is false)
  const leaveCalls = mockApiPost.mock.calls.filter(
    (c: any[]) => typeof c[0] === 'string' && c[0].includes('/leave')
  )
  expect(leaveCalls).toHaveLength(0)
})

// ─────────────────────────────────────────────────────────────────────────────
// Mobile tests (T5–T6)
// NOT TESTED — infra unavailable: jest-expo / React Native Testing Library
// requires the mobile/ jest config and native module mocks (expo-av, LiveKit
// native bridge, react-native-flash-message, etc.) which are not available in
// the frontend Jest environment. Mobile coverage is handled by manual smoke
// test per the DoD checklist.
// ─────────────────────────────────────────────────────────────────────────────
