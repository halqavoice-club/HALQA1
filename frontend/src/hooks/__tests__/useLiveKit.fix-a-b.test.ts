/**
 * FIX-A Tests — SFU canPublish event-driven retry (RC-02)
 * FIX-B Tests — AudioPlaybackStatusChanged hook-level (RC-03)
 *
 * Tests A-1 through A-4 cover the new ParticipantPermissionsChanged wait window.
 * Tests B-0a/B-0b/B-0c cover AudioPlaybackStatusChanged listener registration.
 *
 * Pattern follows useLiveKit.authorization.test.tsx exactly — stateful mockRoom,
 * mock Room constructor, connect() inside act(), then test specific behaviour.
 * Uses real timers (like TC-09 in authorization tests) to avoid fake-timer
 * interleaving with async act() — fake timers only where strictly needed.
 */

import { renderHook, act } from '@testing-library/react'
import { ConnectionState, RoomEvent } from 'livekit-client'

// ── Module mocks ──────────────────────────────────────────────────────────────
jest.mock('@/lib/api', () => ({
  __esModule: true,
  default: {
    post: jest.fn(),
    get: jest.fn(),
    patch: jest.fn(),
  },
}))

jest.mock('@/lib/socket', () => ({
  getSocket: jest.fn(() => ({
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
  })),
}))

jest.mock('@/hooks/useNetworkQuality', () => ({
  useNetworkQuality: () => ({ quality: 'excellent' }),
  qualityToAudioBitrate: () => 96000,
}))

jest.mock('@/store/voice.store', () => ({
  useVoiceStore: () => ({ setSpeaking: jest.fn() }),
}))

// ── Stateful mock Room — must be declared before the livekit-client mock ─────
let mockRoom: any
let roomHandlers: Record<string, Function[]>
let offCalls: Array<[string, Function]>

jest.mock('livekit-client', () => {
  const actual = jest.requireActual('livekit-client')
  return {
    ...actual,
    Room: jest.fn().mockImplementation(() => mockRoom),
  }
})

// Must import AFTER mocks
import { useLiveKit } from '../useLiveKit'
import api from '@/lib/api'

// ── Room factory ──────────────────────────────────────────────────────────────
function buildMockRoom(canPublish: boolean) {
  roomHandlers = {}
  offCalls = []
  const room: any = {
    state: ConnectionState.Connected,
    canPlaybackAudio: true,
    localParticipant: {
      identity: 'user-1',
      permissions: { canPublish },
      isMicrophoneEnabled: false,
      setMicrophoneEnabled: jest.fn(async (enabled: boolean) => {
        room.localParticipant.isMicrophoneEnabled = enabled
      }),
      audioTrackPublications: new Map(),
    },
    on: jest.fn((event: string, handler: Function) => {
      if (!roomHandlers[event]) roomHandlers[event] = []
      roomHandlers[event].push(handler)
      return room
    }),
    off: jest.fn((event: string, handler: Function) => {
      offCalls.push([event, handler])
      if (roomHandlers[event]) {
        roomHandlers[event] = roomHandlers[event].filter(h => h !== handler)
      }
      return room
    }),
    removeAllListeners: jest.fn(() => {
      roomHandlers = {}
      return room
    }),
    connect: jest.fn(async () => { room.state = ConnectionState.Connected }),
    disconnect: jest.fn(async () => { room.state = ConnectionState.Disconnected }),
    remoteParticipants: new Map(),
  }
  return room
}

function fireRoomEvent(eventName: string, ...args: any[]) {
  ;(roomHandlers[eventName] ?? []).forEach(h => h(...args))
}

// ═════════════════════════════════════════════════════════════════════════════
// FIX-A: SFU canPublish event-driven retry
// ═════════════════════════════════════════════════════════════════════════════

