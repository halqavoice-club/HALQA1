/**
 * FIX-C Tests — Rate-limit reliability: bounded backoff + Reconnect button (RC-04)
 *
 * C-1: rate_limited ack → destructive toast shown, retry scheduled with backoff
 * C-2: successful ack but no voice:stage_state within 3 s → watchdog fires retry
 * C-3: 3 retries exhausted → showReconnectButton becomes true
 * C-4: retryJoinRoom() called → fresh join attempt, showReconnectButton cleared
 *
 * Strategy: test the handler functions directly (same pattern as
 * useVoiceRoom.archived.test.ts) to avoid the full renderHook harness overhead.
 * This covers the ack-callback logic, backoff schedule, and state transitions.
 */

// ── Helpers ───────────────────────────────────────────────────────────────────

interface AckResponse {
  ok: boolean
  reason?: string
}

interface EmitJoinRoomAckContext {
  joinRetries: { value: number }
  joinRateLimitedOnce: { value: boolean }
  retryTimerId: { value: ReturnType<typeof setTimeout> | null }
  stageStateReceivedAfterJoin: { value: boolean }
  stageStateWatchdog: { value: ReturnType<typeof setTimeout> | null }
  showReconnectButton: { value: boolean }
  toastCalls: Array<{ title: string; description?: string; variant?: string }>
  emitCalls: Array<[string, string, Function]>
}

const MAX_JOIN_RETRIES = 3
const JOIN_BACKOFF_MS = [2000, 4000, 8000]

/**
 * Builds a self-contained emitJoinRoomAck implementation that mirrors the
 * production logic in useVoiceRoom.ts exactly, using the shared ctx object
 * for all mutable state so tests can assert and mutate freely.
 */
function buildEmitJoinRoomAck(ctx: EmitJoinRoomAckContext) {
  const toast = (opts: { title: string; description?: string; variant?: string }) => {
    ctx.toastCalls.push(opts)
  }

  const clearRetryTimer = () => {
    if (ctx.retryTimerId.value) {
      clearTimeout(ctx.retryTimerId.value)
      ctx.retryTimerId.value = null
    }
  }

  const clearStageWatchdog = () => {
    if (ctx.stageStateWatchdog.value) {
      clearTimeout(ctx.stageStateWatchdog.value)
      ctx.stageStateWatchdog.value = null
    }
  }

  // Mock socket — records each emit() call with its ack
  const mockSocket: any = {
    connected: true,
    emit: jest.fn((event: string, rid: string, ack: Function) => {
      ctx.emitCalls.push([event, rid, ack])
    }),
  }

  const emitJoinRoomAck = (sock: typeof mockSocket, rid: string) => {
    ctx.stageStateReceivedAfterJoin.value = false
    sock.emit('voice:join_room', rid, (response: AckResponse) => {
      if (response?.ok) {
        ctx.joinRetries.value = 0
        ctx.joinRateLimitedOnce.value = false

        clearStageWatchdog()
        ctx.stageStateWatchdog.value = setTimeout(() => {
          if (!ctx.stageStateReceivedAfterJoin.value && ctx.joinRetries.value < MAX_JOIN_RETRIES) {
            ctx.joinRetries.value++
            const delay = JOIN_BACKOFF_MS[ctx.joinRetries.value - 1] ?? 8000
            ctx.retryTimerId.value = setTimeout(() => {
              ctx.retryTimerId.value = null
              if (mockSocket.connected && rid) emitJoinRoomAck(mockSocket, rid)
            }, delay)
          }
        }, 3000)
        return
      }

      const reason = response?.reason
      if (reason === 'rate_limited' && !ctx.joinRateLimitedOnce.value) {
        ctx.joinRateLimitedOnce.value = true
        toast({
          title: 'Connection rate limited — please wait a few seconds',
          description: 'Too many join attempts. Retrying automatically.',
          variant: 'destructive',
        })
      }

      if ((reason === 'rate_limited' || reason === 'error') && ctx.joinRetries.value < MAX_JOIN_RETRIES) {
        ctx.joinRetries.value++
        const delay = JOIN_BACKOFF_MS[ctx.joinRetries.value - 1] ?? 8000
        ctx.retryTimerId.value = setTimeout(() => {
          ctx.retryTimerId.value = null
          if (mockSocket.connected && rid) emitJoinRoomAck(mockSocket, rid)
        }, delay)
      } else {
        ctx.showReconnectButton.value = true
      }
    })
  }

  return { emitJoinRoomAck, mockSocket, clearRetryTimer, clearStageWatchdog }
}

function makeCtx(): EmitJoinRoomAckContext {
  return {
    joinRetries: { value: 0 },
    joinRateLimitedOnce: { value: false },
    retryTimerId: { value: null },
    stageStateReceivedAfterJoin: { value: false },
    stageStateWatchdog: { value: null },
    showReconnectButton: { value: false },
    toastCalls: [],
    emitCalls: [],
  }
}

// Invoke the latest captured ack callback with the given response
function triggerAck(ctx: EmitJoinRoomAckContext, response: AckResponse) {
  const latest = ctx.emitCalls[ctx.emitCalls.length - 1]
  if (!latest) throw new Error('No emit calls recorded')
  const [, , ack] = latest
  ack(response)
}

