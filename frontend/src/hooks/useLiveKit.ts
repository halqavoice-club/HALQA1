'use client'

/**
 * useLiveKit — Voice Room LiveKit hook (VOICE CLUB ONLY)
 *
 * LC-007: This hook is scoped exclusively to the Voice Club (VoiceRoomView).
 * Do NOT use this hook in live class components. The live class system
 * (LiveClassRoomImpl.tsx) manages its own LiveKit Room instance inline
 * and emits `liveclass:speaking` socket events — not `voice:speaking`.
 * Mixing the two would emit wrong event names and break speaker detection.
 *
 * For live class audio, use the inline connectLiveKit() function in
 * LiveClassRoomImpl.tsx, or useLiveKitAudio() on mobile.
 */
import { useEffect, useRef, useState, useCallback } from 'react'
import {
  Room,
  RoomEvent,
  Track,
  Participant,
  RemoteParticipant,
  RemoteTrackPublication,
  ConnectionState,
  ConnectionQuality,
  DisconnectReason,
  type RemoteAudioTrack,
} from 'livekit-client'
import api from '@/lib/api'
import { useVoiceStore } from '@/store/voice.store'
import { getSocket } from '@/lib/socket'
import { useNetworkQuality, qualityToAudioBitrate } from '@/hooks/useNetworkQuality'

export interface LiveKitState {
  room: Room | null
  connectionState: ConnectionState
  // LB-P1-1: self connection quality from LiveKit RoomEvent.ConnectionQualityChanged
  connectionQuality: ConnectionQuality
  isMicEnabled: boolean
  isMicPending: boolean  // SEC01-WEB-P1-R2: mic activation in progress (hardware capture pending)
  activeSpeakers: Set<string>
  // FIX-B: browser autoplay policy — true when AudioContext is blocked
  audioPlaybackBlocked: boolean
  connect: () => Promise<void>
  disconnect: () => void
  toggleMic: () => Promise<void>
  // Called by useVoiceRoom when Socket.IO says role changed — no reconnect needed
  // SEC01-WEB-P1-R2: MANDATORY authorize callback - backend permission check required before hardware activation
  enableMic: (authorize: () => Promise<boolean>) => Promise<boolean>
  disableMic: () => Promise<void>
  // FIX-B: call room.startAudio() from a synchronous user-gesture handler
  startAudio: () => Promise<void>
}

// ─── Reconnect policy ─────────────────────────────────────────────────────────
// These reasons are user-initiated or fatal — do NOT auto-reconnect.
const NO_RECONNECT_REASONS = new Set([
  DisconnectReason.CLIENT_INITIATED,
  DisconnectReason.ROOM_DELETED,
  DisconnectReason.PARTICIPANT_REMOVED,
])

const MAX_RECONNECT_ATTEMPTS = 5
const BASE_RECONNECT_DELAY_MS = 1500 // doubles each attempt: 1.5s → 3s → 6s → 12s → 24s

// ─── Audio element pool ───────────────────────────────────────────────────────
// One RemoteAudioTrack per remote participant identity.
// Use track.attach() / track.detach() — never manual MediaStream construction.
// Elements are positioned off-screen (not display:none) to prevent browsers
// and LiveKit's adaptiveStream from pausing them.
const audioTracks = new Map<string, RemoteAudioTrack>()

function attachAudio(identity: string, track: RemoteAudioTrack) {
  detachAudio(identity)
  const el = track.attach()
  // Phase 6 / Correction A: opaque participant identity for Layer-1/Layer-2 selectors.
  // Value is the HALQA userId UUID (the LiveKit token identity) — no PII.
  el.setAttribute('data-remote-identity', identity)
  el.setAttribute('playsinline', '') // iOS Safari
  // Off-screen but technically visible — prevents autoplay suppression
  el.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;'
  document.body.appendChild(el)
  audioTracks.set(identity, track)
  const tryPlay = () => el.play().catch(() => {})
  tryPlay()
  document.addEventListener('click',      tryPlay, { once: true })
  document.addEventListener('touchstart', tryPlay, { once: true })
}

