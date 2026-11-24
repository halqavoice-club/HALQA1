/**
 * HALQA Mobile — LiveClassQuranPanel
 * Host selects surah/ayah → syncs to all students via socket.
 * Students receive liveclass:quran_position and scroll to the ayah.
 *
 * Uses api.alquran.cloud/v1 (free, no auth, stable).
 * Previously used api.quran.com/api/v4 which now requires OAuth2 — fixed here.
 * API matches the frontend LiveClassQuranPanel (same endpoints, same types).
 */
import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View, Text, TouchableOpacity, FlatList,
  StyleSheet, ActivityIndicator, Modal,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { showMessage } from 'react-native-flash-message';
import api from '@/lib/api';

// ─── Types (aligned with frontend LiveClassQuranPanel.tsx) ─────────────────────
export interface QuranPosition {
  surahNumber: number;
  ayahNumber: number;
}

interface Surah {
  number: number;
  name: string;           // Arabic name
  englishName: string;
  numberOfAyahs: number;
  revelationType: string;
}

interface Ayah {
  numberInSurah: number;
  text: string;           // Arabic Uthmani text
}

interface Translation {
  numberInSurah: number;
  text: string;           // English Sahih International
}

interface Props {
  isHost: boolean;
  liveClassId: string;
  syncedPosition: QuranPosition | null; // received from socket (students)
  onPositionChange: (pos: QuranPosition) => void; // called by host to broadcast
}

// ─── Fetch surah list ─────────────────────────────────────────────────────────
function useSurahs() {
  return useQuery<Surah[]>({
    queryKey: ['quran-surahs'],
    queryFn: async () => {
      const res = await fetch('https://api.alquran.cloud/v1/surah');
      const json = await res.json();
      return json.data as Surah[];
    },
    staleTime: Infinity, // surah list never changes
    retry: 2,
  });
}

// ─── Fetch Arabic ayahs for a surah ───────────────────────────────────────────
function useArabicAyahs(surahNumber: number | null) {
  return useQuery<Ayah[]>({
    queryKey: ['quran-surah', surahNumber, 'arabic'],
    queryFn: async () => {
      const res = await fetch(`https://api.alquran.cloud/v1/surah/${surahNumber}`);
      const json = await res.json();
      return json.data.ayahs as Ayah[];
    },
    enabled: !!surahNumber,
    staleTime: 24 * 60 * 60 * 1000,
    retry: 2,
  });
}

// ─── Fetch English translation for a surah ────────────────────────────────────
function useEnglishAyahs(surahNumber: number | null) {
  return useQuery<Translation[]>({
    queryKey: ['quran-surah', surahNumber, 'en.sahih'],
    queryFn: async () => {
      const res = await fetch(`https://api.alquran.cloud/v1/surah/${surahNumber}/en.sahih`);
      const json = await res.json();
      return json.data.ayahs as Translation[];
    },
    enabled: !!surahNumber,
    staleTime: 24 * 60 * 60 * 1000,
    retry: 2,
  });
}

function cleanTranslation(text: string) {
  return text.replace(/\s*[\(\[]\d+[\)\]]/g, '').trim();
}

// ─── Surah Picker Modal ───────────────────────────────────────────────────────
function SurahPicker({ visible, onSelect, onClose, selectedNumber }: {
  visible: boolean;
  onSelect: (surah: Surah) => void;
  onClose: () => void;
  selectedNumber: number;
}) {
  const { data: surahs = [], isLoading } = useSurahs();

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="formSheet" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: '#0f1a0f' }}>
        <View style={sp.header}>
          <Text style={sp.title}>📖 Select Surah</Text>
          <TouchableOpacity onPress={onClose}>
            <Ionicons name="close" size={24} color="#9ca3af" />
          </TouchableOpacity>
        </View>
        {isLoading ? (
          <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
            <ActivityIndicator color="#34d399" size="large" />
          </View>
        ) : (
          <FlatList
            data={surahs}
            keyExtractor={s => String(s.number)}
            contentContainerStyle={{ paddingBottom: 40 }}
            renderItem={({ item: s }) => (
              <TouchableOpacity
                style={[sp.row, s.number === selectedNumber && sp.rowSelected]}
                onPress={() => onSelect(s)}
              >
                <View style={sp.num}><Text style={sp.numText}>{s.number}</Text></View>
                <View style={{ flex: 1 }}>
                  <Text style={sp.surahName}>{s.englishName}</Text>
                  <Text style={sp.surahMeta}>{s.numberOfAyahs} ayahs · {s.revelationType}</Text>
                </View>
                <Text style={sp.arabic}>{s.name}</Text>
              </TouchableOpacity>
            )}
          />
        )}
      </View>
    </Modal>
  );
}

