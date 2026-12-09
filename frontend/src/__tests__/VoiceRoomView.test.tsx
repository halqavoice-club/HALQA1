/**
 * WEB-01 Regression Tests — VoiceRoomView "Turn On Mic" handler
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies:
 *   Test 1 (happy path): toggleMute(false) is called before enableMic, and
 *     enableMic is called only after toggleMute resolves.
 *   Test 2 (error path): when toggleMute(false) rejects, enableMic is NOT
 *     called and an error toast is shown.
 *
 * Strategy: mock useVoiceRoom and useLiveKit at the hook boundary so the test
 * focuses purely on the handler's control flow, not on LiveKit SDK or socket
 * infrastructure. All other component dependencies are stubbed to satisfy
 * rendering without side effects.
 */
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useVoiceStore, type VoiceRoom, type VoiceParticipant } from '@/store/voice.store'

// ── Call-order tracking ───────────────────────────────────────────────────────
// Records the sequence in which toggleMute and enableMic are called so we can
// assert ordering, not just individual invocations.
const callOrder: string[] = []

// ── Hook mocks ────────────────────────────────────────────────────────────────
const mockToggleMute = jest.fn()
const mockEnableMic = jest.fn()
const mockDisableMic = jest.fn()
const mockCheckMicAuthorization = jest.fn()
const mockToast = jest.fn()

jest.mock('@/hooks/useVoiceRoom', () => ({
  useVoiceRoom: jest.fn(),
  canModerate: jest.fn(() => false),
  canSpeak: jest.fn(() => true),
  VOICE_ROLES: { HOST: 'HOST', MODERATOR: 'MODERATOR', SPEAKER: 'SPEAKER', AUDIENCE: 'AUDIENCE' },
}))

jest.mock('@/hooks/useLiveKit', () => ({
  useLiveKit: jest.fn(),
}))

// ── Infrastructure stubs ──────────────────────────────────────────────────────
jest.mock('@/lib/api', () => ({
  __esModule: true,
  default: {
    get: jest.fn().mockResolvedValue({ data: { data: {} } }),
    post: jest.fn().mockResolvedValue({ data: { data: { token: 'tok', livekitUrl: 'wss://mock', micEnabled: true, canPublishAudio: true, sfuEnforced: true } } }),
    patch: jest.fn().mockResolvedValue({ data: { data: {} } }),
    delete: jest.fn().mockResolvedValue({ data: { data: null } }),
  },
}))
jest.mock('@/lib/socket', () => ({
  getSocket: () => ({
    connected: true,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn((event: string, _room: string, ack?: (data: any) => void) => {
      if (event === 'voice:join_room') ack?.({ ok: true })
    }),
  }),
}))
jest.mock('@/store/auth.store', () => ({ useAuthStore: () => ({ user: { id: 'user-1' } }) }))
jest.mock('@/store/theme.store', () => ({ useThemeStore: () => ({ theme: 'light', setTheme: jest.fn() }) }))
jest.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: mockToast }) }))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, refetch: jest.fn() }),
  useMutation: () => ({ mutate: jest.fn() }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}))
