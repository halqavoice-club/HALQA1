/**
 * RoomSettingsSheet -- MicSeatPanel Tests
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests the maxSpeakers-editable feature from the frontend perspective.
 *
 * Test 11 -- MicSeatPanel renders current maxSpeakers value.
 * Test 12 -- MicSeatPanel save sends PATCH with maxSpeakers in body.
 * Test 13 -- On voice:room_updated with new maxSpeakers, room state updates.
 *
 * Strategy:
 *   Tests 11 and 12 render RoomSettingsSheet with isHost=true, seed the Zustand
 *   store with an activeRoom, then navigate to the Mic Seat sub-panel by
 *   clicking the "Mic Seat" menu item. This exercises MicSeatPanel without
 *   exporting it separately.
 *
 *   Test 13 exercises the updateRoom store action directly (the action called
 *   by the onRoomUpdated socket handler on voice:room_updated), which is the
 *   state path that keeps the displayed value live.
 *
 *   All network/socket/LiveKit dependencies are stubbed so no real server or
 *   socket connection is required.
 */

import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useVoiceStore, type VoiceRoom, type VoiceParticipant } from '@/store/voice.store'

// ── API mock ──────────────────────────────────────────────────────────────────
// jest.mock() is hoisted to the top of the file before variable declarations,
// so the factory must not capture variables declared with const/let outside it.
// We mock the module inline and retrieve the spy after the fact via require().
jest.mock('@/lib/api', () => ({
  __esModule: true,
  default: {
    get:    jest.fn().mockResolvedValue({ data: { data: {} } }),
    post:   jest.fn().mockResolvedValue({ data: { data: {} } }),
    patch:  jest.fn().mockResolvedValue({ data: { data: {} } }),
    delete: jest.fn().mockResolvedValue({ data: { data: null } }),
  },
}))

// ── Toast mock ────────────────────────────────────────────────────────────────
const mockToast = jest.fn()
jest.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: mockToast }) }))

// ── Auth store mock ───────────────────────────────────────────────────────────
jest.mock('@/store/auth.store', () => ({
  useAuthStore: () => ({ user: { id: 'host-1' } }),
}))

