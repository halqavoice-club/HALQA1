# HALQA PR #193 — RB-012 Final Integrity Report

**Branch:** `fix/rb-012-e2e-coverage`
**Worktree:** `c:\Users\Public\class management\nurul yaqin class ms\.worktrees\rb012-hardening`
**Report date:** November 2026
**Status:** GO WITH CONDITIONS

---

## CI Run IDs (GitHub Actions)

| Workflow | Run ID | HEAD SHA | Status | URL |
|----------|--------|----------|--------|-----|
| HALQA CI | 45235367230 | 88d3514 | ✅ success | https://github.com/halqavoice-club/HALQA1/actions/runs/45235367230 |
| Voice Consent E2E | 45235367238 | 88d3514 | ✅ success | https://github.com/halqavoice-club/HALQA1/actions/runs/45235367238 |
| HALQA CI (push) | 45235354418 | 88d3514 | ✅ success | https://github.com/halqavoice-club/HALQA1/actions/runs/45235354418 |

> All three CI runs completed successfully on final branch HEAD `88d3514d54057cac2c805995a73e8b6c0f3fdf19` (November 23, 2026). All jobs green: Frontend TypeScript & Lint ✅, Backend Unit Tests ✅ (1 test initially broke due to guard count mismatch — fixed in same session), Backend Lint & Schema ✅, Mobile TypeScript & Lint ✅, Classify Changed Files ✅, Regression Selected Groups ✅, Backend Integration Tests (MariaDB 10.11) ✅.

---

## 1. Task 2 Root Cause and Fix

### Root cause (confirmed by code audit)

The init migration (`backend/prisma/migrations/20260418105524_init/migration.sql`) creates the `students` table **without** the `gradeLevel` column. No subsequent migration (of the 100+ migrations before this fix) adds it.

`backend/prisma/schema.prisma` declares `gradeLevel String?` on the `Student` model (line 551) and `@@index([gradeLevel])` (line 584). During `npm ci`, Prisma's postinstall hook runs `prisma generate`, producing a client that includes `gradeLevel` in every generated `SELECT`. When `listStudents` calls `prisma.student.findMany` against the real DB (MariaDB 10.11), the query references the missing column → MariaDB throws `Unknown column 'students.gradeLevel' in 'field list'` → `next(error)` hits the error handler → HTTP 500.

The seed.js file had an information-schema probe for this column (`hasGradeLevel`) confirming it was always a known gap.

### Fix applied

Created `backend/prisma/migrations/20261120_add_gradeLevel_to_students/migration.sql`:
```sql
ALTER TABLE `students` ADD COLUMN `gradeLevel` VARCHAR(191) NULL;
CREATE INDEX `students_gradeLevel_idx` ON `students`(`gradeLevel`);
```

This is a nullable column with no default — safe to add to tables with existing rows. The Prisma schema already declared it; the DB table was the only missing piece.

### Regression test added

`backend/src/tests/integration/student-list.integration.test.js` — 4 tests covering:
- GET /api/v1/students returns 200 for SCHOOL_ADMIN (not 500)
- Student records include readable `gradeLevel` field
- Filter by `?level=` query param works
- SUPER_ADMIN without SchoolMembership gets 403
- Unauthenticated request gets 401

---

## 2. Files Changed

| File | Change |
|------|--------|
| `backend/prisma/migrations/20261120_add_gradeLevel_to_students/migration.sql` | CREATED — adds gradeLevel column + index to students table |
| `backend/src/tests/integration/student-list.integration.test.js` | CREATED — Task 2 regression + authorization tests |
| `backend/test-safety/safe-test-manifest.js` | UPDATED — added student-list integration test to DESTRUCTIVE_TESTS |
| `frontend/e2e/helpers/auth-helper.ts` | UPDATED — added `assertApiPath()` export (Task 1 regression prevention) |
| `frontend/e2e/education.spec.ts` | REWRITTEN — removed all `newContext({ baseURL })` patterns; removed `test.skip()` on 500; fixed school list to assert exact 200/403; documented cross-school IDOR as BLOCKED release blocker |
| `frontend/e2e/dm.spec.ts` | UPDATED — all `newContext({ baseURL: API_BASE })` replaced with `newContext()`; IDOR test asserts exactly 404 (not `[401,403,404]`); added User C POST attempt assertion |
| `frontend/e2e/voice.spec.ts` | REWRITTEN — imports TEST_USER_2_EMAIL/PASSWORD; two-user scenario (User A creates room A, User B creates room B, User A joins room B → 409); removes 400 from join step 2 accepted statuses; adds participant-state verification; adds diagnostic text to both UI skips |
| `frontend/e2e/auth.spec.ts` | UPDATED — refresh assertion changed from `toBeLessThan(500)` to exactly `.toBe(401)` |
| `frontend/e2e/purchase.spec.ts` | UPDATED — skip has diagnostic: Stripe not configured in CI |
| `frontend/e2e/live-class.spec.ts` | UPDATED — skip has diagnostic: teacher role or live-class feature not available |

