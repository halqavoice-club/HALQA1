import { test as authTest, expect } from './fixtures/consent-setup';
import { request as apiRequest } from '@playwright/test';
import {
  getApiToken,
  getAuthHeaders,
  API_BASE,
  TEST_USER_1_EMAIL,
  TEST_USER_1_PASSWORD,
  TEST_USER_2_EMAIL,
  TEST_USER_2_PASSWORD,
} from './helpers/auth-helper';

/**
 * E2E — Social Feed flows
 * @v1 — approved V1 feature tests
 *
 * API contract (post.controller.js):
 *   POST   /api/v1/posts              body: { body, visibility }  → 201, data.id
 *   PATCH  /api/v1/posts/:id          body: { body }              → 200
 *   DELETE /api/v1/posts/:id                                      → 200
 *   GET    /api/v1/posts/feed                                      → 200, data[]
 *   POST   /api/v1/posts/:id/react    body: { type }              → 200/201
 *
 * FIELD NAME: the post text field is `body`, NOT `content`.
 * POST ID:    lives at response.data.id, NOT response.id.
 * EDIT:       only PATCH is registered — PUT does not exist on this route.
 */

authTest.describe('Feed', () => {
  authTest('@v1 create post', async ({ page }) => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const postBody = `E2E test post ${Date.now()}`;

    const res = await page.request.post(`${API_BASE}/posts`, {
      headers: getAuthHeaders(token),
      data: { body: postBody, visibility: 'PUBLIC' },
    });
    expect(res.status()).toBe(201);
    const json = await res.json();
    const postId: string = json.data?.id;
    expect(postId).toBeTruthy();
  });

  authTest('@v1 edit own post', async ({ page }) => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const original = `E2E edit-orig ${Date.now()}`;
    const edited = `E2E edit-new ${Date.now()}`;

    // Create
    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: getAuthHeaders(token),
      data: { body: original, visibility: 'PUBLIC' },
    });
    expect(createRes.status()).toBe(201);
    const postId: string = (await createRes.json()).data?.id;
    expect(postId).toBeTruthy();

    // Edit — PATCH only (PUT is not registered on this route)
    const editRes = await page.request.patch(`${API_BASE}/posts/${postId}`, {
      headers: getAuthHeaders(token),
      data: { body: edited },
    });
    expect([200, 204]).toContain(editRes.status());
  });

  authTest('@v1 delete own post', async ({ page }) => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const postBody = `E2E delete-test ${Date.now()}`;

    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: getAuthHeaders(token),
      data: { body: postBody, visibility: 'PUBLIC' },
    });
    expect(createRes.status()).toBe(201);
    const postId: string = (await createRes.json()).data?.id;
    expect(postId).toBeTruthy();

    const deleteRes = await page.request.delete(`${API_BASE}/posts/${postId}`, {
      headers: getAuthHeaders(token),
    });
    expect([200, 204]).toContain(deleteRes.status());
  });

  authTest('@v1 feed renders posts', async ({ page }) => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);

    const res = await page.request.get(`${API_BASE}/posts/feed`, {
      headers: getAuthHeaders(token),
    });
    expect(res.status()).toBe(200);
    const json = await res.json();
    // Feed returns an array (may be paginated under data or data.posts)
    const posts = json.data?.posts ?? json.data ?? [];
    expect(Array.isArray(posts)).toBe(true);
  });

  authTest('@v1 react to post', async ({ page }) => {
    const token = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);

    // Create a fresh post to react to
    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: getAuthHeaders(token),
      data: { body: `Reaction test ${Date.now()}`, visibility: 'PUBLIC' },
    });
    expect(createRes.status()).toBe(201);
    const postId: string = (await createRes.json()).data?.id;
    expect(postId).toBeTruthy();

    const reactRes = await page.request.post(`${API_BASE}/posts/${postId}/react`, {
      headers: getAuthHeaders(token),
      data: { type: 'LIKE' },
    });
    expect([200, 201]).toContain(reactRes.status());
  });

  authTest('@v1 IDOR: cannot edit another user\'s post', async ({ page }) => {
    // User A (student1) creates a real post
    const tokenA = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: getAuthHeaders(tokenA),
      data: { body: `IDOR edit test ${Date.now()}`, visibility: 'PUBLIC' },
    });
    expect(createRes.status()).toBe(201);
    const postId: string = (await createRes.json()).data?.id;
    expect(postId).toBeTruthy();

    // User B (teacher) attempts PATCH on User A's post — must be 403
    const tokenB = await getApiToken(TEST_USER_2_EMAIL, TEST_USER_2_PASSWORD);
    const editRes = await page.request.patch(`${API_BASE}/posts/${postId}`, {
      headers: getAuthHeaders(tokenB),
      data: { body: 'IDOR injected content' },
    });
    expect([401, 403]).toContain(editRes.status());
  });

  authTest('@v1 IDOR: cannot delete another user\'s post', async ({ page }) => {
    // User A (student1) creates a real post
    const tokenA = await getApiToken(TEST_USER_1_EMAIL, TEST_USER_1_PASSWORD);
    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: getAuthHeaders(tokenA),
      data: { body: `IDOR delete test ${Date.now()}`, visibility: 'PUBLIC' },
    });
    expect(createRes.status()).toBe(201);
    const postId: string = (await createRes.json()).data?.id;
    expect(postId).toBeTruthy();

    // User B (teacher) attempts DELETE on User A's post.
    // post.controller.js enforces: post.authorId !== req.user.id → 403
    const tokenB = await getApiToken(TEST_USER_2_EMAIL, TEST_USER_2_PASSWORD);
    const deleteRes = await page.request.delete(`${API_BASE}/posts/${postId}`, {
      headers: getAuthHeaders(tokenB),
    });
    expect([401, 403]).toContain(deleteRes.status());

    // Cleanup: author deletes the post so the DB stays clean
    await page.request.delete(`${API_BASE}/posts/${postId}`, {
      headers: getAuthHeaders(tokenA),
    });
  });
});
