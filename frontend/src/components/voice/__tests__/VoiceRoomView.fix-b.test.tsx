/**
 * FIX-B Boundary Tests — VoiceRoomView "Enable Audio" banner (RC-03)
 *
 * B-1: audioPlaybackBlocked=true → banner appears
 * B-2: user clicks Enable Audio → startAudio() called, banner disappears
 * B-3: startAudio() rejects → toast shown, banner stays
 */

import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useVoiceStore, type VoiceRoom, type VoiceParticipant } from '@/store/voice.store'

// ── Mock toast ────────────────────────────────────────────────────────────────
const mockToast = jest.fn()

// ── Hook mocks ────────────────────────────────────────────────────────────────
jest.mock('@/hooks/useVoiceRoom', () => ({
  useVoiceRoom: jest.fn(),
  canModerate: jest.fn(() => false),
  canSpeak: jest.fn(() => true),
  VOICE_ROLES: { HOST: 'HOST', MODERATOR: 'MODERATOR', SPEAKER: 'SPEAKER', AUDIENCE: 'AUDIENCE' },
}))
jest.mock('@/hooks/useLiveKit', () => ({ useLiveKit: jest.fn() }))

// ── Infrastructure stubs ──────────────────────────────────────────────────────
jest.mock('@/lib/api', () => ({
  __esModule: true,
  default: {
    get: jest.fn().mockResolvedValue({ data: { data: {} } }),
    post: jest.fn().mockResolvedValue({ data: { data: {} } }),
    patch: jest.fn().mockResolvedValue({ data: { data: {} } }),
    delete: jest.fn().mockResolvedValue({ data: { data: null } }),
  },
}))
jest.mock('@/lib/socket', () => ({
  getSocket: () => ({
    connected: true,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn((event: string, _r: string, ack?: (d: any) => void) => {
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
jest.mock('@/lib/voiceOfflineBuffer', () => ({ voiceOfflineBuffer: { enqueue: jest.fn(), size: 0, flush: jest.fn() } }))
jest.mock('@/hooks/useNetworkQuality', () => ({
  useNetworkQuality: () => ({ quality: 'good', lowDataMode: false }),
  qualityToAudioBitrate: () => 64_000,
}))
jest.mock('@/lib/lowDataMode', () => ({
  useLowData: () => false,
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
    off: jest.fn(),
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
    AudioPlaybackStatusChanged: 'audioPlaybackChanged',
    ParticipantPermissionsChanged: 'participantPermissionsChanged',
  },
}))
jest.mock('framer-motion', () => {
  const React = require('react')
  const Div = React.forwardRef(({ children, initial, animate, exit, transition, ...props }: any, ref: any) =>
    React.createElement('div', { ...props, ref }, children))
  Div.displayName = 'MotionDiv'
  return { motion: { div: Div }, AnimatePresence: ({ children }: any) => children }
})
jest.mock('@/components/ui/alert-dialog', () => ({ AlertDialog: () => null }))

// ── Helpers ───────────────────────────────────────────────────────────────────
const { useVoiceRoom } = require('@/hooks/useVoiceRoom') as { useVoiceRoom: jest.Mock }
const { useLiveKit } = require('@/hooks/useLiveKit') as { useLiveKit: jest.Mock }

function makeParticipant(overrides: Partial<VoiceParticipant> = {}): VoiceParticipant {
  return {
    id: 'user-1', userId: 'user-1', role: 'SPEAKER',
    isMuted: false, mutedByModerator: false, handRaised: false, handRaisedAt: null,
    joinedAt: '2024-01-01T00:00:00.000Z', isActive: true, isPinned: false, seatNumber: 1,
    user: { id: 'user-1', firstName: 'Alice', lastName: 'User', avatarUrl: null },
    ...overrides,
  }
}

function seedStore() {
  const room: VoiceRoom = {
    id: 'room-1', schoolId: null, hostId: 'host-1', title: 'FIX-B test room',
    description: null, privacy: 'PUBLIC', status: 'LIVE', maxSpeakers: 12,
    isOpenMic: true, micLocked: false, lockedSeats: [], coverEmoji: '🎙️',
    topic: null, startedAt: '2024-01-01T00:00:00.000Z', endedAt: null,
    scheduledAt: null, createdAt: '2024-01-01T00:00:00.000Z',
    commentsEnabled: true, slowMode: false, reactionsEnabled: true,
    messageType: 'all', roomLevel: 1, allMuted: false,
    host: { id: 'host-1', firstName: 'Host', lastName: 'User', avatarUrl: null },
    participants: [makeParticipant()],
  }
  useVoiceStore.getState().setActiveRoom(room)
}

function setupMocks({
  audioPlaybackBlocked,
  startAudio,
  showReconnectButton = false,
  retryJoinRoom = jest.fn(),
}: {
  audioPlaybackBlocked: boolean
  startAudio: jest.Mock
  showReconnectButton?: boolean
  retryJoinRoom?: jest.Mock
}) {
  useVoiceRoom.mockReturnValue({
    myParticipant: makeParticipant(),
    showReconnectButton,
    retryJoinRoom,
    toggleMute: jest.fn().mockResolvedValue(undefined),
    checkMicAuthorization: jest.fn().mockResolvedValue(true),
    sendMessage: jest.fn(),
    promoteUser: jest.fn(), kickUser: jest.fn(), banUser: jest.fn(), unbanUser: jest.fn(),
    muteUser: jest.fn(), muteAll: jest.fn(), unmuteAll: jest.fn(),
    assignModerator: jest.fn(), removeModerator: jest.fn(), transferAdmin: jest.fn(),
    broadcastReaction: jest.fn(), passMic: jest.fn(), grabMic: jest.fn(), dropMic: jest.fn(),
    raiseHand: jest.fn(), sendGift: jest.fn(), sendGiftToAll: jest.fn(),
    toggleOpenMic: jest.fn(), toggleMicLock: jest.fn(), toggleSeatLock: jest.fn(),
    pinSpeaker: jest.fn(), approveQueueUser: jest.fn(),
  })

  useLiveKit.mockReturnValue({
    connectionState: 'connected', connectionQuality: 'excellent',
    isMicEnabled: false, activeSpeakers: new Set<string>(),
    connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn(),
    toggleMic: jest.fn(), enableMic: jest.fn().mockResolvedValue(true),
    disableMic: jest.fn().mockResolvedValue(undefined),
    audioPlaybackBlocked,
    startAudio,
  })
}

// ── Import component ──────────────────────────────────────────────────────────
import { VoiceRoomView } from '@/components/voice/VoiceRoomView'

// ── Test suite ────────────────────────────────────────────────────────────────

describe('FIX-B: VoiceRoomView Enable Audio banner', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    Element.prototype.scrollIntoView = jest.fn()
    seedStore()
  })

  afterEach(() => {
    cleanup()
    useVoiceStore.getState().setActiveRoom(null)
  })

  test('B-1: audioPlaybackBlocked=true → Enable Audio banner appears', () => {
    setupMocks({ audioPlaybackBlocked: true, startAudio: jest.fn().mockResolvedValue(undefined) })

    render(<VoiceRoomView onLeave={jest.fn()} />)

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Enable Audio')).toBeInTheDocument()
  })

  test('B-2: user clicks Enable Audio → startAudio() called once, banner disappears', async () => {
    const mockStartAudio = jest.fn().mockResolvedValue(undefined)

    // Start blocked
    setupMocks({ audioPlaybackBlocked: true, startAudio: mockStartAudio })
    const { rerender } = render(<VoiceRoomView onLeave={jest.fn()} />)

    const btn = screen.getByText('Enable Audio')
    await act(async () => { fireEvent.click(btn) })

    expect(mockStartAudio).toHaveBeenCalledTimes(1)

    // Re-render with unblocked state
    setupMocks({ audioPlaybackBlocked: false, startAudio: mockStartAudio })
    rerender(<VoiceRoomView onLeave={jest.fn()} />)

    expect(screen.queryByText('Enable Audio')).not.toBeInTheDocument()
    expect(mockToast).not.toHaveBeenCalled()
  })

  test('B-3: startAudio() rejects → destructive toast shown, banner stays', async () => {
    const mockStartAudio = jest.fn().mockRejectedValue(new Error('AudioContext refused'))

    setupMocks({ audioPlaybackBlocked: true, startAudio: mockStartAudio })
    render(<VoiceRoomView onLeave={jest.fn()} />)

    const btn = screen.getByText('Enable Audio')
    await act(async () => { fireEvent.click(btn) })

    expect(mockStartAudio).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Please tap the Enable Audio button to hear participants',
        variant: 'destructive',
      }),
    )
    // Banner must still be present (blocked state not cleared)
    expect(screen.getByText('Enable Audio')).toBeInTheDocument()
  })
})
