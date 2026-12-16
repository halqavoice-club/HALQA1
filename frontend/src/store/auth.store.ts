'use client'

import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import api from '@/lib/api'
import { updateSocketToken } from '@/lib/socket'

// Lazy import to avoid circular dependency — queryClient is set up in providers.tsx
// We use a getter so the import resolves at call time, not module load time.
function getQueryClient() {
  try {
    // Dynamic require — safe because this only runs client-side
    return (require('@/components/providers') as { queryClient: { clear: () => void } }).queryClient
  } catch {
    return null
  }
}

// ─── In-memory token store (NOT persisted to localStorage) ───────────────────
// FE-001 (SEC): Access tokens must NEVER be stored in localStorage.
// localStorage is accessible to any JavaScript on the page — a single XSS
// vulnerability would leak the token and allow full account takeover.
//
// Strategy:
//   - accessToken lives ONLY in this module-level variable (memory only)
//   - On page refresh: the httpOnly refreshToken cookie silently re-authenticates
//     via POST /auth/refresh in the Providers component on mount
//   - The Zustand persist layer only stores: user metadata + isAuthenticated flag
//     (non-sensitive — used to show correct UI before the silent refresh completes)
//
// This means:
//   - XSS can read user's name/email from localStorage (low impact)
//   - XSS CANNOT steal the access token (high impact prevented)
let _accessTokenMemory: string | null = null;

// ─── Single-flight refresh guard ─────────────────────────────────────────────
// Prevents concurrent callers from each firing their own /auth/refresh,
// which causes the "unique constraint on refresh_tokens_token_key" crash
// and the cookie-rotation race. All callers share the same in-flight promise.
let _refreshInFlight: Promise<boolean> | null = null;

function getMemoryToken(): string | null {
  return _accessTokenMemory;
}

function setMemoryToken(token: string | null) {
  _accessTokenMemory = token;
  if (token) {
    api.defaults.headers.common['Authorization'] = `Bearer ${token}`;
  } else {
    delete api.defaults.headers.common['Authorization'];
  }
}

interface User {
  id: string
  email: string
  firstName: string
  lastName: string
  role: string
  status: string
  schoolId: string | null
  avatarUrl: string | null
  emailVerified?: boolean
  lastLoginAt?: string | null
  school?: { id: string; name: string; slug: string; logoUrl: string | null }
  student?: { id: string; studentId: string; qrCode: string | null }
  teacher?: { id: string; employeeId: string | null; department: string | null }
  guardian?: { id: string; relationship: string }
  // Education domain: school-scoped memberships
  // Each membership contains the user's role in a specific school.
  // This is the authoritative source for Education authorization.
  schoolMemberships?: SchoolMembership[]
}

export interface SchoolMembership {
  id: string
  userId: string
  schoolId: string
  role: string   // SUPER_ADMIN | SCHOOL_ADMIN | TEACHER | STUDENT | GUARDIAN
  status: string // ACTIVE | PENDING | SUSPENDED
  joinedAt: string
  school: {
    id: string
    name: string
    slug: string
    logoUrl: string | null
    type: string
  }
}

interface AuthState {
  user: User | null
  mustChangePassword: boolean
  isLoading: boolean
  isAuthenticated: boolean
  authStatus: 'initializing' | 'authenticated' | 'guest'
  // NOT persisted — memory-only initialization state (invariant: never in partialize)
  getAccessToken: () => string | null
  login: (email: string, password: string) => Promise<void>
  googleSignIn: (credential: string) => Promise<{ mustChangePassword: boolean; isNewUser: boolean; user: User }>
  logout: () => Promise<void>
  refreshToken: () => Promise<boolean>
  fetchMe: () => Promise<void>
  setUser: (user: User) => void
  setToken: (token: string) => void
  // F-R1 (deep review): declared so refreshToken()'s get().updateSocketToken(...)
  // and the store action below are typed on AuthState.
  updateSocketToken: (token: string) => void
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      mustChangePassword: false,
      isLoading: false,
      isAuthenticated: false,
      authStatus: 'initializing',

      // Accessor for the in-memory token — used by api.ts interceptor
      getAccessToken: () => getMemoryToken(),

      login: async (email, password) => {
        set({ isLoading: true })
        try {
          const response = await api.post('/auth/login', { email, password })
          // AUTH-004 (web contract): the login response body contains NO
          // refreshToken for browser clients — the web app relies solely on the
          // HttpOnly `refreshToken` cookie set by the backend. Any
          // `refreshToken` field in the body is a mobile-only contract
          // (X-Client-Platform: mobile) and is deliberately ignored here.
          const { user, accessToken, mustChangePassword = false } = response.data.data
          // Clear ALL cached queries before setting new user so stale data
          // from a previous session never leaks into the new account's view.
          getQueryClient()?.clear()
          // FE-001: store token in memory only, never in localStorage
          setMemoryToken(accessToken)
          // The httpOnly refreshToken cookie is set by the backend response — no
          // JS-readable copy is kept. The cookie path in refreshToken() is the
          // only valid refresh mechanism.
          set({ user, isAuthenticated: true, isLoading: false, mustChangePassword, authStatus: 'authenticated' })
        } catch (error: any) {
          set({ isLoading: false })
          throw new Error(error.response?.data?.message || 'Login failed')
        }
      },

