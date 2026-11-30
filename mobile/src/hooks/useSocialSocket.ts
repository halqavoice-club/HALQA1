/**
 * useSocialSocket — SOC-019 / SOC-025
 *
 * Subscribes to all social realtime events through the established
 * mobile socket singleton (mobile/src/lib/socket.ts via @/lib/socket).
 * Invalidates only the query keys used by each affected screen.
 *
 * Also handles:
 *  - 'connect' — invalidates social state after disconnect/reconnect
 *  - AppState 'active' — refreshes counts and pending requests when
 *    the app returns from background (foreground recovery)
 *
 * Mount once at a high level (e.g. in the friend/social tab layout)
 * or call from each social screen that needs it.
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import { getSocket } from '@/lib/socket';
import { useAuthStore } from '@/store/auth.store';

export function useSocialSocket() {
  const qc = useQueryClient();
  const { user } = useAuthStore();

  useEffect(() => {
    if (!user?.id) return;

    const socket = getSocket();
    if (!socket) return;

    const uid = user.id;

    // Reconnect recovery: invalidate all social state so screens refetch
    // current data after any disconnect period without requiring a manual refresh.
    const onConnect = () => {
      qc.invalidateQueries({ queryKey: ['followers',         uid] });
      qc.invalidateQueries({ queryKey: ['following',         uid] });
      qc.invalidateQueries({ queryKey: ['friends-list'] });
      qc.invalidateQueries({ queryKey: ['friend-requests'] });
      qc.invalidateQueries({ queryKey: ['friend-requests-count'] });
      qc.invalidateQueries({ queryKey: ['social-counts',     uid] });
      qc.invalidateQueries({ queryKey: ['profile',           uid] });
    };

    const onFollowed = () => {
      qc.invalidateQueries({ queryKey: ['followers', uid] });
      qc.invalidateQueries({ queryKey: ['social-counts', uid] });
      qc.invalidateQueries({ queryKey: ['profile', uid] });
    };

    const onUnfollowed = () => {
      qc.invalidateQueries({ queryKey: ['followers', uid] });
      qc.invalidateQueries({ queryKey: ['following', uid] });
      qc.invalidateQueries({ queryKey: ['social-counts', uid] });
    };

    const onFriendRequest = () => {
      qc.invalidateQueries({ queryKey: ['friend-requests'] });
      qc.invalidateQueries({ queryKey: ['friend-requests-count'] });
      qc.invalidateQueries({ queryKey: ['social-counts', uid] });
    };

    const onRequestAccepted = () => {
      qc.invalidateQueries({ queryKey: ['friends-list'] });
      qc.invalidateQueries({ queryKey: ['friend-requests'] });
      qc.invalidateQueries({ queryKey: ['friend-requests-count'] });
      qc.invalidateQueries({ queryKey: ['social-counts', uid] });
      qc.invalidateQueries({ queryKey: ['profile', uid] });
    };

    const onRequestRejected = () => {
      qc.invalidateQueries({ queryKey: ['friend-requests'] });
    };

    const onFriendRemoved = () => {
      qc.invalidateQueries({ queryKey: ['friends-list'] });
      qc.invalidateQueries({ queryKey: ['social-counts', uid] });
      qc.invalidateQueries({ queryKey: ['profile', uid] });
    };

    socket.on('connect',                 onConnect);
    socket.on('social:followed',         onFollowed);
    socket.on('social:unfollowed',       onUnfollowed);
    socket.on('social:friend_request',   onFriendRequest);
    socket.on('social:request_accepted', onRequestAccepted);
    socket.on('social:request_rejected', onRequestRejected);
    socket.on('social:friend_removed',   onFriendRemoved);

    // Foreground recovery: when the app comes back from background, invalidate
    // counts and pending requests so badges and lists are current.
    const handleAppState = (nextState: string) => {
      if (nextState === 'active') {
        qc.invalidateQueries({ queryKey: ['social-counts',   uid] });
        qc.invalidateQueries({ queryKey: ['friend-requests'] });
        qc.invalidateQueries({ queryKey: ['friend-requests-count'] });
      }
    };
    const appStateSub = AppState.addEventListener('change', handleAppState);

    return () => {
      socket.off('connect',                 onConnect);
      socket.off('social:followed',         onFollowed);
      socket.off('social:unfollowed',       onUnfollowed);
      socket.off('social:friend_request',   onFriendRequest);
      socket.off('social:request_accepted', onRequestAccepted);
      socket.off('social:request_rejected', onRequestRejected);
      socket.off('social:friend_removed',   onFriendRemoved);
      appStateSub.remove();
    };
  }, [user?.id, qc]);
}
