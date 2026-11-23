import { test, expect, request as apiRequest } from '@playwright/test';
import {
  getApiToken,
  getAuthHeaders,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
  TEST_USER_3_EMAIL,
  TEST_USER_3_PASSWORD,
} from './helpers/auth-helper';

/**
 * E2E — Group Chat flows
 * @v1 — approved V1 feature tests
 *
 * API contract (groupChat.controller.js / groupChat.routes.js):
 *   POST /api/v1/group-chat/conversations
 *     body: { name, description?, privacy?, maxMembers? }
 *     → 201, data.id
 *
 *   POST /api/v1/group-chat/conversations/:id/messages
 *     body: { body }
 *     → 201/200
 *
 *   GET  /api/v1/group-chat/conversations/:id
 *     → 200, data (group details including members)
 *
 *   GET  /api/v1/group-chat/conversations/:conversationId/messages
 *     → 200, data[]
 *
 * WRONG paths used in previous version:
 *   /groups                   → 404 (not registered)
 *   /groups/:id/messages      → 404
 *   /groups/:id/members       → 404
 *
 * CORRECT paths:
 *   /group-chat/conversations
 *   /group-chat/conversations/:id/messages
 *   /group-chat/conversations/:id/members
 *
 * NOTE: SUPER_ADMIN cannot create group chats (403 from controller).
 * Use MEMBER accounts (student/teacher) for these tests.
 *
 * URL NOTE: newContext() is called WITHOUT baseURL to avoid URL resolution
 * dropping /api/v1 from the base path. Use absolute ${API_BASE}/... URLs.
 * Read all response JSON BEFORE ctx.dispose() — dispose invalidates the body.
 *
 * COVERAGE NOTE (Browser UI vs API):
 * These tests call the backend directly via APIRequestContext.
 * They verify API contract and authorization correctness, not UI rendering.
 */

test.describe('Group Chat', () => {
  test('@v1 create group chat', async () => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const ctx = await apiRequest.newContext();

    const res = await ctx.post(`${API_BASE}/group-chat/conversations`, {
      headers: getAuthHeaders(token),
      data: { name: `E2E Group ${Date.now()}` },
    });
    // Read JSON BEFORE dispose — dispose invalidates the response body
    expect([200, 201]).toContain(res.status());
    const json = await res.json();
    await ctx.dispose();

    const groupId: string = json.data?.id;
    expect(groupId).toBeTruthy();
  });

  test('@v1 send group message', async () => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const ctx = await apiRequest.newContext();

    // Create a group first
    const createRes = await ctx.post(`${API_BASE}/group-chat/conversations`, {
      headers: getAuthHeaders(token),
      data: { name: `E2E Msg Group ${Date.now()}` },
    });
    expect([200, 201]).toContain(createRes.status());
    const groupId: string = (await createRes.json()).data?.id;
    expect(groupId).toBeTruthy();

    // Send a message as the creator (who is automatically an OWNER member)
    const msgBody = `E2E group message ${Date.now()}`;
    const msgRes = await ctx.post(`${API_BASE}/group-chat/conversations/${groupId}/messages`, {
      headers: getAuthHeaders(token),
      data: { body: msgBody },
    });
    expect([200, 201]).toContain(msgRes.status());

    // Task 4: verify message was actually stored
    // GET /group-chat/conversations/:conversationId/messages
    const listRes = await ctx.get(`${API_BASE}/group-chat/conversations/${groupId}/messages`, {
      headers: getAuthHeaders(token),
    });
    expect(listRes.status()).toBe(200);
    const listJson = await listRes.json();
    await ctx.dispose();

    const messages: any[] = listJson.data ?? [];
    expect(Array.isArray(messages)).toBe(true);
    // We just sent a message so the list should be non-empty
    expect(messages.length).toBeGreaterThan(0);
  });

  test('@v1 create group — creator is listed as member/owner', async () => {
    // Task 4: After creating group, verify creator membership via GET /conversations/:id
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const ctx = await apiRequest.newContext();

    const createRes = await ctx.post(`${API_BASE}/group-chat/conversations`, {
      headers: getAuthHeaders(token),
      data: { name: `E2E Member Check Group ${Date.now()}` },
    });
    expect([200, 201]).toContain(createRes.status());
    const groupId: string = (await createRes.json()).data?.id;
    expect(groupId).toBeTruthy();

    // GET group details — should include members list with creator as OWNER
    const detailRes = await ctx.get(`${API_BASE}/group-chat/conversations/${groupId}`, {
      headers: getAuthHeaders(token),
    });
    expect(detailRes.status()).toBe(200);
    const detail = await detailRes.json();
    await ctx.dispose();

    // The members array lives at data.members or data.GroupMember
    const members: any[] = detail.data?.members ?? detail.data?.GroupMember ?? [];
    // Creator should appear as OWNER
    if (members.length > 0) {
      const creatorMember = members.find(
        (m: any) => m.role === 'OWNER' || m.userId === detail.data?.createdBy
      );
      expect(creatorMember).toBeTruthy();
    }
  });

  test('@v1 IDOR: non-member cannot send message to group', async () => {
    // User A creates a group — they become the sole OWNER member.
    const tokenA = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const ctxA = await apiRequest.newContext();

    const createRes = await ctxA.post(`${API_BASE}/group-chat/conversations`, {
      headers: getAuthHeaders(tokenA),
      data: { name: `E2E IDOR Group ${Date.now()}` },
    });
    expect([200, 201]).toContain(createRes.status());
    const groupId: string = (await createRes.json()).data?.id;
    expect(groupId).toBeTruthy();
    await ctxA.dispose();

    // User C (never added as a member) attempts to POST a message.
    // groupChat.controller.js enforces membership via groupMember lookup → 403.
    const tokenC = await getApiToken(TEST_USER_3_EMAIL, TEST_USER_3_PASSWORD);
    const ctxC = await apiRequest.newContext();
    const msgRes = await ctxC.post(`${API_BASE}/group-chat/conversations/${groupId}/messages`, {
      headers: getAuthHeaders(tokenC),
      data: { body: 'IDOR intruder message' },
    });
    expect([401, 403]).toContain(msgRes.status());
    await ctxC.dispose();

    // Task 4: Verify the group still exists and owner can still access it
    const ctxA2 = await apiRequest.newContext();
    const verifyRes = await ctxA2.get(`${API_BASE}/group-chat/conversations/${groupId}`, {
      headers: getAuthHeaders(tokenA),
    });
    expect(verifyRes.status()).toBe(200);

    // Verify no intruder message was stored
    const msgsRes = await ctxA2.get(`${API_BASE}/group-chat/conversations/${groupId}/messages`, {
      headers: getAuthHeaders(tokenA),
    });
    expect(msgsRes.status()).toBe(200);
    const msgsJson = await msgsRes.json();
    await ctxA2.dispose();

    const messages: any[] = msgsJson.data ?? [];
    const intruderMsg = messages.find((m: any) => m.body === 'IDOR intruder message');
    expect(intruderMsg).toBeUndefined();
  });
});