const sp = StyleSheet.create({
  header:      { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 16, borderBottomWidth: 1, borderBottomColor: '#1a2e1a' },
  title:       { color: '#fff', fontSize: 17, fontWeight: '700' },
  row:         { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderBottomWidth: 1, borderBottomColor: '#1a2e1a33' },
  rowSelected: { backgroundColor: '#064e3b33' },
  num:         { width: 36, height: 36, borderRadius: 18, backgroundColor: '#064e3b', alignItems: 'center', justifyContent: 'center' },
  numText:     { color: '#6ee7b7', fontSize: 12, fontWeight: '700' },
  surahName:   { color: '#e5e7eb', fontSize: 14, fontWeight: '600' },
  surahMeta:   { color: '#6b7280', fontSize: 11, marginTop: 2, textTransform: 'capitalize' },
  arabic:      { color: '#6ee7b7', fontSize: 18 },
});

// ─── Ayah Row ─────────────────────────────────────────────────────────────────
function AyahRow({ ayah, translation, isHighlighted, onSelect }: {
  ayah: Ayah;
  translation: string;
  isHighlighted: boolean;
  onSelect?: () => void;
}) {
  return (
    <TouchableOpacity
      style={[ar.row, isHighlighted && ar.rowHighlighted]}
      onPress={onSelect}
      activeOpacity={onSelect ? 0.7 : 1}
    >
      <View style={ar.numCircle}>
        <Text style={ar.num}>{ayah.numberInSurah}</Text>
      </View>
      <View style={{ flex: 1, gap: 6 }}>
        <Text style={ar.arabic}>{ayah.text}</Text>
        {!!translation && (
          <Text style={ar.translation}>{cleanTranslation(translation)}</Text>
        )}
      </View>
    </TouchableOpacity>
  );
}

const ar = StyleSheet.create({
  row:            { flexDirection: 'row', gap: 10, padding: 12, borderBottomWidth: 1, borderBottomColor: '#1a2e1a33', alignItems: 'flex-start' },
  rowHighlighted: { backgroundColor: '#064e3b22', borderLeftWidth: 3, borderLeftColor: '#34d399' },
  numCircle:      { width: 28, height: 28, borderRadius: 14, backgroundColor: '#1a2e1a', alignItems: 'center', justifyContent: 'center', flexShrink: 0, marginTop: 4 },
  num:            { color: '#6b7280', fontSize: 10, fontWeight: '700' },
  arabic:         { color: '#e5e7eb', fontSize: 20, textAlign: 'right', lineHeight: 38 },
  translation:    { color: '#9ca3af', fontSize: 12, lineHeight: 18 },
});

