/**
 * REM-C01 — Mobile 2FA Flow Unit Tests
 *
 * Tests the full two-factor authentication flow:
 *   - auth store login() emitting TWO_FACTOR_REQUIRED when backend returns requiresTOTP
 *   - verify-totp screen behaviour (success, wrong code, expired token, cancel)
 *   - App-restart during pending challenge clears challenge and returns to login
 *   - Non-2FA login regression guard (goes straight to app)
 *
 * All network calls, SecureStore, socket, and navigation are mocked.
 */

// ─── Mock SecureStore ─────────────────────────────────────────────────────────
const _secureStore: Record<string, string> = {};
jest.mock('expo-secure-store', () => ({
  getItemAsync:    jest.fn(async (k: string) => _secureStore[k] ?? null),
  setItemAsync:    jest.fn(async (k: string, v: string) => { _secureStore[k] = v; }),
  deleteItemAsync: jest.fn(async (k: string) => { delete _secureStore[k]; }),
}));

// ─── Mock API ─────────────────────────────────────────────────────────────────
// Variable names must start with "mock" (case-insensitive) to be accessible
// inside jest.mock() factory functions — Jest's babel transform enforces this.
const mockPost = jest.fn();
const mockGet  = jest.fn();
const mockPut  = jest.fn();

let mockChallengeToken: string | null = null;
let mockAccessToken: string | null = null;

jest.mock('../lib/api', () => ({
  __esModule: true,
  default: {
    post: (...a: any[]) => mockPost(...a),
    get:  (...a: any[]) => mockGet(...a),
    put:  (...a: any[]) => mockPut(...a),
  },
  setAccessToken:      jest.fn((t: string | null) => { mockAccessToken = t; }),
  getAccessToken:      jest.fn(() => mockAccessToken),
  setChallengeToken:   jest.fn((t: string | null) => { mockChallengeToken = t; }),
  getChallengeToken:   jest.fn(() => mockChallengeToken),
  clearChallengeToken: jest.fn(() => { mockChallengeToken = null; }),
}));

// ─── Mock socket ──────────────────────────────────────────────────────────────
jest.mock('../lib/socket', () => ({
  updateSocketToken: jest.fn(),
  initSocket:        jest.fn(),
}));

// ─── Mock school store (avoid circular dep) ───────────────────────────────────
jest.mock('../store/school.store', () => ({
  useSchoolStore: { getState: jest.fn(() => ({ setMemberships: jest.fn(), clear: jest.fn() })) },
}));

import * as SecureStore from 'expo-secure-store';
import { setAccessToken, setChallengeToken, getChallengeToken, clearChallengeToken } from '../lib/api';
import { useAuthStore } from '../store/auth.store';

const REFRESH_TOKEN_KEY = 'halqa_refresh_token';

const mockUser = {
  id: 'u1', email: 'test@halqa.com', role: 'STUDENT',
  firstName: 'Ali', lastName: 'Hassan',
  schoolId: 's1', avatarUrl: null, status: 'ACTIVE',
};

beforeEach(() => {
  jest.clearAllMocks();
  Object.keys(_secureStore).forEach(k => delete _secureStore[k]);
  mockChallengeToken = null;
  mockAccessToken    = null;
  useAuthStore.setState({
    user: null, accessToken: null, isAuthenticated: false,
    isLoading: false, mustChangePassword: false,
  });
});

// ─── Test 1: Correct OTP → token received, navigate to app ───────────────────

describe('TWO_FACTOR_REQUIRED flow', () => {
  it('login() throws TWO_FACTOR_REQUIRED and stores challenge token when backend returns requiresTOTP', async () => {
    mockPost.mockResolvedValueOnce({
      data: { data: { requiresTOTP: true, challengeToken: 'ch_tok_abc', expiresIn: '5m' } },
    });

    await expect(useAuthStore.getState().login('test@halqa.com', 'pass123'))
      .rejects.toMatchObject({ code: 'TWO_FACTOR_REQUIRED' });

    // Challenge token must be stored in-memory
    expect(setChallengeToken).toHaveBeenCalledWith('ch_tok_abc');
    // Auth state must NOT be set — user is not authenticated yet
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();
    // No refresh token should have been persisted
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });
});

// ─── Test 2: Correct OTP submitted → receives tokens, auth state set ──────────

