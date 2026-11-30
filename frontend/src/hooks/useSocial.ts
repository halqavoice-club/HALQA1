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

    const onFollowed = (data: any) => {
      toast({ title: `👤 ${data.follower?.firstName} started following you` })
      queryClient.invalidateQueries({ queryKey: ['social-counts'] })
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
      queryClient.invalidateQueries({ queryKey: ['social-counts'] })
    }

    const onRequestRejected = () => {
      queryClient.invalidateQueries({ queryKey: ['sent-requests'] })
    }

    const onFriendRemoved = () => {
      queryClient.invalidateQueries({ queryKey: ['friends'] })
      queryClient.invalidateQueries({ queryKey: ['social-counts'] })
    }

    socket.on('social:followed',         onFollowed)
    socket.on('social:friend_request',   onFriendRequest)
    socket.on('social:request_accepted', onRequestAccepted)
    socket.on('social:request_rejected', onRequestRejected)
    socket.on('social:friend_removed',   onFriendRemoved)

    return () => {
      socket.off('social:followed',         onFollowed)
      socket.off('social:friend_request',   onFriendRequest)
      socket.off('social:request_accepted', onRequestAccepted)
      socket.off('social:request_rejected', onRequestRejected)
      socket.off('social:friend_removed',   onFriendRemoved)
    }
  }, [isAuthenticated, user?.id]) // eslint-disable-line react-hooks/exhaustive-deps
}
