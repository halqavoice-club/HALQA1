# HALQA — School Creation Remediation (CONTROLLED REMEDIATION)

**Branch:** `school-creation-remed` (worktree) — base commit `7c3a203`
**Date:** 2026-12-07
**Scope:** Task 1 (SchoolSettings in creation transaction), Task 2 (comprehensive tests), Task 3 (first-admin assignment endpoint), Task 4 (verification)

---

## 1. Exact commit SHA and files changed

Commit: **see `git log -1` in the branch — SHA recorded at the bottom of this report** (filled at commit time).

Files changed (complete diff vs `7c3a203`):

| File | Change |
|---|---|
| `backend/src/routes/schoolMembership.routes.js` | Task 1 — `tx.schoolSettings.create()` added inside the create-school `$transaction` |
| `backend/src/routes/admin-school.routes.js` | NEW — Task 3 — `POST /api/v1/admin/schools/:schoolId/assign-admin` |
| `backend/src/app.js` | 1 line — mounts `admin-school.routes` at `/api/v1/admin/schools` |
| `backend/src/tests/integration/school-creation.integration.test.js` | NEW — Task 2 integration suite (C-01..C-07, C-10, R-01..R-05) |
| `backend/src/tests/school-creation-rollback.test.js` | NEW — Task 2 rollback unit suite (C-08, C-09, U-01, SUPER_ADMIN pre-block) |
| `backend/src/tests/admin-assign-admin.test.js` | NEW — Task 3 unit suite (A-01..A-10) |
| `backend/src/tests/privilege-escalation.test.js` | Transaction mock extended with a `schoolSettings.create` stub (existing assertions unchanged — required by Task 1) |
| `backend/src/utils/__mocks__/prisma.js` | Shared manual mock extended with `schoolSettings: modelMock()` |
| `backend/test-safety/safe-test-manifest.js` | Registers the three new suites (SAFE_UNIT_TESTS) |
| `backend/src/tests/test-safety/prisma-client-unit-guard.test.js` | Count update 213→216 safe / 242→245 discovered |

No attendance/grades/assignments/exams controllers touched. No schema changes, no migrations, no frontend/mobile changes.

## 2. Task 1 — SchoolSettings in the create-school transaction

`POST /api/v1/school-memberships/create-school` now creates, **inside the single existing `prisma.$transaction`**:

1. `School`
2. **`SchoolSettings` (NEW — schema defaults)** ← the fix
3. Creator's `SchoolMembership { role: 'SCHOOL_ADMIN', status: 'ACTIVE' }`
4. Default `Class` ("General")

Diff (schoolMembership.routes.js):

```diff
         const school = await tx.school.create({
           data: { name, slug, type, /* … */ }
         });
+
+        // SCHOOL-SETTINGS GAP FIX — schema defaults, same $transaction.
+        const settings = await tx.schoolSettings.create({ data: { schoolId: school.id } });
```

- `User.role` is not modified; no second User is created.
- The legacy-compat `User.schoolId` update remains after (inside) the transaction, role untouched.
- Failure at the settings step rolls back school + membership + class (proven by C-08 unit test and Prisma interactive-transaction semantics).
- The SUPER_ADMIN provisioning endpoint `POST /api/v1/schools` (school.controller.js) is unchanged — it already uses the nested `settings: { create: {} }` write (verified present; controller untouched in the diff).

## 3. Task 2 — Test coverage

### Integration (real MariaDB `halqa_test` @ 127.0.0.1:3307) — `school-creation.integration.test.js`

| Test | Result |
|---|---|
| C-01 MEMBER creates school → 201 with school + membership + defaultClass | **PASS** |
| C-02 Creator receives SCHOOL_ADMIN membership (DB query) | **PASS** |
| C-03 Membership status ACTIVE (DB query) | **PASS** |
| C-04 SchoolSettings exists immediately after creation (DB query, defaults verified) | **PASS** |
| C-05 Global User.role remains MEMBER (DB query) | **PASS** |
| C-06 SUPER_ADMIN denied (403, "admin panel" message) | **PASS** |
| C-07 Unauthenticated denied (401) | **PASS** |
| C-10 3rd creation within 24h → 429 (rate limit); duplicate slug → 409, no second school | **PASS** (both) |
| R-01 Same user: SCHOOL_ADMIN of School A + TEACHER of School B coexist | **PASS** |
| R-02 School A admin denied School B admin route (403) | **PASS** |
| R-03 No duplicate HALQA identity (user row count unchanged, same email → same id) | **PASS** |
| R-04 Creator immediately lists their school's classes (GET /classes → 200, "General" present) | **PASS** |
| R-05 Explore feed reachable with zero school memberships (authenticate() only, 200) | **PASS** |