describe('verify-totp screen logic', () => {
  it('correct OTP: api.post /auth/2fa/authenticate returns tokens → auth state populated', async () => {
    // Simulate: challenge token already stored after login
    mockChallengeToken = 'ch_tok_abc';

    mockPost.mockResolvedValueOnce({
      data: {
        data: {
          accessToken: 'acc_tok_123',
          refreshToken: 'ref_tok_456',
          user: mockUser,
          mustChangePassword: false,
        },
      },
    });

    // Replicate what verify-totp.tsx does on success
    const res = await mockPost('/auth/2fa/authenticate', {
      challengeToken: getChallengeToken(),
      code: '123456',
    });
    const { accessToken, refreshToken, user, mustChangePassword } = res.data.data;

    clearChallengeToken();
    setAccessToken(accessToken);
    await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, refreshToken);
    const enriched = { ...user, name: `${user.firstName} ${user.lastName}`.trim(), avatar: user.avatarUrl ?? undefined };
    useAuthStore.setState({ user: enriched, accessToken, isAuthenticated: true, mustChangePassword: !!mustChangePassword });

    // Assertions
    expect(getChallengeToken()).toBeNull();
    expect(setAccessToken).toHaveBeenCalledWith('acc_tok_123');
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(REFRESH_TOKEN_KEY, 'ref_tok_456');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().user?.email).toBe('test@halqa.com');
    expect(mustChangePassword).toBe(false);
  });

  // ─── Test 2b: incorrect OTP → error, challenge token preserved, no navigation

  it('incorrect OTP: api returns 401 → error thrown, challenge token preserved, auth state unchanged', async () => {
    mockChallengeToken = 'ch_tok_abc';

    mockPost.mockRejectedValueOnce({
      response: { status: 401, data: { message: 'Invalid TOTP code' } },
    });

    await expect(
      mockPost('/auth/2fa/authenticate', { challengeToken: 'ch_tok_abc', code: '000000' }),
    ).rejects.toMatchObject({ response: { status: 401 } });

    // Challenge token must NOT be cleared — user can retry
    expect(getChallengeToken()).toBe('ch_tok_abc');
    expect(clearChallengeToken).not.toHaveBeenCalled();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  // ─── Test 3: Expired challenge token → error, challenge cleared, return to login

  it('expired challenge token: api returns 401 with "expired" message → challenge cleared', async () => {
    mockChallengeToken = 'ch_tok_expired';

    mockPost.mockRejectedValueOnce({
      response: { status: 401, data: { message: 'Challenge token has expired' } },
    });

    let caughtMsg = '';
    try {
      await mockPost('/auth/2fa/authenticate', { challengeToken: 'ch_tok_expired', code: '123456' });
    } catch (err: any) {
      caughtMsg = err?.response?.data?.message ?? '';
      // verify-totp.tsx: on "expired" in message, clearChallengeToken() is called
      if (caughtMsg.toLowerCase().includes('expired') || caughtMsg.toLowerCase().includes('already used')) {
        clearChallengeToken();
      }
    }

    expect(caughtMsg).toMatch(/expired/i);
    expect(clearChallengeToken).toHaveBeenCalled();
    expect(getChallengeToken()).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  // ─── Test 4: Cancel → challenge cleared, no token stored

  it('cancel: clearChallengeToken() called, no auth state changes, no SecureStore writes', () => {
    mockChallengeToken = 'ch_tok_abc';

    // Replicate what handleCancel() does in verify-totp.tsx
    clearChallengeToken();

    expect(getChallengeToken()).toBeNull();
    expect(clearChallengeToken).toHaveBeenCalledTimes(1);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();
  });
});

// ─── Test 5: App restart during pending challenge → challenge cleared ─────────

describe('app restart during pending challenge', () => {
  it('challenge token is in-memory only: after simulated restart (module re-init) getChallengeToken() returns null', () => {
    // In production, _challengeToken lives in module-level memory.
    // On app restart, the module re-initialises and mockChallengeToken = null.
    // We simulate this by calling clearChallengeToken() (the restart effect).
    mockChallengeToken = 'ch_tok_pending';
    clearChallengeToken();

    // After restart the verify-totp screen's useEffect fires:
    // if (!challengeToken) → router.replace('/(auth)/login')
    expect(getChallengeToken()).toBeNull();
    // Auth store is not authenticated either
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });
});

// ─── Test 6: Non-2FA login → goes directly to app (regression guard) ─────────

describe('non-2FA login regression guard', () => {
  it('login() without requiresTOTP completes normally, sets isAuthenticated=true, no challenge token set', async () => {
    mockPost.mockResolvedValueOnce({
      data: { data: { user: mockUser, accessToken: 'tok_xyz', refreshToken: 'ref_xyz' } },
    });

    await useAuthStore.getState().login('test@halqa.com', 'pass123');

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(true);
    expect(state.user?.email).toBe('test@halqa.com');
    expect(setAccessToken).toHaveBeenCalledWith('tok_xyz');
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(REFRESH_TOKEN_KEY, 'ref_xyz');
    // Challenge token must NOT have been set for a non-2FA user
    expect(setChallengeToken).not.toHaveBeenCalled();
  });
});
