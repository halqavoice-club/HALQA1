'use client'
import { useEffect, useState } from 'react'
import { useAuthStore } from '@/store/auth.store'
import { getSocket, initSocket } from '@/lib/socket'

// AUTH-R9-003: module-level init latch. React StrictMode intentionally
// unmounts/remounts components once in development; the second mount's
// init() previously re-invoked refreshToken() with the already-rotated
// (revoked) refresh cookie, the backend answered 401, and the dashboard
// layout redirected the browser to /login before the voice room mounted.
// The latch is per browser page-load (module scope) — a full reload or a
// post-logout remount re-runs the whole init path below.
let _clientOnlyInitialized = false

export function ClientOnly({ children }: { children: React.ReactNode }) {
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    async function init() {
      // Dual-condition guard: skip only when a previous mount COMPLETED init
      // AND a memory access token is still present. When the token is null
      // (logout cleared memory, or a cross-tab LOGOUT broadcast cleared it),
      // the guard does not fire and a real refresh attempt proceeds — so the
      // unauthenticated path keeps its full cold-load behavior.
      if (_clientOnlyInitialized && useAuthStore.getState().getAccessToken()) {
        setMounted(true)
        return
      }
      // Restore user/isAuthenticated/mustChangePassword from localStorage
      useAuthStore.persist.rehydrate()
      // Unconditional cold-load refresh: if no memory token exists yet, exchange the
      // httpOnly refresh cookie for an access token.
      // F7: skip when a memory token already exists (e.g. same-tab SPA navigation).
      if (!useAuthStore.getState().getAccessToken()) {
        await useAuthStore.getState().refreshToken()
      }
      // Socket init after auth settles
      const token = useAuthStore.getState().getAccessToken()
      if (token) {
        // D8-A-01: socket may not have initialized on hard reload (accessToken was null
        // when Providers' useEffect fired); initialize it now if it doesn't exist yet.
        if (!getSocket()) {
          initSocket(token)
        }
      }
      _clientOnlyInitialized = true
      setMounted(true)
    }
    init()
  }, [])
  if (!mounted) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-700" />
      </div>
    )
  }
  return <>{children}</>
}

// Test seam (DR9-F12): resets the module latch between Jest cases that mount
// ClientOnly more than once. Not referenced by application code.
export function _resetForTesting(): void {
  _clientOnlyInitialized = false
}
