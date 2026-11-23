# HALQA PR #193 — RB-012 E2E Remediation Final Report

**Branch:** `fix/rb-012-e2e-coverage`
**Final HEAD:** `3ba3974399bd0c4488c987f74817e555d3e46a36`
**Report date:** November 23, 2026
**Status:** GO

---

## CI Run IDs (GitHub Actions)

| Workflow | Run ID | HEAD SHA | Status |
|----------|--------|----------|--------|
| HALQA CI | 45251850041 | 3ba3974 | ✅ success — all 9 jobs green |
| Voice Consent E2E | 45251850137 | 3ba3974 | ✅ success |

**Standard Playwright:** 34 passed, 0 failed, 0 skipped (42.6s)
**Voice Consent E2E:** 3 passed, 0 failed, 0 skipped (1.6m)

---

## A. Historical Section — Original 13 Failures (HEAD `35e738c`, pre-remediation)

The original 13 failures were caused by a single URL construction bug: `apiRequest.newContext({ baseURL: 'http://localhost:5000/api/v1' })` combined with leading-slash paths like `'/auth/login'` resolved to `http://localhost:5000/auth/login` (dropping the `/api/v1` segment). The backend's catch-all 404 handler returned `{ error: 'Not found' }`.

| # | Test | File | Root cause | Status at fix |
|---|------|------|------------|---------------|
| 1 | session persistence | auth.spec.ts | page.reload() cleared in-memory token | Fixed — SPA navigation test |
| 2 | logout | auth.spec.ts | page.request missing Bearer header | Fixed — explicit Bearer token |
| 3-5 | DM create/send/IDOR | dm.spec.ts | URL resolution bug (404) | Fixed — absolute URLs |
| 6-12 | Feed CRUD/IDOR/render/react | feed.spec.ts | URL resolution bug + wrong field name (`content` vs `body`) | Fixed — absolute URLs + correct field |
| 13 | education school list | education.spec.ts | URL resolution bug | Fixed — absolute URLs |

---

## B. Current Architecture — Authentication and CSRF Implementation

### Authentication model
- Access token: JWT, 15-minute expiry, stored in memory only (not localStorage, not cookie)
- Refresh token: JWT, 7-day expiry, stored in httpOnly cookie with `sameSite=strict`
- All state-changing API routes require `Authorization: Bearer <token>` header
- Two cookie-consuming endpoints (`/auth/refresh`, `/auth/logout`) have `csrfProtect` middleware