      // ── Google Sign-In ─────────────────────────────────────────────────────
      // Sends the Google ID token to HALQA backend for server-side verification.
      // Returns the same session shape as password login — reuses all existing
      // token management (memory-only access token, httpOnly refresh cookie).
      googleSignIn: async (credential: string) => {
        set({ isLoading: true })
        try {
          const response = await api.post('/auth/google', { credential })
          const { user, accessToken, mustChangePassword = false, isNewUser = false } = response.data.data
          getQueryClient()?.clear()
          setMemoryToken(accessToken)
          // The httpOnly refreshToken cookie is set by the backend response — no
          // JS-readable copy is kept.
          set({ user, isAuthenticated: true, isLoading: false, mustChangePassword, authStatus: 'authenticated' })
          return { mustChangePassword, isNewUser, user }
        } catch (error: any) {
          set({ isLoading: false })
          throw new Error(error.response?.data?.message || 'Google Sign-In failed')
        }
      },

      logout: async () => {
        try {
          await api.post('/auth/logout')
        } catch {}
        // Clear ALL cached queries so the next user starts with a clean slate
        getQueryClient()?.clear()
        // FE-001: wipe memory token on logout
        setMemoryToken(null)
        set({ user: null, isAuthenticated: false, mustChangePassword: false, authStatus: 'guest' })
        // FE-R-005: notify other tabs to also log out via BroadcastChannel.
        // BroadcastChannel messages are only received by OTHER tabs/windows,
        // never by the posting tab, so this cannot cause a same-tab loop.
        if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
          try {
            const ch = new BroadcastChannel('halqa-auth')
            ch.postMessage({ type: 'LOGOUT' })
            ch.close()
          } catch {}
        }
        if (typeof window !== 'undefined') {
          window.location.href = '/login'
        }
      },

      refreshToken: async () => {
        // Single-flight: all concurrent callers share the same in-flight promise
        // so only one POST /auth/refresh is ever in flight at a time.
        if (_refreshInFlight) return _refreshInFlight;
        _refreshInFlight = (async () => {
          try {
            const response = await api.post('/auth/refresh')
            const { accessToken, user } = response.data.data ?? {}
            if (!accessToken) {
              setMemoryToken(null)
              set({ isAuthenticated: false, user: null, authStatus: 'guest' })
              return false
            }
            // FE-001: new token goes to memory only
            setMemoryToken(accessToken)
            // FE-010: keep socket auth token in sync so reconnections use fresh token
            get().updateSocketToken(accessToken)
            set({
              isAuthenticated: true,
              authStatus: 'authenticated',
              user: user ?? get().user,
            })
            return true
          } catch {
            // Cookie path failed — clear auth (layout's useEffect redirects to /login)
            setMemoryToken(null)
            set({ isAuthenticated: false, user: null, authStatus: 'guest' })
            return false
          } finally {
            _refreshInFlight = null
          }
        })()
        return _refreshInFlight
      },

      fetchMe: async () => {
        try {
          const response = await api.get('/auth/me')
          set({ user: response.data.data, isAuthenticated: true })
        } catch {
          set({ user: null, isAuthenticated: false })
        }
      },

      setUser: (user) => set({ user }),
      setToken: (token) => {
        // FE-001: keep token out of Zustand state — store in memory only
        setMemoryToken(token)
        // FE-010: keep socket auth token in sync
        updateSocketToken(token)
        set({ authStatus: 'authenticated' })
      },

      updateSocketToken: (token: string) => {
        updateSocketToken(token)
      },
    }),
    {
      name: 'halqa-auth',
      storage: createJSONStorage(() => {
        // Safe localStorage access — returns no-op storage during SSR
        if (typeof window === 'undefined') {
          return {
            getItem: () => null,
            setItem: () => {},
            removeItem: () => {}
          }
        }
        return localStorage
      }),
      // FE-001: NEVER include accessToken in persisted state.
      // Only persist user metadata (name, role, avatar) and auth flag.
      // On page refresh, client-only.tsx calls refreshToken() to silently
      // restore the memory token using the httpOnly refreshToken cookie.
      // authStatus intentionally excluded — memory-only initialization state (FE-001)
      partialize: (state) => ({
        user: state.user,
        isAuthenticated: state.isAuthenticated,
        mustChangePassword: state.mustChangePassword,
      }),
      skipHydration: true
    }
  )
)
