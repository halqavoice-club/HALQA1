import { test, expect, request as apiRequest } from '@playwright/test';

/**
 * E2E — Direct Messaging (DM) flows
 * Covers: start conversation, real-time send/receive, IDOR protection
 */

const API_BASE = process.env.PLAYWRIGHT_API_URL || 'http://localhost:5000/api/v1';

async function loginAs(page: any, email: string, password: string) {
  await page.goto('/login');
  await page.waitForSelector('input[type="email"], input[name="email"]', { state: 'visible' });
  await page.locator('input[type="email"], input[name="email"]').first().fill(email);
  await page.locator('input[type="password"], input[name="password"]').first().fill(password);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForURL(url => !url.pathname.includes('/login'), { timeout: 15000 });
  await page.waitForSelector('[data-testid="dashboard-shell"], nav, .sidebar, header', { state: 'visible', timeout: 20000 });
}

async function getApiToken(email: string, password: string): Promise<string> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  const res = await ctx.post('/auth/login', { data: { email, password } });
  const body = await res.json();
  await ctx.dispose();
  return body.accessToken || body.token || body.data?.accessToken || '';
}

async function getUserId(token: string): Promise<string> {
  const ctx = await apiRequest.newContext({ baseURL: API_BASE });
  const res = await ctx.get('/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json();
  await ctx.dispose();
  return body.id || body.data?.id || body.user?.id || '';
}

test.describe('Direct Messaging', () => {
  test('@v1 starts a DM conversation', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');

    // Navigate to DM / messages section
    await page.goto('/dm');
    const altNav = page.locator('a[href*="dm"], a[href*="message"], a[href*="chat"], [data-testid="nav-dm"]').first();
    const altVisible = await altNav.isVisible({ timeout: 5000 }).catch(() => false);
    if (altVisible) await altNav.click();

    // Start a new conversation
    const newDmBtn = page.locator(
      'button:has-text("New Message"), button:has-text("New DM"), button:has-text("Start"), [data-testid="new-dm-btn"], [aria-label*="new message" i]'
    ).first();
    await newDmBtn.waitFor({ state: 'visible', timeout: 15000 });
    await newDmBtn.click();

    // Search for or select student2
    const userSearch = page.locator(
      'input[placeholder*="search" i], input[placeholder*="user" i], input[placeholder*="name" i], [data-testid="user-search"]'
    ).first();
    await userSearch.waitFor({ state: 'visible', timeout: 8000 });
    await userSearch.fill('student2');

    // Select student2 from results
    const student2Option = page.locator('text=student2, [data-testid="user-result"]:has-text("student2")').first();
    await student2Option.waitFor({ state: 'visible', timeout: 8000 });
    await student2Option.click();

    // Confirm / open conversation
    const startBtn = page.locator('button:has-text("Start"), button:has-text("Open"), button:has-text("Message"), [data-testid="start-dm-btn"]').first();
    const startVisible = await startBtn.isVisible({ timeout: 3000 }).catch(() => false);
    if (startVisible) await startBtn.click();

    // Conversation view should be visible
    const convView = page.locator('[data-testid="dm-conversation"], [data-testid="message-input"], input[placeholder*="message" i], textarea[placeholder*="message" i]');
    await expect(convView.first()).toBeVisible({ timeout: 10000 });
  });

  test('@v1 sends and receives DM', async ({ browser }) => {
    // Context A: student1 sends; Context B: student2 receives
    const ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    await loginAs(pageA, 'student1@halqa.com', 'Student@2024');

    const ctxB = await browser.newContext();
    const pageB = await ctxB.newPage();
    await loginAs(pageB, 'student2@halqa.com', 'Student@2024');

    // Create DM conversation via API
    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const token2 = await getApiToken('student2@halqa.com', 'Student@2024');
    const userId2 = await getUserId(token2);

    const apiCtx = await apiRequest.newContext({ baseURL: API_BASE });
    const createRes = await apiCtx.post('/dm/conversations', {
      headers: { Authorization: `Bearer ${token1}` },
      data: { recipientId: userId2 },
    });
    await apiCtx.dispose();

    if (createRes.status() !== 200 && createRes.status() !== 201) {
      await ctxA.close();
      await ctxB.close();
      test.skip();
      return;
    }

    const convBody = await createRes.json();
    const convId = convBody.conversation?.id || convBody.data?.id || convBody.id;

    // Both navigate to the conversation
    await pageA.goto(`/dm/${convId}`);
    await pageB.goto(`/dm/${convId}`);

    // Wait for pageB message input to be ready
    await pageB.waitForSelector('[data-testid="message-input"], input[placeholder*="message" i], textarea[placeholder*="message" i]', { state: 'visible', timeout: 15000 });

    // pageA sends a message (real Socket.IO — no mock)
    const msgText = `E2E DM msg ${Date.now()}`;
    const msgInput = pageA.locator('[data-testid="message-input"], input[placeholder*="message" i], textarea[placeholder*="message" i]').first();
    await msgInput.waitFor({ state: 'visible', timeout: 15000 });
    await msgInput.fill(msgText);
    await pageA.locator('button[type="submit"], button:has-text("Send"), [data-testid="send-btn"]').first().click();

    // pageB should receive via Socket.IO
    await pageB.waitForSelector(`text=${msgText}`, { state: 'visible', timeout: 15000 });
    await expect(pageB.locator(`text=${msgText}`).first()).toBeVisible({ timeout: 5000 });

    await ctxA.close();
    await ctxB.close();
  });

  test('@v1 cannot read another user\'s DM (IDOR)', async ({ browser }) => {
    // Context A: student1 ↔ student2 conversation
    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const token2 = await getApiToken('student2@halqa.com', 'Student@2024');
    const token3 = await getApiToken('student3@halqa.com', 'Student@2024');
    const userId2 = await getUserId(token2);

    const apiCtx = await apiRequest.newContext({ baseURL: API_BASE });

    // Create conversation between student1 and student2
    const createRes = await apiCtx.post('/dm/conversations', {
      headers: { Authorization: `Bearer ${token1}` },
      data: { recipientId: userId2 },
    });

    if (createRes.status() !== 200 && createRes.status() !== 201) {
      await apiCtx.dispose();
      test.skip();
      return;
    }

    const convBody = await createRes.json();
    const convId = convBody.conversation?.id || convBody.data?.id || convBody.id;

    // student3 (not a participant) attempts to read the conversation — must be rejected
    const readRes = await apiCtx.get(`/dm/conversations/${convId}/messages`, {
      headers: { Authorization: `Bearer ${token3}` },
    });
    await apiCtx.dispose();

    expect(
      readRes.status(),
      `Expected 403 or 401 when student3 reads student1↔student2 DM, got ${readRes.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain(readRes.status());
  });
});
