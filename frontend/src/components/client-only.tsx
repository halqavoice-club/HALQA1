'use client'

import { useEffect, useState } from 'react'
import { useAuthStore } from '@/store/auth.store'
import { getSocket, initSocket } from '@/lib/socket'

export function ClientOnly({ children }: { children: React.ReactNode }) {
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    async function init() {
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