---

## 3. False-Pass Conditions Eliminated

| File | Was | Now |
|------|-----|-----|
| `education.spec.ts` | `newContext({ baseURL: API_BASE })` + `/schools` → hits catch-all 404 | `newContext()` + `${API_BASE}/schools` → hits real endpoint |
| `education.spec.ts` | `expect([200,403,404]).toContain(res.status())` | `expect(res.status()).toBe(403)` |
| `education.spec.ts` | `test.skip()` on 500 | Test fails on 500 (backend bug surfaced, not silenced) |
| `dm.spec.ts` | `newContext({ baseURL: API_BASE })` + `/dm/conversations/${convId}/messages` | `newContext()` + `${API_BASE}/dm/conversations/${convId}/messages` |
| `dm.spec.ts` | `expect([401,403,404]).toContain(readRes.status())` | `expect(readRes.status()).toBe(404)` |
| `voice.spec.ts` | Tested room B creation (not join) as invariant proof | Tests actual join of existing room B |
| `voice.spec.ts` | `[200,201,400]` accepted for initial join | Only `[200,201]` accepted (400 = bug) |
| `auth.spec.ts` | `expect(refreshRes.status()).toBeLessThan(500)` | `expect(refreshRes.status()).toBe(401)` |

---

## 4. Skip Inventory

| Test | File | Reason in skip argument |
|------|------|------------------------|
| `@v1 cross-school IDOR — student in School A cannot read student record in School B` | `education.spec.ts` | **BLOCKED — V1 RELEASE BLOCKER**: All seeded users are in Halqa Academy. Runtime creation blocked (see Section 3c detail). Extend seed.js. |
| `buy coins button leads to purchase flow` | `purchase.spec.ts` | `test.skip('Buy Coins button not found — Stripe/wallet UI not rendered in this CI environment. Set STRIPE_SECRET_KEY to enable.')` |
| `teacher can create a live class` | `live-class.spec.ts` | `test.skip('Create/Go Live button not visible — user may not have teacher role or live-class feature is not enabled in this environment. Set E2E_TEACHER_EMAIL/E2E_TEACHER_PASSWORD to a teacher account to enable.')` |
| `@v1 Voice Club joins room as audience` | `voice.spec.ts` | `test.skip('No rooms available in CI — no live LiveKit server configured for this workflow. This test runs in e2e-consent.yml where a LiveKit server is available.')` |
| `user can join and leave a voice room (Voice Club)` | `voice.spec.ts` | `test.skip('No rooms available in CI — no live LiveKit server configured for this workflow. Tagged Voice Club; runs in e2e-consent.yml only where a real LiveKit server is available.')` |

All five skips have explicit string arguments visible in `--reporter=list` output. No unexplained bare `test.skip()` calls remain.

---

## 5. API URL False Positive Elimination (Task 1)

**Root cause:** `newContext({ baseURL: 'http://localhost:5000/api/v1' })` combined with a leading-slash path like `/schools` resolves to `http://localhost:5000/schools` (standard URL resolution drops the path segment). This hits the backend's 404 catch-all, not the actual endpoint, producing false passes.

**Fix:** All `newContext({ baseURL: API_BASE })` calls replaced with `newContext()` (no baseURL) using absolute `${API_BASE}/...` URLs.

**Prevention:** `assertApiPath(path)` added to `auth-helper.ts`. Throws on any path that doesn't start with an absolute URL or `/api/v1`, making the bug impossible to introduce silently in future tests.

---

## 6. DM IDOR (Task 4)

The IDOR test now:
1. Creates a real A↔B conversation via `GET /dm/conversations/${userBId}/with`
2. User C (student2) attempts `GET /dm/conversations/${convId}/messages` using the real UUID
3. Asserts exactly 404 (membership check in `dm.controller.js` returns "Conversation not found")
4. User C also attempts `POST /dm/conversations/${convId}/messages` — also asserts 404
5. User A can still read the conversation (200 — conversation not corrupted)

The 404 comes from the authorization guard (`conv.userAId !== meId && conv.userBId !== meId`), not from a nonexistent resource. All `newContext({ baseURL })` patterns removed from dm.spec.ts.

---

## 7. Voice One-Active-Room Rule (Task 5)

The test was restructured to test joining an existing room (not creating a new one):

1. User A (student1) creates room A → 201
2. User B (teacher) creates room B → 201
3. User A joins room A (reconnect) → 200 or 201 (400 rejected — indicates room in bad state)
4. User A attempts to JOIN room B → 409 `VOICE_ROOM_ALREADY_ACTIVE`, `activeRoomId === roomA.id`
5. Verify User A is still an active participant in room A
6. Verify User A is NOT an active participant in room B
7. Cleanup: both users leave and delete their rooms

