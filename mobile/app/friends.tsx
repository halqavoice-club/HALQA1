/**
 * HALQA Mobile — Friends Screen
 * Full cursor-paginated friends list with server-side search, load-more,
 * pull-to-refresh, dedup, and unfriend + message actions.
 */
import React, { useState, useRef, useCallback } from 'react';
import {
  View, Text, FlatList, Image, TouchableOpacity, StyleSheet,
  SafeAreaView, ActivityIndicator, TextInput, Alert
} from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { showMessage } from 'react-native-flash-message';
import { Ionicons } from '@expo/vector-icons';
import api from '@/lib/api';
import { avatarUrl } from '@/lib/avatar';
import { useAuthStore } from '@/store/auth.store';
import { useDebounce } from '@/hooks/useDebounce';
import { useSocialSocket } from '@/hooks/useSocialSocket';

const PAGE_LIMIT = 50;

type Friend = {
  id: string; firstName: string; lastName: string;
  avatarUrl?: string; role: string; bio?: string;
};

export default function FriendsScreen() {
  const router = useRouter();
  const { user } = useAuthStore();
  const qc = useQueryClient();

  // SOC-019: mount socket listeners so friends list refreshes on social events
  useSocialSocket();

  // ── Pagination state ──────────────────────────────────────────────────────
  const [items, setItems]           = useState<Friend[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [hasMore, setHasMore]       = useState(false);
  const [isLoading, setIsLoading]   = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isRefreshing, setIsRefreshing]   = useState(false);

  // ── Search state (server-side: firstName/lastName only) ──────────────────
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 300);

  // Guard ref: prevents duplicate onEndReached calls while loading more
  const isFetchingMore = useRef(false);

  // ── Fetch helpers ─────────────────────────────────────────────────────────
  const fetchPage = useCallback(async (cursor?: string, searchTerm?: string): Promise<{
    items: Friend[]; nextCursor?: string; hasMore: boolean;
  }> => {
    const params: Record<string, string | number> = { limit: PAGE_LIMIT };
    if (cursor)     params.cursor = cursor;
    if (searchTerm) params.search = searchTerm;
    const r = await api.get('/social/friends', { params });
    const d = r.data.data;
    return {
      items:      Array.isArray(d) ? d : (d?.items ?? []),
      nextCursor: d?.nextCursor   ?? undefined,
      hasMore:    d?.hasMore      ?? false,
    };
  }, []);

  const loadInitial = useCallback(async (searchTerm?: string) => {
    setIsLoading(true);
    try {
      const page = await fetchPage(undefined, searchTerm);
      // Dedup by id on initial load
      const seen = new Set<string>();
      const deduped = page.items.filter(f => { if (seen.has(f.id)) return false; seen.add(f.id); return true; });
      setItems(deduped);
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch (err: any) {
      showMessage({ message: err?.response?.data?.message || 'Failed to load friends', type: 'danger' });
    } finally {
      setIsLoading(false);
    }
  }, [fetchPage]);

  const loadMore = useCallback(async () => {
    if (!hasMore || isFetchingMore.current || isLoadingMore) return;
    isFetchingMore.current = true;
    setIsLoadingMore(true);
    try {
      const page = await fetchPage(nextCursor, debouncedSearch || undefined);
      setItems(prev => {
        // Dedup against existing list
        const existingIds = new Set(prev.map(f => f.id));
        const newItems = page.items.filter(f => !existingIds.has(f.id));
        return [...prev, ...newItems];
      });
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch (err: any) {
      showMessage({ message: err?.response?.data?.message || 'Failed to load more', type: 'danger' });
    } finally {
      setIsLoadingMore(false);
      isFetchingMore.current = false;
    }
  }, [hasMore, isLoadingMore, nextCursor, debouncedSearch, fetchPage]);

  const onRefresh = useCallback(async () => {
    setIsRefreshing(true);
    try {
      const page = await fetchPage(undefined, debouncedSearch || undefined);
      const seen = new Set<string>();
      const deduped = page.items.filter(f => { if (seen.has(f.id)) return false; seen.add(f.id); return true; });
      setItems(deduped);
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch {
      // non-fatal
    } finally {
      setIsRefreshing(false);
    }
  }, [debouncedSearch, fetchPage]);

  // Load initial data once on mount
  const mountedRef = useRef(false);
  React.useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      loadInitial();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Reset + reload when search changes
  const prevSearch = useRef(debouncedSearch);
  React.useEffect(() => {
    if (!mountedRef.current) return;
    if (debouncedSearch === prevSearch.current) return;
    prevSearch.current = debouncedSearch;
    setNextCursor(undefined);
    setHasMore(false);
    setItems([]);
    loadInitial(debouncedSearch || undefined);
  }, [debouncedSearch, loadInitial]);

  // ── Mutations ─────────────────────────────────────────────────────────────
  const removeMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/social/friends/${id}`),
    onSuccess: (_, id) => {
      setItems(prev => prev.filter(f => f.id !== id));
      showMessage({ message: 'Friend removed', type: 'info', duration: 2000 });
    },
    onError: (err: any) =>
      showMessage({ message: err?.response?.data?.message || 'Failed', type: 'danger' }),
  });

  const handleMessage = async (friend: Friend) => {
    try {
      const res = await api.get(`/dm/conversations/${friend.id}`);
      router.push({ pathname: '/dm/[id]', params: { id: res.data.data.id } } as any);
    } catch {
      showMessage({ message: 'Could not open conversation', type: 'danger' });
    }
  };

  const handleRemove = (friend: Friend) => {
    Alert.alert('Remove Friend', `Remove ${friend.firstName} from your friends?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => removeMutation.mutate(friend.id) }
    ]);
  };

  const ListFooter = () => {
    if (isLoadingMore) return <ActivityIndicator size="small" color="#6366f1" style={{ marginVertical: 16 }} />;
    if (!hasMore && items.length > 0) return <Text style={styles.endText}>No more friends</Text>;
    return null;
  };

  return (
    <>
      <Stack.Screen options={{
        title: `Friends (${items.length}${hasMore ? '+' : ''})`,
        headerShown: true,
        headerTintColor: '#4f46e5',
        headerRight: () => (
          <TouchableOpacity onPress={() => router.push('/friend-requests' as any)} style={{ padding: 6 }}>
            <Ionicons name="person-add-outline" size={20} color="#4f46e5" />
          </TouchableOpacity>
        ),
      }} />
      <SafeAreaView style={styles.container}>
        <View style={styles.searchBar}>
          <Ionicons name="search-outline" size={16} color="#94a3b8" />
          <TextInput
            style={styles.searchInput}
            value={search}
            onChangeText={setSearch}
            placeholder="Search friends…"
            placeholderTextColor="#94a3b8"
          />
        </View>

        {isLoading ? (
          <ActivityIndicator size="large" color="#6366f1" style={{ marginTop: 40 }} />
        ) : (
          <FlatList
            data={items}
            keyExtractor={f => f.id}
            renderItem={({ item: f }) => (
              <TouchableOpacity
                style={styles.row}
                onPress={() => router.push({ pathname: '/profile/[id]', params: { id: f.id } } as any)}
              >
                <Image
                  source={{ uri: avatarUrl(f.avatarUrl, `${f.firstName} ${f.lastName}`) }}
                  style={styles.avatar}
                />
                <View style={styles.info}>
                  <Text style={styles.name}>{f.firstName} {f.lastName}</Text>
                  {f.bio
                    ? <Text style={styles.bio} numberOfLines={1}>{f.bio}</Text>
                    : <Text style={styles.role}>{f.role?.replace(/_/g, ' ')?.toLowerCase()}</Text>
                  }
                </View>
                <View style={styles.actions}>
                  <TouchableOpacity style={styles.msgBtn} onPress={() => handleMessage(f)}>
                    <Ionicons name="chatbubble-outline" size={16} color="#6366f1" />
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.removeBtn} onPress={() => handleRemove(f)}>
                    <Ionicons name="person-remove-outline" size={16} color="#94a3b8" />
                  </TouchableOpacity>
                </View>
              </TouchableOpacity>
            )}
            onEndReached={() => loadMore()}
            onEndReachedThreshold={0.3}
            refreshing={isRefreshing}
            onRefresh={onRefresh}
            ListFooterComponent={<ListFooter />}
            ListEmptyComponent={
              <View style={styles.empty}>
                <Ionicons name="people-outline" size={48} color="#d1d5db" />
                <Text style={styles.emptyText}>
                  {debouncedSearch ? 'No results' : 'No friends yet'}
                </Text>
                {!debouncedSearch && (
                  <TouchableOpacity
                    style={styles.findBtn}
                    onPress={() => router.push('/(tabs)/explore' as any)}
                  >
                    <Text style={styles.findBtnText}>Find people →</Text>
                  </TouchableOpacity>
                )}
              </View>
            }
          />
        )}
      </SafeAreaView>
    </>
  );
}