function detachAudio(identity: string) {
  const track = audioTracks.get(identity)
  if (track) {
    track.detach().forEach(el => el.remove())
    audioTracks.delete(identity)
  }
}

function detachAllAudio() {
  audioTracks.forEach(t => t.detach().forEach(el => el.remove()))
  audioTracks.clear()
}

// ─── Hook ─────────────────────────────────────────────────────────────────────
export function useLiveKit(roomId: string | null): LiveKitState {
  const { setSpeaking } = useVoiceStore()

  // LB-CHANGE-001: network quality drives audio bitrate adaptation (mirrors mobile Phase 2)
  const { quality } = useNetworkQuality()

  const roomRef                = useRef<Room | null>(null)
  const reconnectTimer         = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tokenRefreshTimerRef   = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reconnectAttempts      = useRef(0)
  const isUnmounted            = useRef(false)
  const isConnecting           = useRef(false)
  const isInitialConnectionRef = useRef(true)   // FIX-01: distinguish initial from reconnect
  const localMicIntentRef      = useRef(false)  // FIX-01: track user's current mic intent
  
  // SEC01-WEB-P1-R2: Monotonic operation versioning for race protection
  interface MicOperation {
    id: string
    type: 'ENABLE' | 'DISABLE'
    timestamp: number
    aborted: boolean
  }
  const pendingMicOpRef = useRef<MicOperation | null>(null)

  // Start as Connecting so the banner doesn't flash before the first connect() completes.
  // Once connect() fails or the room reports Disconnected, state transitions correctly.
  const [connectionState,   setConnectionState]   = useState<ConnectionState>(ConnectionState.Connecting)
  const [connectionQuality, setConnectionQuality] = useState<ConnectionQuality>(ConnectionQuality.Unknown)
  const [isMicEnabled, setIsMicEnabled]           = useState(false)
  const [isMicPending, setIsMicPending]           = useState(false)  // SEC01-WEB-P1-R2: mic activation in progress
  const [activeSpeakers, setActiveSpeakers]       = useState<Set<string>>(new Set())
  const activeSpeakersRef = useRef<Set<string>>(new Set())
  // FIX-B: browser autoplay policy state
  const [audioPlaybackBlocked, setAudioPlaybackBlocked] = useState(false)

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimer.current) { clearTimeout(reconnectTimer.current); reconnectTimer.current = null }
  }, [])

  // ── Core connect — called ONCE per room session ────────────────────────────
  const connect = useCallback(async () => {
    if (!roomId) return
    if (isUnmounted.current) return
    if (isConnecting.current) return
    if (roomRef.current?.state === ConnectionState.Connected) return

    isConnecting.current = true
    clearReconnectTimer()

    if (roomRef.current) {
      roomRef.current.removeAllListeners()
      roomRef.current.disconnect()
      roomRef.current = null
    }
    detachAllAudio()

    try {
      // Fetch token — backend returns micEnabled based on current role.
      // Token always has canPublish: true; mic state is controlled here, not by token.
      const res = await api.post(`/voice/${roomId}/livekit-token`)
      const { token, livekitUrl, micEnabled } = res.data.data

      if (isUnmounted.current) return

      const room = new Room({
        // ─── Phase 4: Low-network LiveKit optimizations ──────────────────────
        // adaptiveStream: false — prevents LiveKit silencing off-screen audio
        // elements (critical for voice-only rooms with no video in viewport).
        adaptiveStream: false,

        // dynacast: only publish when subscribers exist — saves uplink on 2G/3G
        dynacast: true,

        // Phase 7: aggressive reconnect for unstable mobile networks
        // Retries: 2s, 4s, 6s, 8s, 10s (max 5 attempts before giving up)
        reconnectPolicy: {
          nextRetryDelayInMs: (context) => {
            if (context.retryCount >= 5) return null
            return Math.min((context.retryCount + 1) * 2000, 10_000)
          },
        },

        // Phase 4: voice-quality audio capture settings
        audioCaptureDefaults: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl:  true,
          // sampleRate: 16000 would save bandwidth further but reduces quality
          // Leaving at default (48kHz) — bitrate is the primary lever instead
        },

        // Phase 4: audio publish defaults with DTX (silence suppression)
        // DTX reduces uplink ~70% when the mic is open but nobody is speaking.
        // This is especially important for audience members who have canPublish:true
        // but are not speaking — they use almost no bandwidth.
        publishDefaults: {
          dtx:          true,   // Discontinuous Transmission — silence suppression
          red:          true,   // Redundancy / FEC — recovers ~15% packet loss
          audioPreset: {
            maxBitrate:  96_000, // 96kbps max — good-quality voice
          },
        },
      })

      roomRef.current = room

      room.on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
        if (isUnmounted.current) return
        setConnectionState(state)
        if (state === ConnectionState.Connected) {
          reconnectAttempts.current = 0
          clearReconnectTimer()
        }
      })

      // LB-P1-3: track local participant's connection quality from the SFU.
      // Used by VoiceRoomView to show a minimal quality indicator in the header.
      room.on(RoomEvent.ConnectionQualityChanged, (qual: ConnectionQuality, participant) => {
        if (isUnmounted.current) return
        // Only track our own quality (local participant identity may not be set yet at
        // subscribe time, so also accept when participant matches the local participant)
        if (participant === room.localParticipant) {
          setConnectionQuality(qual)
        }
      })

      // FIX-B: register AudioPlaybackStatusChanged listener so we can surface
      // the browser autoplay-blocked state to VoiceRoomView for the Enable Audio banner.
      // Event string confirmed as "audioPlaybackChanged" in livekit-client 2.5.4.
      room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
        if (isUnmounted.current) return
        setAudioPlaybackBlocked(!room.canPlaybackAudio)
      })

      room.on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        if (isUnmounted.current) return
        setIsMicEnabled(false)
        setActiveSpeakers(new Set())
        activeSpeakersRef.current = new Set()
        // FIX-B: reset audio-blocked state on disconnect so stale banner never persists
        setAudioPlaybackBlocked(false)
        detachAllAudio()

        // Clear any pending token refresh timer
        if (tokenRefreshTimerRef.current) {
          clearTimeout(tokenRefreshTimerRef.current)
          tokenRefreshTimerRef.current = null
        }

        const shouldReconnect = reason === undefined || !NO_RECONNECT_REASONS.has(reason)
        if (shouldReconnect && reconnectAttempts.current < MAX_RECONNECT_ATTEMPTS) {
          const delay = BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts.current)
          reconnectAttempts.current += 1
          // connect() always fetches a fresh token — handles 1h TTL expiry transparently
          reconnectTimer.current = setTimeout(() => { isConnecting.current = false; connect() }, delay)
        }
      })

      // ── Token refresh: proactive reconnect 2 min before 10-minute token expires ──
      // The LiveKit token TTL is 10m (INV-001). At 8 min we gracefully reconnect
      // so the user never sees a forced disconnection from token expiry.
      // 2-minute buffer provides margin for clock drift and network latency.
      const TOKEN_REFRESH_MS = 8 * 60 * 1000 // 8 minutes — proactive refresh 2 min before 10m TTL expiry
      tokenRefreshTimerRef.current = setTimeout(() => {
        if (isUnmounted.current) return
        const r = roomRef.current
        if (r && r.state === ConnectionState.Connected) {
          // Reset reconnect counter so the next connect() is treated as fresh
          reconnectAttempts.current = 0
          isConnecting.current = false
          r.disconnect() // triggers Disconnected → connect() with a new token
        }
      }, TOKEN_REFRESH_MS)

      room.on(RoomEvent.Reconnecting, () => {
        if (!isUnmounted.current) setConnectionState(ConnectionState.Reconnecting)
      })

      room.on(RoomEvent.Reconnected, () => {
        if (isUnmounted.current) return
        reconnectAttempts.current = 0
        clearReconnectTimer()
        setConnectionState(ConnectionState.Connected)
        room.remoteParticipants.forEach((p) => {
          p.audioTrackPublications.forEach((pub) => {
            if (pub.track && pub.isSubscribed) attachAudio(p.identity, pub.track as RemoteAudioTrack)
          })
        })
      })

      room.on(RoomEvent.TrackSubscribed, (track, _pub: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (!isUnmounted.current && track.kind === Track.Kind.Audio) {
          attachAudio(participant.identity, track as RemoteAudioTrack)
        }
      })

      room.on(RoomEvent.TrackUnsubscribed, (track, _pub: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (track.kind === Track.Kind.Audio) detachAudio(participant.identity)
      })

      room.on(RoomEvent.TrackMuted, (pub, participant) => {
        if (participant.identity === room.localParticipant.identity) {
          if (pub.source === Track.Source.Microphone) {
            setIsMicEnabled(false)
            localMicIntentRef.current = false  // FIX-01: track SDK-driven state changes
          }
        }
        // Remote track mute/unmute is handled by LiveKit internally via track.attach()
      })

      room.on(RoomEvent.TrackUnmuted, (pub, participant) => {
        if (participant.identity === room.localParticipant.identity) {
          if (pub.source === Track.Source.Microphone) {
            setIsMicEnabled(true)
            localMicIntentRef.current = true  // FIX-01: track SDK-driven state changes
          }
        }
      })

      room.on(RoomEvent.LocalTrackPublished, (pub) => {
        if (pub.source === Track.Source.Microphone) setIsMicEnabled(!pub.isMuted)
      })

      room.on(RoomEvent.LocalTrackUnpublished, (pub) => {
        if (pub.source === Track.Source.Microphone) setIsMicEnabled(false)
      })

      room.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
        detachAudio(participant.identity)
        setSpeaking(participant.identity, false)
      })

      room.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
        if (isUnmounted.current) return
        const newIds  = new Set(speakers.map((s) => s.identity))
        const prevIds = activeSpeakersRef.current
        prevIds.forEach(id => { if (!newIds.has(id)) setSpeaking(id, false) })
        activeSpeakersRef.current = newIds
        setActiveSpeakers(new Set(newIds))
        const socket = getSocket()
        if (socket) {
          socket.emit('voice:speaking', { roomId, speaking: newIds.has(room.localParticipant.identity) })
        }
        speakers.forEach((s) => setSpeaking(s.identity, true))
      })

      // D-3: Guarded test-only relay-forcing path.
      // Gate: AUDIO_E2E_FORCE_RELAY_ICE=1 consumed from the browser env at build time
      // via NEXT_PUBLIC_AUDIO_E2E_FORCE_RELAY_ICE. This env var must NEVER be set in
      // any production build or deployment. It is an opt-in for the scheduled TURN
      // E2E test suite on the designated local gate machine only.
      // Conditions (D-3):
      //   1. Existing ICE servers are merged, never replaced.
      //   2. Production activation is prevented — the flag is not set in production.
      //   3. The TURN test must assert the selected ICE candidate pair uses relay.
      const connectOpts: Parameters<typeof room.connect>[2] = {}
      if (typeof process !== 'undefined' &&
          process.env.NEXT_PUBLIC_AUDIO_E2E_FORCE_RELAY_ICE === '1') {
        const turnUrls = (process.env.NEXT_PUBLIC_AUDIO_E2E_TURN_URLS || '').split(',').filter(Boolean)
        const turnUsername = process.env.NEXT_PUBLIC_AUDIO_E2E_TURN_USERNAME || ''
        const turnCredential = process.env.NEXT_PUBLIC_AUDIO_E2E_TURN_CREDENTIAL || ''
        if (turnUrls.length > 0 && turnUsername && turnCredential) {
          // Merge: preserve any existing ICE servers and add the relay server.
          const existingServers: RTCIceServer[] = [] // Room default has no explicit iceServers
          connectOpts.rtcConfig = {
            iceTransportPolicy: 'relay',
            iceServers: [
              ...existingServers,
              { urls: turnUrls, username: turnUsername, credential: turnCredential },
            ],
          }
        }
      }
      await room.connect(livekitUrl, token, connectOpts)

      if (isUnmounted.current) { room.disconnect(); detachAllAudio(); return }

      // Attach audio for participants already in the room
      room.remoteParticipants.forEach((p) => {
        p.audioTrackPublications.forEach((pub) => {
          if (pub.track && pub.isSubscribed) attachAudio(p.identity, pub.track as RemoteAudioTrack)
        })
      })

      // FIX-01 + C1A: On initial connection, always start listening-only. On reconnection, preserve local intent.
      if (isInitialConnectionRef.current) {
        // C1A: Always start listening-only on initial connection for security
        // Ignore backend micEnabled hint to prevent unauthorized mic activation
        await room.localParticipant.setMicrophoneEnabled(false)
        setIsMicEnabled(false)
        localMicIntentRef.current = false
        isInitialConnectionRef.current = false
      } else {
        // Reconnection: user's CURRENT local intent is authoritative
        // (preserves explicit OFF if user muted before disconnect,
        //  preserves explicit ON if user was actively speaking)
        await room.localParticipant.setMicrophoneEnabled(localMicIntentRef.current)
        setIsMicEnabled(localMicIntentRef.current)
      }

    } catch (err: any) {
      const isTransient =
        err?.message?.includes('network') ||
        err?.message?.includes('timeout') ||
        err?.message?.includes('fetch') ||
        err?.status >= 500 ||
        err?.status === undefined

      if (isTransient && !isUnmounted.current && reconnectAttempts.current < MAX_RECONNECT_ATTEMPTS) {
        const delay = BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts.current)
        reconnectAttempts.current += 1
        reconnectTimer.current = setTimeout(() => { isConnecting.current = false; connect() }, delay)
      }
    } finally {
      isConnecting.current = false
    }
  }, [roomId, setSpeaking, clearReconnectTimer]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Explicit disconnect (user-initiated) ──────────────────────────────────
  const disconnect = useCallback(() => {
    // SEC01-WEB-P1-R2: Abort any pending microphone operations on disconnect
    if (pendingMicOpRef.current?.type === 'ENABLE') {
      pendingMicOpRef.current.aborted = true
    }
    
    clearReconnectTimer()
    reconnectAttempts.current = 0
    isConnecting.current = false
    isInitialConnectionRef.current = true   // FIX-01: reset for next connection
    localMicIntentRef.current = false       // FIX-01: reset mic intent
    if (roomRef.current) {
      // Clear token refresh timer before disconnecting
      if (tokenRefreshTimerRef.current) {
        clearTimeout(tokenRefreshTimerRef.current)
        tokenRefreshTimerRef.current = null
      }
      roomRef.current.removeAllListeners()
      roomRef.current.disconnect()
      roomRef.current = null
    }
    detachAllAudio()
    setConnectionState(ConnectionState.Disconnected)
    setIsMicEnabled(false)
    setActiveSpeakers(new Set())
    activeSpeakersRef.current = new Set()
  }, [clearReconnectTimer])

  // ── Mic controls — called by useVoiceRoom on role change via Socket.IO ────
  // These never reconnect. They just enable/disable the local mic track.
  // SEC01-WEB-P1-R2: Mandatory authorize callback with operation versioning
  const enableMic = useCallback(async (authorize: () => Promise<boolean>): Promise<boolean> => {
    const room = roomRef.current
    if (!room || room.state !== ConnectionState.Connected) {
      console.warn('[useLiveKit] Cannot enable microphone: Room not connected')
      return false
    }
    
    // SEC01-WEB-P1-R2: Create unique operation ID for this ENABLE attempt
    const op: MicOperation = {
      id: crypto.randomUUID(),
      type: 'ENABLE',
      timestamp: Date.now(),
      aborted: false
    }
    pendingMicOpRef.current = op
    
    // M1-B-7F: Set pending state at operation start
    setIsMicPending(true)
    
    // SEC01-WEB-P1-R2: MANDATORY backend authorization check
    let authorized = false
    try {
      authorized = await authorize()
      if (!authorized) {
        console.warn('[useLiveKit] Backend authorization denied microphone access')
        // M1-B-7F: Clear pending state on authorization failure (operation-ID check)
        if (pendingMicOpRef.current?.id === op.id) {
          setIsMicPending(false)
        }
        return false
      }
    } catch (err) {
      console.warn('[useLiveKit] Backend authorization check failed:', err)
      // M1-B-7F: Clear pending state on authorization error (operation-ID check)
      if (pendingMicOpRef.current?.id === op.id) {
        setIsMicPending(false)
      }
      return false
    }
    
    // SEC01-WEB-P1-R2: Check if THIS operation was superseded or aborted during authorization
    if (op.aborted || pendingMicOpRef.current?.id !== op.id) {
      console.warn('[useLiveKit] Microphone enable cancelled: superseded by newer operation')
      // M1-B-7F: Clear pending state on abort detection (operation-ID check)
      if (pendingMicOpRef.current?.id === op.id) {
        setIsMicPending(false)
      }
      return false
    }
    
    // M1-B-7K Issue #2: Check MediaSession PAUSE state — OFF-wins contract
    // If user pressed headset PAUSE button, block microphone activation
    // even if backend authorization succeeded. User pause intent is
    // authoritative and supersedes delayed backend approval.
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      if (navigator.mediaSession.playbackState === 'paused') {
        console.warn('[useLiveKit] Microphone enable blocked: MediaSession is paused (OFF-wins contract)')
        if (pendingMicOpRef.current?.id === op.id) {
          setIsMicPending(false)
        }
        return false
      }
    }
    
    // FIX-A: If SFU canPublish has not propagated yet, wait for the
    // ParticipantPermissionsChanged event (up to 2000 ms) before checking.
    // The backend PATCH /mute returns before the LiveKit SFU signal channel
    // delivers the updated permissions to the client (typically 50–400 ms later).
    const perms = room.localParticipant?.permissions
    if (!perms || perms.canPublish !== true) {
      // Slow path: wait for SFU permission propagation, up to 2000 ms
      await new Promise<void>((resolve) => {
        let settled = false
        let timeoutHandle: ReturnType<typeof setTimeout>

        const onPermsChanged = () => {
          if (settled) return
          settled = true
          clearTimeout(timeoutHandle)
          room.off(RoomEvent.ParticipantPermissionsChanged, onPermsChanged)
          resolve()
        }

        timeoutHandle = setTimeout(() => {
          if (settled) return
          settled = true
          room.off(RoomEvent.ParticipantPermissionsChanged, onPermsChanged)
          resolve() // proceed to the existing perms check regardless; it may still fail
        }, 2000)

        room.on(RoomEvent.ParticipantPermissionsChanged, onPermsChanged)
      })

      // SEC01-WEB-P1-R2: Re-check abort after async wait
      if (op.aborted || pendingMicOpRef.current?.id !== op.id) {
        if (pendingMicOpRef.current?.id === op.id) setIsMicPending(false)
        return false
      }
    }

    // EXISTING guard — re-read latest permissions after potential async wait
    const latestPerms = room.localParticipant?.permissions
    if (!latestPerms || latestPerms.canPublish !== true) {
      console.warn('[useLiveKit] Cannot enable microphone: SFU publishing permission not granted')
      // M1-B-7F: Clear pending state on SFU permission failure (operation-ID check)
      if (pendingMicOpRef.current?.id === op.id) {
        setIsMicPending(false)
      }
      return false
    }
    
    try {
      await room.localParticipant.setMicrophoneEnabled(true)
      
      // SEC01-WEB-P1-R2: Final check - if aborted during SDK call, force disable
      if (op.aborted || pendingMicOpRef.current?.id !== op.id) {
        console.warn('[useLiveKit] Microphone enable aborted after SDK activation - forcing disable')
        await room.localParticipant.setMicrophoneEnabled(false).catch(() => {})
        setIsMicEnabled(false)
        // M1-B-7F: Clear pending state on post-SDK abort (operation-ID check)
        if (pendingMicOpRef.current?.id === op.id) {
          setIsMicPending(false)
        }
        return false
      }
      
      setIsMicEnabled(true)
      localMicIntentRef.current = true
      // M1-B-7F: Clear pending state on success (operation-ID check)
      if (pendingMicOpRef.current?.id === op.id) {
        setIsMicPending(false)
      }
      return true
    } catch (err) {
      console.warn('[useLiveKit] Failed to enable microphone:', err)
      setIsMicEnabled(false)
      // M1-B-7F: Clear pending state on SDK failure (operation-ID check)
      if (pendingMicOpRef.current?.id === op.id) {
        setIsMicPending(false)
      }
      throw err
    }
  }, [])

  const disableMic = useCallback(async () => {
    const room = roomRef.current
    if (!room || room.state !== ConnectionState.Connected) return
    
    // SEC01-WEB-P1-R2: Abort any pending ENABLE operation
    if (pendingMicOpRef.current?.type === 'ENABLE') {
      pendingMicOpRef.current.aborted = true
      // M1-B-7G: Clear pending state when aborting ENABLE — disableMic owns the transition
      if (!isUnmounted.current) setIsMicPending(false)
    }
    
    // SEC01-WEB-P1-R2: Create DISABLE operation
    pendingMicOpRef.current = {
      id: crypto.randomUUID(),
      type: 'DISABLE',
      timestamp: Date.now(),
      aborted: false
    }
    
    await room.localParticipant.setMicrophoneEnabled(false)
    setIsMicEnabled(false)
    localMicIntentRef.current = false
  }, [])

  // FIX-B: startAudio — must be called directly in a synchronous user-gesture handler.
  // Resumes the shared AudioContext so all attached remote audio elements play.
  const startAudio = useCallback(async () => {
    const room = roomRef.current
    if (!room) return
    try {
      await room.startAudio()
      // Belt-and-suspenders: clear blocked state here in case the event doesn't fire.
      // The AudioPlaybackStatusChanged listener also clears it via setAudioPlaybackBlocked.
      setAudioPlaybackBlocked(false)
    } catch (err) {
      console.warn('[useLiveKit] startAudio() failed:', err)
      throw err
    }
  }, [])

  // ── Toggle mic (user-initiated mute button) ────────────────────────────────
  const toggleMic = useCallback(async () => {
    const room = roomRef.current
    if (!room || room.state !== ConnectionState.Connected) return
    const next = !room.localParticipant.isMicrophoneEnabled
    await room.localParticipant.setMicrophoneEnabled(next)
    setIsMicEnabled(next)
    localMicIntentRef.current = next  // FIX-01: track explicit user intent
  }, [])

  // ── LB-CHANGE-001: Adaptive audio bitrate based on network quality ────────
  // Mirrors mobile useLiveKitAudio.ts Phase 2 pattern.
  // When the measured network quality changes and the room is connected, update
  // the local participant's audio publish bitrate to the appropriate tier.
  // qualityToAudioBitrate: excellent=96k, good=64k, fair=32k, poor/offline=16k.
  //
  // Uses RTCRtpSender.setParameters() via LocalTrack.sender getter (confirmed
  // present as a public getter in livekit-client 2.5.4 — see LocalTrack.d.ts
  // line 10: `get sender(): RTCRtpSender | undefined`).
  // This modifies the in-flight encoder parameters of the active mic track,
  // which is the correct mechanism for runtime bitrate adaptation in 2.5.4.
  useEffect(() => {
    const room = roomRef.current
    if (!room || room.state !== ConnectionState.Connected) return
    const newBitrate = qualityToAudioBitrate(quality)
    // Find the local mic publication and access its RTCRtpSender
    // LocalTrack.sender is available in livekit-client 2.5.4 (see LocalTrack.d.ts)
    try {
      let micPub: any = null
      room.localParticipant.audioTrackPublications.forEach((pub) => {
        if (pub.source === Track.Source.Microphone) micPub = pub
      })
      const track = micPub?.track as any
      const sender: RTCRtpSender | undefined = track?.sender
      if (!sender) return
      const params = sender.getParameters()
      if (params.encodings?.length) {
        params.encodings[0].maxBitrate = newBitrate
        sender.setParameters(params).catch(() => {})
      }
    } catch (e) {
      console.debug('[useLiveKit] RTCRtpSender.setParameters unavailable:', e)
    }
  }, [quality]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Volume control ─────────────────────────────────────────────────────────
  useEffect(() => {
    const handler = (e: Event) => {
      const vol = (e as CustomEvent<number>).detail
      // Apply volume to all attached audio elements via the track API
      audioTracks.forEach(track => {
        track.attachedElements.forEach(el => {
          el.volume = Math.max(0, Math.min(1, vol))
        })
      })
    }
    document.addEventListener('vc:volume', handler)
    return () => document.removeEventListener('vc:volume', handler)
  }, [])

  // ── Media Session API — lock screen / Bluetooth headset controls ───────────
  // Registers the room as an active audio session so:
  //   • iOS/Android lock screen shows playback controls
  //   • Bluetooth headset play/pause button toggles mic
  //   • Background audio continues without browser throttling
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return

    // Set metadata so lock screen shows the room name
    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Voice Club',
      artist: 'Live Voice Room',
      artwork: [{ src: '/icon-192x192.png', sizes: '192x192', type: 'image/png' }],
    })

    // Play/pause (headset button) → FIX-03: play does NOT activate mic (consent bypass)
    navigator.mediaSession.setActionHandler('play', () => {
      const room = roomRef.current
      if (!room || room.state !== ConnectionState.Connected) return
      // Show toast: headset button pressed, but mic requires explicit UI action
      if (typeof window !== 'undefined' && !room.localParticipant.isMicrophoneEnabled) {
        // Use custom event to avoid importing toast directly in the hook
        const event = new CustomEvent('vc:toast', {
          detail: {
            title: '🎧 Headset button pressed',
            description: 'Use the on-screen button to unmute your microphone.',
          },
        })
        document.dispatchEvent(event)
      }
    })

    navigator.mediaSession.setActionHandler('pause', () => {
      const room = roomRef.current
      if (!room || room.state !== ConnectionState.Connected) return
      // FIX-03: Pause only if mic is actually enabled (defensive check)
      if (room.localParticipant.isMicrophoneEnabled) {
        room.localParticipant.setMicrophoneEnabled(false).catch(() => {})
        setIsMicEnabled(false)
        localMicIntentRef.current = false  // FIX-01: update intent ref
      }
    })

    // Next/previous track not applicable — clear them
    navigator.mediaSession.setActionHandler('nexttrack', null)
    navigator.mediaSession.setActionHandler('previoustrack', null)

    // Mark session as playing so background audio isn't paused
    navigator.mediaSession.playbackState = 'playing'

    return () => {
      // Clean up when leaving the room
      if ('mediaSession' in navigator) {
        navigator.mediaSession.setActionHandler('play', null)
        navigator.mediaSession.setActionHandler('pause', null)
        navigator.mediaSession.metadata = null
        navigator.mediaSession.playbackState = 'none'
      }
    }
  }, [roomId]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Cleanup on unmount ─────────────────────────────────────────────────────
  useEffect(() => {
    isUnmounted.current = false
    return () => {
      isUnmounted.current = true
      clearReconnectTimer()
      if (roomRef.current) {
        // Clear the token refresh timer on unmount
        if (tokenRefreshTimerRef.current) {
          clearTimeout(tokenRefreshTimerRef.current)
          tokenRefreshTimerRef.current = null
        }
        roomRef.current.removeAllListeners()
        roomRef.current.disconnect()
        roomRef.current = null
      }
      detachAllAudio()
    }
  }, [clearReconnectTimer])

  return {
    room: roomRef.current,
    connectionState,
    connectionQuality,
    isMicEnabled,
    isMicPending,
    activeSpeakers,
    audioPlaybackBlocked,  // FIX-B
    connect,
    disconnect,
    toggleMic,
    enableMic,
    disableMic,
    startAudio,            // FIX-B
  }
}