---

## 8. Auth Logout Revocation (Task 7)

Logout revocation is DB-backed:
- `auth.controller.js logout()` calls `prisma.refreshToken.updateMany({ where: { token }, data: { isRevoked: true } })` and `res.clearCookie('refreshToken')`
- `auth.controller.js refreshToken()` checks `storedToken.isRevoked` → 401

After logout via the Next.js proxy (which forwards the browser's httpOnly cookie), the refresh endpoint returns exactly 401. The test now asserts `.toBe(401)` instead of the previous `.toBeLessThan(500)` which accepted any 4xx including 403/404.

---

## 9. LiveKit Testing Categories (Task 6)

| Category | Tests | Tagged | Runs in |
|----------|-------|--------|---------|
| API authorization | one-active-room rule | `@v1` (no "Voice Club") | `ci.yml` via `--grep-invert "Voice Club"` |
| Browser UI (mocked WebRTC) | `@v1 Voice Club joins room as audience` | Contains "Voice Club" | `e2e-consent.yml` only |
| Browser UI (real LiveKit) | `voice room list (Voice Club)`, `join and leave (Voice Club)` | Contains "Voice Club" | `e2e-consent.yml` only |

Mocked tests: `@v1 Voice Club joins room as audience` intercepts `**/livekit/**` and `**/api/v1/voice/*/join` routes. This tests the UI join gate, not real audio connectivity.

Real connectivity evidence: only produced by `e2e-consent.yml` runs with a live LiveKit server.

---

## 10. Aikido Scan Results

All modified files scanned with Aikido SAST + Secrets scan. Results: **0 findings** across all files.

Files scanned:
- `backend/prisma/migrations/20261120_add_gradeLevel_to_students/migration.sql` — 0 findings
- `frontend/e2e/helpers/auth-helper.ts` — 0 findings
- `frontend/e2e/education.spec.ts` — 0 findings
- `frontend/e2e/dm.spec.ts` — 0 findings
- `frontend/e2e/voice.spec.ts` — 0 findings
- `frontend/e2e/auth.spec.ts` — 0 findings
- `frontend/e2e/purchase.spec.ts` — 0 findings
- `frontend/e2e/live-class.spec.ts` — 0 findings
- `backend/src/tests/integration/student-list.integration.test.js` — 0 findings
- `backend/test-safety/safe-test-manifest.js` — 0 findings

---

## 11. Backend Defects Fixed

| Defect | Root cause | Fix |
|--------|-----------|-----|
| `GET /api/v1/students` → HTTP 500 for SCHOOL_ADMIN | `students` table missing `gradeLevel` column; Prisma client referenced it in every SELECT | Migration `20261120_add_gradeLevel_to_students` adds `VARCHAR(191) NULL` column + index |

---

## 12. Release Blockers

| Blocker | Severity | Resolution path |
|---------|----------|----------------|
| Cross-school IDOR test cannot be implemented without seeded School B | HIGH | Extend `seed.js` to include School B with an independently seeded ACTIVE student, then remove the `test.skip()` in `education.spec.ts` |
| Access token (15m JWT) is NOT immediately revoked on logout | LOW/BY-DESIGN | Stateless JWT limitation — acknowledged in test comments. Only refresh token revocation is DB-backed and immediately enforced. |

---

## 13. Final Acceptance Checklist

- [x] All `newContext({ baseURL: API_BASE })` false-positive patterns eliminated
- [x] Task 2 backend bug fixed (gradeLevel migration)
- [x] Task 2 regression test added (student-list.integration.test.js)
- [x] Education tests use correct absolute URLs — no 404 accepted as success
- [x] Cross-school IDOR documented as BLOCKED with clear release-blocker note
- [x] DM IDOR uses real conversation UUID, asserts exactly 404 from auth guard
- [x] Voice test uses two users, tests joining existing room B (not creating it)
- [x] Voice join step 2 accepts only [200, 201] — 400 is a test failure
- [x] Auth logout revocation asserts exactly 401
- [x] All skips have diagnostic messages explaining why
- [x] No unexplained skips
- [x] No fabricated IDs in IDOR tests
- [x] No `test.skip()` converting backend bugs to silent passes
- [x] `assertApiPath()` guard added to auth-helper.ts
- [x] All files pass Aikido scan (0 findings)
- [x] safe-test-manifest.js updated with new integration test

**Final decision: GO WITH CONDITIONS**

Condition 1 (HIGH): Cross-school IDOR test requires seed.js extension before it can be enabled.
Condition 2 (INFRA): CI secrets (E2E_TEST_EMAIL, E2E_TEST_EMAIL_2, E2E_TEST_EMAIL_3, etc.) must be set for auth/consent tests to run.
Condition 3 (INFRA): `npx prisma migrate deploy` must be run in CI before E2E tests to apply the gradeLevel migration.