// ── TanStack React Query ──────────────────────────────────────────────────────
jest.mock('@tanstack/react-query', () => ({
  useQuery:       () => ({ data: undefined, isLoading: false }),
  useMutation:    () => ({ mutate: jest.fn() }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}))

// ── Avatar / file URL helpers ─────────────────────────────────────────────────
jest.mock('@/lib/avatar', () => ({
  getAvatarUrl: () => '',
  getFileUrl:   () => '',
}))

// ── framer-motion stub -- avoids animation in tests ───────────────────────────
jest.mock('framer-motion', () => {
  const React = require('react')
  const Div = React.forwardRef(
    ({ children, initial, animate, exit, transition, ...props }: any, ref: any) =>
      React.createElement('div', { ...props, ref }, children)
  )
  Div.displayName = 'MotionDiv'
  return {
    motion: { div: Div },
    AnimatePresence: ({ children }: any) => children,
  }
})

// ── RoomMembersPanel stub -- imported by RoomSettingsSheet ────────────────────
jest.mock('@/components/voice/RoomMembersPanel', () => ({
  RoomMembersPanel: () => null,
}))

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeParticipant(overrides: Partial<VoiceParticipant> = {}): VoiceParticipant {
  return {
    id:               'host-1',
    userId:           'host-1',
    role:             'HOST',
    isMuted:          false,
    mutedByModerator: false,
    handRaised:       false,
    handRaisedAt:     null,
    joinedAt:         '2024-01-01T00:00:00.000Z',
    isActive:         true,
    isPinned:         false,
    seatNumber:       1,
    user: { id: 'host-1', firstName: 'Host', lastName: 'User', avatarUrl: null },
    ...overrides,
  }
}

function makeRoom(overrides: Partial<VoiceRoom> = {}): VoiceRoom {
  return {
    id:               'room-1',
    schoolId:         null,
    hostId:           'host-1',
    title:            'Test Room',
    description:      null,
    privacy:          'PUBLIC',
    status:           'LIVE',
    maxSpeakers:      8,
    isOpenMic:        true,
    micLocked:        false,
    lockedSeats:      [],
    coverEmoji:       'mic',
    topic:            null,
    startedAt:        '2024-01-01T00:00:00.000Z',
    endedAt:          null,
    scheduledAt:      null,
    createdAt:        '2024-01-01T00:00:00.000Z',
    commentsEnabled:  true,
    slowMode:         false,
    reactionsEnabled: true,
    messageType:      'all',
    roomLevel:        1,
    allMuted:         false,
    host: { id: 'host-1', firstName: 'Host', lastName: 'User', avatarUrl: null },
    participants: [makeParticipant()],
    ...overrides,
  }
}

function seedStore(overrides: Partial<VoiceRoom> = {}) {
  useVoiceStore.getState().setActiveRoom(makeRoom(overrides))
}

// ── Import component (after all mocks) ────────────────────────────────────────
import { RoomSettingsSheet } from '@/components/voice/RoomSettingsSheet'
import api from '@/lib/api'

// ── Test suite ────────────────────────────────────────────────────────────────

describe('RoomSettingsSheet -- MicSeatPanel (maxSpeakers feature)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // Provide a no-op scrollIntoView (JSDOM does not implement it)
    Element.prototype.scrollIntoView = jest.fn()
  })

  afterEach(() => {
    cleanup()
    useVoiceStore.getState().setActiveRoom(null)
  })

  // ──────────────────────────────────────────────────────────────────────────
  // TEST 11 -- MicSeatPanel renders current maxSpeakers value
  // ──────────────────────────────────────────────────────────────────────────
  test('Test 11 -- MicSeatPanel renders current maxSpeakers value from store', async () => {
    seedStore({ maxSpeakers: 6 })

    render(
      <RoomSettingsSheet
        open={true}
        onClose={jest.fn()}
        isHost={true}
        amModerating={false}
      />
    )

    // The main menu is visible -- click the "Mic Seat" item to navigate to MicSeatPanel
    fireEvent.click(screen.getByText('Mic Seat'))

    // MicSeatPanel is now rendered -- the panel heading must appear
    await waitFor(() => {
      expect(screen.getByText('Mic Seat Settings')).toBeInTheDocument()
    })

    // The "6" button should have the active class (maxSpeakers=6 matches that option)
    const btn6 = screen.getByRole('button', { name: /^6/ })
    expect(btn6).toBeInTheDocument()
    expect(btn6.className).toContain('active')
  })

  // ──────────────────────────────────────────────────────────────────────────
  // TEST 12 -- MicSeatPanel save sends PATCH with maxSpeakers in body
  // ──────────────────────────────────────────────────────────────────────────
  test('Test 12 -- MicSeatPanel save sends PATCH /voice/:id with maxSpeakers in body', async () => {
    seedStore({ maxSpeakers: 6 })

    render(
      <RoomSettingsSheet
        open={true}
        onClose={jest.fn()}
        isHost={true}
        amModerating={false}
      />
    )

    // Navigate to MicSeatPanel
    fireEvent.click(screen.getByText('Mic Seat'))

    await waitFor(() => {
      expect(screen.getByText('Mic Seat Settings')).toBeInTheDocument()
    })

    // Change to 8 seats
    fireEvent.click(screen.getByRole('button', { name: /^8/ }))

    // Click Save
    fireEvent.click(screen.getByRole('button', { name: /Save/i }))

    // PATCH must have been called with { maxSpeakers: 8 }
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/voice/room-1',
        expect.objectContaining({ maxSpeakers: 8 })
      )
    })
  })

  // ──────────────────────────────────────────────────────────────────────────
  // TEST 13 -- On voice:room_updated with new maxSpeakers, room state updates
  // ──────────────────────────────────────────────────────────────────────────
  test('Test 13 -- updateRoom store action (voice:room_updated path) patches maxSpeakers', () => {
    // This test mirrors exactly what page.tsx onRoomUpdated does:
    //   updateRoom({ maxSpeakers: data.maxSpeakers })
    // which is called when a voice:room_updated socket event carries maxSpeakers.
    seedStore({ maxSpeakers: 6 })

    // Confirm initial value
    expect(useVoiceStore.getState().activeRoom?.maxSpeakers).toBe(6)

    // Simulate socket event handler calling updateRoom
    act(() => {
      useVoiceStore.getState().updateRoom({ maxSpeakers: 10 })
    })

    // Store must reflect the new value immediately
    expect(useVoiceStore.getState().activeRoom?.maxSpeakers).toBe(10)

    // Other room fields must be preserved (not wiped by the shallow merge)
    expect(useVoiceStore.getState().activeRoom?.title).toBe('Test Room')
    expect(useVoiceStore.getState().activeRoom?.hostId).toBe('host-1')
  })
})
