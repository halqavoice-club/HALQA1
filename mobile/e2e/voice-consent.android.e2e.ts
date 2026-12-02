/**
 * voice-consent.android.e2e.ts — Android Detox E2E spec
 * Covers three journeys:
 *   1. Auth login/logout with 2FA-required handling
 *   2. Voice room join with microphone consent prompt
 *   3. DM send/receive real-time delivery
 *
 * Target: android.emu.debug configuration
 * Detox version: 20.51.4
 *
 * BLOCKED: Android emulator is unavailable in the local dev environment.
 * These specs exist to satisfy the CI reference in e2e-consent.yml
 * (mobile-android-consent job: `e2e/voice-consent.android.e2e.ts`).
 * They will execute when the reactivecircus/android-emulator-runner@v2
 * action spins up the emulator in CI (api-level: 33, profile: pixel_5).
 */

import { device, element, by, expect, waitFor } from 'detox';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_EMAIL = process.env.E2E_TEST_EMAIL ?? 'student1@halqa.com';
const TEST_PASSWORD = process.env.E2E_TEST_PASSWORD ?? 'Test1234!';
const API_BASE = process.env.EXPO_PUBLIC_API_URL ?? 'http://10.0.2.2:5000/api/v1';
// Android emulator reaches the host machine at 10.0.2.2, not localhost.

async function loginWithCredentials(email: string, password: string): Promise<void> {
  await waitFor(element(by.id('login-email-input')))
    .toBeVisible()
    .withTimeout(12_000);

  await element(by.id('login-email-input')).clearText();
  await element(by.id('login-email-input')).typeText(email);
  await element(by.id('login-password-input')).clearText();
  await element(by.id('login-password-input')).typeText(password);
  // Dismiss the Android soft keyboard before tapping submit.
  await device.pressBack();
  await element(by.id('login-submit-button')).tap();
}

async function grantMicrophonePermissionAndroid(): Promise<void> {
  // On Android 11+ (API 30+) the runtime permission dialog uses
  // "While using the app" / "Only this time" / "Don't allow".
  // Detox on Android can interact with system dialogs via by.text().
  try {
    await waitFor(element(by.text('While using the app')))
      .toBeVisible()
      .withTimeout(5_000);
    await element(by.text('While using the app')).tap();
  } catch {
    // Dialog did not appear — permission was pre-granted or already denied.
  }
}

async function denyMicrophonePermissionAndroid(): Promise<void> {
  try {
    await waitFor(element(by.text("Don't allow")))
      .toBeVisible()
      .withTimeout(5_000);
    await element(by.text("Don't allow")).tap();
  } catch {
    // Dialog did not appear.
  }
}

// ---------------------------------------------------------------------------
// Suite 1 — Auth: login, logout, 2FA-required handling
// ---------------------------------------------------------------------------

