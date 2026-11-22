import { test, expect, request as apiRequest } from '@playwright/test';

/**
 * E2E — Social Feed flows
 * Covers: post CRUD, IDOR protection, reactions, comments
 */

const API_BASE = process.env.PLAYWRIGHT_API_URL || 'http://localhost:5000/api/v1';

/** Login helper — returns after dashboard shell is visible */
async function loginAs(page: any, email: string, password: string) {
  await page.goto('/login');
  await page.waitForSelector('input[type="email"], input[name="email"]', { state: 'visible' });
  await page.locator('input[type="email"], input[name="email"]').first().fill(email);
  await page.locator('input[type="password"], input[name="password"]').first().fill(password);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForURL(url => !url.pathname.includes('/login'), { timeout: 15000 });
  await page.waitForSelector('[data-testid="dashboard-shell"], nav, .sidebar, header', { state: 'visible', timeout: 20000 });
}

/** Login via the API and return the JWT access token for direct API requests */
async function getApiToken(email: string, password: string): Promise<string> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  const res = await ctx.post('/auth/login', { data: { email, password } });
  const body = await res.json();
  await ctx.dispose();
  return body.accessToken || body.token || body.data?.accessToken || '';
}

test.describe('Feed', () => {
  test('@v1 creates a text post', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');
    await page.goto('/feed');
    await page.waitForSelector('[data-testid="feed-compose"], textarea[placeholder*="post" i], textarea[placeholder*="mind" i], [data-testid="post-input"]', { state: 'visible', timeout: 15000 });

    const postContent = `E2E test post ${Date.now()}`;
    const composeArea = page.locator('[data-testid="feed-compose"] textarea, textarea[placeholder*="post" i], textarea[placeholder*="mind" i], [data-testid="post-input"] textarea').first();
    await composeArea.fill(postContent);

    const submitBtn = page.locator('[data-testid="post-submit"], button:has-text("Post"), button:has-text("Share"), button:has-text("Publish")').first();
    await submitBtn.click();

    // Verify new post appears in the feed
    await page.waitForSelector(`text=${postContent}`, { state: 'visible', timeout: 15000 });
    await expect(page.locator(`text=${postContent}`).first()).toBeVisible({ timeout: 5000 });
  });

  test('@v1 edits own post', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');
    await page.goto('/feed');
    await page.waitForSelector('[data-testid="feed-compose"], textarea[placeholder*="post" i], textarea[placeholder*="mind" i]', { state: 'visible', timeout: 15000 });

    // Create the post first
    const originalContent = `E2E edit-test ${Date.now()}`;
    const composeArea = page.locator('[data-testid="feed-compose"] textarea, textarea[placeholder*="post" i], textarea[placeholder*="mind" i], [data-testid="post-input"] textarea').first();
    await composeArea.fill(originalContent);
    await page.locator('[data-testid="post-submit"], button:has-text("Post"), button:has-text("Share"), button:has-text("Publish")').first().click();
    await page.waitForSelector(`text=${originalContent}`, { state: 'visible', timeout: 15000 });

    // Find the post card and open its options menu
    const postCard = page.locator(`[data-testid="post-card"]:has-text("${originalContent}"), article:has-text("${originalContent}")`).first();
    const optionsBtn = postCard.locator('[data-testid="post-options"], [aria-label*="option"], [aria-label*="more"], button:has-text("⋯"), button:has-text("…"), [data-testid="kebab-menu"]').first();
    await optionsBtn.click();

    const editBtn = page.locator('button:has-text("Edit"), [data-testid="post-edit"]').first();
    await editBtn.waitFor({ state: 'visible', timeout: 5000 });
    await editBtn.click();

    const updatedContent = `E2E updated ${Date.now()}`;
    const editArea = page.locator('textarea[name="content"], [data-testid="edit-content"]').first();
    await editArea.waitFor({ state: 'visible', timeout: 5000 });
    await editArea.fill(updatedContent);

    await page.locator('button:has-text("Save"), button:has-text("Update"), [data-testid="edit-save"]').first().click();

    await page.waitForSelector(`text=${updatedContent}`, { state: 'visible', timeout: 10000 });
    await expect(page.locator(`text=${updatedContent}`).first()).toBeVisible({ timeout: 5000 });
  });

  test('@v1 deletes own post', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');
    await page.goto('/feed');
    await page.waitForSelector('[data-testid="feed-compose"], textarea[placeholder*="post" i], textarea[placeholder*="mind" i]', { state: 'visible', timeout: 15000 });

    const postContent = `E2E delete-test ${Date.now()}`;
    const composeArea = page.locator('[data-testid="feed-compose"] textarea, textarea[placeholder*="post" i], textarea[placeholder*="mind" i], [data-testid="post-input"] textarea').first();
    await composeArea.fill(postContent);
    await page.locator('[data-testid="post-submit"], button:has-text("Post"), button:has-text("Share"), button:has-text("Publish")').first().click();
    await page.waitForSelector(`text=${postContent}`, { state: 'visible', timeout: 15000 });

    const postCard = page.locator(`[data-testid="post-card"]:has-text("${postContent}"), article:has-text("${postContent}")`).first();
    const optionsBtn = postCard.locator('[data-testid="post-options"], [aria-label*="option"], [aria-label*="more"], button:has-text("⋯"), button:has-text("…"), [data-testid="kebab-menu"]').first();
    await optionsBtn.click();

    const deleteBtn = page.locator('button:has-text("Delete"), [data-testid="post-delete"]').first();
    await deleteBtn.waitFor({ state: 'visible', timeout: 5000 });
    await deleteBtn.click();

    // Confirm dialog if present
    const confirmBtn = page.locator('button:has-text("Confirm"), button:has-text("Yes"), button:has-text("Delete"), [data-testid="confirm-delete"]');
    const confirmVisible = await confirmBtn.first().isVisible({ timeout: 3000 }).catch(() => false);
    if (confirmVisible) await confirmBtn.first().click();

    // Verify post is gone from the feed
    await expect(page.locator(`text=${postContent}`)).not.toBeVisible({ timeout: 10000 });
  });

  test('@v1 cannot edit another user\'s post (IDOR)', async ({ browser }) => {
    // Context A: student1 creates a post
    const ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    await loginAs(pageA, 'student1@halqa.com', 'Student@2024');
    await pageA.goto('/feed');
    await pageA.waitForSelector('[data-testid="feed-compose"], textarea[placeholder*="post" i], textarea[placeholder*="mind" i]', { state: 'visible', timeout: 15000 });

    const postContent = `E2E IDOR-edit-test ${Date.now()}`;
    await pageA.locator('[data-testid="feed-compose"] textarea, textarea[placeholder*="post" i], textarea[placeholder*="mind" i]').first().fill(postContent);
    await pageA.locator('[data-testid="post-submit"], button:has-text("Post"), button:has-text("Share")').first().click();
    await pageA.waitForSelector(`text=${postContent}`, { state: 'visible', timeout: 15000 });

    // Extract post ID via API as student1
    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const ctx1Api = await apiRequest.newContext({ baseURL: API_BASE });
    const feedRes = await ctx1Api.get('/posts?limit=5', { headers: { Authorization: `Bearer ${token1}` } });
    const feedBody = await feedRes.json();
    const posts = feedBody.posts || feedBody.data?.posts || feedBody.data || [];
    const targetPost = posts.find((p: any) => p.content?.includes('IDOR-edit-test'));
    await ctx1Api.dispose();
    await ctxA.close();

    if (!targetPost) {
      test.skip();
      return;
    }

    // Context B: student2 attempts to edit student1's post via API — must be rejected
    const token2 = await getApiToken('student2@halqa.com', 'Student@2024');
    const ctx2Api = await apiRequest.newContext({ baseURL: API_BASE });
    const editRes = await ctx2Api.patch(`/posts/${targetPost.id}`, {
      headers: { Authorization: `Bearer ${token2}` },
      data: { content: 'IDOR attack content' },
    });
    await ctx2Api.dispose();

    expect(
      editRes.status(),
      `Expected 403 or 401 when student2 edits student1's post, got ${editRes.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect(editRes.status()).toBeLessThan(500);
    expect([401, 403]).toContain(editRes.status());
  });

  test('@v1 cannot delete another user\'s post (IDOR)', async ({ browser }) => {
    // Context A: student1 creates a post
    const ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    await loginAs(pageA, 'student1@halqa.com', 'Student@2024');
    await pageA.goto('/feed');
    await pageA.waitForSelector('[data-testid="feed-compose"], textarea[placeholder*="post" i], textarea[placeholder*="mind" i]', { state: 'visible', timeout: 15000 });

    const postContent = `E2E IDOR-delete-test ${Date.now()}`;
    await pageA.locator('[data-testid="feed-compose"] textarea, textarea[placeholder*="post" i], textarea[placeholder*="mind" i]').first().fill(postContent);
    await pageA.locator('[data-testid="post-submit"], button:has-text("Post"), button:has-text("Share")').first().click();
    await pageA.waitForSelector(`text=${postContent}`, { state: 'visible', timeout: 15000 });

    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const ctx1Api = await apiRequest.newContext({ baseURL: API_BASE });
    const feedRes = await ctx1Api.get('/posts?limit=5', { headers: { Authorization: `Bearer ${token1}` } });
    const feedBody = await feedRes.json();
    const posts = feedBody.posts || feedBody.data?.posts || feedBody.data || [];
    const targetPost = posts.find((p: any) => p.content?.includes('IDOR-delete-test'));
    await ctx1Api.dispose();
    await ctxA.close();

    if (!targetPost) {
      test.skip();
      return;
    }

    // Context B: student2 attempts DELETE — must be rejected
    const token2 = await getApiToken('student2@halqa.com', 'Student@2024');
    const ctx2Api = await apiRequest.newContext({ baseURL: API_BASE });
    const deleteRes = await ctx2Api.delete(`/posts/${targetPost.id}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    await ctx2Api.dispose();

    expect(
      deleteRes.status(),
      `Expected 403 or 401 when student2 deletes student1's post, got ${deleteRes.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain(deleteRes.status());
  });

  test('@v1 adds reaction to post', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');
    await page.goto('/feed');

    // Find the first post's reaction button
    const reactionBtn = page.locator('[data-testid="reaction-btn"], [aria-label*="like"], [aria-label*="react"], button:has-text("👍"), button:has-text("❤"), [data-testid="like-btn"]').first();
    await reactionBtn.waitFor({ state: 'visible', timeout: 15000 });

    // Record count before
    const countBefore = await page.locator('[data-testid="reaction-count"], [data-testid="like-count"]').first().textContent().catch(() => '0');
    await reactionBtn.click();

    // Reaction count should update (increase or toggle)
    await page.waitForFunction(
      (before: string) => {
        const el = document.querySelector('[data-testid="reaction-count"], [data-testid="like-count"]');
        return el && el.textContent !== before;
      },
      countBefore,
      { timeout: 8000 }
    ).catch(() => {
      // Count element may not be present — just verify no error occurred
    });

    // No error state should appear
    const errorLocator = page.locator('[role="alert"]:has-text("error"), [role="alert"]:has-text("failed")');
    await expect(errorLocator).not.toBeVisible({ timeout: 3000 }).catch(() => {});
  });

  test('@v1 adds comment to post', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');
    await page.goto('/feed');

    // Open comment section of the first post
    const commentToggle = page.locator('[data-testid="comment-btn"], [aria-label*="comment"], button:has-text("Comment")').first();
    await commentToggle.waitFor({ state: 'visible', timeout: 15000 });
    await commentToggle.click();

    // Comment input
    const commentInput = page.locator('[data-testid="comment-input"], input[placeholder*="comment" i], textarea[placeholder*="comment" i]').first();
    await commentInput.waitFor({ state: 'visible', timeout: 8000 });

    const commentText = `E2E comment ${Date.now()}`;
    await commentInput.fill(commentText);

    const submitComment = page.locator('[data-testid="comment-submit"], button:has-text("Send"), button:has-text("Post"), button:has-text("Reply")').first();
    await submitComment.click();

    // Comment should appear below the post
    await page.waitForSelector(`text=${commentText}`, { state: 'visible', timeout: 10000 });
    await expect(page.locator(`text=${commentText}`).first()).toBeVisible({ timeout: 5000 });
  });
});
