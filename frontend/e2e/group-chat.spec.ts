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
 */

test.describe('Group Chat', () => {
  test('@v1 create group chat', async () => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const ctx = await apiRequest.newContext({ baseURL: API_BASE });

    const res = await ctx.post('/group-chat/conversations', {
      headers: getAuthHeaders(token),
      data: { name: `E2E Group ${Date.now()}` },
    });
    await ctx.dispose();

    expect([200, 201]).toContain(res.status());
    const json = await res.json();
    const groupId: string = json.data?.id;
    expect(groupId).toBeTruthy();
  });

  test('@v1 send group message', async () => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const ctx = await apiRequest.newContext({ baseURL: API_BASE });

    // Create a group first
    const createRes = await ctx.post('/group-chat/conversations', {
      headers: getAuthHeaders(token),
      data: { name: `E2E Msg Group ${Date.now()}` },
    });
    expect([200, 201]).toContain(createRes.status());
    const groupId: string = (await createRes.json()).data?.id;
    expect(groupId).toBeTruthy();

    // Send a message as the creator (who is automatically an OWNER member)
    const msgRes = await ctx.post(`/group-chat/conversations/${groupId}/messages`, {
      headers: getAuthHeaders(token),
      data: { body: `E2E group message ${Date.now()}` },
    });
    await ctx.dispose();

    expect([200, 201]).toContain(msgRes.status());
  });
});