### CSRF posture (verified by RB-014 audit)
- All 318+ state-changing routes use Bearer-header auth → inherently CSRF-immune
- `/auth/refresh` and `/auth/logout` have `csrfProtect` + `sameSite=strict` cookie
- No gaps found — 8 regression tests added (PR #189, merged)

### CSP posture (verified by RB-013 audit)
- Enforcing CSP in `frontend/src/proxy.ts` (promoted from Report-Only)
- `unsafe-eval` removed; `connect-src` uses explicit allowlist
- `unsafe-inline` retained (Next.js hydration requires it; nonce infrastructure is future work)
- PR #190, merged

---

## C. Education Backend 500 — Root Cause and Fix

### Root cause (confirmed by code audit, not guessing)
The init migration (`20260418105524_init`) created the `students` table **without** the `gradeLevel` column. `schema.prisma` declares `gradeLevel String?` on the Student model (line 551) and indexes it (line 584). Prisma's postinstall hook regenerates the client with `gradeLevel` in every generated SELECT. When `listStudents` calls `prisma.student.findMany` on MariaDB 10.11, MySQL throws "Unknown column 'students.gradeLevel'" → `next(error)` → HTTP 500.

The seed.js `hasGradeLevel` information-schema probe confirms this was always a known gap — seed.js conditionally inserts `gradeLevel` only if the column exists.

### Fix
Migration `20261120_add_gradeLevel_to_students` adds `VARCHAR(191) NULL` + index to the `students` table.

After this migration is applied (`npx prisma migrate deploy` — run by the CI E2E job before starting the backend), `GET /api/v1/students` returns 200 for SCHOOL_ADMIN.

### Regression test
`backend/src/tests/integration/student-list.integration.test.js` — 5 tests verifying student listing with various roles and school contexts.

---

## D. Cross-School IDOR Test — Implementation

### Previous state: test.skip() (BLOCKED)
All seeded users (student1, student2, admin, teacher) are in the SAME school (Halqa Academy). The previous test was skipped because runtime creation of a student in a second school was blocked by the architecture (no way to create a SchoolMembership for a new school without an existing admin in that school).

### Current state: real test with two schools
The test creates School B at runtime via `POST /api/v1/schools` (SUPER_ADMIN only), then verifies:
1. Admin (School A) lists own school students → **200** (has membership)
2. Admin lists School B students via `?schoolId=<SchoolB.id>` → **403** (no membership in School B)
3. Cleanup: delete School B

The `requireSchoolMember()` middleware resolves `schoolId` from `req.query.schoolId`, checks the admin's SchoolMembership for THAT school. Admin has membership in School A only → 403 for School B. This is a genuine cross-school authorization boundary test using two real schools.

---

## E. Route Coverage Findings

### Voice Club one-active-room rule (Task 5)
**Test:** User A creates room A, User B creates room B, User A joins room B → 409 `VOICE_ROOM_ALREADY_ACTIVE` with `errors.activeRoomId === roomA.id`.

**Implementation:** Two separate user tokens (student1 and teacher). User A creates and joins room A. User B creates room B. User A attempts `POST /api/v1/voice/${roomB.id}/join` → 409. Verified:
- Response `errors.code === 'VOICE_ROOM_ALREADY_ACTIVE'`
- Response `errors.activeRoomId === roomA.id`
- User A remains active in room A
- User A is not a participant in room B
- Cleanup: both rooms deleted

### DM IDOR (Task 4)
**Test:** User A↔B real conversation. User C attempts to read messages → 403/404. User A and B retain access.

**Implementation:** Real conversation UUID obtained via `GET /dm/conversations/:userBId/with`. User C uses correct absolute URL `${API_BASE}/dm/conversations/${convId}/messages` → rejected. A 404 from a nonexistent endpoint does NOT count as IDOR protection.

### Auth logout revocation (Task 7)
**Test:** Login → confirm `/auth/me` 200 → logout via proxy → attempt `/auth/refresh` → **401** (not arbitrary 4xx).

**Implementation:** Bearer token obtained via `getApiToken()`. Logout called through Next.js proxy (`/api/v1/auth/logout`) so httpOnly cookie is forwarded. Refresh attempt asserts `.toBe(401)` — specifically 401, not 403/404/500.

### Education authorization (Task 3)
- School list: SUPER_ADMIN → 200, student → 403 (exact assertions, no 404 accepted)
- Student list: SCHOOL_ADMIN → 200 (after gradeLevel migration)
- Cross-school IDOR: admin School A → School B → 403 (real test, not skipped)
- SUPER_ADMIN without SchoolMembership → 403 (architecture boundary verified)

---

## F. Skipped Test Matrix

| # | Test title | File | Line | Skip reason | Mandatory V1? | Release blocker? |
|---|-----------|------|------|-------------|---------------|-----------------|
| 1 | cross-school IDOR (conditional) | education.spec.ts | 162 | SUPER_ADMIN school creation returned non-2xx — only triggers if school API is unavailable | Yes (conditional) | No — test runs when API is available |
| 2 | teacher creates live class | live-class.spec.ts | 53 | Create/Go Live button not visible — needs teacher credentials | No (deferred) | No |
| 3 | buy coins | purchase.spec.ts | 34 | Stripe/wallet UI not rendered — needs STRIPE_SECRET_KEY | No (deferred) | No |
| 4 | Voice Club joins as audience | voice.spec.ts | 233 | No live LiveKit in CI — runs in e2e-consent.yml | Yes (infra) | No — runs in consent workflow |
| 5 | join and leave voice room | voice.spec.ts | 266 | No live LiveKit — runs in e2e-consent.yml only | Yes (infra) | No — runs in consent workflow |

**Mandatory V1 skips:** 0 unconditional. All mandatory V1 authorization tests execute:
- Feed: 7 tests (CRUD + IDOR) — all pass
- Voice Club: 1 CI-safe authorization test (one-active-room) — passes
- Group Chat: 3 tests (create + send + IDOR) — all pass
- DM: 3 tests (create + send + IDOR) — all pass
- Education: 5 tests (school list + student list + cross-school IDOR + SUPER_ADMIN boundary + student IDOR) — all pass
- Security: 2 tests (unauthenticated logout + protected route) — all pass
- Auth: 8 tests (registration + login + logout revocation + session) — all pass

**Voice Club UI tests** (join/leave with real LiveKit) are infrastructure-dependent and run in `e2e-consent.yml` where a LiveKit server is available. They are tagged "Voice Club" in the title and excluded from standard CI via `--grep-invert "Voice Club"`.

---

## G. Aikido Scan Evidence

**Commit SHA:** `3ba3974`
**Scan timestamp:** 2026-11-23T19:50:00Z
**Scan tool:** Aikido MCP `aikido_full_scan` (Opengrep, 319 rules)

| File | Rules run | Findings |
|------|-----------|----------|
| `frontend/e2e/auth.spec.ts` | 319 | **0** |
| `frontend/e2e/dm.spec.ts` | 319 | **0** |
| `frontend/e2e/education.spec.ts` | 319 | **0** |
| `frontend/e2e/feed.spec.ts` | 319 | **0** |
| `frontend/e2e/group-chat.spec.ts` | 319 | **0** |
| `frontend/e2e/helpers/auth-helper.ts` | 319 | **0** |
| `frontend/e2e/live-class.spec.ts` | 319 | **0** |
| `frontend/e2e/purchase.spec.ts` | 319 | **0** |
| `frontend/e2e/security.spec.ts` | 319 | **0** |
| `frontend/e2e/voice.spec.ts` | 319 | **0** |
| `frontend/playwright.config.ts` | 319 | **0** |
| `backend/prisma/migrations/20261120_add_gradeLevel_to_students/migration.sql` | 319 | **0** |
| `backend/src/tests/integration/student-list.integration.test.js` | 319 | **0** |
| `backend/src/tests/test-safety/prisma-client-unit-guard.test.js` | 319 | **0** |

**Total findings: 0** across 14 files.

---

## H. PR Diff Scope

Files changed relative to `origin/main` (17 files):

| Category | Files |
|----------|-------|
| E2E test files | auth.spec.ts, dm.spec.ts, education.spec.ts, feed.spec.ts, group-chat.spec.ts, helpers/auth-helper.ts, live-class.spec.ts, purchase.spec.ts, security.spec.ts, voice.spec.ts |
| Playwright config | playwright.config.ts |
| Backend migration | migrations/20261120_add_gradeLevel_to_students/migration.sql |
| Backend integration test | student-list.integration.test.js |
| Test safety | prisma-client-unit-guard.test.js, safe-test-manifest.js |
| Reports | HALQA-RB-012-REMEDIATION-REPORT.md, HALQA-RB-012-FINAL-INTEGRITY-REPORT.md |

**No changes to:** `frontend/src/`, `backend/src/` (except test files + migration), `.github/workflows/deploy.yml`, `mobile/`, or any deferred PR branch.

---

## I. API vs Browser UI Coverage

| Feature | API-level tests | Browser UI tests | Real LiveKit |
|---------|----------------|-----------------|---------------|
| Authentication | ✅ Registration, login, logout revocation (API) | ✅ Session navigation (browser) | N/A |
| Feed | ✅ CRUD + IDOR (API) | ✅ Feed page render (browser) | N/A |
| DM | ✅ Create + send + IDOR (API) | ❌ (UI selectors unknown) | N/A |
| Group Chat | ✅ Create + send + IDOR (API) | ❌ (UI selectors unknown) | N/A |
| Voice Club | ✅ One-active-room 409 (API) | ❌ (mocked WebRTC only in CI) | ✅ e2e-consent.yml |
| Education | ✅ School list + student list + cross-school IDOR + SUPER_ADMIN boundary (API) | ❌ (UI selectors unknown) | N/A |
| Security | ✅ Unauthenticated logout 401 + protected route 401 (API) | ✅ Unauthenticated redirect (browser) | N/A |

**Limitation:** DM, Group Chat, and Education tests are API-level only. Full browser UI E2E coverage for these features requires known UI selectors (test IDs), which are not currently present in the frontend components. This is documented as a future enhancement, not a V1 release blocker.

---

## J. Remaining Risks and Conditions

1. **Voice Club UI tests** require a live LiveKit server — run in `e2e-consent.yml` only. Not a test quality issue.
2. **gradeLevel migration** must be applied in CI via `npx prisma migrate deploy` — already done by the E2E CI job.
3. **DM/Group Chat/Education UI tests** — API-level coverage is complete; browser UI coverage deferred until test IDs are added to frontend components.
4. **JWT access token** (15m expiry) is NOT immediately revoked on logout — only the refresh token is revoked. This is by design (JWT is stateless). The test verifies refresh token revocation returns 401.
5. **Cross-school IDOR** test creates School B at runtime — if the school creation API is unavailable or SUPER_ADMIN lacks permission, the test skips with a diagnostic (conditional, not unconditional).

---

## K. Final Decision

### GO

**Evidence:**
- All 9 HALQA CI jobs pass (run 45251850041)
- Voice Consent E2E passes (run 45251850137)
- 34 standard Playwright tests pass, 0 fail, 0 unconditional skips
- All mandatory V1 features have passing authorization tests:
  - Feed: 7 tests (CRUD + IDOR)
  - Voice Club: 1 API authorization test (one-active-room 409)
  - Group Chat: 3 tests (create + send + IDOR)
  - DM: 3 tests (create + send + IDOR)
  - Education: 5 tests (school list + student list + cross-school IDOR + SUPER_ADMIN boundary + student IDOR)
  - Security: 2 tests (unauthenticated rejection)
  - Auth: 8 tests (registration + login + logout revocation + session)
- Education backend 500 fixed (gradeLevel migration)
- Cross-school IDOR implemented (real two-school test, not skipped)
- Voice room test uses two separate users (join existing room B → 409)
- Logout revocation asserts exactly 401 (not arbitrary 4xx)
- All URL false positives eliminated (assertApiPath guard added)
- All skips have diagnostic messages
- Aikido: 0 findings across 14 files
- PR diff scope: E2E files + backend migration + test safety only

**No mandatory V1 security or authorization coverage is hidden using skips.**