// ─── Main Panel ───────────────────────────────────────────────────────────────
export function LiveClassQuranPanel({ isHost, liveClassId, syncedPosition, onPositionChange }: Props) {
  const [surahNum, setSurahNum] = useState(1);
  const [showPicker, setShowPicker] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const listRef = useRef<FlatList>(null);

  const { data: surahs = [] } = useSurahs();
  const { data: arabicAyahs = [], isLoading: loadingArabic } = useArabicAyahs(surahNum);
  const { data: engAyahs = [], isLoading: loadingEng } = useEnglishAyahs(surahNum);

  const isLoading = loadingArabic || loadingEng;
  const currentSurah = surahs.find(s => s.number === surahNum);

  // Sync students to host position
  useEffect(() => {
    if (isHost || !syncedPosition) return;
    setSurahNum(syncedPosition.surahNumber);
    // Scroll to the synced ayah after verses load
    const idx = arabicAyahs.findIndex(a => a.numberInSurah === syncedPosition.ayahNumber);
    if (idx >= 0) {
      setTimeout(() => listRef.current?.scrollToIndex({ index: idx, animated: true }), 400);
    }
  }, [syncedPosition, arabicAyahs, isHost]);

  const handleSelectSurah = (surah: Surah) => {
    setSurahNum(surah.number);
    setShowPicker(false);
  };

  const handleSelectAyah = useCallback(async (ayah: Ayah) => {
    if (!isHost) return;
    const pos: QuranPosition = { surahNumber: surahNum, ayahNumber: ayah.numberInSurah };
    setSyncing(true);
    try {
      await api.post(`/live-classes/${liveClassId}/quran-position`, pos);
      onPositionChange(pos);
      showMessage({
        message: `📖 Synced: ${currentSurah?.englishName ?? `Surah ${surahNum}`} : ${ayah.numberInSurah}`,
        type: 'success', duration: 1500,
      });
    } catch (e: any) {
      showMessage({ message: e?.response?.data?.message ?? 'Sync failed', type: 'danger' });
    } finally {
      setSyncing(false);
    }
  }, [isHost, surahNum, liveClassId, onPositionChange, currentSurah]);

  return (
    <View style={{ flex: 1 }}>
      {/* Toolbar */}
      <View style={qp.toolbar}>
        <TouchableOpacity style={qp.surahBtn} onPress={() => isHost && setShowPicker(true)}>
          <Ionicons name="book-outline" size={16} color="#34d399" />
          <Text style={qp.surahBtnText} numberOfLines={1}>
            {surahNum}. {currentSurah?.englishName ?? 'Loading…'}
          </Text>
          {isHost && <Ionicons name="chevron-down" size={14} color="#6b7280" />}
        </TouchableOpacity>

        {!isHost && syncedPosition && (
          <View style={qp.syncBadge}>
            <View style={qp.syncDot} />
            <Text style={qp.syncText}>Synced with teacher</Text>
          </View>
        )}
        {syncing && <ActivityIndicator color="#34d399" size="small" />}
      </View>

      {isHost && (
        <Text style={qp.hint}>Tap any ayah to sync all students to it</Text>
      )}

      {/* Bismillah (shown for ayah 1 of non-Fatiha, non-Tawbah surahs) */}
      {arabicAyahs.length > 0 && surahNum !== 1 && surahNum !== 9 && (
        <Text style={qp.bismillah}>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</Text>
      )}

      {/* Verse list */}
      {isLoading ? (
        <View style={qp.empty}><ActivityIndicator color="#34d399" size="large" /></View>
      ) : arabicAyahs.length === 0 ? (
        <View style={qp.empty}>
          <Text style={{ fontSize: 36 }}>📖</Text>
          <Text style={qp.emptyText}>
            {isHost ? 'Select a surah to begin' : 'Waiting for teacher to open Quran…'}
          </Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={arabicAyahs}
          keyExtractor={a => String(a.numberInSurah)}
          contentContainerStyle={{ paddingBottom: 40 }}
          onScrollToIndexFailed={() => {}}
          renderItem={({ item: ayah }) => (
            <AyahRow
              ayah={ayah}
              translation={engAyahs.find(e => e.numberInSurah === ayah.numberInSurah)?.text ?? ''}
              isHighlighted={
                syncedPosition?.surahNumber === surahNum &&
                syncedPosition?.ayahNumber === ayah.numberInSurah
              }
              onSelect={isHost ? () => handleSelectAyah(ayah) : undefined}
            />
          )}
        />
      )}

      <SurahPicker
        visible={showPicker}
        onSelect={handleSelectSurah}
        onClose={() => setShowPicker(false)}
        selectedNumber={surahNum}
      />
    </View>
  );
}

const qp = StyleSheet.create({
  toolbar:     { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, borderBottomWidth: 1, borderBottomColor: '#1a2e1a' },
  surahBtn:    { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#0a1f0a', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  surahBtnText:{ flex: 1, color: '#34d399', fontSize: 13, fontWeight: '600' },
  syncBadge:   { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#064e3b22', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  syncDot:     { width: 6, height: 6, borderRadius: 3, backgroundColor: '#34d399' },
  syncText:    { color: '#6ee7b7', fontSize: 11, fontWeight: '600' },
  hint:        { color: '#6b7280', fontSize: 11, textAlign: 'center', paddingVertical: 4, fontStyle: 'italic' },
  bismillah:   { color: '#6ee7b7', textAlign: 'center', fontSize: 16, padding: 10, opacity: 0.8 },
  empty:       { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingTop: 40 },
  emptyText:   { color: '#6b7280', fontSize: 14, textAlign: 'center' },
});
