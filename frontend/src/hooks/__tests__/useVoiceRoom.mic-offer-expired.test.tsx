import React from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useVoiceRoom } from '@/hooks/useVoiceRoom'
import { useVoiceStore, VoiceParticipant, VoiceRoom } from '@/store/voice.store'

// ─── Socket mock ──────────────────────────────────────────────────────────────

const mockSocketListeners = new Map<string, Set<(data: any) => void>>()
const mockSocket = {
  connected: true,
  on: jest.fn((event: string, cb: (data: any) => void) => {
    if (!mockSocketListeners.has(event)) mockSocketListeners.set(event, new Set())
    mockSocketListeners.get(event)!.add(cb)
  }),
  off: jest.fn((event: string, cb?: (data: any) => void) => {
    if (cb) mockSocketListeners.get(event)?.delete(cb)
    else mockSocketListeners.delete(event)
  }),
  emit: jest.fn((event: string, _room: string, ack?: (data: any) => void) => {
    if (event === 'voice:join_room') ack?.({ ok: true })
  }),
}

jest.mock('@/lib/socket', () => ({ getSocket: () => mockSocket }))
jest.mock('@/store/auth.store', () => ({ useAuthStore: () => ({ user: { id: 'u-passer' } }) }))
jest.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: jest.fn() }) }))
jest.mock('@/lib/api', () => ({
  __esModule: true,
  default: {
    get: jest.fn().mockResolvedValue({ data: { data: null } }),
    post: jest.fn().mockResolvedValue({ data: { data: null } }),
    delete: jest.fn().mockResolvedValue({ data: { data: null } }),
  },
}))
jest.mock('@/lib/voiceOfflineBuffer', () => ({
  voiceOfflineBuffer: { size: 0, flush: jest.fn() },
}))

// ─── Helpers ──────────────────────────────────────────────────────────────────

function participant(userId: string, role: VoiceParticipant['role']): VoiceParticipant {
  return {
    id: userId, userId, role, seatNumber: role === 'AUDIENCE' ? null : 2,
    isMuted: role === 'AUDIENCE', mutedByModerator: false,
    handRaised: false, handRaisedAt: null,
    joinedAt: '2026-01-01T00:00:00.000Z', isActive: true, isPinned: false,
    user: { id: userId, firstName: userId, lastName: 'User', avatarUrl: null },
  }
}

function emitSocket(event: string, data: object) {
  act(() => {
    mockSocketListeners.get(event)?.forEach(cb => cb(data))
  })
}

const ROOM_ID   = 'room-expiry-fe'
const OFFER_ID  = 'offer-expiry-fe'
const PASSER_ID = 'u-passer'
const TARGET_ID = 'u-target'

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('useVoiceRoom — voice:mic_offer_expired clears pending offer', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockSocketListeners.clear()

    // Set an active room with a pending mic offer already in the store
    useVoiceStore.getState().setActiveRoom({
      id: ROOM_ID, schoolId: null, hostId: 'u-host', title: 'Expiry test', description: null,
      privacy: 'PUBLIC', status: 'LIVE', coverEmoji: '🎙️', topic: null,
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: null, scheduledAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      maxSpeakers: 4, isOpenMic: false, micLocked: false, allMuted: false, lockedSeats: [],
      commentsEnabled: true, slowMode: false, reactionsEnabled: true, messageType: 'all', roomLevel: 1,
      host: participant('u-host', 'HOST').user,
      participants: [
        participant('u-host', 'HOST'),
        participant(PASSER_ID, 'SPEAKER'),
        participant(TARGET_ID, 'AUDIENCE'),
      ],
    } satisfies VoiceRoom)

    // Simulate a pending offer already received
    useVoiceStore.getState().setPendingMicOffer({
      offerId:     OFFER_ID,
      roomId:      ROOM_ID,
      passerId:    PASSER_ID,
      passerName:  'Alice Passer',
      passerAvatar: null,
      passerRole:  'SPEAKER',
      expiresIn:   30,
      receivedAt:  Date.now(),
    })
  })

  afterEach(() => {
    useVoiceStore.getState().setActiveRoom(null)
    useVoiceStore.getState().clearPendingMicOffer()
  })

  test('voice:mic_offer_expired clears the pending offer state', async () => {
    // Mount the hook and flush effects so socket.on listeners are registered
    const { unmount } = renderHook(() => useVoiceRoom(ROOM_ID))
    await act(async () => {})

    // Confirm offer is set before the event
    expect(useVoiceStore.getState().pendingMicOffer).not.toBeNull()
    expect(useVoiceStore.getState().pendingMicOffer?.offerId).toBe(OFFER_ID)

    // Emit the expiry event
    emitSocket('voice:mic_offer_expired', { roomId: ROOM_ID, offerId: OFFER_ID })

    // Pending offer must be cleared
    expect(useVoiceStore.getState().pendingMicOffer).toBeNull()

    unmount()
  })

  test('voice:mic_offer_expired for a different room does NOT clear the pending offer', async () => {
    const { unmount } = renderHook(() => useVoiceRoom(ROOM_ID))
    await act(async () => {})

    expect(useVoiceStore.getState().pendingMicOffer).not.toBeNull()

    // Wrong roomId — should be ignored
    emitSocket('voice:mic_offer_expired', { roomId: 'some-other-room', offerId: OFFER_ID })

    // Offer must still be present
    expect(useVoiceStore.getState().pendingMicOffer).not.toBeNull()

    unmount()
  })

  test('voice:mic_offer_accepted (voice:mic_passed) also clears the pending offer', async () => {
    const { unmount } = renderHook(() => useVoiceRoom(ROOM_ID))
    await act(async () => {})

    expect(useVoiceStore.getState().pendingMicOffer).not.toBeNull()

    emitSocket('voice:mic_passed', {
      roomId:     ROOM_ID,
      passerId:   PASSER_ID,
      passerName: 'Alice',
      targetId:   TARGET_ID,
      targetName: 'Bob',
      passerRole: 'SPEAKER',
      seatNumber: 2,
      isMuted:    true,
    })

    expect(useVoiceStore.getState().pendingMicOffer).toBeNull()

    unmount()
  })

  test('voice:mic_offer_cancelled also clears the pending offer', async () => {
    const { unmount } = renderHook(() => useVoiceRoom(ROOM_ID))
    await act(async () => {})

    expect(useVoiceStore.getState().pendingMicOffer).not.toBeNull()

    emitSocket('voice:mic_offer_cancelled', { roomId: ROOM_ID, offerId: OFFER_ID })

    expect(useVoiceStore.getState().pendingMicOffer).toBeNull()

    unmount()
  })
})
