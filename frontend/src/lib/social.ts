import api from './api'

export const socialApi = {
  // Follow
  follow:      (userId: string) => api.post(`/social/follow/${userId}`),
  unfollow:    (userId: string) => api.delete(`/social/follow/${userId}`),
  followers:   (userId: string, limit = 50, cursor?: string) => {
    const params = new URLSearchParams({ limit: String(limit) })
    if (cursor) params.set('cursor', cursor)
    return api.get(`/social/followers/${userId}?${params}`)
  },
  following:   (userId: string, limit = 50, cursor?: string) => {
    const params = new URLSearchParams({ limit: String(limit) })
    if (cursor) params.set('cursor', cursor)
    return api.get(`/social/following/${userId}?${params}`)
  },
  counts:      (userId: string) => api.get(`/social/counts/${userId}`),
  search:      (q: string, limit = 20) => api.get(`/social/search?q=${encodeURIComponent(q)}&limit=${limit}`),

  // Friends — passes limit + optional search + optional cursor for infinite query
  friends: (params?: { limit?: number; cursor?: string; search?: string }) => {
    const qs = new URLSearchParams()
    if (params?.limit)  qs.set('limit',  String(params.limit))
    if (params?.cursor) qs.set('cursor', params.cursor)
    // search is firstName/lastName only — no email sent to backend
    if (params?.search) qs.set('search', params.search)
    const q = qs.toString()
    return api.get(`/social/friends${q ? '?' + q : ''}`)
  },
  incomingRequests: (cursor?: string) => {
    const params = new URLSearchParams()
    if (cursor) params.set('cursor', cursor)
    const qs = params.toString()
    return api.get(`/social/friends/requests${qs ? '?' + qs : ''}`)
  },
  sentRequests:     (cursor?: string) => {
    const params = new URLSearchParams()
    if (cursor) params.set('cursor', cursor)
    const qs = params.toString()
    return api.get(`/social/friends/requests/sent${qs ? '?' + qs : ''}`)
  },
  sendRequest:      (userId: string) => api.post(`/social/friends/request/${userId}`),
  acceptRequest:    (userId: string) => api.post(`/social/friends/accept/${userId}`),
  rejectRequest:    (userId: string) => api.post(`/social/friends/reject/${userId}`),
  cancelRequest:    (userId: string) => api.delete(`/social/friends/request/${userId}`),
  removeFriend:     (userId: string) => api.delete(`/social/friends/${userId}`),

  // Report
  reportUser:  (userId: string, reason: string, description?: string, roomId?: string) =>
    api.post(`/social/report/${userId}`, { reason, description, roomId }),

  // Block
  blockUser:       (userId: string) => api.post(`/social/block/${userId}`),
  unblockUser:     (userId: string) => api.delete(`/social/block/${userId}`),
  blockedUsers:    (cursor?: string) => {
    const params = new URLSearchParams()
    if (cursor) params.set('cursor', cursor)
    const qs = params.toString()
    return api.get(`/social/blocked${qs ? '?' + qs : ''}`)
  },
  blockStatus:     (userId: string) => api.get(`/social/block/${userId}/status`),
}
