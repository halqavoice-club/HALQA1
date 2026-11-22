import { test, expect } from '@playwright/test';

/**
 * E2E — Authentication flows
 * Covers: registration, login, logout, session persistence, unauthenticated access
 */

const API_BASE = process.env.PLAYWRIGHT_API_URL || 'http://localhost:5000/api/v1';

/** Shared login helper */
async function loginAs(page: any, email: string, password: string) {
  await page.goto('/login');
  await page.waitForSelector('input[type="email"], input[name="email"]', { state: 'visible' });
  await page.locator('input[type="email"], input[name="email"]').first().fill(email);
  await page.locator('input[type="password"], input[name="password"]').first().fill(password);
  await page.locator('button[type="submit"]').first().click();
}

test.describe('Authentication', () => {
  test('@v1 registers with valid credentials', async ({ page }) => {
    // Use a timestamped email to avoid duplicate-registration conflicts across runs
    const uniqueEmail = `e2e_reg_${Date.now()}@example.com`;

    await page.goto('/register');
    await page.waitForSelector('input[type="email"], input[name="email"]', { state: 'visible' });

    // Fill registration form — field names vary; try common patterns
    const emailField = page.locator('input[type="email"], input[name="email"]').first();
    const passwordField = page.locator('input[type="password"], input[name="password"]').first();
    const nameField = page.locator('input[name="name"], input[name="username"], input[placeholder*="name" i]').first();

    const nameVisible = await nameField.isVisible({ timeout: 3000 }).catch(() => false);
    if (nameVisible) {
      await nameField.fill('E2E Test User');
    }
    await emailField.fill(uniqueEmail);
    await passwordField.fill('SecurePass@2024');

    // Some forms have a confirm-password field
    const confirmField = page.locator('input[name="confirmPassword"], input[name="confirm_password"], input[placeholder*="confirm" i]').first();
    const confirmVisible = await confirmField.isVisible({ timeout: 2000 }).catch(() => false);
    if (confirmVisible) {
      await confirmField.fill('SecurePass@2024');
    }

    await page.locator('button[type="submit"]').first().click();

    // After successful registration the app either redirects to dashboard or shows a success message
    await Promise.race([
      page.waitForURL(url => !url.pathname.includes('/register') && !url.pathname.includes('/login'), { timeout: 15000 }),
      page.waitForSelector('[data-testid="success"], [role="alert"]:has-text("success"), [role="alert"]:has-text("verify")', { timeout: 15000 }),
    ]);

    // Assert we either left registration or see a success indicator
    const currentUrl = page.url();
    const onRegisterPage = currentUrl.includes('/register');
    if (onRegisterPage) {
      // May be on a "check your email" step — acceptable success
      const successMsg = page.locator('[role="alert"], .success, [data-testid="success-message"]');
      await expect(successMsg.first()).toBeVisible({ timeout: 5000 });
    }
  });

  test('@v1 registration fails with duplicate email', async ({ page }) => {
    // student1@halqa.com is a seeded account — registering again must fail
    await page.goto('/register');
    await page.waitForSelector('input[type="email"], input[name="email"]', { state: 'visible' });

    const emailField = page.locator('input[type="email"], input[name="email"]').first();
    const passwordField = page.locator('input[type="password"], input[name="password"]').first();

    await emailField.fill('student1@halqa.com');
    await passwordField.fill('Student@2024');

    const confirmField = page.locator('input[name="confirmPassword"], input[name="confirm_password"]').first();
    const confirmVisible = await confirmField.isVisible({ timeout: 2000 }).catch(() => false);
    if (confirmVisible) await confirmField.fill('Student@2024');

    await page.locator('button[type="submit"]').first().click();

    // Expect an error message — duplicate account / email already in use
    const errorLocator = page.locator('[role="alert"], .error, [data-testid="error-message"], [class*="error"], [class*="Error"]');
    await expect(errorLocator.first()).toBeVisible({ timeout: 10000 });
    const errorText = await errorLocator.first().textContent();
    expect(errorText, 'Expected duplicate-email error message').toBeTruthy();
  });

  test('@v1 registration fails with weak password', async ({ page }) => {
    await page.goto('/register');
    await page.waitForSelector('input[type="email"], input[name="email"]', { state: 'visible' });

    await page.locator('input[type="email"], input[name="email"]').first().fill(`weak_${Date.now()}@example.com`);
    await page.locator('input[type="password"], input[name="password"]').first().fill('123');

    await page.locator('button[type="submit"]').first().click();

    // Expect a validation error — inline or toast
    const errorLocator = page.locator('[role="alert"], .error, [data-testid="error-message"], [class*="error"], p:has-text("password"), span:has-text("password")');
    await expect(errorLocator.first()).toBeVisible({ timeout: 8000 });
  });

  test('@v1 logs in with correct credentials', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');

    // Verify redirect to an authenticated route (not /login, not /register)
    await expect(page).not.toHaveURL(/\/login/, { timeout: 15000 });
    await expect(page).not.toHaveURL(/\/register/, { timeout: 5000 });

    // Authenticated shell should be visible
    const shell = page.locator('[data-testid="dashboard-shell"], nav, .sidebar, header');
    await expect(shell.first()).toBeVisible({ timeout: 15000 });
  });

  test('@v1 login fails with wrong password', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'WrongPassword!');

    // Should remain on login page
    await expect(page).toHaveURL(/\/login/, { timeout: 5000 });

    // Error message must be visible
    const errorLocator = page.locator('[role="alert"], .error, [data-testid="error-message"], [class*="error"], p:has-text("Invalid"), p:has-text("incorrect"), p:has-text("wrong")');
    await expect(errorLocator.first()).toBeVisible({ timeout: 8000 });
  });

  test('@v1 login fails with non-existent user', async ({ page }) => {
    await loginAs(page, 'nonexistent_user_e2e@nowhere.com', 'SomePassword@123');

    await expect(page).toHaveURL(/\/login/, { timeout: 5000 });

    const errorLocator = page.locator('[role="alert"], .error, [data-testid="error-message"], [class*="error"]');
    await expect(errorLocator.first()).toBeVisible({ timeout: 8000 });
  });

  test('@v1 logout clears session', async ({ page }) => {
    // Login
    await loginAs(page, 'student1@halqa.com', 'Student@2024');
    await expect(page).not.toHaveURL(/\/login/, { timeout: 15000 });

    // Find and click logout — may be in a user menu or sidebar
    const logoutBtn = page.locator('button:has-text("Logout"), button:has-text("Sign Out"), a:has-text("Logout"), a:has-text("Sign Out"), [data-testid="logout"]');
    const logoutVisible = await logoutBtn.first().isVisible({ timeout: 5000 }).catch(() => false);

    if (!logoutVisible) {
      // Try opening user menu first
      const userMenu = page.locator('[data-testid="user-menu"], [aria-label="user menu"], [aria-label="profile"], .avatar, [data-testid="avatar"]');
      const menuVisible = await userMenu.first().isVisible({ timeout: 5000 }).catch(() => false);
      if (menuVisible) {
        await userMenu.first().click();
        await page.waitForSelector('button:has-text("Logout"), button:has-text("Sign Out"), a:has-text("Logout")', { state: 'visible', timeout: 5000 });
      }
    }

    await page.locator('button:has-text("Logout"), button:has-text("Sign Out"), a:has-text("Logout"), a:has-text("Sign Out"), [data-testid="logout"]').first().click();

    // Should redirect to /login
    await expect(page).toHaveURL(/\/login/, { timeout: 10000 });

    // Attempting to visit a protected page must redirect back to login
    await page.goto('/feed');
    await expect(page).toHaveURL(/\/login/, { timeout: 10000 });
  });

  test('@v1 session persists across page reload', async ({ page }) => {
    await loginAs(page, 'student1@halqa.com', 'Student@2024');
    await expect(page).not.toHaveURL(/\/login/, { timeout: 15000 });

    // Reload and verify still authenticated
    await page.reload();
    await page.waitForSelector('[data-testid="dashboard-shell"], nav, .sidebar, header', { state: 'visible', timeout: 20000 });

    await expect(page).not.toHaveURL(/\/login/, { timeout: 10000 });
  });

  test('@v1 unauthenticated access to protected page redirects to login', async ({ page }) => {
    // Navigate directly to /feed without any auth
    await page.goto('/feed');
    await expect(page).toHaveURL(/\/login/, { timeout: 10000 });
  });
});