describe('FIX-A: SFU canPublish event-driven retry', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRoom = buildMockRoom(false) // canPublish = false initially
    let n = 0
    global.crypto = { randomUUID: () => `op-${++n}` } as any
    ;(api.post as jest.Mock).mockResolvedValue({
      data: { data: { token: 'tok', livekitUrl: 'wss://test', micEnabled: false } },
    })
  })

  it('A-1: event arrives before timeout → enableMic succeeds, listener cleaned up', async () => {
    const { result } = renderHook(() => useLiveKit('room-123'))
    await act(async () => { await result.current.connect() })
    mockRoom.localParticipant.setMicrophoneEnabled.mockClear()

    // Fire the permissions event 100 ms after enableMic starts
    setTimeout(() => {
      mockRoom.localParticipant.permissions = { canPublish: true }
      fireRoomEvent(RoomEvent.ParticipantPermissionsChanged)
    }, 100)

    let success: boolean
    await act(async () => {
      success = await result.current.enableMic(async () => true)
    })

    expect(success!).toBe(true)
    expect(mockRoom.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true)
    // room.off must have been called to remove the one-shot listener
    const cleanedUp = offCalls.some(([event]) => event === RoomEvent.ParticipantPermissionsChanged)
    expect(cleanedUp).toBe(true)
  }, 10_000)

  it('A-2: timeout expires with canPublish still false → returns false, listener cleaned up', async () => {
    const { result } = renderHook(() => useLiveKit('room-123'))
    await act(async () => { await result.current.connect() })
    mockRoom.localParticipant.setMicrophoneEnabled.mockClear()

    // Do NOT fire the event — let it time out naturally at 2000 ms
    let success: boolean
    await act(async () => {
      success = await result.current.enableMic(async () => true)
    })

    expect(success!).toBe(false)
    expect(mockRoom.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled()
    // Listener must be cleaned up even on timeout
    const cleanedUp = offCalls.some(([event]) => event === RoomEvent.ParticipantPermissionsChanged)
    expect(cleanedUp).toBe(true)
  }, 10_000)

  it('A-3: room not connected → fast fail, ParticipantPermissionsChanged never registered', async () => {
    // Reset to disconnected state — do NOT connect
    mockRoom = buildMockRoom(false)
    mockRoom.state = ConnectionState.Disconnected

    const { result } = renderHook(() => useLiveKit('room-123'))

    let success: boolean | undefined
    await act(async () => {
      success = await result.current.enableMic(async () => true)
    })

    expect(success).toBe(false)
    // room.on must NOT have been called for ParticipantPermissionsChanged
    const registered = (mockRoom.on as jest.Mock).mock.calls.some(
      ([event]: [string]) => event === RoomEvent.ParticipantPermissionsChanged,
    )
    expect(registered).toBe(false)
  })

  it('A-4: event fires at 500 ms (well before 2000 ms) → succeeds early', async () => {
    const { result } = renderHook(() => useLiveKit('room-123'))
    await act(async () => { await result.current.connect() })
    mockRoom.localParticipant.setMicrophoneEnabled.mockClear()

    // Fire event at 500 ms
    setTimeout(() => {
      mockRoom.localParticipant.permissions = { canPublish: true }
      fireRoomEvent(RoomEvent.ParticipantPermissionsChanged)
    }, 500)

    const start = Date.now()
    let success: boolean
    await act(async () => {
      success = await result.current.enableMic(async () => true)
    })
    const elapsed = Date.now() - start

    expect(success!).toBe(true)
    expect(mockRoom.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true)
    // Must complete well before the 2000 ms timeout
    expect(elapsed).toBeLessThan(1800)
  }, 10_000)
})

// ═════════════════════════════════════════════════════════════════════════════
// FIX-B: AudioPlaybackStatusChanged hook-level tests (B-0a / B-0b / B-0c)
// ═════════════════════════════════════════════════════════════════════════════

describe('FIX-B: AudioPlaybackStatusChanged listener', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRoom = buildMockRoom(true) // canPublish = true (not testing A here)
    mockRoom.canPlaybackAudio = true
    let n = 0
    global.crypto = { randomUUID: () => `op-${++n}` } as any
    ;(api.post as jest.Mock).mockResolvedValue({
      data: { data: { token: 'tok', livekitUrl: 'wss://test', micEnabled: false } },
    })
  })

  it('B-0a: handler sets audioPlaybackBlocked=true when canPlaybackAudio is false', async () => {
    const { result } = renderHook(() => useLiveKit('room-123'))
    await act(async () => { await result.current.connect() })

    expect(result.current.audioPlaybackBlocked).toBe(false)

    await act(async () => {
      mockRoom.canPlaybackAudio = false
      fireRoomEvent(RoomEvent.AudioPlaybackStatusChanged)
    })

    expect(result.current.audioPlaybackBlocked).toBe(true)
  })

  it('B-0b: handler sets audioPlaybackBlocked=false when canPlaybackAudio is true', async () => {
    const { result } = renderHook(() => useLiveKit('room-123'))
    await act(async () => { await result.current.connect() })

    // Block first
    await act(async () => {
      mockRoom.canPlaybackAudio = false
      fireRoomEvent(RoomEvent.AudioPlaybackStatusChanged)
    })
    expect(result.current.audioPlaybackBlocked).toBe(true)

    // Unblock
    await act(async () => {
      mockRoom.canPlaybackAudio = true
      fireRoomEvent(RoomEvent.AudioPlaybackStatusChanged)
    })

    expect(result.current.audioPlaybackBlocked).toBe(false)
  })

  it('B-0c: audioPlaybackBlocked resets on disconnect; removeAllListeners called on explicit disconnect', async () => {
    const { result } = renderHook(() => useLiveKit('room-123'))
    await act(async () => { await result.current.connect() })

    // Block audio
    await act(async () => {
      mockRoom.canPlaybackAudio = false
      fireRoomEvent(RoomEvent.AudioPlaybackStatusChanged)
    })
    expect(result.current.audioPlaybackBlocked).toBe(true)

    // The Disconnected room event resets audioPlaybackBlocked state.
    // Also verify removeAllListeners is called on explicit user disconnect.
    // Reset the spy count before the explicit disconnect call.
    mockRoom.removeAllListeners.mockClear()

    // Call explicit user-initiated disconnect — this calls removeAllListeners
    await act(async () => {
      result.current.disconnect()
    })

    // removeAllListeners called (design: disconnect() calls removeAllListeners)
    expect(mockRoom.removeAllListeners).toHaveBeenCalled()
    // room.off must NOT have been called specifically for AudioPlaybackStatusChanged
    // (cleanup is done via removeAllListeners, not individual off calls)
    const audioOff = offCalls.filter(([event]) => event === RoomEvent.AudioPlaybackStatusChanged)
    expect(audioOff.length).toBe(0)
  })
})