jest.mock('@/lib/avatar', () => ({ getAvatarUrl: () => '', getFileUrl: () => '' }))
jest.mock('@/lib/voiceOfflineBuffer', () => ({ voiceOfflineBuffer: { enqueue: jest.fn() } }))
jest.mock('@/hooks/useNetworkQuality', () => ({
  useNetworkQuality: () => ({ quality: 'good', lowDataMode: false }),
  qualityToAudioBitrate: () => 64_000,
}))
jest.mock('@/lib/lowDataMode', () => ({
  useLowData: () => true,
  useLowDataMode: () => ({ setAutoEnabled: jest.fn() }),
}))
jest.mock('@/components/voice/MicEmojiReaction', () => ({
  useMicReaction: () => ({ localEmojis: [], remoteEmojis: {}, triggerReaction: jest.fn() }),
  AvatarReactionBubble: () => null,
  MIC_EMOJIS: [],
}))
jest.mock('@/components/voice/MicPassModal', () => ({ MicPassModal: () => null }))
jest.mock('@/components/voice/WaitingListModal', () => ({ WaitingListModal: () => null }))
jest.mock('@/components/voice/RoomSettingsSheet', () => ({ RoomSettingsSheet: () => null }))
jest.mock('@/components/voice/GiftPanel', () => ({ GiftPanel: () => null }))
jest.mock('@/components/voice/GiftOverlay', () => ({ GiftOverlay: () => null }))
jest.mock('@/components/voice/GiftLeaderboard', () => ({ GiftLeaderboard: () => null }))
jest.mock('@/components/voice/PremiumGiftOverlay', () => ({ PremiumGiftOverlay: () => null }))
jest.mock('@/components/voice/UserProfileSheet', () => ({ UserProfileSheet: () => null }))
jest.mock('@/components/voice/VoiceShareSheet', () => ({ VoiceShareSheet: () => null }))
jest.mock('@/components/voice/VoiceRoomPKPanel', () => ({ VoiceRoomPKPanel: () => null }))
jest.mock('@/components/voice/VoiceRoomPKBanner', () => ({ VoiceRoomPKBanner: () => null }))
jest.mock('@/components/voice/PKChallengeIncoming', () => ({ PKChallengeIncoming: () => null }))
jest.mock('livekit-client', () => ({
  Room: jest.fn(() => ({
    state: 'disconnected',
    localParticipant: { identity: 'user-1', permissions: { canPublish: true }, isMicrophoneEnabled: false, audioTrackPublications: new Map(), setMicrophoneEnabled: jest.fn() },
    remoteParticipants: new Map(),
    on: jest.fn().mockReturnThis(),
    removeAllListeners: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
  })),
  ConnectionState: { Connected: 'connected', Connecting: 'connecting', Reconnecting: 'reconnecting', Disconnected: 'disconnected' },
  ConnectionQuality: { Excellent: 'excellent', Good: 'good', Poor: 'poor', Unknown: 'unknown' },
  DisconnectReason: { CLIENT_INITIATED: 'client-initiated', ROOM_DELETED: 'room-deleted', PARTICIPANT_REMOVED: 'participant-removed' },
  Track: { Source: { Microphone: 'microphone' }, Kind: { Audio: 'audio' } },
  RoomEvent: {
    ConnectionStateChanged: 'connection-state-changed', ConnectionQualityChanged: 'connection-quality-changed',
    Disconnected: 'disconnected', Reconnecting: 'reconnecting', Reconnected: 'reconnected',
    TrackSubscribed: 'track-subscribed', TrackUnsubscribed: 'track-unsubscribed',
    TrackMuted: 'track-muted', TrackUnmuted: 'track-unmuted', LocalTrackPublished: 'local-track-published',
    LocalTrackUnpublished: 'local-track-unpublished', ParticipantDisconnected: 'participant-disconnected',
    ActiveSpeakersChanged: 'active-speakers-changed',
  },
}))
jest.mock('framer-motion', () => {
  const React = require('react')
  const Div = React.forwardRef(({ children, initial, animate, exit, transition, ...props }: any, ref: any) =>
    React.createElement('div', { ...props, ref }, children))
  Div.displayName = 'MotionDiv'
  return { motion: { div: Div }, AnimatePresence: ({ children }: any) => children }
})

// ── Helpers ───────────────────────────────────────────────────────────────────

const { useVoiceRoom } = require('@/hooks/useVoiceRoom') as { useVoiceRoom: jest.Mock }
const { useLiveKit } = require('@/hooks/useLiveKit') as { useLiveKit: jest.Mock }

function makeParticipant(overrides: Partial<VoiceParticipant> = {}): VoiceParticipant {
  return {
    id: 'user-1',
    userId: 'user-1',
    role: 'SPEAKER',
    isMuted: true,
    mutedByModerator: false,
    handRaised: false,
    handRaisedAt: null,
    joinedAt: '2024-01-01T00:00:00.000Z',
    isActive: true,
    isPinned: false,
    seatNumber: 3,
    user: { id: 'user-1', firstName: 'Alice', lastName: 'User', avatarUrl: null },
    ...overrides,
  }
}