**14/14 PASSED** against real MariaDB (evidence in section 6).

### Unit — `school-creation-rollback.test.js` (mocked `$transaction`, rollback semantics)

| Test | Result |
|---|---|
| U-01 Happy path: school + settings + membership + class commit; User update = `{ schoolId }` only, no `role` key | **PASS** |
| C-08 SchoolSettings failure → nothing persists (school/membership/class all empty, no post-commit steps) | **PASS** |
| C-09 Membership failure → school + settings rolled back | **PASS** |
| SUPER_ADMIN blocked before the transaction runs (403, `$transaction` never called) | **PASS** |

**4/4 PASSED.**

### Unit — `admin-assign-admin.test.js` (Task 3): **10/10 PASSED** (A-01..A-10, see section 4).

Never reported skipped integration tests as passing: the integration suite self-skips with a stderr explanation when `DATABASE_URL` is not the halqa_test@3307 URL, and in unit mode it is reported as **14 skipped** (unit run) and **14 passed** (integration run) — counted separately.

## 4. Task 3 — assign-admin endpoint

**Route:** `POST /api/v1/admin/schools/:schoolId/assign-admin`
**File:** `backend/src/routes/admin-school.routes.js` (mounted in app.js at `/api/v1/admin/schools`)

- **Middleware chain:** `ipAllowlist → authenticate → authorize('SUPER_ADMIN')` (same three-layer guard as admin-actions.routes.js), then `express-validator` (schoolId UUID; userId UUID or email; role may only be `SCHOOL_ADMIN`) + `validate`.
- **Target resolution:** by `userId` or `email`; 404 when user or school missing.
- **Transaction:** `prisma.$transaction` — `schoolMembership.upsert` (create: `{ userId, schoolId, role: 'SCHOOL_ADMIN', status: 'ACTIVE', invitedBy: req.user.id }`) + `auditLog.create` (`action: 'CREATE'`, `entity: 'school_membership'`, `entityId: membership.id`, `newValues: { assignedAdmin, assignedBy, role, status }`, `ipAddress`).
- **Duplicate protection:** existing ACTIVE membership → **409** (mirrors `/school-memberships/invite`).
- **Self-assignment:** recipient === `req.user.id` → 400.
- **Guards:** role is always SCHOOL_ADMIN — body `role: 'SUPER_ADMIN'` → 400 (validator + explicit guard + `assertSafeMembershipRole('SCHOOL_ADMIN')`); no SUPER_ADMIN membership is ever created; the target's `User.role` is never modified (no `prisma.user.update` at all in the endpoint).
- **Cache:** `invalidateMembershipCache(targetUser.id, schoolId)` + `deleteGetMeCache(targetUser.id)` after commit.

Unit test results (A-01 201/role SCHOOL_ADMIN, A-02 404, A-03 404, A-04 403, A-05 409, A-06 400, A-07 audit row, A-08 cache key `school:membership:<target>:<school>`, A-09 no user.update, A-10 role SUPER_ADMIN → 400): **10/10 PASS**.

## 5. Test commands executed (exact counts)

All commands run from the worktree's `backend/` with Node `spawnSync` output capture (`run-verif.cjs`); `npx jest` resolves the same `jest.config.js` (unit) as the bare `npx` invocation.

| # | Command | Result |
|---|---|---|
| 1 | `npx jest school-creation --forceExit --runInBand --verbose` *(run as explicit paths — see note)* | 2 suites: **4 passed, 14 skipped** (integration self-skips in unit mode) |
| 1b | Same two files with `--config jest.integration.config.js`, `DATABASE_URL=mysql://…@127.0.0.1:3307/halqa_test` | **14/14 PASSED** (real MariaDB) |
| 2 | `npx jest admin-assign-admin --forceExit --runInBand --verbose` | **10/10 PASSED** |
| 3 | `npx jest school-auth --forceExit --runInBand --verbose` | 2 suites, **36/36 PASSED** |
| 4 | `npx jest architecture-separation --forceExit --runInBand --verbose` | **36/36 PASSED** |
| 5 | `npx jest erp-remediation assignment-exam-submission --forceExit --runInBand --verbose` | 2 suites, **73/73 PASSED** |
| 6 | `node test-safety/run-jest.js` (full safe unit suite, 23 batches) | see below |