const styles = StyleSheet.create({
  container:   { flex: 1, backgroundColor: '#f8fafc' },
  searchBar:   { flexDirection: 'row', alignItems: 'center', gap: 8, margin: 12, backgroundColor: '#fff', borderRadius: 12, borderWidth: 1, borderColor: '#e2e8f0', paddingHorizontal: 14, paddingVertical: 11 },
  searchInput: { flex: 1, fontSize: 14, color: '#1e293b' },
  row:         { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12, backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  avatar:      { width: 48, height: 48, borderRadius: 24, backgroundColor: '#e0e7ff' },
  info:        { flex: 1 },
  name:        { fontSize: 15, fontWeight: '700', color: '#1e293b' },
  bio:         { fontSize: 12, color: '#64748b', marginTop: 1 },
  role:        { fontSize: 12, color: '#94a3b8', marginTop: 1, textTransform: 'capitalize' },
  actions:     { flexDirection: 'row', gap: 8 },
  msgBtn:      { width: 36, height: 36, borderRadius: 18, backgroundColor: '#e0e7ff', alignItems: 'center', justifyContent: 'center' },
  removeBtn:   { width: 36, height: 36, borderRadius: 18, backgroundColor: '#f1f5f9', alignItems: 'center', justifyContent: 'center' },
  empty:       { alignItems: 'center', padding: 60 },
  emptyText:   { color: '#94a3b8', fontSize: 15, marginTop: 12 },
  findBtn:     { marginTop: 16, paddingHorizontal: 20, paddingVertical: 10, backgroundColor: '#6366f1', borderRadius: 20 },
  findBtnText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  endText:     { textAlign: 'center', color: '#94a3b8', fontSize: 12, paddingVertical: 16 },
});
