'use strict';

// Every backend Jest file must be reviewed and listed exactly once. The launcher
// rejects new, missing, or multiply-classified files before Jest can start.
const SAFE_UNIT_TESTS = Object.freeze([
  'src/tests/alerting.test.js',
  'src/tests/apiVersion.test.js',
  'src/tests/architecture-separation.test.js',
  'src/tests/auth.test.js',
  'src/tests/bug-003-mobile-voice-share-url.test.js',
  'src/tests/security-vulnerabilities-vc29-vc30.test.js',
  'src/tests/bug-005-voice-feed-share.test.js',
  'src/tests/cache.test.js',
  'src/tests/circuitBreaker.test.js',
  'src/tests/csrf.security.test.js',
  'src/tests/community-socket.test.js',
  'src/tests/creator.test.js',
  'src/tests/db-hardening.test.js',
  // AUTH-020: database safety guard unit tests — SAFE
  // Justification: Pure unit tests. Only process.env.DATABASE_URL strings are
  // manipulated; no database, Redis, or network connection is made.
  'src/tests/db-safety.test.js',
  'src/tests/def001-def002-allMuted.test.js',
  'src/tests/def005-individual-mute-livekit.test.js',
  'src/tests/economy-config.test.js',
  'src/tests/encryption.test.js',
  'src/tests/assignment-exam-submission.test.js',
  'src/tests/erp-remediation.test.js',
  // ERP-PHASE2: behavior leaderboard, announcement classIds filter, attendance
  // in-app notifications — SAFE. Pure unit tests; Prisma, email, sockets, Redis,
  // and logger are all mocked. No DB, no network.
  'src/tests/erp-phase2-features.test.js',
  // FEES-P0/P1-REMED: Fees module authorization + Stripe webhook raw-body tests — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, Socket.IO, and (in the
  // webhook file) Stripe SDK calls are mocked; the webhook test uses real
  // stripe.webhooks.generateTestHeaderString + constructEvent locally with a
  // per-run crypto-random test secret (no network, no real credentials).
  // fees-authorization.test.js covers FEE-P0-001, FEE-P1-001, FEE-P1-002, FEE-P1-003.
  // fees-p0-sec001.test.js mounts the FULL app (src/app.js) to verify the real
  // middleware order: raw webhook body → signature verification → PAID, invalid
  // signature → 400, and normal JSON routes still parse JSON.
  'src/tests/fees-authorization.test.js',
  'src/tests/fees-p0-sec001.test.js',
  'src/tests/errors.test.js',
  'src/tests/feed-block-enforcement.test.js',
  'src/tests/cf18-completion.test.js',
  'src/tests/feed-p0-auth.test.js',
  'src/tests/feed-p0-cf-remediation.test.js',
  'src/tests/exclusive-content-gates.test.js',
  'src/tests/feed-p0-extended.test.js',
  'src/tests/feed-p1-community-post.test.js',
  'src/tests/feed-p1-draft.test.js',
  'src/tests/feed-p1-ratelimit.test.js',
  'src/tests/feed-p1-social.test.js',
  'src/tests/fix001-seat-lock.test.js',
  'src/tests/gift.test.js',
  'src/tests/graphql-super-admin-boundary.test.js',
  'src/tests/health.test.js',
  'src/tests/idempotency.test.js',
  'src/tests/infisical-integration.test.js',
  'src/tests/internal-provisioning.test.js',
  'src/tests/live-class-delegated-host.test.js',
  'src/tests/live-class-fullscreen-layout.test.js',
  'src/tests/live-class-hardening.test.js',
  'src/tests/live-class-microphone-unit-a.test.js',
  'src/tests/live-class-non-creator-admin.test.js',
  'src/tests/live-class-ownership.test.js',
  'src/tests/live-class-p0-security.test.js',
  'src/tests/live-class-p1-reliability.test.js',
  'src/tests/live-class-p1-remediation.test.js',
  'src/tests/live-class-p2-hardening.test.js',
  'src/tests/live-class-parity.test.js',
  'src/tests/live-class-phase8a-security.test.js',
  'src/tests/live-class-public-stream.test.js',
  'src/tests/live-class-spotlight.test.js',
  'src/tests/live-class-stage-lifecycle.test.js',
  'src/tests/livekit-factory-url-normalization.test.js',
  'src/tests/livekitService-contract.test.js',
  'src/tests/maxspeakers-concurrency.test.js',
  'src/tests/p0-security-fixes.test.js',
  'src/tests/p1-security-fixes.test.js',
  'src/tests/p2-security-fixes.test.js',
  'src/tests/p3-security-fixes.test.js',
  'src/tests/vuln-002-school-access-tombstone.test.js',
  'src/tests/vuln-004-otp-lockout.test.js',
  'src/tests/vuln-006-group-media-ttl.test.js',
  'src/tests/payout.test.js',
  'src/tests/ph19-001-voice-reaction-auth.test.js',
  // SEC-30: Reaction DoS amplification hardening — emoji size limit, fail-closed
  // reactionsEnabled DB fallback, Redis-backed per-user rate limit — SAFE
  // Justification: Pure unit tests. All Redis, Prisma, and logger calls are mocked.
  // No DB, no network, no external services.
  'src/tests/voice-sec30-reaction-hardening.test.js',
  'src/tests/ph19-002-mobile-token-refresh.test.js',
  'src/tests/ph24a-livekit-security.test.js',
  'src/tests/ph24c-voice-concurrency-hardening.test.js',
  'src/tests/ph24d-message-security.test.js',
  'src/tests/ph24e-community-security.test.js',
  'src/tests/phase24g-economy-remediation.test.js',
  'src/tests/phase24j-school-auth-remediation.test.js',
  'src/tests/phase2a-xlsx-migration.test.js',
  'src/tests/phase2b-file-type-migration.test.js',
  'src/tests/phase3-dm-voice-room-share.test.js',
  'src/tests/phase4-group-voice-room-share.test.js',
  'src/tests/phase4b-firebase-admin-migration.test.js',
  'src/tests/phase5-web-voice-room-share.test.js',
  'src/tests/phase6-mobile-voice-room-share.test.js',
  'src/tests/phase7-voice-reaction-audit.test.js',
  'src/tests/pk.test.js',
  'src/tests/platform-admin-scope.test.js',
  'src/tests/post-p1-privacy-fixes.test.js',
  'src/tests/post-reactions-comments.test.js',
  'src/tests/post-report-persistence.test.js',
  'src/tests/privilege-escalation.test.js',
  'src/tests/production-hardening.test.js',
  'src/tests/public-stream-role-boundary.test.js',
  'src/tests/public-stream-role-security.test.js',
  'src/tests/quiz-socket-auth.test.js',
  'src/tests/rateLimiter.device.test.js',
  'src/tests/rateLimiter.user.test.js',
  'src/tests/redis-disconnect.test.js',
  'src/tests/school-auth.test.js',
  'src/tests/security-headers.test.js',
  'src/tests/session.test.js',
  'src/tests/social-friends.test.js',
  'src/tests/social-personal-ownership.test.js',
  'src/tests/socket-auth-vuln-live-006.test.js',
  'src/tests/sprint10-announcements.test.js',
  'src/tests/sprint11-dm-friends.test.js',
  'src/tests/sprint12-voice-inspect.test.js',
  'src/tests/sprint14-ltsv001.test.js',
  'src/tests/sprint16-features.test.js',
  'src/tests/sprint17-voice-verification.test.js',
  'src/tests/sprint18-multitab-eviction.test.js',
  'src/tests/sprint19-queue-durability.test.js',
  'src/tests/sprint7-security.test.js',
  'src/tests/sprint8-refund.test.js',
  'src/tests/sprint9-user-profile.test.js',
  'src/tests/story-block-enforcement.test.js',
  'src/tests/stripe.test.js',
  'src/tests/student-id-card.test.js',
  'src/tests/student-teacher-permission-audit.test.js',
  'src/tests/super-admin-scope.test.js',
  'src/tests/task2-community-voice-share.test.js',
  'src/tests/task6-dm-friends-share.test.js',
  'src/tests/test-safety/database-target.test.js',
  'src/tests/test-safety/application-lifecycle.test.js',
  'src/tests/test-safety/mysql-ci-target.test.js',
  'src/tests/test-safety/prisma-client-unit-guard.test.js',
  'src/tests/test-safety/trusted-runner.test.js',
  'src/tests/test-safety/stage-2-runtime-adapter.test.js',
  'src/tests/test-safety/stage-2-durable-authority.test.js',
  'src/tests/test-safety/stage-2-immutable-snapshot.test.js',
  'src/tests/test-safety/stage-2-trusted-controller.test.js',
  'src/tests/test-safety/stage-2-attestation-coordinator.test.js',
  'src/tests/test-safety/stage-2-recovery-coordinator.test.js',
  'src/tests/test-safety/stage-2-hostile-integration.test.js',
  'src/tests/test-safety/stage-2-f04-teardown-runid.test.js',
  'src/tests/test-safety/stage-2-f04-teardown-idempotent.test.js',
  'src/tests/test-safety/stage-2-cleanup-attack-scenarios.test.js',
  'src/tests/test-safety/stage-2-p0-teardown-containment.test.js',
  'src/tests/test-safety/stage-2-phase-b-authority-safety.test.js',
  'src/tests/test-safety/stage-2-f01-cross-process.test.js',
  'src/tests/test-safety/stage-2-f02-evidence-mac.test.js',
  'src/tests/test-safety/run-jest.test.js',
  'src/tests/unit/autoPromote.test.js',
  'src/tests/unit/community-cascade.test.js',
  'src/tests/unit/community-softdelete-visibility.test.js',
  'src/tests/unit/inv001-end-room.test.js',
  'src/tests/unit/inv001-lifecycle-corrections.test.js',
  'src/tests/unit/liveclass-microphone-schema.test.js',
  'src/tests/unit/liveclass-microphone-authority.service.test.js',
  'src/tests/unit/post-report-dedup.test.js',
  'src/tests/unit/voice-mic-status.test.js',
  // REM-C03 / SEC-T01: Stripe webhook signature security tests
  // Justification: Pure unit tests. All Stripe, Prisma, Redis, and Socket.IO
  // calls are mocked. Tests 7 security acceptance criteria: missing/tampered
  // signature rejection, missing secret fails-closed, constructEvent actually
  // called, idempotency (DB + Redis + P2002 race), transaction rollback, and
  // all supported/unsupported event types. No real credentials, no DB, no network.
  'src/tests/unit/stripe-webhook-security.test.js',
  // REM-H10: DM sendMessage transaction atomicity tests
  // Justification: Pure unit tests. All Prisma, Redis, and Socket.IO calls are
  // mocked. Tests 3 acceptance criteria: (1) successful message writes both
  // directMessage.create and dmConversation.update inside a single
  // prisma.$transaction; (2) transaction failure rolls back — neither write
  // persists and the response is not 201; (3) Socket.IO emit is suppressed on
  // rollback. No real DB, no network, no external services.
  'src/tests/unit/dm-transaction.test.js',
  // FEAT-001: Voice Club lifecycle invariant regression tests — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, Socket.IO, SFU and
  // LiveKit SDK calls are mocked. Tests leaveRoom/runRoomSleep/joinRoom/listRooms
  // lifecycle invariants — no real DB or network access.
  'src/tests/unit/voice-lifecycle-invariants.test.js',
  // FEAT-002 review B-1: bulk platform-moderation SFU-cleanup regression tests — SAFE
  // Justification: Pure unit tests. All Prisma, Socket.IO, cache, queue and
  // lifecycle-service (SFU) calls are mocked. Asserts that the bulk end-all /
  // archive-all handlers invoke runSfuCleanup per affected room — no real DB
  // or network access.
  'src/tests/unit/voice-feat002-bulk-sfu-cleanup.test.js',
  'src/tests/tracing.test.js',
  'src/tests/trust-proxy.test.js',
  'src/tests/ui-separation.test.js',
  'src/tests/validation.test.js',
  'src/tests/vc-sync-004-stale-session.test.js',
  'src/tests/vc-sync-005-sfu-demotion.test.js',
  'src/tests/vc29-socket-token-type.test.js',
  'src/tests/view-count-dedup.test.js',
  'src/tests/voice-active-session-conflict.test.js',
  'src/tests/voice-behavioral.test.js',
  // SEC-25: Gift leaderboard/history/top-supporters participation gate — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, Socket.IO, LiveKit,
  // and auth middleware calls are mocked. Tests 10 acceptance criteria:
  // PRIVATE room 403 for non-participants and kicked users, 200 for active
  // participants; PUBLIC room 200 for any authenticated user; 401 for
  // unauthenticated requests. No DB, no network.
  'src/tests/voice-sec25-gift-gate.test.js',
  'src/tests/voice-creator-return.test.js',
  'src/tests/voice-def-d-moderator-state.test.js',
  'src/tests/voice-def04-self-unmute.test.js',
  'src/tests/web01-sfu-grant-on-promotion.test.js',
  'src/tests/voice-def04-stale-authorization.test.js',
  'src/tests/voice-forensic-fixes.test.js',
  'src/tests/voice-leave-removal-fix.test.js',
  'src/tests/voice-lowband-phase1.test.js',
  'src/tests/voice-lowband.test.js',
  'src/tests/voice-mic-lock-security.test.js',
  'src/tests/voice-mute-authorization.test.js',
  'src/tests/voice-mute-concurrency.test.js',
  // SFU-01: Grant authorization regression — verifies every SFU canPublish grant is
  // gated on getVoiceAudioPermission; closes SFU-01-A/B/C/SQL and VC-F-001.
  'src/tests/voice-sfu01-grant-authorization.test.js',
  'src/tests/voice-no-refresh-sync.test.js',
  'src/tests/voice-one-room-rule.test.js',
  'src/tests/voice-p0-mic-pass-sfu.test.js',
  'src/tests/voice-p0-queue-approval-consent.test.js',
  'src/tests/voice-phase1-audio-permission.test.js',
  'src/tests/voice-phase16c-controller-guards.test.js',
  'src/tests/voice-queue-fifo.test.js',
  'src/tests/voice-realtime-join-fix.test.js',
  'src/tests/voice-realtime-sync.test.js',
  'src/tests/voice-remaining-fixes.test.js',
  // P1-BATCH: DB-09/DB-12 seat cleanup regression — SAFE
  // Pure source-grep unit tests. No DB, no network. Verifies blockMember and
  // removeMember set seatNumber=null inside their $transaction body.
  'src/tests/voice-room-member-seat-cleanup.test.js',
  // P1-BATCH: DB-11 SCHEDULED→LIVE cron race regression — SAFE
  // Pure source-grep unit tests. No DB, no network. Verifies the cron uses
  // updateMany with status='SCHEDULED' guard and skips notifications on count=0.
  'src/tests/voice-cron-scheduled-transition.test.js',
  // P1-BATCH: VC-F-002 maxSpeakers cap + SEC-01 queue gate regression — SAFE
  // Source-grep + live Zod schema parse tests. No DB, no network. Verifies
  // createRoomSchema/updateRoomSchema reject >12, and GET /:id/queue has guard.
  'src/tests/voice-p1-batch-fixes.test.js',
  // maxSpeakers updateRoom controller unit tests — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, Socket.IO, LiveKit,
  // and logger calls are mocked. Tests the full PATCH /voice/:id updateRoom
  // path for maxSpeakers: host increase/reduce, Zod range validation, AUDIENCE
  // 403, occupied-seat and locked-seat rejections, socket emit payload, and
  // unrelated-field safety. No DB, no network.
  'src/tests/voice-maxspeakers-update.test.js',
  // A-01: Voice Club member-router security remediation tests.
  // Tests the SUPER_ADMIN exclusion guard (H-1), INVITE_ONLY gate (H-2),
  // listMembers/getPendingRequests/getRoomLevelStats privacy gates (M-4/M-5/M-6),
  // getMembershipStatus pendingCount authorization (GAP-02), P2002 duplicate-knock
  // race handling, and SA-VOICE-JOIN-01 regression (H-3). Real routers via supertest,
  // mocked Prisma/Redis/JWT. No real DB, no SUPER_ADMIN voice fixtures.
  'src/tests/voice-a01-member-router-security.test.js',
  'src/tests/voice-seat-authority.test.js',
  'src/tests/voice-seat-realtime-fixes.test.js',
  'src/tests/voice-seat-rules.test.js',
  'src/tests/voice-seat-sync.test.js',
  'src/tests/wallet.test.js',
  'src/tests/audio-progress-bookmark-download.test.js',
  'src/tests/group-chat-p1-security.test.js',
  'src/tests/group-chat-c1-c2.test.js',
  'src/tests/dm-production-readiness.test.js',
  'src/tests/dm-block-fail-closed.test.js',
  'src/tests/realtime-sync.test.js',
  'src/tests/dm-p2-privacy.test.js',
  'src/tests/new-002-storage-default-ttl.test.js',
  'src/tests/new-003-stripe-env-bypass.test.js',
  'src/tests/new-001-school-access-legacy.test.js',
  // AUTH-002: TOTP_ENCRYPTION_KEY separation — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, and logger calls are mocked.
  // Tests (1) encryptSecret throws without TOTP_ENCRYPTION_KEY, (2) encrypt/decrypt
  // round-trip, (3) validateEnv fails in production mode when key is absent.
  // No DB, no network, no real credentials.
  'src/tests/auth-002-totp-key.test.js',
  // AUTH-004: web refresh-token body exposure contract — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, otplib, and logger
  // calls are mocked. Tests assert browser requests never receive a refresh
  // token in the JSON body (2FA authenticate + backup recovery), mobile
  // clients (X-Client-Platform, no Origin) do, and spoofed browser requests
  // (Origin present) do not. No DB, no network, no real credentials.
  'src/tests/auth004-token-contract.test.js',
  // AUTH-004: Google sign-in web/mobile refresh-token body contract — SAFE
  // Justification: Pure unit tests. google-auth-library, Prisma, Redis, and
  // logger are all mocked. No DB, no network, no real Google credentials.
  // (The destructive-classified google-auth.test.js never runs under the
  // safe launcher, so the Google leg of AUTH-004 is verified here.)
  'src/tests/auth004-google-contract.test.js',
  // AUTH-001: TOTP backup code persistence and recovery — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, otplib, and logger calls
  // are mocked. Tests verify2FA persists hashed codes, recoverWith2FABackupCode
  // validates and consumes backup codes, disable2FA clears codes, and
  // regenerateBackupCodes issues new codes. No DB, no network, no real credentials.
  'src/tests/twoFactor-backup-codes.test.js',
  // AUTH-022: twoFactorAttempts Redis lockout module — SAFE
  // Justification: Pure unit tests. The Redis util and logger are mocked.
  // Tests check/clear/record behavior, block threshold, and fail-open
  // degradation when Redis is unavailable. No DB, no network.
  'src/tests/twoFactorAttempts.test.js',
  // Phase 2 E2E: socket revocation — SAFE
  // Justification: Uses isolated test fixtures, no production data, no external
  // services required. Mocks replace all DB / Redis / LiveKit calls.
  // Starts the real Express+Socket.IO server on a random port with socket.io-client.
  'src/tests/socket-revocation-e2e.test.js',
  // SOCKET-RL-001: Per-user socket rate limiter — SAFE
  // Justification: Pure unit tests. Redis is mocked; no DB, no network, no
  // external services. Also reads app.js source text for wiring verification.
  'src/tests/socket-rate-limiter.test.js',
  // social-privacy-block: Phase 1 Privacy & Block Enforcement Remediation — SAFE
  // Justification: Pure unit tests. All Prisma calls are mocked; no DB, no network,
  // no external services. Tests SOC-001/002/003/004/005/006/007/008/009/026 fixes.
  'src/tests/social-privacy-block.test.js',
  // Phase 2B: Social pagination unit tests — SOC-013/014/016 bounded cursor pagination — SAFE
  // Justification: Pure unit tests. All Prisma calls are mocked; no DB, no network,
  // no external services. Tests getFriends/getIncomingRequests/getSentRequests/getBlockedUsers.
  'src/tests/social-pagination.test.js',
  // Phase 2C: Social consistency unit tests — SOC-021/022/023 (UUID validation, middleware
  // export contract, getSocialCounts). All Prisma calls are mocked; no DB, no network.
  'src/tests/social-consistency-phase2c.test.js',
  // Phase 2D: Public Follow Contract unit tests — allowPublicFollowers enforcement — SAFE
  // Justification: Pure unit tests. All Prisma calls are mocked; no DB, no network,
  // no external services. Tests the 12 acceptance criteria for the public-follow contract:
  // allowPublicFollowers flag on followUser/sendFriendRequest/acceptFriendRequest,
  // getSocialCounts targetAllowsPublicFollowers field, PATCH /users/settings endpoint.
  'src/tests/social-public-follow.test.js',
  // Phase 2E: Social Realtime unit tests — SOC-018/019/025 socket emit ordering — SAFE
  // Justification: Pure unit tests. All Prisma calls and Socket.IO are mocked; no DB,
  // no network, no external services. Tests that social events are emitted post-commit,
  // payloads contain no email, and blocked/no-allowPublicFollowers paths suppress emits.
  'src/tests/social-realtime-phase2e.test.js',
  // REM-H12: BullMQ dead-letter observability tests — SAFE
  // Justification: Pure unit tests. BullMQ Worker and logger are mocked; no Redis,
  // no DB, no network. Tests that email and notification workers use
  // removeOnFail: { count: 100 } and emit structured JSON logs (event, queue,
  // jobId, attempts, error) on failure, including graceful null-field handling
  // when job is undefined.
  'src/tests/unit/bullmq-dead-letter.test.js',
  // Phase 10 (SEC-007/008/009/010/011/016/003/004/005/013): Route-level security guard tests — SAFE
  // Justification: Pure unit tests. All Prisma and Redis calls are mocked; no DB,
  // no network, no external services. Tests checkVoiceRole, requireVoiceParticipant,
  // authorize('SUPER_ADMIN'), denyIfSuperAdmin, and purchaseRateLimiter middleware behaviour
  // across voice, live-class, social post, and wallet routes.
  'src/tests/unit/route-security-guards.test.js',
  // Post-audit fixes (final audit blockers 3 + 5): school/live-class route guards
  // and the test-only E2E DM fixture endpoint — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, LiveKit, and Socket.IO
  // calls are mocked; no DB, no network, no external services. Covers
  // SEC-001 (GET /schools/:id projection), SEC-002 (GET /:id/stats
  // requireSchoolMember guard), SEC-006 (live-class list membership scoping),
  // and the E2E_TEST_API_TOKEN-gated /api/v1/e2e/send-dm fixture (401/404/409
  // paths, production mount refusal, real-time emit verification).
  'src/tests/unit/school-liveclass-guards.test.js',
  'src/tests/unit/e2e-send-dm.test.js',
  // ATT-GRADES-REMED: Attendance remediation unit tests — SAFE
  // Justification: Pure unit tests. All Prisma, email, socket, and logger calls
  // are mocked. No DB, no network. Tests ATT-P1-001, ATT-P2-001, ATT-P2-002,
  // ATT-P2-003, POLICY 02 (TeacherClass), and POLICY 06 (GPS).
  'src/tests/attendance-remediation.test.js',
  // ATT-GRADES-REMED: Grades remediation unit tests — SAFE
  // Justification: Pure unit tests. All Prisma calls are mocked. No DB, no network.
  // Tests GRD-P2-001, GRD-P2-002, GRD-P3-001 (configurable grading scale),
  // updateGrade validation, bulkCreateGrades transaction rollback, and
  // historical letterGrade stability (POLICY 01 point 7).
  'src/tests/grades-remediation.test.js',
  // AUTH-021: backup-code atomic consumption concurrency tests — requires
  // AUTH021_TEST_DATABASE_URL (halqa_test on 127.0.0.1:3307).
  // Self-skipping suite when the test MariaDB is unavailable.
  'src/tests/integration/twoFactor-backup-concurrency.integration.test.js',
  // SCHOOL-CREATION-REMEDIATION Task 2: self-service school creation coverage.
  // Self-skipping suite: runs ONLY when DATABASE_URL points at halqa_test on
  // 127.0.0.1:3307 (unit mode strips DATABASE_URL, so the safe launcher always
  // skips it). Real MariaDB evidence is produced via run-integration.js.
  'src/tests/integration/school-creation.integration.test.js',
  // SCHOOL-CREATION-REMEDIATION Task 2: $transaction rollback proofs (C-08/C-09)
  // for the create-school handler. Pure unit tests — Prisma $transaction is
  // simulated in-memory; no DB, no network.
  'src/tests/school-creation-rollback.test.js',
  // SCHOOL-CREATION-REMEDIATION Task 3: SUPER_ADMIN assign-admin endpoint unit
  // tests. Pure unit tests — all Prisma and Redis calls are mocked; no DB, no
  // network.
  'src/tests/admin-assign-admin.test.js',
  // ERP-PHASE1-SEC: Security remediation unit tests — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, Socket.IO, and email
  // calls are mocked; no DB, no network. Covers SEC-001 (student-report school
  // isolation + RBAC), SEC-002 (createBehaviorLog cross-school), SEC-003
  // (unlinkStudent guardian isolation), SEC-006 (grades report schoolId scoping),
  // and P2-006 (batch guardian notifications via createMany).
  'src/tests/erp-phase1-security.test.js',
  // ERP-LIBRARY: Library module unit tests — SAFE (P2-008)
  // Justification: Pure unit tests. All Prisma calls are mocked; no DB, no network.
  // Covers book CRUD, issue/return, overdue tracking, and school isolation.
  'src/tests/erp-library.test.js',
  // ERP-CLASS-MANAGEMENT: Class management + capacity enforcement unit tests — SAFE
  // (P2-008 + P3-004). Pure unit tests. All Prisma calls are mocked; no DB, no network.
  // Covers class CRUD, roster, enrollment, unenroll, school isolation, and capacity (P3-004).
  'src/tests/erp-class-management.test.js',
  // REDIS-RAISEHAND-ATOMICITY: raiseHand / cancelHand DB-first ordering tests — SAFE
  // Justification: Pure unit tests. All Prisma, voiceQueue, Redis, Socket.IO, and logger
  // calls are mocked. Tests 5 acceptance criteria: (1) happy path DB-before-Redis order
  // and correct response shape; (2) DB failure — no ghost Redis entry, error propagated;
  // (3) Redis failure after DB commit — non-fatal, logger.warn fired, 200 returned;
  // (4) cancelHand DB-first ordering (documents required fix); (5) idempotent duplicate
  // raiseHand returns early without double-write or duplicate queue entry.
  // No real DB, no network, no external services.
  'src/tests/voice-redis-raisehand-atomicity.test.js',
  // MIC-PASS-EXPIRY: BullMQ expiry job lifecycle for mic-pass offers — SAFE
  // Justification: Pure unit tests. All Prisma, Redis, Socket.IO, BullMQ queue,
  // and logger calls are mocked. No DB, no network, no external services.
  // Tests: (1) passMic enqueues job with delay/jobId/payload; (2) acceptMicOffer
  // cancels job; (3) declineMicOffer cancels job; (4) worker emits expired event
  // when offer gone; (5) worker no-op when offer still exists; (6) job removal
  // error gracefully ignored.
  'src/tests/voice-micpass-expiry.test.js',
  // CANCELHAND-ATOMICITY: cancelHand DB-first ordering tests — SAFE
  // Justification: Pure unit tests. All Prisma, voiceQueue, Redis, Socket.IO, and logger
  // calls are mocked. Tests 7 acceptance criteria: (1) happy path DB-before-Redis order,
  // correct response shape, dequeue called with correct args; (2) DB failure — no Redis
  // side-effect, error propagated via next(); (3) Redis dequeue throws — non-fatal,
  // logger.warn fired, HTTP 200 returned; (4) already-cancelled idempotent — no crash,
  // HTTP 200; (5) concurrent cancellation — no crash, both return 200; (6) Redis
  // unavailable (isRedisReady=false) — DB updated, HTTP 200; (7) broadcastQueue fires
  // even when Redis dequeue fails.
  // No real DB, no network, no external services.
  'src/tests/voice-cancelhand-atomicity.test.js',
  // Phase 6 Change 1: Durable membership sweep zero-write proof (Items 1-4 + C4)
  // Justification: Pure unit tests. BullMQ, Prisma, sockets, and logger are mocked.
  // No DB, no network, no external services.
  'src/tests/voice-durable-membership-sweep.test.js',
  // Phase 6 Change 1: Disconnect/LiveKit/Redis/backgrounding durability (Items 5-8)
  // Justification: Pure source-contract and mocked unit tests. No DB, no network.
  'src/tests/voice-disconnect-durability.test.js',
  // PHASE 6 — XSS remediation unit tests (scope §1.1 entry 8): sendMessage
  // 422 validation rejections plus empty-whitelist sanitization/preservation,
  // fully mocked Prisma/Redis/sockets. No DB, no network.
  'src/tests/voice-xss-sanitization.test.js',
  // PHASE 6 — queue limiter unit tests (scope §1.1 entry 9): queueRateLimiter
  // config/shared-budget/Retry-After/window-reset/fail-closed contracts against
  // EVAL-branch mocks. No real Redis, no DB, no network.
  'src/tests/voice-queue-ratelimit.test.js',
  // PHASE 6 — microphone authorization unit tests (scope §1.1 entry 10;
  // MIC-I identifiers retired): kicked/banned seat blocking, mute seat
  // retention, and LiveKit token canPublish gating. Mocked — verifies
  // existing production behavior; no production change.
  'src/tests/voice-mic-auth.test.js',
  // PHASE 6 — voice message regression tests (scope §1.1 entry 11): room
  // lifecycle/participant gates, persistence, and voice:message broadcast.
  'src/tests/regression/voice-message-regression.test.js',
  // PHASE 6 — voice queue regression tests (scope §1.1 entry 12): raise/cancel
  // DB-first ordering and HOST/MODERATOR approve gates.
  'src/tests/regression/voice-queue-regression.test.js',
  // PHASE 6 — voice mute regression tests (scope §1.1 entry 13): HOST mute
  // protection, moderator-mute writes, moderator-mute self-unmute block.
  'src/tests/regression/voice-mute-regression.test.js',
  // TRACK A (PR #258 email ReDoS): linear htmlToText() regression tests — SAFE
  // Justification: Pure unit tests for src/utils/email.js. nodemailer is mocked
  // and SMTP env vars are controlled per test; no SMTP, DB, Redis, or network
  // connection is made. Covers CodeQL alert #2 (js/polynomial-redos): adversarial
  // timing, conversion correctness, legacy-regex output parity, the sendEmail
  // text fallback chain, and the SMTP-unconfigured skip path.
  'src/tests/email-redos.test.js',
  // XSS-NOTIFICATION-REMED: HTML injection security regression tests — SAFE
  // Justification: Pure unit tests. All Prisma, sendEmail, Socket.IO, and logger
  // calls are mocked. No DB, no network, no external services. Tests 23 acceptance
  // criteria across story reaction allowlist, post reaction regression, escapeHtml
  // unit, email template encoding, and channel isolation.
  'src/tests/notification-xss.test.js',
  // V1 sanitize middleware linearization: pure unit tests for
  // src/utils/htmlToText.js and src/middleware/sanitize.js. No DB, no SMTP,
  // no network. Covers CodeQL alerts #151/#155/#156: adversarial timing,
  // legacy-regex output parity, rawBody-before-mutation ordering, and
  // Stripe-webhook skip.
  'src/tests/sanitize-redos.test.js',
  // HARDENING-PHASE6: Integration launcher unit tests — SAFE
  // Justification: Pure unit tests. Tests the exported buildChildEnv and
  // loadOverrideFile functions from run-integration.js. No database, no Redis,
  // no network connections. Uses tmp files in os.tmpdir() for override-file
  // parsing tests (cleaned up in finally blocks). Guards the require.main
  // === module fence to verify no side effects on import.
  'src/tests/test-safety/run-integration.test.js',
  // HARDENING-PHASE6: Integration preflight unit tests — SAFE
  // Justification: Pure unit tests. Tests all exported check functions from
  // integration-preflight.js using fixture inputs. Live probe functions
  // (probeDatabaseIdentity, probeGrantScoping, probeSchemaVisibility,
  // probeNegativeCapability, probeRedis, assertMigrationsApplied) are mocked
  // via jest.spyOn — no real database, no Redis, no network connections.
  'src/tests/test-safety/integration-preflight.test.js',
  // S3-03: integration-mode dotenv credential backfill guard — SAFE
  // Justification: Pure unit tests. Exercises the real guarded loader
  // (src/utils/loadEnv.js) and dotenv itself against synthetic tmp fixtures under
  // os.tmpdir(). No DB, no network, no real credentials; backend/.env is never
  // read. Source assertions pin app.js wiring and the single-dotenv-site invariant.
  'src/tests/test-safety/load-env-guard.test.js',
]);