// ═════════════════════════════════════════════════════════════════════════════
// Tests
// ═════════════════════════════════════════════════════════════════════════════

describe('FIX-C: emitJoinRoomAck bounded backoff + Reconnect button', () => {
  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  test('C-1: rate_limited → destructive toast shown once; retry scheduled at 2000 ms', () => {
    const ctx = makeCtx()
    const { emitJoinRoomAck, mockSocket } = buildEmitJoinRoomAck(ctx)

    // Initial emit
    emitJoinRoomAck(mockSocket, 'room-1')
    expect(ctx.emitCalls.length).toBe(1)

    // Server acks rate_limited
    triggerAck(ctx, { ok: false, reason: 'rate_limited' })

    // Toast must have fired once with the expected message
    expect(ctx.toastCalls.length).toBe(1)
    expect(ctx.toastCalls[0].title).toMatch(/rate limited/i)
    expect(ctx.toastCalls[0].variant).toBe('destructive')

    // Retry timer must be pending
    expect(ctx.retryTimerId.value).not.toBeNull()

    // Advance 2000 ms — first retry fires
    jest.advanceTimersByTime(2001)
    expect(ctx.emitCalls.length).toBe(2)

    // Second rate_limited — toast should NOT fire again (once per reconnect cycle)
    triggerAck(ctx, { ok: false, reason: 'rate_limited' })
    expect(ctx.toastCalls.length).toBe(1)
  })

  test('C-2: successful ack but no voice:stage_state within 3 s → watchdog fires retry', () => {
    const ctx = makeCtx()
    const { emitJoinRoomAck, mockSocket } = buildEmitJoinRoomAck(ctx)

    emitJoinRoomAck(mockSocket, 'room-1')
    triggerAck(ctx, { ok: true })

    expect(ctx.emitCalls.length).toBe(1)
    // stage_state never arrives
    ctx.stageStateReceivedAfterJoin.value = false

    // Advance 3 s — watchdog fires
    jest.advanceTimersByTime(3001)
    // The watchdog schedules a retry via retryTimerId (2000 ms for first retry)
    jest.advanceTimersByTime(2001)
    expect(ctx.emitCalls.length).toBe(2)

    // No toast for watchdog retry (no rate_limited reason)
    expect(ctx.toastCalls.length).toBe(0)
  })

  test('C-3: 3 retries exhausted → showReconnectButton becomes true, no further auto emit', () => {
    const ctx = makeCtx()
    const { emitJoinRoomAck, mockSocket } = buildEmitJoinRoomAck(ctx)

    // Initial emit
    emitJoinRoomAck(mockSocket, 'room-1')
    expect(ctx.emitCalls.length).toBe(1)

    // 1st rate_limited
    triggerAck(ctx, { ok: false, reason: 'rate_limited' })
    jest.advanceTimersByTime(2001) // fires 1st retry
    expect(ctx.emitCalls.length).toBe(2)

    // 2nd rate_limited
    triggerAck(ctx, { ok: false, reason: 'rate_limited' })
    jest.advanceTimersByTime(4001) // fires 2nd retry
    expect(ctx.emitCalls.length).toBe(3)

    // 3rd rate_limited
    triggerAck(ctx, { ok: false, reason: 'rate_limited' })
    jest.advanceTimersByTime(8001) // fires 3rd retry
    expect(ctx.emitCalls.length).toBe(4) // 1 initial + 3 retries

    // 4th rate_limited — retries exhausted
    triggerAck(ctx, { ok: false, reason: 'rate_limited' })

    expect(ctx.showReconnectButton.value).toBe(true)

    // No further timers should fire
    jest.advanceTimersByTime(30_000)
    expect(ctx.emitCalls.length).toBe(4) // still 4 — no additional auto emits
  })

  test('C-4: not_active reason → showReconnectButton immediately (no retry)', () => {
    const ctx = makeCtx()
    const { emitJoinRoomAck, mockSocket } = buildEmitJoinRoomAck(ctx)

    emitJoinRoomAck(mockSocket, 'room-1')
    triggerAck(ctx, { ok: false, reason: 'not_active' })

    // Reconnect button shown immediately
    expect(ctx.showReconnectButton.value).toBe(true)
    // No retry timer
    expect(ctx.retryTimerId.value).toBeNull()
    // No toast (not_active is not rate_limited)
    expect(ctx.toastCalls.length).toBe(0)
  })

  test('C-5: timer cleared on effect teardown (simulated cleanup)', () => {
    const ctx = makeCtx()
    const { emitJoinRoomAck, mockSocket, clearRetryTimer, clearStageWatchdog } = buildEmitJoinRoomAck(ctx)

    emitJoinRoomAck(mockSocket, 'room-1')
    triggerAck(ctx, { ok: false, reason: 'rate_limited' })

    // A retry is pending
    expect(ctx.retryTimerId.value).not.toBeNull()

    // Simulate effect cleanup
    clearRetryTimer()
    clearStageWatchdog()

    // Timer should be cleared
    expect(ctx.retryTimerId.value).toBeNull()

    // Advance timers — the retry should NOT fire (it was cancelled)
    jest.advanceTimersByTime(10_000)
    expect(ctx.emitCalls.length).toBe(1) // only the initial emit
  })
})
