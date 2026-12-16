'use client'

import axios from 'axios'

const api = axios.create({
  baseURL: process.env.NEXT_PUBLIC_API_URL ?? '/api/v1',
  withCredentials: true,
  timeout: 120000,         // 2 min — large audio uploads can be slow on mobile connections
  maxBodyLength: Infinity, // explicitly no cap (axios default is -1 = unlimited, but be explicit)
  maxContentLength: Infinity,
  // Note: Content-Type is NOT set globally here.
  // For JSON requests (default), axios sets it to 'application/json' automatically.
  // For FormData requests (file uploads), axios sets 'multipart/form-data; boundary=...'
  // Setting it globally to application/json would break all file uploads.
})

// ─── Request interceptor — attach token ──────────────────────────────────────
// FE-001: Token is read from the auth store's in-memory getter, NOT from
// localStorage. This ensures the token is never accessible via XSS.
api.interceptors.request.use(
  (config) => {
    if (typeof window !== 'undefined') {
      // Lazy import — avoids circular dependency at module load time
      try {
        const { useAuthStore } = require('@/store/auth.store')
        const token = useAuthStore.getState().getAccessToken()
        if (token) {
          config.headers.Authorization = `Bearer ${token}`
        }
      } catch {
        // Store not yet initialized — proceed without token (login page etc.)
      }

      // Attach active school context so backend requireSchoolMember() resolves
      // the school for education endpoints without needing schoolId in params/body.
      try {
        const { useSchoolStore } = require('@/store/school.store')
        const activeSchoolId = useSchoolStore.getState().activeSchoolId
        if (activeSchoolId) {
          config.headers['x-school-id'] = activeSchoolId
        }
      } catch {
        // School store not yet loaded — skip header
      }
    }
    return config
  },
  (error) => Promise.reject(error)
)

// ─── Response interceptor — handle 401 via store single-flight refresh ────────
// The store's refreshToken() owns the single-flight promise, so concurrent 401s
// all join the same in-flight refresh rather than each firing their own.
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config

    // auth.store.refreshToken() owns the cookie→body retry. If the interceptor
    // also tried to refresh on a /auth/refresh 401 it would recurse.
    if (
      error.response?.status === 401 &&
      !originalRequest._retry &&
      !originalRequest.url?.includes('/auth/refresh')
    ) {
      originalRequest._retry = true

      if (typeof window !== 'undefined') {
        try {
          const { useAuthStore } = require('@/store/auth.store')
          const success = await useAuthStore.getState().refreshToken()
          if (success) {
            originalRequest.headers.Authorization = `Bearer ${useAuthStore.getState().getAccessToken()}`
            return api(originalRequest)
          }
          useAuthStore.getState().logout()
          return Promise.reject(error)
        } catch {
          // Store not yet initialized — fall through to window fallback
        }
      }

      // Outer-window logout fallback when the store is unavailable
      if (typeof window !== 'undefined') {
        try {
          localStorage.removeItem('halqa-auth')
        } catch {}
        window.location.href = '/login'
      }
      return Promise.reject(error)
    }

    return Promise.reject(error)
  }
)

export default api