**Note on command 1:** in this worktree the positional pattern `school-creation` also matches the worktree directory name (`school-creation-remed`) and therefore expands to the entire 216-file unit suite. The targeted equivalent (`jest src/tests/school-creation-rollback.test.js src/tests/integration/school-creation.integration.test.js …`) was run instead; the full suite is separately covered by command 6.

**Iteration note:** the first full-suite run failed 2 tests in the pre-existing `privilege-escalation.test.js` (its transaction mock lacked a `schoolSettings` stub after Task 1) and 1 test in `db-hardening.test.js` (the suite's 2500-char source-regex window; the new comment block pushed `role: 'SCHOOL_ADMIN'` past it). Fixes: a `schoolSettings.create` stub added to the privilege-escalation transaction mock (no assertion weakened; 24/24 now) and the new block compacted. The final full-suite run is fully green (0 failures).

Command 6 result: **214 suites passed, 2 skipped suites (the two self-skipping integration suites in unit mode); 5164 tests passed, 17 skipped, 0 failed. Exit 0.**

Full artifact with exact per-command counts: `.agents/tasks/school-erp-audit/remediation/test-results.md` (repo root, declared verification artifact).

## 6. Integration test evidence

- **Server:** MariaDB 10.4.32 (XAMPP mysqld, `--port=3307 --datadir=C:/xampp/mysql/test-data --bind-address=127.0.0.1`), port 3307 reachable.
- **Database:** `halqa_test` (145 tables, full Prisma schema).
- **Run:** `jest --config jest.integration.config.js school-creation.integration --runInBand --forceExit` with `DATABASE_URL` → 127.0.0.1:3307/halqa_test (the application DB `halqa_db` on 3306 was never touched; the suite self-skips otherwise).
- **Result: 14/14 PASSED** (C-01..C-07, C-10 ×2, R-01..R-05).

## 7. Security verification (three paths)

1. **Ordinary MEMBER can self-create** — C-01 (201) + C-02/C-03/C-04 (SCHOOL_ADMIN/ACTIVE/settings in DB) + R-04 (immediate `GET /classes` 200). ✅
2. **SUPER_ADMIN can provision via platform administration** — `POST /api/v1/schools` unchanged (nested `settings: { create: {} }` present; controller untouched); `authorize('SUPER_ADMIN')` chain intact (school-auth + platform/super-admin-scope suites green). ✅
3. **Ordinary MEMBER cannot access platform provisioning** — `authorize('SUPER_ADMIN')` on `POST /schools` (verified in route file; covered by the 36-test school-auth + admin-scope suites). ✅
4. **SUPER_ADMIN cannot bypass school membership** — C-06 (403 on self-service create), R-02 (cross-school 403), school-auth suite's explicit SUPER_ADMIN deny in `requireSchoolMember` (36/36). ✅

Architecture principle preserved: ONE HALQA IDENTITY (R-03), MULTIPLE AUTHORIZED SCHOOL RELATIONSHIPS (R-01), INDEPENDENT PLATFORM ACCESS (R-05). Aikido SAST scan of the changed source files: **0 findings** (321 rules).

## 8. Migration status

**None needed.** `SchoolSettings` is an existing table/model; the fix only inserts a row at creation time. No schema or migration changes. Existing schools with `settings: null` remain handled by the existing `updateSchoolSettings` upsert (backfill optional, out of scope).

## 9. Remaining blockers

- None blocking. Optional follow-up (out of scope): backfill `school_settings` for pre-existing schools created before this fix; admin UI button for the new assign-admin endpoint (frontend intentionally untouched per constraints).

## 10. Final completion statement

All three tasks are complete: **Task 1** (SchoolSettings atomic in the create-school transaction — proven by C-04 on real MariaDB and rollback tests C-08/C-09), **Task 2** (28 new tests: 14 integration all passing on real MariaDB, 4 rollback unit, 10 assign-admin unit), **Task 3** (SUPER_ADMIN-only first-admin assignment endpoint, transactional + audited, 10/10 unit tests). Full unit suite and all targeted regression suites green.

---

*Commit SHA: `COMMIT_SHA_PLACEHOLDER` (see `git log -1` on branch `school-creation-remed`).*
