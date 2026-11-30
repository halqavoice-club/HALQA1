/**
 * HALQA Mobile — Friend Requests
 * Incoming: accept / reject — with independent cursor-based load-more
 * Sent: cancel pending requests — with independent cursor-based load-more
 * Each tab has completely independent pagination state.
 */
import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity,
  Image, ActivityIndicator, RefreshControl
} from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter, Stack } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { showMessage } from 'react-native-flash-message';
import api from '@/lib/api';
import { avatarUrl } from '@/lib/avatar';
import { useSocialSocket } from '@/hooks/useSocialSocket';

const PAGE_LIMIT = 50;

interface FriendUser {
  id: string; firstName: string; lastName: string;
  avatarUrl?: string | null; role?: string;
}
interface FriendRequest {
  requestId: string;
  user: FriendUser;
  sentAt?: string;
}

function RequestRow({ req, mode, onAction, loading }: {
  req: FriendRequest;
  mode: 'incoming' | 'sent';
  onAction: (action: 'accept' | 'reject' | 'cancel') => void;
  loading: boolean;
}) {
  const u = req.user;
  const src = u.avatarUrl;
  const initials = `${u.firstName?.charAt(0) ?? ''}${u.lastName?.charAt(0) ?? ''}`;
  return (
    <View style={s.row}>
      <TouchableOpacity onPress={() => {}}>
        <View style={s.avWrap}>
          {src
            ? <Image source={{ uri: avatarUrl(src, `${u.firstName} ${u.lastName}`) }} style={s.av} />
            : <Text style={s.avInitials}>{initials}</Text>}
        </View>
      </TouchableOpacity>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={s.name} numberOfLines={1}>{u.firstName} {u.lastName}</Text>
        <Text style={s.role} numberOfLines={1}>{(u.role ?? '').toLowerCase()}</Text>
      </View>
      {loading ? (
        <ActivityIndicator size="small" color="#4f46e5" />
      ) : mode === 'incoming' ? (
        <View style={s.actions}>
          <TouchableOpacity style={s.acceptBtn} onPress={() => onAction('accept')}>
            <Ionicons name="checkmark" size={14} color="#fff" />
            <Text style={s.acceptTxt}>Accept</Text>
          </TouchableOpacity>
          <TouchableOpacity style={s.rejectBtn} onPress={() => onAction('reject')}>
            <Ionicons name="close" size={14} color="#6b7280" />
            <Text style={s.rejectTxt}>Reject</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={s.actions}>
          <View style={s.pendingBadge}><Text style={s.pendingTxt}>Pending</Text></View>
          <TouchableOpacity style={s.cancelBtn} onPress={() => onAction('cancel')}>
            <Ionicons name="close" size={14} color="#ef4444" />
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
}

// ── Generic paginated tab state ───────────────────────────────────────────────
function usePaginatedRequests(endpoint: string, enabled: boolean) {
  const [items, setItems]           = useState<FriendRequest[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [hasMore, setHasMore]       = useState(false);
  const [isLoading, setIsLoading]   = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isRefreshing, setIsRefreshing]   = useState(false);
  // Ref-based guard: prevents duplicate onEndReached calls while loading more
  const isFetchingMore = useRef(false);

  const fetchPage = useCallback(async (cursor?: string): Promise<{
    items: FriendRequest[]; nextCursor?: string; hasMore: boolean;
  }> => {
    const params: Record<string, string | number> = { limit: PAGE_LIMIT };
    if (cursor) params.cursor = cursor;
    const r = await api.get(endpoint, { params });
    const d = r.data.data;
    return {
      items:      Array.isArray(d) ? d : (d?.items ?? []),
      nextCursor: d?.nextCursor   ?? undefined,
      hasMore:    d?.hasMore      ?? false,
    };
  }, [endpoint]);

  const loadInitial = useCallback(async () => {
    setIsLoading(true);
    try {
      const page = await fetchPage();
      const seen = new Set<string>();
      setItems(page.items.filter(r => { if (seen.has(r.requestId)) return false; seen.add(r.requestId); return true; }));
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch (err: any) {
      showMessage({ message: err?.response?.data?.message || 'Failed to load', type: 'danger' });
    } finally {
      setIsLoading(false);
    }
  }, [fetchPage]);

  const loadMore = useCallback(async () => {
    if (!hasMore || isFetchingMore.current || isLoadingMore) return;
    isFetchingMore.current = true;
    setIsLoadingMore(true);
    try {
      const page = await fetchPage(nextCursor);
      setItems(prev => {
        const existingIds = new Set(prev.map(r => r.requestId));
        return [...prev, ...page.items.filter(r => !existingIds.has(r.requestId))];
      });
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch (err: any) {
      showMessage({ message: err?.response?.data?.message || 'Failed to load more', type: 'danger' });
    } finally {
      setIsLoadingMore(false);
      isFetchingMore.current = false;
    }
  }, [hasMore, isLoadingMore, nextCursor, fetchPage]);

  const refresh = useCallback(async () => {
    setIsRefreshing(true);
    try {
      const page = await fetchPage();
      const seen = new Set<string>();
      setItems(page.items.filter(r => { if (seen.has(r.requestId)) return false; seen.add(r.requestId); return true; }));
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch { /* non-fatal */ } finally {
      setIsRefreshing(false);
    }
  }, [fetchPage]);

  const removeItem = useCallback((requestId: string) => {
    setItems(prev => prev.filter(r => r.requestId !== requestId));
  }, []);

  // Load on mount or when tab becomes enabled
  const loaded = useRef(false);
  useEffect(() => {
    if (!enabled || loaded.current) return;
    loaded.current = true;
    loadInitial();
  }, [enabled, loadInitial]);

  // Reset loaded flag when endpoint changes (tab switch reuses hook)
  useEffect(() => { loaded.current = false; }, [endpoint]);

  return { items, hasMore, isLoading, isLoadingMore, isRefreshing, loadMore, refresh, removeItem, reload: loadInitial };
}

// ── Main screen ───────────────────────────────────────────────────────────────
export default function FriendRequestsScreen() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<'incoming' | 'sent'>('incoming');
  const [loadingId, setLoadingId] = useState<string | null>(null);

  // SOC-019: realtime sync — invalidates friend-requests on socket events
  useSocialSocket();

  // Each tab has fully independent pagination state
  const incomingState = usePaginatedRequests('/social/friends/requests',      tab === 'incoming');
  const sentState     = usePaginatedRequests('/social/friends/requests/sent', tab === 'sent');

  const handleAction = useCallback(async (
    userId: string,
    requestId: string,
    action: 'accept' | 'reject' | 'cancel'
  ) => {
    setLoadingId(userId);
    try {
      if (action === 'accept') {
        await api.post(`/social/friends/accept/${userId}`);
        showMessage({ message: '✅ Now friends!', type: 'success' });
        incomingState.removeItem(requestId);
        queryClient.invalidateQueries({ queryKey: ['friends'] });
        queryClient.invalidateQueries({ queryKey: ['social-counts'] });
      } else if (action === 'reject') {
        await api.post(`/social/friends/reject/${userId}`);
        showMessage({ message: 'Request rejected', type: 'info' });
        incomingState.removeItem(requestId);
      } else {
        await api.delete(`/social/friends/request/${userId}`);
        showMessage({ message: 'Request cancelled', type: 'info' });
        sentState.removeItem(requestId);
      }
    } catch (e: any) {
      showMessage({ message: e?.response?.data?.message ?? 'Failed', type: 'danger' });
    } finally {
      setLoadingId(null);
    }
  }, [incomingState, sentState, queryClient]);

  const activeState  = tab === 'incoming' ? incomingState : sentState;
  const emptyIcon    = tab === 'incoming' ? 'person-add-outline' : 'time-outline';
  const emptyText    = tab === 'incoming' ? 'No pending requests' : 'No sent requests';

  const ListFooter = () => {
    if (activeState.isLoadingMore) return <ActivityIndicator size="small" color="#4f46e5" style={{ marginVertical: 12 }} />;
    if (!activeState.hasMore && activeState.items.length > 0)
      return <Text style={s.endText}>End of list</Text>;
    return null;
  };

  return (
    <>
      <Stack.Screen options={{
        headerShown: true, title: 'Friend Requests',
        headerTintColor: '#4f46e5',
        headerLeft: () => (
          <TouchableOpacity onPress={() => router.back()} style={{ padding: 4 }}>
            <Ionicons name="arrow-back" size={22} color="#4f46e5" />
          </TouchableOpacity>
        ),
      }} />
      <SafeAreaView style={s.container} edges={['bottom']}>
        {/* Tab bar */}
        <View style={s.tabBar}>
          {(['incoming', 'sent'] as const).map(t => (
            <TouchableOpacity
              key={t}
              style={[s.tabBtn, tab === t && s.tabBtnActive]}
              onPress={() => setTab(t)}
            >
              <Text style={[s.tabTxt, tab === t && s.tabTxtActive]}>
                {t === 'incoming'
                  ? `Incoming${incomingState.items.length > 0 ? ` (${incomingState.items.length}${incomingState.hasMore ? '+' : ''})` : ''}`
                  : `Sent${sentState.items.length > 0 ? ` (${sentState.items.length}${sentState.hasMore ? '+' : ''})` : ''}`}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {activeState.isLoading ? (
          <ActivityIndicator size="large" color="#4f46e5" style={{ marginTop: 40 }} />
        ) : (
          <FlatList
            data={activeState.items}
            keyExtractor={r => r.requestId}
            contentContainerStyle={{ padding: 12, paddingBottom: 40 + insets.bottom }}
            refreshControl={
              <RefreshControl
                refreshing={activeState.isRefreshing}
                onRefresh={activeState.refresh}
                tintColor="#4f46e5"
              />
            }
            onEndReached={() => activeState.loadMore()}
            onEndReachedThreshold={0.3}
            ListFooterComponent={<ListFooter />}
            renderItem={({ item }) => (
              <RequestRow
                req={item}
                mode={tab}
                loading={loadingId === item.user.id}
                onAction={action => handleAction(item.user.id, item.requestId, action)}
              />
            )}
            ListEmptyComponent={
              <View style={s.empty}>
                <Ionicons name={emptyIcon as any} size={48} color="#d1d5db" />
                <Text style={s.emptyTxt}>{emptyText}</Text>
              </View>
            }
          />
        )}
      </SafeAreaView>
    </>
  );
}

const s = StyleSheet.create({
  container:    { flex: 1, backgroundColor: '#f8fafc' },
  tabBar:       { flexDirection: 'row', backgroundColor: '#f1f5f9', margin: 12, borderRadius: 14, padding: 3 },
  tabBtn:       { flex: 1, paddingVertical: 9, alignItems: 'center', borderRadius: 11 },
  tabBtnActive: { backgroundColor: '#fff', shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 4, elevation: 2 },
  tabTxt:       { fontSize: 13, fontWeight: '600', color: '#6b7280' },
  tabTxtActive: { color: '#1e293b', fontWeight: '700' },
  row:          { flexDirection: 'row', alignItems: 'center', backgroundColor: '#fff', borderRadius: 14, padding: 12, marginBottom: 8, gap: 10, borderWidth: 1, borderColor: '#f1f5f9' },
  avWrap:       { width: 46, height: 46, borderRadius: 23, backgroundColor: '#e0e7ff', overflow: 'hidden', justifyContent: 'center', alignItems: 'center', flexShrink: 0 },
  av:           { width: 46, height: 46 },
  avInitials:   { fontSize: 15, fontWeight: '800', color: '#4f46e5' },
  name:         { fontSize: 14, fontWeight: '700', color: '#1e293b' },
  role:         { fontSize: 11, color: '#94a3b8', marginTop: 1, textTransform: 'capitalize' },
  actions:      { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 },
  acceptBtn:    { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#4f46e5', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10 },
  acceptTxt:    { color: '#fff', fontSize: 11, fontWeight: '700' },
  rejectBtn:    { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#f1f5f9', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10 },
  rejectTxt:    { color: '#6b7280', fontSize: 11, fontWeight: '700' },
  pendingBadge: { backgroundColor: '#fef3c7', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 10 },
  pendingTxt:   { color: '#92400e', fontSize: 11, fontWeight: '700' },
  cancelBtn:    { width: 28, height: 28, borderRadius: 8, backgroundColor: '#fef2f2', justifyContent: 'center', alignItems: 'center', borderWidth: 1, borderColor: '#fee2e2' },
  empty:        { alignItems: 'center', paddingTop: 60, gap: 8 },
  emptyTxt:     { fontSize: 15, color: '#94a3b8', marginTop: 12 },
  endText:      { textAlign: 'center', color: '#94a3b8', fontSize: 12, paddingVertical: 12 },
});
