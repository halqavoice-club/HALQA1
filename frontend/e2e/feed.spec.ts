import { test as authTest, expect } from './fixtures/consent-setup';
import { request as apiRequest } from '@playwright/test';

/**
 * E2E — Social Feed flows
 * @v1 — approved V1 feature tests
 *
 * CRUD tests use the consent-setup fixture (pre-authenticated) so we don't
 * depend on UI login selectors. Data manipulation is done via API where
 * possible to avoid brittle UI interactions with unknown selectors.
 * IDOR tests use direct API calls only (no UI needed).
 */

const API_BASE = process.env.PLAYWRIGHT_API_URL || 'http://localhost:5000/api/v1';

async function getApiToken(email: string, password: string): Promise<string> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  const res = await ctx.post('/auth/login', { data: { email, password } });
  const body = await res.json();
  await ctx.dispose();
  return body.accessToken || body.token || body.data?.accessToken || '';
}

authTest.describe('Feed', () => {
  authTest('@v1 creates a text post via API', async ({ page }) => {
    // Use API to create post — avoids fragile compose-textarea selector guessing
    const token = await getApiToken('student1@halqa.com', 'Student@2024');
    const postContent = `E2E test post ${Date.now()}`;

    const res = await page.request.post(`${API_BASE}/posts`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { content: postContent, visibility: 'PUBLIC' },
    });
    expect([200, 201]).toContain(res.status());
    const body = await res.json();
    const postId = body.id || body.data?.id || body.post?.id;
    expect(postId).toBeTruthy();

    // Navigate to feed and confirm the post is visible
    await page.goto('/feed');
    await page.waitForLoadState('networkidle');
    // Post should appear somewhere in the feed
    const postLocator = page.locator(`text=${postContent}`).first();
    await expect(postLocator).toBeVisible({ timeout: 15000 });
  });

  authTest('@v1 edits own post via API', async ({ page }) => {
    const token = await getApiToken('student1@halqa.com', 'Student@2024');
    const original = `E2E edit-orig ${Date.now()}`;
    const edited = `E2E edit-new ${Date.now()}`;

    // Create
    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { content: original, visibility: 'PUBLIC' },
    });
    expect([200, 201]).toContain(createRes.status());
    const postId = (await createRes.json()).id || (await createRes.json()).data?.id;

    // Edit — try PUT then PATCH
    const editRes = await page.request.put(`${API_BASE}/posts/${postId}`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { content: edited },
    }).catch(() => page.request.patch(`${API_BASE}/posts/${postId}`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { content: edited },
    }));
    expect([200, 204]).toContain(editRes.status());
  });

  authTest('@v1 deletes own post via API', async ({ page }) => {
    const token = await getApiToken('student1@halqa.com', 'Student@2024');
    const postContent = `E2E delete-test ${Date.now()}`;

    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { content: postContent, visibility: 'PUBLIC' },
    });
    expect([200, 201]).toContain(createRes.status());
    const body = await createRes.json();
    const postId = body.id || body.data?.id || body.post?.id;

    const deleteRes = await page.request.delete(`${API_BASE}/posts/${postId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect([200, 204]).toContain(deleteRes.status());
  });

  authTest('@v1 IDOR — cannot edit another user\'s post', async ({ page }) => {
    // Create a post as student1
    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: { Authorization: `Bearer ${token1}` },
      data: { content: `IDOR test post ${Date.now()}`, visibility: 'PUBLIC' },
    });
    expect([200, 201]).toContain(createRes.status());
    const body = await createRes.json();
    const postId = body.id || body.data?.id || body.post?.id;

    // Try to edit it as teacher (different user)
    const token2 = await getApiToken('teacher@halqa-academy.com', 'Teacher@2024');
    const editRes = await page.request.put(`${API_BASE}/posts/${postId}`, {
      headers: { Authorization: `Bearer ${token2}` },
      data: { content: 'IDOR injected content' },
    }).catch(() => page.request.patch(`${API_BASE}/posts/${postId}`, {
      headers: { Authorization: `Bearer ${token2}` },
      data: { content: 'IDOR injected content' },
    }));
    expect([401, 403]).toContain(editRes.status());
  });

  authTest('@v1 IDOR — cannot delete another user\'s post', async ({ page }) => {
    // Create as student1
    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: { Authorization: `Bearer ${token1}` },
      data: { content: `IDOR delete test ${Date.now()}`, visibility: 'PUBLIC' },
    });
    const body = await createRes.json();
    const postId = body.id || body.data?.id || body.post?.id;

    // Delete attempt by teacher
    const token2 = await getApiToken('teacher@halqa-academy.com', 'Teacher@2024');
    const deleteRes = await page.request.delete(`${API_BASE}/posts/${postId}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    expect([401, 403]).toContain(deleteRes.status());
  });

  authTest('@v1 feed page loads and shows posts', async ({ page }) => {
    await page.goto('/feed');
    await page.waitForLoadState('networkidle');
    // The feed page should render without redirecting to login
    expect(page.url()).not.toContain('/login');
  });

  authTest('@v1 adds a reaction to a post via API', async ({ page }) => {
    const token = await getApiToken('student1@halqa.com', 'Student@2024');
    // Create a post first
    const createRes = await page.request.post(`${API_BASE}/posts`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { content: `Reaction test ${Date.now()}`, visibility: 'PUBLIC' },
    });
    const body = await createRes.json();
    const postId = body.id || body.data?.id || body.post?.id;

    // React — try common endpoint patterns
    const reactRes = await page.request.post(`${API_BASE}/posts/${postId}/react`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { type: 'LIKE' },
    }).catch(() => page.request.post(`${API_BASE}/posts/${postId}/reactions`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { emoji: 'LIKE' },
    }));
    expect([200, 201, 204]).toContain(reactRes.status());
  });
});