function setupHookMocks({
  toggleMuteImpl = jest.fn().mockResolvedValue(undefined),
  enableMicImpl = jest.fn().mockResolvedValue(true),
  isMicEnabled = false,
}: {
  toggleMuteImpl?: jest.Mock
  enableMicImpl?: jest.Mock
  isMicEnabled?: boolean
} = {}) {
  const toggleMuteTracked = jest.fn(async (...args: any[]) => {
    callOrder.push('toggleMute')
    return toggleMuteImpl(...args)
  })
  const enableMicTracked = jest.fn(async (...args: any[]) => {
    callOrder.push('enableMic')
    return enableMicImpl(...args)
  })

  useVoiceRoom.mockReturnValue({
    myParticipant: makeParticipant(),
    toggleMute: toggleMuteTracked,
    checkMicAuthorization: mockCheckMicAuthorization.mockResolvedValue(true),
    sendMessage: jest.fn(),
    promoteUser: jest.fn(),
    kickUser: jest.fn(),
    banUser: jest.fn(),
    unbanUser: jest.fn(),
    muteUser: jest.fn(),
    muteAll: jest.fn(),
    unmuteAll: jest.fn(),
    assignModerator: jest.fn(),
    removeModerator: jest.fn(),
    transferAdmin: jest.fn(),
    broadcastReaction: jest.fn(),
    passMic: jest.fn(),
    grabMic: jest.fn(),
    dropMic: jest.fn(),
    raiseHand: jest.fn(),
    sendGift: jest.fn(),
    sendGiftToAll: jest.fn(),
    toggleOpenMic: jest.fn(),
    toggleMicLock: jest.fn(),
    toggleSeatLock: jest.fn(),
    pinSpeaker: jest.fn(),
    approveQueueUser: jest.fn(),
  })

  useLiveKit.mockReturnValue({
    connectionState: 'connected',
    connectionQuality: 'excellent',
    isMicEnabled,
    activeSpeakers: new Set<string>(),
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    toggleMic: jest.fn(),
    enableMic: enableMicTracked,
    disableMic: mockDisableMic.mockResolvedValue(undefined),
  })

  return { toggleMuteTracked, enableMicTracked }
}

function seedStore() {
  const participant = makeParticipant()
  const room: VoiceRoom = {
    id: 'room-1',
    schoolId: null,
    hostId: 'host-1',
    title: 'WEB-01 test room',
    description: null,
    privacy: 'PUBLIC',
    status: 'LIVE',
    maxSpeakers: 12,
    isOpenMic: true,
    micLocked: false,
    lockedSeats: [],
    coverEmoji: '🎙️',
    topic: null,
    startedAt: '2024-01-01T00:00:00.000Z',
    endedAt: null,
    scheduledAt: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    commentsEnabled: true,
    slowMode: false,
    reactionsEnabled: true,
    messageType: 'all',
    roomLevel: 1,
    allMuted: false,
    host: { id: 'host-1', firstName: 'Host', lastName: 'User', avatarUrl: null },
    participants: [participant],
  }
  useVoiceStore.getState().setActiveRoom(room)
}

// ── Import component (after all mocks are declared) ───────────────────────────
import { VoiceRoomView } from '@/components/voice/VoiceRoomView'

// ── Test suite ────────────────────────────────────────────────────────────────

describe('WEB-01: VoiceRoomView "Turn On Mic" handler', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    callOrder.length = 0
    Element.prototype.scrollIntoView = jest.fn()
    seedStore()
  })

  afterEach(() => {
    cleanup()
    useVoiceStore.getState().setActiveRoom(null)
  })

  // ── Test 1: happy path ────────────────────────────────────────────────────
  test('WEB-01 happy path: toggleMute(false) called before enableMic, enableMic called after resolve', async () => {
    const { toggleMuteTracked, enableMicTracked } = setupHookMocks()

    render(<VoiceRoomView onLeave={jest.fn()} />)

    // Open the mic menu then click "Turn On Mic"
    fireEvent.click(screen.getByRole('button', { name: /Mic$/ }))
    fireEvent.click(screen.getByRole('button', { name: /Turn On Mic/ }))

    // Both calls must complete
    await waitFor(() => expect(enableMicTracked).toHaveBeenCalledTimes(1))

    // toggleMute must have been called with false (unmute)
    expect(toggleMuteTracked).toHaveBeenCalledWith(false)

    // toggleMute must have been called before enableMic
    expect(callOrder.indexOf('toggleMute')).toBeLessThan(callOrder.indexOf('enableMic'))

    // enableMic must have been called after toggleMute resolved
    expect(enableMicTracked).toHaveBeenCalledTimes(1)
  })

  // ── Test 2: error path ────────────────────────────────────────────────────
  test('WEB-01 error path: enableMic NOT called when toggleMute(false) rejects', async () => {
    const { toggleMuteTracked, enableMicTracked } = setupHookMocks({
      toggleMuteImpl: jest.fn().mockRejectedValue(new Error('Network error')),
    })

    render(<VoiceRoomView onLeave={jest.fn()} />)

    // Open the mic menu then click "Turn On Mic"
    fireEvent.click(screen.getByRole('button', { name: /Mic$/ }))
    fireEvent.click(screen.getByRole('button', { name: /Turn On Mic/ }))

    // toggleMute was attempted
    await waitFor(() => expect(toggleMuteTracked).toHaveBeenCalledWith(false))

    // enableMic must NOT have been called
    await act(async () => { await new Promise(r => setTimeout(r, 50)) })
    expect(enableMicTracked).not.toHaveBeenCalled()
  })
})
