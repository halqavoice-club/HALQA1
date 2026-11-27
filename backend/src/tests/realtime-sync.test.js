'use strict';

/**
 * realtime-sync.test.js — Static analysis tests for F-1 through F-4.
 * No DB, no network, no Prisma. Pure file-content assertions.
 */

const fs = require('fs');
const path = require('path');

// backend/src/tests/ → go up 3 levels to reach the worktree root
const WORKTREE_ROOT = path.resolve(__dirname, '../../..');

function read(relPath) {
  return fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8');
}

const gcStore     = read('frontend/src/store/groupChat.store.ts');
const gcInputBar  = read('frontend/src/components/group-chat/GcInputBar.tsx');
const gcPage      = read('frontend/src/app/(dashboard)/group-chat/page.tsx');
const mobileGc    = read('mobile/app/group-chat/[id].tsx');
const mobileDm    = read('mobile/app/dm/[id].tsx');

// ── F-3: groupChat.store addMessage deduplication ─────────────────────────────
describe('F-3: groupChat.store addMessage deduplication', () => {
  test('addMessage has an ID dedup guard that returns early on duplicate', () => {
    // Guard: if (existing.some(m => m.id === msg.id)) return s
    expect(gcStore).toMatch(/existing\.some\s*\(\s*m\s*=>\s*m\.id\s*===\s*msg\.id\s*\)/);
  });

  test('addMessage still appends message with a unique ID (non-early-return path present)', () => {
    // The function must still have the append path
    expect(gcStore).toMatch(/\[\.\.\.existing,\s*msg\]/);
  });
});

// ── F-1: GcInputBar calls onSent with HTTP response message ──────────────────
describe('F-1: GcInputBar sends HTTP response message via onSent', () => {
  test('GcInputBar.onSent prop signature accepts a GcMessage parameter', () => {
    // onSent: (msg?: GcMessage) => void
    expect(gcInputBar).toMatch(/onSent\s*:\s*\(\s*msg\??\s*:\s*GcMessage\s*\)\s*=>/);
  });

  test('GcInputBar calls onSent with r.data.data after groupChatApi.send', () => {
    // const r = await groupChatApi.send(...)  then  onSent(r.data.data ...)
    expect(gcInputBar).toMatch(/r\s*=\s*await\s+groupChatApi\.send/);
    expect(gcInputBar).toMatch(/onSent\s*\(\s*r\.data\.data/);
  });
});

// ── F-1: group-chat page handleSent calls addMessage before socket event ──────
describe('F-1: group-chat page handleSent calls addMessage immediately', () => {
  test('handleSent accepts a msg parameter', () => {
    expect(gcPage).toMatch(/handleSent\s*=\s*useCallback\s*\(\s*\(\s*msg\??\s*:/);
  });

  test('handleSent calls addMessage with the HTTP response message', () => {
    expect(gcPage).toMatch(/addMessage\s*\(\s*activeConvId\s*,\s*normalised\s*\)/);
  });
});

// ── F-2: group-chat page socket reconnect re-emits group:join ─────────────────
describe('F-2: group-chat page reconnect re-joins room', () => {
  test('page socket useEffect registers a socket.io reconnect handler', () => {
    expect(gcPage).toMatch(/socket\.io\?\.on\s*\(\s*['"]reconnect['"]/);
  });

  test('reconnect handler emits group:join with activeConvId', () => {
    expect(gcPage).toMatch(/socket\.emit\s*\(\s*['"]group:join['"]\s*,\s*activeConvId\s*\)/);
  });

  test('cleanup removes the reconnect handler', () => {
    expect(gcPage).toMatch(/socket\.io\?\.off\s*\(\s*['"]reconnect['"]/);
  });
});

// ── F-2: mobile group-chat AppState re-join on foreground ─────────────────────
describe('F-2: mobile group-chat AppState re-join', () => {
  test('mobile group-chat imports AppState from react-native', () => {
    expect(mobileGc).toMatch(/AppState/);
  });

  test('mobile group-chat registers an AppState change listener', () => {
    expect(mobileGc).toMatch(/AppState\.addEventListener\s*\(\s*['"]change['"]/);
  });

  test('mobile group-chat AppState listener emits group:join when active', () => {
    expect(mobileGc).toMatch(/nextState\s*===\s*['"]active['"]/);
    expect(mobileGc).toMatch(/emit\s*\(\s*['"]group:join['"]/);
  });

  test('mobile group-chat cleans up AppState subscription', () => {
    expect(mobileGc).toMatch(/appStateSubscription\.remove\s*\(\s*\)/);
  });

  test('mobile group-chat registers socket.io reconnect handler', () => {
    expect(mobileGc).toMatch(/socket\.io\?\.on\s*\(\s*['"]reconnect['"]/);
  });
});

// ── F-4: mobile DM onSendText uses setQueryData ───────────────────────────────
describe('F-4: mobile DM onSendText uses immediate cache insert', () => {
  test('onSendText uses qc.setQueryData for dm-messages (not just invalidateQueries)', () => {
    // Find the onSendText block — it must contain setQueryData with dm-messages
    expect(mobileDm).toMatch(/setQueryData\s*\(\s*\[\s*['"]dm-messages['"]/);
  });

  test('onSendText still calls invalidateQueries for dm-conversations', () => {
    expect(mobileDm).toMatch(/invalidateQueries\s*\(\s*\{\s*queryKey\s*:\s*\[\s*['"]dm-conversations['"]/);
  });

  test('onSendMedia still uses setQueryData (regression guard)', () => {
    // onSendMedia was already correct — verify it still uses setQueryData
    const onSendMediaBlock = mobileDm.slice(mobileDm.indexOf('onSendMedia'));
    expect(onSendMediaBlock).toMatch(/setQueryData\s*\(\s*\[\s*['"]dm-messages['"]/);
  });
});
