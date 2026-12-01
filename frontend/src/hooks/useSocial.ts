'use client'
import { useEffect, useRef } from 'react'
import { getSocket } from '@/lib/socket'
import { useSocialStore } from '@/store/social.store'
import { useToast } from '@/components/ui/use-toast'
import { useQueryClient, useQuery } from '@tanstack/react-query'
import { socialApi } from '@/lib/social'
import { useAuthStore } from '@/store/auth.store'

/** Registers global socket listeners for social events. Mount once in layout. */
export function useSocialSocket() {
  const { toast } = useToast()
  const { incrementPending, decrementPending, setPendingCount } = useSocialStore()
  const { isAuthenticated, user } = useAuthStore()
  const queryClient = useQueryClient()

  // Phase 2B.1: use the authoritative pendingRequestsCount from GET /social/counts/:userId.
  // This is a single DB COUNT query on the backend — correct for 51+ pending requests
  // where items.length from the first page would be capped at 50.
  useQuery({
    queryKey: ['social-counts', user?.id],
    queryFn: () => user
      ? socialApi.counts(user.id).then(r => {
          const counts = r.data.data
          // pendingRequestsCount is added in Phase 2B.1 — fall back to 0 if absent
          // (older backend before this migration).
          const count = counts?.pendingRequestsCount ?? 0
          setPendingCount(count)
          return counts
        })
      : null,
    enabled: !!isAuthenticated && !!user?.id,
    // Refresh every 60s so the badge stays accurate without a full refetch
    refetchInterval: 60_000,
  })

  // Socket event listeners
  useEffect(() => {
    const socket = getSocket()
    if (!socket || !isAuthenticated) return

    // SOC-018: Invalidate social state on (re)connect so stale data from a
    // disconnect period is refreshed without requiring a full page reload.
    // The 'connect' event fires for both the initial connection and every
    // subsequent reconnect, so this handler covers both cases.
    const onConnect = () => {
      queryClient.invalidateQueries({ queryKey: ['social-counts', user?.id] })
      queryClient.invalidateQueries({ queryKey: ['incoming-requests'], refetchType: 'active' })
      queryClient.invalidateQueries({ queryKey: ['sent-requests'],     refetchType: 'active' })
      queryClient.invalidateQueries({ queryKey: ['friends'],           refetchType: 'active' })
      // SOC-018: also refresh followers/following pages on reconnect so stale
      // counts and lists picked up during a disconnect are corrected.
      // Keys match the queryKey used by followers/page.tsx ('followers-full', id)
      // and following/page.tsx ('following-full', id) — both keyed on the
      // viewed profile id. Invalidating with just the first segment refreshes
      // every profile's followers/following list that is currently mounted.
      queryClient.invalidateQueries({ queryKey: ['followers-full'], refetchType: 'active' })
      queryClient.invalidateQueries({ queryKey: ['following-full'], refetchType: 'active' })
    }

    const onFollowed = (data: any) => {
      toast({ title: `👤 ${data.follower?.firstName} started following you` })
      queryClient.invalidateQueries({ queryKey: ['social-counts', user?.id] })
      queryClient.invalidateQueries({ queryKey: ['followers', user?.id], refetchType: 'active' })
    }

    // SOC-025: web was missing social:unfollowed listener
    const onUnfollowed = (_data: any) => {
      queryClient.invalidateQueries({ queryKey: ['followers', user?.id], refetchType: 'active' })
      queryClient.invalidateQueries({ queryKey: ['following', user?.id], refetchType: 'active' })
      queryClient.invalidateQueries({ queryKey: ['social-counts', user?.id] })
    }

    const onFriendRequest = (data: any) => {
      toast({ title: `🤝 ${data.sender?.firstName} sent you a friend request` })
      incrementPending()
      queryClient.invalidateQueries({ queryKey: ['incoming-requests'] })
      queryClient.invalidateQueries({ queryKey: ['social-counts', user?.id] })
    }

    const onRequestAccepted = (data: any) => {
      toast({ title: `✅ ${data.friend?.firstName} accepted your friend request!` })
      queryClient.invalidateQueries({ queryKey: ['friends'] })
      queryClient.invalidateQueries({ queryKey: ['social-counts', user?.id] })
    }

    const onRequestRejected = () => {
      queryClient.invalidateQueries({ queryKey: ['sent-requests'] })
    }

    const onFriendRemoved = () => {
      queryClient.invalidateQueries({ queryKey: ['friends'] })
      queryClient.invalidateQueries({ queryKey: ['social-counts', user?.id] })
    }

    socket.on('connect',                 onConnect)
    socket.on('social:followed',         onFollowed)
    socket.on('social:unfollowed',       onUnfollowed)
    socket.on('social:friend_request',   onFriendRequest)
    socket.on('social:request_accepted', onRequestAccepted)
    socket.on('social:request_rejected', onRequestRejected)
    socket.on('social:friend_removed',   onFriendRemoved)

    return () => {
      socket.off('connect',                 onConnect)
      socket.off('social:followed',         onFollowed)
      socket.off('social:unfollowed',       onUnfollowed)
      socket.off('social:friend_request',   onFriendRequest)
      socket.off('social:request_accepted', onRequestAccepted)
      socket.off('social:request_rejected', onRequestRejected)
      socket.off('social:friend_removed',   onFriendRemoved)
    }
  }, [isAuthenticated, user?.id]) // eslint-disable-line react-hooks/exhaustive-deps
}