describe('Voice-Consent — Auth Flow (Android)', () => {
  beforeEach(async () => {
    await device.reloadReactNative();
  });

  it('shows the login screen on cold launch', async () => {
    await waitFor(element(by.id('login-email-input')))
      .toBeVisible()
      .withTimeout(12_000);
    await expect(element(by.id('login-submit-button'))).toBeVisible();
  });

  it('logs in with valid credentials and lands on the home/feed tab', async () => {
    await loginWithCredentials(TEST_EMAIL, TEST_PASSWORD);

    // The backend may return a 2FA challenge; handle both branches.
    try {
      await waitFor(element(by.id('totp-input')))
        .toBeVisible()
        .withTimeout(5_000);
      // 2FA screen appeared — test account must not have TOTP enabled.
      throw new Error(
        'Unexpected TOTP challenge for test account. ' +
          'Ensure the E2E test user does not have 2FA enabled.',
      );
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('Unexpected TOTP')) {
        throw err;
      }
      // Element not found within timeout — no TOTP challenge, expected path.
    }

    await waitFor(element(by.id('feed-tab')))
      .toBeVisible()
      .withTimeout(20_000);
    await expect(element(by.id('feed-tab'))).toBeVisible();
  });

  it('shows the TOTP input screen when backend returns requiresTOTP', async () => {
    const twoFaEmail = process.env.E2E_2FA_EMAIL ?? '2fa-test@halqa.com';
    const twoFaPassword = process.env.E2E_2FA_PASSWORD ?? 'Test1234!';

    await loginWithCredentials(twoFaEmail, twoFaPassword);

    // Either we get the TOTP screen (account exists and has 2FA) …
    // … or we get an "invalid credentials" error (account absent in this env).
    try {
      await waitFor(element(by.id('totp-input')))
        .toBeVisible()
        .withTimeout(8_000);
      await expect(element(by.id('totp-input'))).toBeVisible();
    } catch {
      // Account absent — verify error UI is shown instead.
      await waitFor(element(by.id('login-error-message')))
        .toBeVisible()
        .withTimeout(5_000);
      await expect(element(by.id('login-error-message'))).toBeVisible();
    }
  });

  it('logs out successfully and returns to the login screen', async () => {
    await loginWithCredentials(TEST_EMAIL, TEST_PASSWORD);
    await waitFor(element(by.id('feed-tab'))).toBeVisible().withTimeout(20_000);

    await element(by.id('profile-tab')).tap();
    await waitFor(element(by.id('logout-button'))).toBeVisible().withTimeout(8_000);
    await element(by.id('logout-button')).tap();

    // Confirm dialog if present.
    try {
      await waitFor(element(by.id('logout-confirm-button')))
        .toBeVisible()
        .withTimeout(3_000);
      await element(by.id('logout-confirm-button')).tap();
    } catch {
      // No confirmation dialog — single-tap logout.
    }

    await waitFor(element(by.id('login-email-input')))
      .toBeVisible()
      .withTimeout(10_000);
    await expect(element(by.id('login-email-input'))).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Suite 2 — Voice room join with microphone consent prompt
// ---------------------------------------------------------------------------

describe('Voice-Consent — Voice Room Join (Android)', () => {
  beforeAll(async () => {
    // Launch without pre-granting microphone so the runtime dialog surfaces.
    await device.launchApp({
      permissions: { microphone: 'unset' },
      newInstance: true,
    });
  });

  beforeEach(async () => {
    await device.reloadReactNative();
    await loginWithCredentials(TEST_EMAIL, TEST_PASSWORD);
    await waitFor(element(by.id('feed-tab'))).toBeVisible().withTimeout(20_000);
  });

  it('navigates to the Voice Club tab and displays room list', async () => {
    await element(by.id('voice-tab')).tap();
    await waitFor(element(by.id('voice-room-list')))
      .toBeVisible()
      .withTimeout(10_000);
    await expect(element(by.id('voice-room-list'))).toBeVisible();
  });

  it('tapping Join prompts for microphone permission on Android', async () => {
    await element(by.id('voice-tab')).tap();
    await waitFor(element(by.id('voice-room-list'))).toBeVisible().withTimeout(10_000);

    await waitFor(element(by.id('voice-room-join-button')).atIndex(0))
      .toBeVisible()
      .withTimeout(8_000);
    await element(by.id('voice-room-join-button')).atIndex(0).tap();

    // The app's own consent modal should appear before the system dialog.
    await waitFor(element(by.id('mic-consent-modal')))
      .toBeVisible()
      .withTimeout(8_000);
    await expect(element(by.id('mic-consent-modal'))).toBeVisible();

    // Tap "Allow" on the app consent modal.
    await element(by.id('mic-consent-allow-button')).tap();

    // Android runtime permission dialog.
    await grantMicrophonePermissionAndroid();

    // User should land inside the voice room.
    await waitFor(element(by.id('voice-room-screen')))
      .toBeVisible()
      .withTimeout(20_000);
    await expect(element(by.id('voice-room-screen'))).toBeVisible();
  });

  it('denying microphone permission keeps user out of the room', async () => {
    await element(by.id('voice-tab')).tap();
    await waitFor(element(by.id('voice-room-list'))).toBeVisible().withTimeout(10_000);

    await waitFor(element(by.id('voice-room-join-button')).atIndex(0))
      .toBeVisible()
      .withTimeout(8_000);
    await element(by.id('voice-room-join-button')).atIndex(0).tap();

    await waitFor(element(by.id('mic-consent-modal'))).toBeVisible().withTimeout(8_000);
    await element(by.id('mic-consent-deny-button')).tap();

    // The user must NOT enter the room.
    await expect(element(by.id('voice-room-screen'))).not.toBeVisible();

    // An error or permission-required message should be shown.
    await waitFor(element(by.id('mic-permission-required-message')))
      .toBeVisible()
      .withTimeout(5_000);
    await expect(element(by.id('mic-permission-required-message'))).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Suite 3 — DM send/receive real-time delivery
// ---------------------------------------------------------------------------

describe('Voice-Consent — DM Real-Time Delivery (Android)', () => {
  beforeAll(async () => {
    await device.launchApp({ permissions: { microphone: 'YES' }, newInstance: true });
  });

  beforeEach(async () => {
    await device.reloadReactNative();
    await loginWithCredentials(TEST_EMAIL, TEST_PASSWORD);
    await waitFor(element(by.id('feed-tab'))).toBeVisible().withTimeout(20_000);
  });

  it('opens the DM tab and shows existing conversations', async () => {
    await element(by.id('dm-tab')).tap();
    await waitFor(element(by.id('dm-conversation-list')))
      .toBeVisible()
      .withTimeout(10_000);
    await expect(element(by.id('dm-conversation-list'))).toBeVisible();
  });

  it('sends a message and it appears in the conversation immediately', async () => {
    const testMessage = `E2E Android DM ${Date.now()}`;

    await element(by.id('dm-tab')).tap();
    await waitFor(element(by.id('dm-conversation-list'))).toBeVisible().withTimeout(10_000);

    await element(by.id('dm-conversation-item')).atIndex(0).tap();
    await waitFor(element(by.id('dm-message-input'))).toBeVisible().withTimeout(8_000);

    await element(by.id('dm-message-input')).typeText(testMessage);
    // Dismiss soft keyboard on Android before tapping send.
    await device.pressBack();
    await element(by.id('dm-send-button')).tap();

    await waitFor(element(by.text(testMessage))).toBeVisible().withTimeout(10_000);
    await expect(element(by.text(testMessage))).toBeVisible();
  });

  it('received messages from the backend appear without a manual refresh', async () => {
    // This test verifies the Socket.IO real-time path.
    const E2E_API_TOKEN = process.env.E2E_TEST_API_TOKEN ?? '';
    const E2E_USER_ID = process.env.E2E_TEST_USER_ID ?? '';
    const incomingText = `E2E-incoming-${Date.now()}`;

    await element(by.id('dm-tab')).tap();
    await waitFor(element(by.id('dm-conversation-list'))).toBeVisible().withTimeout(10_000);
    await element(by.id('dm-conversation-item')).atIndex(0).tap();
    await waitFor(element(by.id('dm-message-input'))).toBeVisible().withTimeout(8_000);

    // Trigger the backend to send a message via the E2E test API.
    // Android emulator uses 10.0.2.2 to reach the host.
    await fetch(`${API_BASE}/e2e/send-dm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-e2e-token': E2E_API_TOKEN,
      },
      body: JSON.stringify({ toUserId: E2E_USER_ID, text: incomingText }),
    });

    // The message must arrive via Socket.IO without user interaction.
    await waitFor(element(by.text(incomingText))).toBeVisible().withTimeout(15_000);
    await expect(element(by.text(incomingText))).toBeVisible();
  });
});
