import { test as authTest, expect } from './fixtures/consent-setup';
import { request as apiRequest } from '@playwright/test';
import {
  getApiToken,
  getAuthHeaders,
  getMyUserId,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
  TEST_USER_2_EMAIL,
  TEST_USER_2_PASSWORD,
  TEST_USER_3_EMAIL,
  TEST_USER_3_PASSWORD,
} from './helpers/auth-helper';

/**
 * E2E — Direct Messaging (DM) flows
 * @v1 — approved V1 feature tests
 *
 * API contract (dm.controller.js / dm.routes.js):
 *   GET  /api/v1/dm/conversations/:userId/with     → 200, data.id (conversation ID)
 *   POST /api/v1/dm/conversations/:convId/messages  body: { body } → 201
 *   GET  /api/v1/dm/conversations/:convId/messages               → 200 (members only)
 *
 * IMPORTANT: There is NO POST /api/v1/dm/conversations endpoint.
 * Conversations are created on demand via GET .../with.
 * The message text field is `body`, NOT `content`.
 *
 * FRIENDSHIP REQUIREMENT: By default only friends (or school staff ↔ student)
 * can DM each other. Set ALLOW_DM_NON_FRIENDS=true in backend .env to allow
 * all pairs. If the test users are not friends and this flag is off, the
 * GET .../with call returns 403 — tests will fail with a clear error from
 * getApiToken (not a silent 401 chain).
 *
 * COVERAGE NOTE (Browser UI vs API):
 * These tests call the backend directly via page.request / APIRequestContext.
 * They verify API contract and authorization correctness, not UI rendering.
 */

authTest.describe('Direct Messaging', () => {
  authTest('@v1 create DM conversation', async ({ page }) => {
    // Get User B's ID so we can open a conversation with them
    const tokenB = await getApiToken(TEST_USER_2_EMAIL, TEST_USER_2_PASSWORD);
    const ctxB = await apiRequest.newContext();
    const userBId = await getMyUserId(ctxB, tokenB);
    await ctxB.dispose();
    expect(userBId).toBeTruthy();

    // User A opens (or gets) a conversation with User B
    const tokenA = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const res = await page.request.get(`${API_BASE}/dm/conversations/${userBId}/with`, {
      headers: getAuthHeaders(tokenA),
    });
    expect(res.status()).toBe(200);
    const json = await res.json();
    const convId: string = json.data?.id;
    expect(convId).toBeTruthy();
  });

  authTest('@v1 send DM message', async ({ page }) => {
    // Open conversation (GET .../with returns existing or creates new)
    const tokenB = await getApiToken(TEST_USER_2_EMAIL, TEST_USER_2_PASSWORD);
    const ctxB = await apiRequest.newContext();
    const userBId = await getMyUserId(ctxB, tokenB);
    await ctxB.dispose();

    const tokenA = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const convRes = await page.request.get(`${API_BASE}/dm/conversations/${userBId}/with`, {
      headers: getAuthHeaders(tokenA),
    });
    expect(convRes.status()).toBe(200);
    const convId: string = (await convRes.json()).data?.id;
    expect(convId).toBeTruthy();

    // Send a message — field name is `body`, not `content`
    const msgBody = `E2E DM ${Date.now()}`;
    const msgRes = await page.request.post(
      `${API_BASE}/dm/conversations/${convId}/messages`,
      {
        headers: getAuthHeaders(tokenA),
        data: { body: msgBody },
      },
    );
    expect([200, 201]).toContain(msgRes.status());

    // Task 4: verify the message was actually stored
    // GET /api/v1/dm/conversations/:convId/messages returns stored messages
    const listRes = await page.request.get(
      `${API_BASE}/dm/conversations/${convId}/messages`,
      { headers: getAuthHeaders(tokenA) },
    );
    expect(listRes.status()).toBe(200);
    const listJson = await listRes.json();
    // Messages are returned as an array; the sent message should appear
    const messages: any[] = listJson.data ?? listJson.messages ?? [];
    expect(Array.isArray(messages)).toBe(true);
    // REQ-9: verify the specific sent message appears in the stored list
    expect(
      messages.some((m: any) => m.body === msgBody || m.content === msgBody),
      `Sent message "${msgBody}" not found in conversation messages after send`,
    ).toBe(true);
  });

  authTest('@v1 IDOR: cannot access another user\'s DM', async ({ page }) => {
    // Step 1 — User A opens a real conversation with User B
    const tokenB = await getApiToken(TEST_USER_2_EMAIL, TEST_USER_2_PASSWORD);
    const ctxB = await apiRequest.newContext();
    const userBId = await getMyUserId(ctxB, tokenB);
    await ctxB.dispose();

    const tokenA = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const convRes = await page.request.get(`${API_BASE}/dm/conversations/${userBId}/with`, {
      headers: getAuthHeaders(tokenA),
    });
    expect(convRes.status()).toBe(200);
    const convId: string = (await convRes.json()).data?.id;
    expect(convId).toBeTruthy();

    // Step 2 — User C (no relationship to either party) attempts to read the
    // messages of the A↔B conversation. The backend checks conversation
    // membership: conv.userAId !== C.id && conv.userBId !== C.id → 404.
    // A real resource ID is used — this tests the authorization guard, not
    // a 404-from-nonexistence (which would be a false positive).
    //
    // IMPORTANT: Use newContext() WITHOUT baseURL and an absolute URL.
    // Using newContext({ baseURL: API_BASE }) with a leading-slash path
    // drops the /api/v1 segment: baseURL='http://localhost:5000/api/v1' + '/dm/...'
    // resolves to 'http://localhost:5000/dm/...' (backend 404 catch-all, not auth guard).
    const tokenC = await getApiToken(TEST_USER_3_EMAIL, TEST_USER_3_PASSWORD);
    const ctxC = await apiRequest.newContext();
    const readRes = await ctxC.get(`${API_BASE}/dm/conversations/${convId}/messages`, {
      headers: getAuthHeaders(tokenC),
    });

    // 404 is the backend's response when membership check fails (not 403),
    // per dm.controller.js getMessages: "Conversation not found" → 404.
    // This 404 must come from the auth guard on a real convId, not from a
    // nonexistent endpoint or malformed URL.
    expect(
      readRes.status(),
      `User C GET /dm/conversations/${convId}/messages: expected 404 (membership rejected), ` +
      `got ${readRes.status()}. If 200, User C can read A\u2194B messages (IDOR). ` +
      `If 401, authentication failed. The URL used was ${API_BASE}/dm/conversations/${convId}/messages.`,
    ).toBe(404);

    // User C also must not be able to send messages to the A↔B conversation
    const writeRes = await ctxC.post(`${API_BASE}/dm/conversations/${convId}/messages`, {
      headers: getAuthHeaders(tokenC),
      data: { body: 'IDOR injection attempt' },
    });
    // sendMessage has the same membership check → 404
    expect(
      writeRes.status(),
      `User C POST /dm/conversations/${convId}/messages: expected 404 (membership rejected), ` +
      `got ${writeRes.status()}. If 201/200, User C can send messages to A\u2194B (IDOR).`,
    ).toBe(404);

    await ctxC.dispose();

    // Task 4: Verify the conversation still exists and A can still access it
    // (the failed intrusion attempt must not corrupt or delete the conversation)
    const verifyRes = await page.request.get(
      `${API_BASE}/dm/conversations/${convId}/messages`,
      { headers: getAuthHeaders(tokenA) },
    );
    expect(verifyRes.status()).toBe(200);
  });
});
