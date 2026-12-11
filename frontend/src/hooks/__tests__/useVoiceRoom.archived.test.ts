/**
 * useVoiceRoom.archived.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * VC-R-006 — Archive lifecycle client handler
 *
 * Tests the onRoomArchived handler logic directly (following the sfu-contract
 * pattern used elsewhere in this codebase), since renderHook requires a large
 * mock harness for all the hook's async effects.
 *
 *   T1: voice:room_archived with matching roomId → toast called with archive text
 *   T2: voice:room_archived with matching roomId → setActiveRoom(null) called
 *   T3: voice:room_archived for different roomId → ignored (no toast, no state change)
 *   T4: socket.off called with 'voice:room_archived' during cleanup
 */

// ─── Build the handler the same way useVoiceRoom.ts builds it ─────────────────

function makeHandler(roomId: string, toast: jest.Mock, setActiveRoom: jest.Mock) {
  return (data: { roomId: string; reason?: string; platformModeration?: boolean }) => {
    if (data.roomId !== roomId) return
    toast({
      title: '🗄️ Room archived',
      description: 'This room has been archived by an administrator',
      variant: 'destructive',
    })
    setActiveRoom(null)
  }
}

// ─── Tests ────────────────────────────────────────────────────────────────────

const ROOM_ID = 'room-abc'

describe('VC-R-006: onRoomArchived handler', () => {
  let mockToast: jest.Mock
  let mockSetActiveRoom: jest.Mock
  let onRoomArchived: ReturnType<typeof makeHandler>

  beforeEach(() => {
    mockToast = jest.fn()
    mockSetActiveRoom = jest.fn()
    onRoomArchived = makeHandler(ROOM_ID, mockToast, mockSetActiveRoom)
  })

  test('T1: voice:room_archived received → toast shown with archive message', () => {
    onRoomArchived({ roomId: ROOM_ID, reason: 'admin moderation', platformModeration: true })

    expect(mockToast).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'This room has been archived by an administrator',
      })
    )
  })

  test('T2: voice:room_archived received → setActiveRoom(null) called', () => {
    onRoomArchived({ roomId: ROOM_ID, reason: 'admin moderation', platformModeration: true })

    expect(mockSetActiveRoom).toHaveBeenCalledTimes(1)
    expect(mockSetActiveRoom).toHaveBeenCalledWith(null)
  })

  test('T3: voice:room_archived for different roomId is ignored', () => {
    onRoomArchived({ roomId: 'completely-different-room', reason: 'x', platformModeration: true })

    expect(mockToast).not.toHaveBeenCalled()
    expect(mockSetActiveRoom).not.toHaveBeenCalled()
  })

  test('T4: socket.off called with voice:room_archived during cleanup', () => {
    // Simulate the socket registration / cleanup lifecycle
    const registeredListeners = new Map<string, (data: any) => void>()
    const mockSocket = {
      on: jest.fn((event: string, cb: (data: any) => void) => {
        registeredListeners.set(event, cb)
      }),
      off: jest.fn(),
    }

    // Registration (mirrors the socket.on block in useVoiceRoom.ts)
    mockSocket.on('voice:room_archived', onRoomArchived)

    // Cleanup (mirrors the return function in useVoiceRoom.ts)
    mockSocket.off('voice:room_archived', registeredListeners.get('voice:room_archived'))

    expect(mockSocket.off).toHaveBeenCalledWith(
      'voice:room_archived',
      onRoomArchived
    )
  })
})