const DESTRUCTIVE_TESTS = Object.freeze([
  // ATT-GRADES-REMED: Attendance & Grades integration tests — DESTRUCTIVE
  // Justification: Requires halqa_test database on 127.0.0.1:3307.
  // Self-skipping when test DB unavailable. Uses real Prisma client and DB
  // for soft-delete, bulk mark, concurrent upsert, and stats groupBy proofs.
  'src/tests/integration/attendance-grades.integration.test.js',
  // FEES-P0-P1-REMED: Fees module real-Prisma integration tests — DESTRUCTIVE
  // Justification: Requires halqa_test database on 127.0.0.1:3307.
  // Self-skipping when test DB unavailable. Tests: schema drift guard (deletedAt),
  // soft-delete + restore, create+pay via updateMany, webhook restore-and-pay
  // (Finding 2), dedup tombstone exclusion (Finding 4), cross-school scoping (Finding 12).
  'src/tests/integration/fees.integration.test.js',
  'src/tests/def001-def002-real-db.test.js',
  'src/tests/def005-mute-real-db.test.js',
  'src/tests/google-auth.test.js',
  'src/tests/integration/auth.integration.test.js',
  // Phase 2A: Social race safety integration tests — requires SOCIAL_TEST_DATABASE_URL
  // Skips automatically when env var is absent or does not point to a test DB.
  // Uses isolated test-prefixed records; never modifies production data.
  'src/tests/integration/social-race.integration.test.js',
  // Phase 2B: Social pagination integration tests — requires SOCIAL_TEST_DATABASE_URL
  // Skips automatically when env var is absent. Uses isolated test-prefixed records.
  'src/tests/integration/social-pagination.integration.test.js',
  // SOC-024: Block enforcement HTTP integration tests — requires SOCIAL_TEST_DATABASE_URL
  // Skips automatically when env var is absent. Uses isolated test-prefixed records
  // (10000010-… prefix) to avoid collisions with pagination tests. Tests real HTTP
  // POST /social/follow/:userId and POST /social/friends/request/:userId block enforcement
  // against a live MariaDB database with actual UserBlock rows.
  'src/tests/integration/social-block-http.integration.test.js',
  'src/tests/integration/autoPromote.integration.test.js',
  'src/tests/integration/community.integration.test.js',
  'src/tests/integration/constraints.integration.test.js',
  'src/tests/integration/explore.integration.test.js',
  'src/tests/integration/gift.integration.test.js',
  'src/tests/integration/live-class.integration.test.js',
  'src/tests/integration/liveclass-microphone-default.integration.test.js',
  'src/tests/integration/liveclass-microphone-triggers.integration.test.js',
  'src/tests/integration/school-membership.integration.test.js',
  'src/tests/integration/student-list.integration.test.js',
  'src/tests/integration/voice.integration.test.js',
  'src/tests/integration/wallet.integration.test.js',
  // REM-C05: Cross-tenant school isolation integration tests
  // Verifies that SchoolMembership-based authorization enforces strict tenant
  // boundaries: School A member cannot access School B data, and SUPER_ADMIN
  // without SchoolMembership cannot access any school operational data.
  // Self-guards via IS_SAFE_DB check; skips when DATABASE_URL is not a safe
  // test database (name must contain test/dev/staging/ci, non-root username).
  'src/tests/integration/school-isolation.integration.test.js',
  // WS5 / EV-5.6: DM sendMessage transaction atomicity integration tests
  // Self-guards via IS_SAFE_DB check (same pattern as school-isolation);
  // runs only against the 3307 test MariaDB. Verifies the REM-H10 $transaction
  // (message + conversation metadata) with a scoped MariaDB trigger for
  // failure injection, plus real socket.io-client 'dm:message' verification.
  'src/tests/integration/dm-transaction.integration.test.js',
  // WS6 / EV-5.6: Stripe webhook signature + idempotency integration tests
  // Self-guards via IS_SAFE_DB check; runs only against 3307 test MariaDB.
  // Tests all 11 cases: signature rejection (cases 1-4), event handling (5-8),
  // DB transaction failure rollback (case 9), wallet-unchanged on rejection
  // (case 10), and exactly-once wallet credit proof (case 11).
  // No production Stripe secret used; events signed with per-run crypto-random
  // test webhook secret via stripe.webhooks.generateTestHeaderString.
  'src/tests/integration/stripe-webhook.integration.test.js',
  'src/tests/voice-mute-integration.test.js',
  'src/tests/live-class-real-db.test.js',
  'src/tests/payout-concurrency-real-db.test.js',
  'src/tests/phase-c.test.js',
  // WS7 / FEAT-007: Self-skipping Redis/Socket.IO/BullMQ suites
  // BLOCKED: require an isolated Redis instance at ISOLATED_REDIS_URL
  // (default redis://127.0.0.1:6390 — never 6379). Suites self-skip with an
  // explicit BLOCKED reason when that port is unreachable. When the isolated
  // instance is running they execute for real against it. See:
  // .agents/tasks/halqa-production-remediation/redis-isolation-feasibility.md
  'src/tests/integration/redis-integration.integration.test.js',
  'src/tests/integration/socketio-integration.integration.test.js',
  'src/tests/integration/bullmq-integration.integration.test.js',
  // PHASE 6 — Voice sendMessage sanitization integration tests (scope §1.1
  // entry 14): require DATABASE_URL + MySQL + Redis via app.startServer();
  // self-skip without DATABASE_URL per the established destructive pattern.
  'src/tests/integration/voice-xss-sanitization.integration.test.js',
  // PHASE 6 — Voice queue raise/cancel rate-limit integration tests (scope
  // §1.1 entry 15): require DATABASE_URL + MySQL + Redis; self-skip without
  // DATABASE_URL per the established destructive pattern.
  'src/tests/integration/voice-queue-ratelimit.integration.test.js',
]);

module.exports = { SAFE_UNIT_TESTS, DESTRUCTIVE_TESTS };
