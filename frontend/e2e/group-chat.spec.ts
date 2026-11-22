import { test, expect, request as apiRequest } from '@playwright/test';

/**
 * E2E — Group Chat flows
 * Covers: create group, real-time messaging (two contexts), authorization (non-member)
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

test.describe('Group Chat', () => {
  test('@v1 creates a group chat', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');

    // Navigate to group chat / communities section
    await page.goto('/groups');
    const altNav = page.locator('a[href*="group"], a[href*="chat"], [data-testid="nav-groups"]').first();
    const altVisible = await altNav.isVisible({ timeout: 5000 }).catch(() => false);
    if (altVisible) await altNav.click();

    // Create new group
    const createBtn = page.locator(
      'button:has-text("Create Group"), button:has-text("New Group"), button:has-text("+ Group"), [data-testid="create-group-btn"]'
    ).first();
    await createBtn.waitFor({ state: 'visible', timeout: 15000 });
    await createBtn.click();

    // Fill group name
    const groupName = `E2E Group ${Date.now()}`;
    const nameInput = page.locator('input[name="name"], input[placeholder*="group name" i], input[placeholder*="name" i], [data-testid="group-name-input"]').first();
    await nameInput.waitFor({ state: 'visible', timeout: 8000 });
    await nameInput.fill(groupName);

    await page.locator('button[type="submit"], button:has-text("Create"), button:has-text("Save")').first().click();

    // Group should appear in the list
    await page.waitForSelector(`text=${groupName}`, { state: 'visible', timeout: 15000 });
    await expect(page.locator(`text=${groupName}`).first()).toBeVisible({ timeout: 5000 });
  });

  test('@v1 sends a message in group chat', async ({ browser }) => {
    // Context A: student1 — create or join a group and send a message
    const ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    await loginAs(pageA, 'student1@halqa.com', 'Student@2024');

    // Context B: student2 — joins the same group to receive
    const ctxB = await browser.newContext();
    const pageB = await ctxB.newPage();
    await loginAs(pageB, 'student2@halqa.com', 'Student@2024');

    // Both navigate to groups
    await pageA.goto('/groups');
    await pageB.goto('/groups');

    // Find a common group (or create one as student1 and add student2 via API)
    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const token2 = await getApiToken('student2@halqa.com', 'Student@2024');

    const apiCtx = await apiRequest.newContext({ baseURL: API_BASE });

    // Create a group as student1
    const createRes = await apiCtx.post('/groups', {
      headers: { Authorization: `Bearer ${token1}` },
      data: { name: `E2E RealTime Group ${Date.now()}`, description: 'E2E test group' },
    });

    if (createRes.status() !== 200 && createRes.status() !== 201) {
      await apiCtx.dispose();
      await ctxA.close();
      await ctxB.close();
      test.skip();
      return;
    }

    const groupBody = await createRes.json();
    const groupId = groupBody.group?.id || groupBody.data?.id || groupBody.id;

    // Add student2 as a member
    await apiCtx.post(`/groups/${groupId}/members`, {
      headers: { Authorization: `Bearer ${token1}` },
      data: { userId: (await (await apiCtx.get('/auth/me', { headers: { Authorization: `Bearer ${token2}` } })).json()).id },
    });

    await apiCtx.dispose();

    // Both navigate to the group chat
    await pageA.goto(`/groups/${groupId}`);
    await pageB.goto(`/groups/${groupId}`);

    // pageB waits for the message input to be ready
    await pageB.waitForSelector('[data-testid="message-input"], input[placeholder*="message" i], textarea[placeholder*="message" i]', { state: 'visible', timeout: 15000 });

    // pageA sends a message
    const msgText = `E2E realtime msg ${Date.now()}`;
    const msgInput = pageA.locator('[data-testid="message-input"], input[placeholder*="message" i], textarea[placeholder*="message" i]').first();
    await msgInput.waitFor({ state: 'visible', timeout: 15000 });
    await msgInput.fill(msgText);
    await pageA.locator('button[type="submit"], button:has-text("Send"), [data-testid="send-btn"]').first().click();

    // pageB should receive the message via Socket.IO (real, no mock)
    await pageB.waitForSelector(`text=${msgText}`, { state: 'visible', timeout: 15000 });
    await expect(pageB.locator(`text=${msgText}`).first()).toBeVisible({ timeout: 5000 });

    await ctxA.close();
    await ctxB.close();
  });

  test('@v1 non-member cannot send message to group (authorization)', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');

    // Create a group as student1 (not adding student3)
    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const token3 = await getApiToken('student3@halqa.com', 'Student@2024');

    const ctx1 = await apiRequest.newContext({ baseURL: API_BASE });
    const createRes = await ctx1.post('/groups', {
      headers: { Authorization: `Bearer ${token1}` },
      data: { name: `E2E Auth Group ${Date.now()}` },
    });
    await ctx1.dispose();

    if (createRes.status() !== 200 && createRes.status() !== 201) {
      test.skip();
      return;
    }

    const groupBody = await createRes.json();
    const groupId = groupBody.group?.id || groupBody.data?.id || groupBody.id;

    // student3 (non-member) attempts to POST a message — must be rejected
    const ctx3 = await apiRequest.newContext({ baseURL: API_BASE });
    const sendRes = await ctx3.post(`/groups/${groupId}/messages`, {
      headers: { Authorization: `Bearer ${token3}` },
      data: { content: 'Unauthorized message attempt' },
    });
    await ctx3.dispose();

    expect(
      sendRes.status(),
      `Expected 403 or 401 from non-member message send, got ${sendRes.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain(sendRes.status());
  });

  test('@v1 non-member cannot read group messages (authorization)', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');

    const token1 = await getApiToken('student1@halqa.com', 'Student@2024');
    const token3 = await getApiToken('student3@halqa.com', 'Student@2024');

    const ctx1 = await apiRequest.newContext({ baseURL: API_BASE });
    const createRes = await ctx1.post('/groups', {
      headers: { Authorization: `Bearer ${token1}` },
      data: { name: `E2E Auth Read Group ${Date.now()}` },
    });
    await ctx1.dispose();

    if (createRes.status() !== 200 && createRes.status() !== 201) {
      test.skip();
      return;
    }

    const groupBody = await createRes.json();
    const groupId = groupBody.group?.id || groupBody.data?.id || groupBody.id;

    // student3 (non-member) attempts GET messages — must be rejected
    const ctx3 = await apiRequest.newContext({ baseURL: API_BASE });
    const readRes = await ctx3.get(`/groups/${groupId}/messages`, {
      headers: { Authorization: `Bearer ${token3}` },
    });
    await ctx3.dispose();

    expect(
      readRes.status(),
      `Expected 403 or 401 from non-member message read, got ${readRes.status()}`
    ).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain(readRes.status());
  });
});
