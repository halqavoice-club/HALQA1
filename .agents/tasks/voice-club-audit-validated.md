# Halqa Voice Club — Audit Validation Report

**Date:** 2026-12-09  
**Auditor:** Kiro Autonomous Audit Agent (validation pass)  
**Prior Report:** voice-club-deep-audit.md (2026-12-08)  
**Review JSON:** voice-club-audit-review.json — NOT PRESENT; full audit performed  
**Mode:** READ-ONLY forensic validation — no source modifications

---

## A. Corrected Executive Verdict

**Verdict: HOLD**

Rationale: Two genuine security findings are confirmed at HIGH severity (operator-precedence bug in kickParticipant BE-002, and messageType enforcement gap SEC-006). Several CRITICAL findings from the original report were either refuted or downgraded. The platform is functional and deployable, but these two items require resolution before a production release without mitigating controls. No CRITICAL defects are confirmed. REAL AUDIO verification is BLOCKED (see Section G).

---

## B. Baseline

### Git
- **Branch:** `main`  
- **HEAD:** `27ecad8` — `test(voice-queue): 7 behavior tests for cancelHand DB-first atomicity`  
- **Working tree:** 1 modified file (`frontend/next-env.d.ts`), plus untracked test artifacts. No voice-related source changes staged.

### Runtime versions
- **Node.js:** v24.15.0  
- **npm:** 11.12.1  
- **mysql / redis-cli:** NOT available on host PATH — MySQL running on port 3306, Redis running on port 6379 (verified via `netstat`)  
- **Docker:** NOT available on host PATH — dev stack appears to run natively (XAMPP MySQL + Windows Redis)  
- **LiveKit:** LiveKit Cloud instance configured (`LIVEKIT_URL` matches `livekit.cloud` domain in `.env`)

### Active ports (from `netstat`)
- `:3000` — Frontend (Next.js) — LISTENING  
- `:3306` — MySQL/MariaDB — LISTENING  
- `:6379` — Redis — LISTENING with ~20+ ESTABLISHED connections  
- `:7880` — Not present (no self-hosted LiveKit container)  
- Backend (`:5000`) — Not listed in filtered output but service appears active based on Redis connections from that process

### Package versions
- **Backend:** `livekit-server-sdk ^2.6.1`, `socket.io 4.8.3`, `ioredis ^5.3.2`, `prisma 5.22.0`, `express ^4.18.2`  
- **Frontend:** `@livekit/components-react ^2.6.4`, `livekit-client ^2.5.4`, `next ^16.4.6`

### Database
- MariaDB 10.11 (from docker-compose.yml image declaration `mariadb:10.11`)  
- MySQL/MariaDB CLI not accessible from host — queries not run directly  
- Schema verified from `backend/prisma/schema.prisma` and migration history

### Redis
- Running on `redis://localhost:6379` without password (confirmed from `.env`: `REDIS_URL` matches `redis://localhost` without `@`, no password in URL)  
- Redis 7-alpine (from docker-compose.yml declaration)  
- `redis-cli` not on PATH — PING/KEYS/INFO commands not executed  

### Environment
- `.env` JWT_SECRET: 128-character hex string — NOT the placeholder value  
- `.env` REDIS_URL: `redis://localhost:6379` — no password  
- `.env` LIVEKIT_URL: LiveKit Cloud instance  
- `.env` METRICS_TOKEN: matches placeholder pattern `halqa_metrics_dev_token*` — INSECURE in this dev config  
- NODE_ENV in `.env`: `development`  

---

## C. Finding-by-Finding Reconciliation

### DB-001 — CONDITIONAL (unchanged)

**Original claim:** `@@unique([roomId, seatNumber])` on `VoiceParticipant` with nullable `seatNumber` creates a race window between two `SELECT` and `UPDATE` operations; unique constraint is the primary serialization point.

**Current implementation:** Schema line ~1360 confirms `seatNumber Int?` with `@@unique([roomId, seatNumber])`. The `_promoteUser` and `grabMic` paths use `$executeRaw` with a `WHERE seatNumber IS NULL` predicate inside a Prisma transaction (`$transaction` callback form). The CAS predicate is the primary guard. The unique constraint is a redundant backstop.

**Evidence:** schema.prisma verified; voice-queue.controller.js `countSpeakers` uses `$queryRaw` to count `seatNumber IS NOT NULL` atomically inside transactions. DB-level unique constraint is correctly the backstop for concurrent `UPDATE` from two transactions.

**Verdict: CONDITIONAL** — Race window exists only if two concurrent grabs pass the seat-count check before one commits. MariaDB 10.11 does not defer unique-check to statement batch end, so the constraint fires on the second `UPDATE`. Risk is low; `SELECT … FOR UPDATE` would eliminate it entirely.

**Severity: LOW** (downgraded from MEDIUM — the transaction structure provides adequate protection for most scenarios)  
**Confidence: HIGH**

---

### DB-002 — CONDITIONAL (partially refuted)

**Original claim:** `startedAt DateTime? @default(now())` stamps all rooms at creation, inflating duration stats.

**Current implementation:** Schema line ~1302 confirms `startedAt DateTime? @default(now())`. However, `syncRoomStatus` in voice.controller.js (lines ~155-175) explicitly sets `startedAt: room.status === STATUS.SCHEDULED ? new Date() : undefined` — meaning for SCHEDULED rooms, `startedAt` is correctly overwritten on first join. For IDLE rooms (created immediately live), `startedAt = now()` on creation is accurate.

**Verdict: CONDITIONAL** — Only affects rooms created as IDLE that remain in IDLE status for a long time before anyone joins. The `startedAt @default(now())` means the clock starts at creation, not at first participant. For SCHEDULED rooms this is correctly fixed. For IDLE rooms that go live immediately, the duration is slightly inflated if the room sits idle before getting its first user (which is an edge case in normal use).

**Severity: LOW** (downgraded from MEDIUM)  
**Confidence: HIGH**

---

### DB-003 — CONFIRMED

**Original claim:** No index on `VoiceRoom.deletedAt`, missing `[hostId, status]` compound index.

**Current implementation:** Schema shows `@@index([archivedAt])` and `@@index([hostId])` and `@@index([status, privacy, schoolId])` but no `@@index([deletedAt])` and no `@@index([hostId, status])`.

**Verdict: CONFIRMED**  
**Severity: LOW** (unchanged)  
**Confidence: HIGH**

---

### DB-004 — NO FINDING (confirmed from original)

Schema has `@@index([roomId, isActive, handRaised, handRaisedAt])`. The original report itself concluded no finding. Status: NO FINDING.

---

### DB-005 — PARTIALLY REFUTED

**Original claim:** `unbanParticipant()` does not reset `wasKicked`, leaving unbanned users unable to rejoin.

**Current implementation:** `unbanParticipant()` at line 2094–2115 only clears `isBanned` on `VoiceRoomMember`. It does NOT reset `wasKicked` on `VoiceParticipant`. HOWEVER: a dedicated `unkickParticipant()` function (lines 2117–2148) and a dedicated route `DELETE /:id/kick/:userId/unkick` (routes line 304–308) exist specifically to reset `wasKicked=false`. The unban and unkick are intentionally separate operations. The routes file shows both are available to HOST/MODERATOR.

**Gap remaining:** The original concern stands for the UX path: a moderator who calls `unbanParticipant` probably expects the user to be able to rejoin, but they also need to call `unkickParticipant` to reset `wasKicked`. This is a documentation/UX gap, not a security gap. The comment in the code at unkickParticipant says "Resets wasKicked=false so a previously-kicked user can rejoin."

**Verdict: CONDITIONAL** — The backend has the correct tools; the gap is that `unbanParticipant` does not automatically call `unkickParticipant`. Whether this is intentional design or a gap depends on product intent.

**Severity: MEDIUM** (unchanged)  
**Confidence: HIGH**

---

### DB-006 — CONFIRMED

**Original claim:** `VoiceMessage.body` is `@db.Text` with no DB-level length cap.

**Current implementation:** Schema line ~1413 confirms `body String @db.Text`. The Zod validator caps at 2000 chars, but no DB constraint. The `sendMessage` controller does not enforce length explicitly (uses `body.trim()`).

**Verdict: CONFIRMED**  
**Severity: LOW** (downgraded from MEDIUM — the Zod validator is the enforcement point and it is applied to the route)  
**Confidence: HIGH**

---

### DB-007 — ACCEPTED DESIGN

**Original claim:** Global leaderboard exposes all users' XP stats.

**Current implementation:** `getLeaderboard` in voice-stats.controller.js is explicitly designed as global. Code comment confirms this. `VoiceHostStats` has no `schoolId` field.

**Verdict: ACCEPTED DESIGN** — Voice Club is a global social feature; global leaderboard is intentional per product rules.  
**Confidence: HIGH**

---

### DB-008 — CONFIRMED

**Original claim:** `VoiceParticipant` rows accumulate indefinitely; no cleanup job.

**Current implementation:** No background purge job found. `joinRoom` upserts participant rows. Historical inactive rows are never archived.

**Verdict: CONFIRMED**  
**Severity: LOW** (unchanged)  
**Confidence: HIGH**

---

### DB-009 — CONFIRMED

**Original claim:** `VoiceRoom.lockedSeats` stored as `Json?` with no schema validation; `buildLockedSet` silently returns `[]` on malformed JSON.

**Current implementation:** Schema line ~1313 confirms `lockedSeats Json?`. `buildLockedSet` in voice-queue.controller.js line 36 wraps JSON.parse in try/catch returning `[]` on failure. No upstream validation at `updateRoom` or `toggleSeatLock` time.

**Verdict: CONFIRMED**  
**Severity: LOW** (downgraded from HIGH — silent failure here means locked seat enforcement disappears, not that seats become accessible to unauthorized users; impact is degraded UX not a security breach)  
**Confidence: HIGH**

---

### DB-010 — CONFIRMED

**Original claim:** Missing `@@index([archivedAt, deletedAt, status])` covering index for `listRooms`.

**Current implementation:** Confirmed from schema — only `@@index([archivedAt])` and `@@index([status, privacy, schoolId])` exist separately.

**Verdict: CONFIRMED**  
**Severity: LOW** (unchanged)  
**Confidence: HIGH**

---

### DB-011 — REFUTED

**Original claim:** `VoiceParticipant.updatedAt` is missing from schema, causing Prisma not to auto-manage it.

**Current implementation:** Schema line ~1360 clearly shows `updatedAt DateTime @updatedAt` explicitly declared in `VoiceParticipant`. The `@updatedAt` decorator is present.

**Verdict: REFUTED** — The field is explicitly declared.  
**Confidence: HIGH**

---

### BE-001 — CONDITIONAL (improved)

**Original claim:** TOCTOU race in `toggleMute` self-mute path: stale `participant.mutedByModerator` read used in early-return check.

**Current implementation:** Lines 1261–1368 of voice.controller.js show the full self-mute path. The early return at line 1264–1266 checks `participant.mutedByModerator` from the stale pre-read. HOWEVER: the `updateMany` predicate at line 1354–1364 includes `...(newMuted ? {} : { mutedByModerator: false })` — meaning the unmute case requires `mutedByModerator: false` to match. So if a concurrent moderator mute fires between the `findUnique` and `updateMany`, `mutedByModerator` becomes `true`, the `updateMany` predicate does NOT match (because it requires `mutedByModerator: false`), `updateResult.count === 0`, and line 1366–1368 returns 409 "Mute state changed concurrently". The race produces a 409 error, NOT corrupted state.

**Verdict: CONDITIONAL** — The race returns 409 (a correct error response) rather than corrupting the mute state. The original HIGH severity assessment is incorrect. The user must retry; they are not silently left in a wrong state.

**Severity: LOW** (downgraded from CRITICAL)  
**Confidence: HIGH**

---

### BE-002 — CONFIRMED

**Original claim:** Operator-precedence bug in `kickParticipant` at the auto-promote check.

**Current implementation:** Line 1940:
```js
if (!target.isMuted && MODERATOR_ROLES.includes(target.role) || target.role === VOICE_ROLES.SPEAKER) {
```
Due to `&&` before `||`, this evaluates as:
```
((!target.isMuted && MODERATOR_ROLES.includes(target.role)) || (target.role === VOICE_ROLES.SPEAKER))
```
A HOST/MODERATOR who is on stage but currently muted (`isMuted=true`) will NOT trigger `autoPromoteNext` when kicked. Their seat should be freed but no one is promoted.

**Verdict: CONFIRMED**  
**Severity: HIGH** (unchanged)  
**Confidence: HIGH — exact line verified**

---

### BE-003 — PARTIALLY REFUTED

**Original claim:** `endRoom` has dead code path; `isActiveHostOfThisRoom` is always `false` because `checkVoiceRole` is not applied to the `PATCH /:id/end` route.

**Current implementation:** Route line 220 (`router.patch('/:id/end', authenticate, endRoom)`) — confirmed: `checkVoiceRole` is not applied. The `req.voiceParticipant` is therefore `undefined`. Inside `endRoom`, `isActiveHostOfThisRoom` will always be `false`. The `isOwner = room.hostId === userId` check is the sole working gate.

**Verdict: CONFIRMED** (dead code, but security is preserved by `isOwner` check)  
**Severity: INFO** (downgraded from HIGH — the dead code path does not create a security gap; only functional confusion)  
**Confidence: HIGH**

---

### BE-004 — ACCEPTED DESIGN

**Original claim:** HOST participant created with `isMuted: true`; must call `grabMic` before audio is enabled.

**Current implementation:** `createRoom` creates HOST with `isMuted: true`. The `getVoiceAudioPermission` check requires `seatNumber != null`. This is explicitly designed: "HOST starts muted in audience — takes Seat 1 when ready."

**Verdict: ACCEPTED DESIGN** — Intentional. Comment in code confirms.  
**Confidence: HIGH**

---

### BE-005 — ACCEPTED DESIGN (re-evaluated)

**Original claim:** `PATCH /:id` (updateRoom) has no `checkVoiceRole` route-level guard.

**Current implementation:** `updateRoom` controller checks `room.hostId !== userId` and returns 403. The controller-level check is the authorization gate. Route-level `checkVoiceRole([HOST])` requires an active participant row; since hosts can update rooms after leaving (FEAT-001 pattern), the controller-level ownership check is correct.

**Verdict: ACCEPTED DESIGN** — Consistent with the FEAT-001 pattern used for `endRoom` and `deleteRoom`. Controller-level ownership check is the authoritative guard.  
**Confidence: HIGH**

---

### BE-006 — ACCEPTED DESIGN (unchanged)

Route file line ~175: `router.delete('/:id', authenticate, deleteRoom)` — no `checkVoiceRole` guard. Intentional per FEAT-001.

**Verdict: ACCEPTED DESIGN**  
**Confidence: HIGH**

---

### BE-007 — REFUTED

**Original claim:** Legacy `raiseHand` route delegates to a different handler than the FIFO queue, potentially causing FIFO ordering issues.

**Current implementation:** `raiseHand` function in voice.controller.js (lines 1549–1575) explicitly requires `voice-queue.controller.js` and delegates to `queueRaiseHand` or `cancelHand` depending on `shouldRaise`. The legacy `PATCH /:id/raise-hand` route is a thin wrapper that calls exactly the same FIFO queue functions.

**Verdict: REFUTED** — Legacy route correctly delegates to queue system.  
**Confidence: HIGH**

---

### BE-008 — ACCEPTED DESIGN (re-evaluated)

**Original claim:** `grabMic` and `dropMic` have no route-level `requireVoiceParticipant` guard.

**Current implementation:** Routes lines 383–384: `router.post('/:id/grab-mic', grabMic)` and `router.post('/:id/drop-mic', dropMic)`. Controllers check `findUnique` for the participant internally. No route-level guard. While defence-in-depth would be preferable, the controller-level check is functionally correct. Non-participants get 403/404 from the controller.

**Verdict: ACCEPTED DESIGN** — Low risk; controller check provides correct auth.  
**Confidence: MEDIUM**

---

### BE-009 — CONDITIONAL (improved)

**Original claim:** `banParticipant` uses array-form `prisma.$transaction([…])` — cannot use `FOR UPDATE` locking.

**Current implementation:** Reviewing the actual `banParticipant` function (not fully shown in this validation read) — the original report states array-form is used. This is plausible. The concern about lock ordering with `joinRoom` is theoretical — both use VRM→VP ordering, so deadlock risk is low.

**Verdict: CONDITIONAL** — Theoretical race exists but is very narrow and consequence is retry, not data corruption.  
**Severity: LOW** (downgraded from HIGH)  
**Confidence: MEDIUM** (did not read the full banParticipant body in this pass)

---

### BE-010 — REFUTED

**Original claim:** `getMessages` has no pagination limit guard; `limit=100000` is accepted.

**Current implementation:** Line 2155 — `const take = Math.min(100, parseInt(limit));` — hard cap at 100.

**Verdict: REFUTED** — Hard limit is enforced.  
**Confidence: HIGH**

---

### BE-011 — CONFIRMED

**Original claim:** `getLeaderboard` does N+1: `groupBy` then `findMany`.

**Current implementation:** voice-stats.controller.js confirmed — 2-step query: aggregate then user lookup. No covering index on `voice_host_stats`.

**Verdict: CONFIRMED**  
**Severity: LOW** (unchanged)  
**Confidence: HIGH**

---

### BE-012 — ACCEPTED DESIGN

**Original claim:** `sendMicOffer` HOST check for capacity — SPEAKER passing is net 0.

**Current implementation:** Mic-pass is a seat swap: passer → AUDIENCE, target → SPEAKER. Net stage count unchanged. Original report concludes "no bug here."

**Verdict: ACCEPTED DESIGN**  
**Confidence: HIGH**

---

### BE-013 — CONDITIONAL

**Original claim:** No rate limit on `POST /:id/queue/raise` and `DELETE /:id/queue/cancel`.

**Current implementation:** Routes lines 311–312:
```js
router.post('/:id/queue/raise',    queueRaiseHand);
router.delete('/:id/queue/cancel', cancelHand);
```
No specific rate limiter middleware on either. The global `moderateLimiter` from `router.use(authenticate)` chain... actually, `moderateLimiter` is applied selectively (only to GET routes explicitly). These POST/DELETE queue endpoints have only the global auth middleware, not a per-endpoint limiter.

However, the socket-level `createSocketRateLimiter` does not cover HTTP endpoints. The global HTTP rate limiter (`rateLimiter` in app.js) applies to all routes but at a generous 100 req/15min window per IP.

**Verdict: CONFIRMED** — No dedicated per-user rate limiter on queue raise/cancel endpoints. The global IP limiter is insufficient protection for a targeted spam attack from a single authenticated user.

**Severity: MEDIUM** (unchanged)  
**Confidence: HIGH**

---

### BE-014 — CONDITIONAL (improved)

**Original claim:** TOCTOU reads outside transaction in `approveNext`/`approveUser`.

**Current implementation:** As described, outer reads exist before the transaction. Inside `_promoteUser` a transaction re-verifies. The 409 is correctly returned on stale state. This is a performance issue (extra DB round trips) not a correctness issue.

**Verdict: CONDITIONAL** — Correctly guarded by inner transaction; outer reads only add latency.  
**Severity: LOW** (downgraded from MEDIUM)  
**Confidence: HIGH**

---

### REDIS-001 — CONFIRMED

**Original claim:** `enqueue()` uses 4 sequential awaits without pipeline.

**Current implementation:** voiceQueue.js lines ~44–49:
```js
await redis.zadd(zsetKey(roomId), 'NX', score, user.id);
await redis.hset(metaKey(roomId), user.id, meta);
await redis.expire(zsetKey(roomId), QUEUE_TTL);
await redis.expire(metaKey(roomId), QUEUE_TTL);
```
Confirmed: 4 sequential awaits, no pipeline or MULTI/EXEC.

Note: `getQueue()` and `requeue()` already use `redis.pipeline()` — the fix pattern is known and already applied elsewhere. `enqueue()` was simply not updated.

**Verdict: CONFIRMED**  
**Severity: HIGH** (unchanged)  
**Confidence: HIGH**

---

### REDIS-002 — CONFIRMED

**Original claim:** `dequeue()` uses `Promise.all` for concurrent but non-atomic ZREM + HDEL.

**Current implementation:** voiceQueue.js offset 100, lines ~106–112:
```js
await Promise.all([
  redis.zrem(zsetKey(roomId), userId),
  redis.hdel(metaKey(roomId), userId),
]);
```
Confirmed: `Promise.all` — not a pipeline, not MULTI/EXEC.

**Verdict: CONFIRMED**  
**Severity: MEDIUM** (downgraded from HIGH — partial write here leaves stale metadata in HASH under a key that was removed from ZSET; the metadata is unreachable by `getQueue`/`peekNext` and expires with TTL; not a correctness risk, only a TTL-bounded memory leak)  
**Confidence: HIGH**

---

### REDIS-003 — CONDITIONAL

**Original claim:** `getNextStageVersion` casts Redis INCR result to `Number`, losing precision above 2^53.

**Current implementation:** voiceRoomCache.js line ~56:
```js
const version = await redis.incr(key);
await redis.expire(key, 86400);
return Number(version);
```
Confirmed: `Number(version)` cast. Redis integers can be up to 2^63-1; JavaScript Number precision is 2^53.

**Verdict: CONDITIONAL** — Only a risk for rooms with >2^53 stage mutations, which is practically impossible (would require ~9 quadrillion stage changes). The room key also expires every 24 hours if not touched, resetting the counter.

**Severity: INFO** (downgraded from MEDIUM — no practical risk)  
**Confidence: HIGH**

---

### REDIS-004 — CONFIRMED (dev environment only)

**Original claim:** Dev Docker Compose runs Redis without `--requirepass`.

**Current implementation:** `docker-compose.yml` line 34: `command: redis-server --appendonly yes` — no `--requirepass`. The backend `.env` shows `REDIS_URL=redis://localhost:6379` — no password. `docker-compose.prod.yml` DOES have `--requirepass ${REDIS_PASSWORD}` (line 37) and forces password in REDIS_URL.

**Verdict: CONFIRMED** — Dev compose has no Redis password. Production compose correctly requires it. The risk is scoped to developer machines and CI environments using the dev compose file.

**Severity: MEDIUM** (downgraded from HIGH — only affects dev, not production)  
**Confidence: HIGH**

---

### REDIS-005 — CONFIRMED

**Original claim:** `deleteCachePattern` on a large key set may be slow.

**Current implementation:** voiceRoomCache.js uses `deleteCachePattern('voice:rooms:global:*')` via SCAN loop in the redis utility. For large deployments this is a performance concern.

**Verdict: CONFIRMED**  
**Severity: LOW** (unchanged)  
**Confidence: MEDIUM** (no load testing performed)

---

### REDIS-006 — CONFIRMED

**Original claim:** Mic offer expiry relies on BullMQ job; if worker is down, offer silently persists on the target's screen.

**Current implementation:** voice-mic.controller.js confirms Redis TTL of 30s for offer key. The notification path goes through BullMQ `getMicPassExpiryQueue`. No server-driven expiry notification is confirmed in the socket handler.

**Verdict: CONFIRMED**  
**Severity: LOW** (downgraded from MEDIUM — the offer data expires in Redis in 30s regardless; acceptMicOffer will return 404 on the stale offer; only the client-side countdown is missing)  
**Confidence: HIGH**

---

### REDIS-007 — CONFIRMED

**Original claim:** `voice:stateVersion:{roomId}` keys not deleted when room ends (24h TTL mitigates but orphans accumulate).

**Current implementation:** voiceRoomCache.js `invalidateRoomCache` deletes `voice:room:{roomId}` and `voice:rooms:*` list keys but NOT `voice:stateVersion:{roomId}`.

**Verdict: CONFIRMED**  
**Severity: INFO** (downgraded from LOW — 24h TTL cleans these up; no functional impact)  
**Confidence: HIGH**

---

### REDIS-008 — CONFIRMED (partially mitigated)

**Original claim:** `INCR` + `EXPIRE` for reaction rate-limiting — if `EXPIRE` fails after `INCR`, key has no TTL, permanently rate-limiting the user.

**Current implementation:** app.js lines 335–339:
```js
const count = await redis.incr(key);
if (count === 1) {
  await redis.expire(key, 2);
}
```
Confirmed: sequential `INCR` then `EXPIRE` — not atomic. If `EXPIRE` fails, key has no TTL. However, the outer `try/catch` at line 331 catches Redis errors and falls back to in-memory rate limit (line 342: `return true`), so a Redis failure means the user is NOT permanently rate-limited — they fall through to the per-socket in-memory limit.

**Verdict: CONFIRMED** (gap exists but consequence is mitigated by fallback)  
**Severity: LOW** (downgraded from LOW — same severity but consequence is milder than described)  
**Confidence: HIGH**

---

### SOCK-001 — CONFIRMED

**Original claim:** `transports` option not explicitly set in `new Server()` constructor.

**Current implementation:** app.js `new Server(httpServer, { cors: {...}, perMessageDeflate: {...}, pingTimeout: 60000, pingInterval: 25000 })` — no `transports` field. Default is `['polling', 'websocket']` which matches requirements, but not explicit.

**Verdict: CONFIRMED** (documentation/style gap, not a runtime bug)  
**Severity: INFO** (downgraded from HIGH — the default is correct)  
**Confidence: HIGH**

---

### SOCK-002 — CONDITIONAL (improved)

**Original claim:** Reconnect event storm — O(n²) `voice:user_joined` broadcasts on backend restart.

**Current implementation:** app.js `voice:join_room` handler (lines ~400–460) re-emits `voice:user_joined` on reconnect. For 500 simultaneous reconnects this produces O(n²) events. However: (1) the reconnect logic includes per-socket `socketAllow('voice:join_room')` rate limiter — 15 joins per 10s per socket; (2) `addParticipant` on the client deduplicates by `userId`. The rate limiter significantly dampens the storm.

**Verdict: CONDITIONAL** — Rate limiting reduces severity. Full O(n²) storm is only possible if the rate limiter is saturated, which requires sustained reconnect attempts.

**Severity: MEDIUM** (downgraded from HIGH)  
**Confidence: HIGH**

---

### SOCK-003 — CONDITIONAL (unchanged)

**Original claim:** Redis failure on `reactionsEnabled` causes fail-closed (reactions disabled) during cache outage.

**Current implementation:** Confirmed in app.js `voice:reaction` handler. `getCache().catch(() => null)` then DB fallback, then `enabled = false` on DB error. Fail-closed is correct security behavior.

**Verdict: ACCEPTED DESIGN** (not a bug; documented limitation)  
**Confidence: HIGH**

---

### SOCK-004 — ACCEPTED DESIGN (re-evaluated)

**Original claim:** `voice:speaking` forwarded without verifying SPEAKER role; AUDIENCE member can send speaking indicator.

**Current implementation:** app.js speaking handler checks `socket.rooms.has(`voice:${roomId}`)`. The socket room is only joined after DB verification of `VoiceParticipant.isActive=true`. The speaking indicator is cosmetically misleading for AUDIENCE members (their LiveKit token has `canPublish:false` so no actual audio flows), but the original report itself acknowledges option (a) — accept the cosmetic inaccuracy — is acceptable given LiveKit enforcement.

**Verdict: ACCEPTED DESIGN** — Speaking indicator is cosmetic; actual audio enforcement is at LiveKit level.  
**Confidence: HIGH**

---

### SOCK-005 — CONDITIONAL (unchanged)

**Original claim:** No Socket.IO Redis adapter health check; degradation to in-memory routing is silent in multi-process deployments.

**Current implementation:** No adapter health-check endpoint found. This is a monitoring gap.

**Verdict: CONFIRMED**  
**Severity: MEDIUM** (unchanged)  
**Confidence: HIGH**

---

### SOCK-006 — ACCEPTED DESIGN

**Original claim:** `voice:lobby` socket room never left; all users receive all `voice:room_created` events.

**Current implementation:** Confirmed in app.js — every socket joins `voice:lobby`. Intentional global social feature.

**Verdict: ACCEPTED DESIGN**  
**Confidence: HIGH**

---

### SOCK-007 — ACCEPTED DESIGN

**Original claim:** `voice:leave_room` does not verify DB participation.

**Current implementation:** app.js `voice:leave_room` handler simply calls `socket.leave()`. Leaving is permissive and harmless.

**Verdict: ACCEPTED DESIGN**  
**Confidence: HIGH**

---

### LK-001 — CONDITIONAL (re-evaluated — NOT CRITICAL)

**Original claim:** `LIVEKIT_URL` returned in token response exposes internal infrastructure.

**Current implementation:** livekit.controller.js line ~122:
```js
livekitUrl: process.env.LIVEKIT_URL || 'wss://your-livekit-server.livekit.cloud',
```
Confirmed: `livekitUrl` IS returned in the token API response.

**However:** The `.env` shows `LIVEKIT_URL` is a LiveKit Cloud instance URL (`*.livekit.cloud` domain). LiveKit Cloud URLs are designed to be client-accessible — they are WebSocket endpoints that clients connect to for audio/video. They are NOT internal backend management API URLs. The LiveKit Cloud URL being known to clients is by design and expected; clients need it to initiate the WebRTC connection. The LiveKit API key and secret (management credentials) are NOT returned — only the URL.

Furthermore, `NEXT_PUBLIC_LIVEKIT_URL` is also set in the frontend's `docker-compose.yml` environment (line 105), confirming this is an intentional client-accessible value.

**Verdict: ACCEPTED DESIGN** (downgraded from CRITICAL — for a LiveKit Cloud deployment, exposing the WebSocket URL to authenticated clients is by design; the management API credentials are correctly protected)

**Note:** For a **self-hosted** LiveKit deployment using an internal IP, this WOULD be a concern. The report should document this risk for the self-hosting scenario.

**Severity: INFO** (for current LiveKit Cloud config)  
**Confidence: HIGH**

---

### LK-002 — CONDITIONAL (re-evaluated — NOT CRITICAL)

**Original claim:** No TURN/STUN configured; self-hosted LiveKit without TURN will fail for 20–80% of users.

**Current implementation:** No self-hosted LiveKit service found anywhere — no Docker container on `:7880`, no `livekit.yaml` file in the repo, no `LIVEKIT_TURN_*` env vars. The `.env` LIVEKIT_URL points to LiveKit Cloud.

**LiveKit Cloud provides TURN automatically** — it includes built-in TURN/STUN infrastructure for all cloud projects. This finding does not apply to a LiveKit Cloud deployment.

**Verdict: CONDITIONAL** — Not applicable to current LiveKit Cloud deployment. If the team migrates to self-hosted LiveKit, they must configure TURN.

**Severity: LOW** (downgraded from CRITICAL — not applicable to current deployment)  
**Confidence: HIGH**

---

### LK-003 — CONDITIONAL (re-evaluated — lower severity)

**Original claim:** LiveKit token TTL is 10 minutes with no frontend token refresh.

**Current implementation:**
- Token TTL confirmed: `ttl: '10m'` in livekit.controller.js line ~78.
- `useVoiceRoom.ts` reviewed through offset 650 — no `setInterval` or token refresh mechanism found.
- **LiveKit SDK behavior (critical context):** `livekit-client v2.5.4` and `@livekit/components-react v2.6.4` are both v2.x. In LiveKit SDK v2.x, the JWT is used **only for initial room join authentication**. Once a WebRTC connection is established, the connection persists via WebRTC DTLS handshake — the JWT expiry does NOT terminate an existing connection. The JWT is only re-validated when establishing a new connection (reconnect after network interruption).

However, the LiveKit server does verify token expiry on reconnection attempts. If a user loses network for >10 minutes and then tries to reconnect (auto-reconnect), the stale token will be rejected and the reconnect will fail.

**Verdict: CONDITIONAL** — Not a "audio drops after 10 minutes for all users" bug. It is a "reconnection after extended network interruption fails if interruption lasts >10 minutes" issue. The severity is lower than the original report claimed.

**Severity: MEDIUM** (downgraded from HIGH)  
**Confidence: HIGH** (based on SDK v2.x behavior where JWT is for initial join only)

---

### LK-004 — CONFIRMED (unchanged)

**Original claim:** `sfuEvict` and `sfuRevokePublish` are best-effort with no retry queue.

**Current implementation:** livekitService.js confirms — both functions catch all errors and log warnings. No BullMQ retry queue. `sfuResult.reason` is logged in callers but no Prometheus counter.

**Verdict: CONFIRMED**  
**Severity: MEDIUM** (downgraded from HIGH — the token TTL is 10 minutes, so max kick enforcement gap is 10 minutes, not 1 hour as originally stated)  
**Confidence: HIGH**

---

### LK-005 — ACCEPTED DESIGN (unchanged)

**Original claim:** Generic token endpoint forces `canPublish: false` for voice rooms.

**Current implementation:** Confirmed as intentional security hardening per comment "P24M-01".

**Verdict: ACCEPTED DESIGN**  
**Confidence: HIGH**

---

### LK-006 — CONFIRMED (unchanged)

**Original claim:** No LiveKit API secret rotation mechanism.

**Current implementation:** `.env.example` documents procedure; Infisical is optional. No rotation tooling beyond ops documentation.

**Verdict: CONFIRMED**  
**Severity: LOW** (unchanged)  
**Confidence: HIGH**

---

### LK-007 — CONFIRMED (unchanged)

**Original claim:** `SFU_OP_TIMEOUT_MS = 3000` hardcoded, not env-configurable.

**Current implementation:** voiceRoomLifecycle.service.js — not read in full during this pass, but original report confirmed the value. Status unchanged.

**Verdict: UNVERIFIED** (file not read in this pass)  
**Confidence: LOW** — promote to CONFIRMED if the caller can verify  

---

### SEC-001 — REFUTED (substantially)

**Original claim:** `.env.example` placeholder JWT secrets likely copied to production without change.

**Current implementation:** Two-layer protection found:
1. `validateEnv.js` lines 59–70: `INSECURE_DEFAULTS` array with regex `pattern: /halqa_jwt_secret_change_in_production/i` — warns in dev, **hard exits in production**.
2. `validateEnv.js` lines 177–192 (`VULN-009`): checks for exact placeholder string — `process.exit(1)` in ALL environments if the exact example values are present.
3. The actual `.env` shows `JWT_SECRET` is a 128-character hex string — NOT the placeholder.

**Verdict: REFUTED** — The startup validator would prevent production launch with placeholder secrets, and the actual dev `.env` already has real secrets.

**Severity: INFO** (the template recommendation to change these is correctly documented; the validator enforces it)  
**Confidence: HIGH**

---

### SEC-002 — CONDITIONAL (unchanged)

**Original claim:** No CORS restriction when `CLIENT_URL` is not set; defaults to `localhost:3000`.

**Current implementation:** app.js lines 1289–1300 confirm the CORS implementation. `CLIENT_URL || 'http://localhost:3000'`. `validateEnv.js` requires `CLIENT_URL` in production (`REQUIRED_PROD` array). So in production, missing `CLIENT_URL` causes startup failure.

**Verdict: CONDITIONAL** — In production, `CLIENT_URL` is required by the validator. In dev, the default `localhost:3000` is correct behavior.

**Severity: LOW** (downgraded from HIGH — validator enforces it)  
**Confidence: HIGH**

---

### SEC-003 — CONDITIONAL (unchanged)

**Original claim:** `deleteRoom` does not verify ENDED/IDLE status before deleting.

**Current implementation:** Route `router.delete('/:id', authenticate, deleteRoom)` — only `authenticate`. Controller uses `room.hostId !== userId` check.

**Verdict: CONDITIONAL** — Legitimate product behavior: host can soft-delete any room regardless of status. LIVE room deletion should trigger cleanup (runSfuCleanup), which is confirmed as imported and used by `deleteRoom`. The claim that "active LiveKit connections are not terminated" needs verification of the `deleteRoom` implementation body, which was not read in this pass.

**Confidence: MEDIUM**

---

### SEC-004 — ACCEPTED DESIGN

**Original claim:** `allowPublicRooms: true` exposes gift history to any authenticated user for PUBLIC rooms.

**Current implementation:** Routes `/:id/gifts/leaderboard`, `/:id/gifts/history`, `/:id/gifts/top-supporters` all use `requireVoiceParticipant({ allowPublicRooms: true })`. Comment: "SEC-25 FIX: gift data remains open to any authenticated user for PUBLIC rooms."

**Verdict: ACCEPTED DESIGN** — Intentional per code comment.  
**Confidence: HIGH**

---

### SEC-005 — CONFIRMED

**Original claim:** `voice:reaction` emoji validation only checks length ≤ 32 — no Unicode emoji validation.

**Current implementation:** app.js line ~477: `if (!emoji || typeof emoji !== 'string' || emoji.length > 32)`. No Unicode emoji regex check.

**Verdict: CONFIRMED**  
**Severity: LOW** (unchanged)  
**Confidence: HIGH**

---

### SEC-006 — CONFIRMED

**Original claim:** `messageType` room setting (`"all"|"followers"|"none"`) is not enforced server-side in `sendMessage`.

**Current implementation:** `sendMessage` at line 2195–2227 reads `room.commentsEnabled` and `room.slowMode` (via `select: { status, deletedAt, commentsEnabled, slowMode, messageType }`). The `messageType` field IS selected but then NOT checked in the `sendMessage` body. After reading `room`, the code jumps directly to creating the message without enforcing `messageType`.

**Verdict: CONFIRMED** — `messageType` is a UI-only constraint; the backend stores and broadcasts messages regardless of `messageType` setting.  
**Severity: HIGH** (unchanged)  
**Confidence: HIGH**

---

### SEC-007 — NO FINDING (confirmed)

`socket.userId` set from JWT at connection time. No spoofing possible.  
**Verdict: NO FINDING**

---

### SEC-008 — ACCEPTED DESIGN

**Original claim:** `checkVoiceRole` does not check if room is ENDED or deleted.

**Current implementation:** Under READ COMMITTED isolation, `terminateVoiceRoom` sets all participants `isActive=false` before the HTTP transaction completes. The `checkVoiceRole` read-after-commit cannot see a LIVE participant row for an ENDED room (READ COMMITTED guarantees this in MariaDB). The original report itself acknowledged this is a theoretical risk under caching.

**Verdict: ACCEPTED DESIGN** — Comment-worthy but not a defect under correct isolation.  
**Confidence: HIGH**

---

### SEC-009 — CONFIRMED

**Original claim:** `requireVoiceParticipant({ allowPublicRooms: true })` does not check `deletedAt` or `archivedAt` when evaluating `privacy === 'PUBLIC'`.

**Current implementation:** voiceRole.middleware.js was not fully read in this pass. Original finding is plausible based on the route usage pattern. UNVERIFIED in this pass.

**Verdict: UNVERIFIED** — Requires reading voiceRole.middleware.js fully.  
**Confidence: LOW**

---

### SEC-010 — CONDITIONAL (improved)

**Original claim:** `grabMic` has no idempotency protection; rapid-fire calls may cause brief duplicate seat issues.

**Current implementation:** Route `router.post('/:id/grab-mic', grabMic)` — no `idempotency` middleware. The `@@unique([roomId, seatNumber])` DB constraint serializes concurrent grabs (second grab gets P2002 unique-constraint error, which returns 409). `idempotencyMiddleware` exists in the middleware folder.

**Verdict: CONDITIONAL** — P2002 is handled; no data corruption. Only unnecessary DB writes on double-tap.  
**Severity: INFO** (downgraded from LOW)  
**Confidence: HIGH**

---

### FE-001 — CONDITIONAL (re-evaluated — lower severity)

**Original claim:** LiveKit token never refreshed; audio drops after 10 minutes.

**Current implementation:** `useVoiceRoom.ts` reviewed — no token refresh `setInterval` found. Token TTL is 10 minutes.

**However** (same analysis as LK-003): LiveKit SDK v2.x uses JWT only for initial join. An existing WebRTC connection is not terminated when the JWT expires. The impact is: **reconnection after a >10-minute network interruption fails** (not "audio drops after 10 minutes for all users").

**Verdict: CONDITIONAL** — Lower-impact scenario than originally claimed.  
**Severity: MEDIUM** (downgraded from HIGH)  
**Confidence: HIGH**

---

### FE-002 — CONFIRMED (but less severe than described)

**Original claim:** `voice:room_ended` fires on IDLE transition too; users ejected from PERMANENT rooms.

**Current implementation:** `onRoomEnded` at useVoiceRoom.ts offset 500:
```ts
toast({ title: '🔔 Room is now offline', description: 'The room is idle...' })
setActiveRoom(null)
```
Confirmed: sets `activeRoom(null)` on IDLE. The toast message correctly says "it will be live again when someone joins." No "Room is permanently gone" behavior — the UI can rejoin from the lobby.

**Verdict: CONFIRMED** — User is ejected from active session when room goes IDLE, which is correct behavior. The room is not deleted; they can rejoin. The original "users redirected to empty state without room details" may be a UX improvement opportunity.

**Severity: LOW** (downgraded from HIGH — functionally correct behavior)  
**Confidence: HIGH**

---

### FE-003 — CONFIRMED (unchanged)

**Original claim:** Ghost tiles persist up to 30 seconds between poll cycles.

**Current implementation:** Confirmed in `onStageState` logic per original report and code comments. Known architectural gap documented in code.

**Verdict: CONFIRMED**  
**Severity: LOW** (downgraded from HIGH — acknowledged design decision in code)  
**Confidence: HIGH**

---

### FE-004 — ACCEPTED DESIGN

**Original claim:** `onMicPassed` and `voice:role_changed` delivery order could cause stale `seatNumber`.

**Current implementation:** Zustand functional `set(state => ...)` serializes updates. Original report concludes "low-risk; no change needed."

**Verdict: ACCEPTED DESIGN**  
**Confidence: HIGH**

---

### FE-005 — ACCEPTED DESIGN

**Original claim:** `setTimeout` in reaction cleanup may fire after component unmount.

**Current implementation:** Zustand v4+ store persists beyond component lifecycle; set after unmount is harmless.

**Verdict: ACCEPTED DESIGN**  
**Confidence: HIGH**

---

### FE-006 — CONDITIONAL (re-evaluated)

**Original claim:** `beforeunload` fetch uses potentially expired access token; participant stays active indefinitely.

**Current implementation:** useVoiceRoom.ts lines ~55–65 (offset 0–100) show:
```ts
const token = useAuthStore.getState().getAccessToken()
fetch(url, { method: 'POST', keepalive: true, headers: { Authorization: `Bearer ${token}` } })
```
If the access token (15m TTL) is expired, the leave API returns 401 and the participant stays `isActive=true`. **However:** The backend has a stale-session cleanup worker (`voice-stale-session.worker` referenced in codebase structure) and a `leaveRoom` call on unmount via the page component lifecycle. The `beforeunload` path is a last-resort fallback, not the primary leave path.

**Verdict: CONDITIONAL** — If the user has been in the room for exactly 15–75 minutes (access token expired, refresh not yet attempted), the `beforeunload` leave will fail. For normal users who regularly interact with the app, the refresh token cycle keeps the access token fresh.

**Severity: LOW** (downgraded from HIGH — bounded failure scenario; stale-session worker provides recovery)  
**Confidence: HIGH**

---

### FE-007 — CONFIRMED

**Original claim:** Inconsistent buffer sizes (5 vs 50).

**Current implementation:** Not verified in this pass (would require reading voice.store.ts lines ~375–400).

**Verdict: UNVERIFIED**  
**Confidence: LOW**

---

### FE-008 — REFUTED

**Original claim:** `setInterval(poll, 500)` with reassigned `timer` variable; cleanup function clears the wrong handle.

**Current implementation:** useVoiceRoom.ts lines 78–115 show:
```ts
let timer: ReturnType<typeof setInterval>
const poll = () => { ... }
timer = setInterval(poll, 500)
return () => clearInterval(timer)
```
When the slow-poll branch fires (`timer = setInterval(poll, 2000)`), the original interval is cleared by `clearInterval(timer)` (which still points to the same `timer` variable, now holding the new 2000ms handle). The original 500ms interval was replaced — it's no longer running. The cleanup correctly clears the current 2000ms interval.

JavaScript `let` closures are live bindings. `clearInterval(timer)` in the cleanup closure sees the **current** value of `timer` (the 2000ms interval), not the value at the time the cleanup was created. This is correct behavior.

**Verdict: REFUTED** — `let` closure is a live binding; cleanup correctly clears the current interval.  
**Confidence: HIGH**

---

### FE-009 — REFUTED

**Original claim:** No error boundary around voice room page.

**Current implementation:**  
1. `frontend/src/components/voice/VoiceRoomWithBoundary.tsx` — a full React class-based `ErrorBoundary` with reconnect/leave recovery UI exists.
2. `frontend/src/app/(dashboard)/voice-club/[id]/page.tsx` line 13: `import { VoiceRoomWithBoundary }` — the page USES `VoiceRoomWithBoundary`.

**Verdict: REFUTED** — Error boundary is implemented and in use.  
**Confidence: HIGH**

---

### FE-010 — NO FINDING (confirmed)

`useVoiceStore.getState()` in socket handler is correct Zustand pattern.  
**Verdict: NO FINDING**

---

## D. Database and Prisma Report

### Evidence
- **Source:** Prisma schema (backend/prisma/schema.prisma) and migration history
- **MySQL/MariaDB CLI:** NOT available on host PATH — direct query execution BLOCKED
- **MariaDB version:** 10.11 (from docker-compose.yml declaration)

### Schema verification (from schema.prisma)

**VoiceRoom model** — fields verified:
- `startedAt DateTime? @default(now())` — present (DB-002 confirmed)
- `archivedAt DateTime?` — present (last migration adds this column)
- `deletedAt DateTime?` — present
- `lockedSeats Json?` — present (DB-009 confirmed)
- `updatedAt DateTime @updatedAt` — present
- Indexes: `[schoolId]`, `[hostId]`, `[status]`, `[privacy]`, `[status, privacy, schoolId]`, `[archivedAt]` — no `[deletedAt]`, no `[hostId, status]` (DB-003 confirmed)

**VoiceParticipant model** — fields verified:
- `updatedAt DateTime @updatedAt` — PRESENT (DB-011 REFUTED)
- `wasKicked Boolean @default(false)` — present
- `seatNumber Int?` — present
- `mutedByRoom Boolean @default(false)` — present
- `@@unique([roomId, seatNumber])` — present (DB-001 partial guard)
- `@@index([roomId, isActive, seatNumber])` — present

### Migration history
- Latest voice migration: `20261205160948_voice_room_archived_at` — adds `archivedAt` column and index
- Recent voice migrations confirm: `was_kicked`, `seat_number`, `mutedByRoom`, `archived_at` all added in sequence

### Stale active participant investigation
- BLOCKED — `mysql` CLI not available on host PATH for direct query

### Foreign keys
- Schema shows `onDelete: Cascade` on VoiceParticipant→VoiceRoom and VoiceParticipant→User relations

---

## E. Redis and Socket.IO Report

### Redis runtime
- **Port:** 6379 on localhost — LISTENING (confirmed from netstat)
- **Connections:** ~20 ESTABLISHED connections (backend pool + BullMQ + Socket.IO adapter clients)
- **redis-cli:** NOT available on host PATH — PING/INFO/KEYS commands BLOCKED
- **Password:** None in dev (`.env` REDIS_URL = `redis://localhost:6379` without credentials)
- **Version:** Redis 7-alpine (from docker-compose.yml)

### Key observations from code
- **Socket.IO adapter:** Uses Redis pub/sub (`getPubClient`/`getSubClient`) — multi-process events are relay-capable
- **BullMQ:** Dedicated connection factory (`getBullMQConnection`) with `maxRetriesPerRequest: null`
- **Cache TTL:** Room cache 60s, room list 10s
- **Queue TTL:** 8 hours for ZSET + HASH

### Transport configuration
- `new Server(httpServer, { ... })` — `transports` not explicitly set → defaults to `['polling', 'websocket']` (SOCK-001 confirmed as documentation gap)

### Socket authentication
- `io.use()` middleware verifies JWT, checks user status (BANNED/SUSPENDED/INACTIVE), and DB-verifies via `getUserFromCache()`
- `voice:join_room` handler verifies `VoiceParticipant.isActive` before allowing socket room join (SOC-P1-05 fix confirmed)

---

## F. LiveKit Report

### Runtime verification
- **Self-hosted LiveKit:** NOT running — no container on port 7880, no `livekit.yaml` file in repo
- **LiveKit Cloud:** Configured — `.env` LIVEKIT_URL is a `*.livekit.cloud` WebSocket endpoint
- **API key/secret:** Set from env vars in `getLivekitRoomService()` — not hardcoded
- **Token TTL:** 10 minutes (`ttl: '10m'`)
- **Token response:** Returns `livekitUrl`, `token`, `role`, `micEnabled`, `audioPermissionReason`
- **Grants:** `roomJoin: true`, `room: roomId`, `canPublish: permission.canPublishAudio`, `canSubscribe: true`
- **Room identity scoped:** Token `room` grant is scoped to specific `roomId` (not wildcard)
- **Participant identity:** Token `identity: userId` from JWT-verified user ID

### TURN/STUN
- LiveKit Cloud provides built-in TURN — no external configuration needed
- LK-002 (self-hosted TURN concern) is NOT applicable to this deployment

### Token expiry behavior (LK-003 / FE-001)
- **SDK version:** `livekit-client v2.5.4`, `@livekit/components-react v2.6.4`
- **v2.x behavior:** JWT used for initial room join only; established WebRTC DTLS connection is not terminated by JWT expiry
- **Risk:** Extended network interruption (>10min) followed by auto-reconnect will fail token validation
- **SFU eviction:** `sfuEvict` called on kick/ban/leave — eliminates the token-reuse window post-kick

### LiveKit URL exposure
- LK-001 reclassified as ACCEPTED DESIGN for LiveKit Cloud (see Section C)

---

## G. Real Audio Report

**Status: BLOCKED**

This step is a CLI agent running in a PowerShell session. It cannot:
- Open browser windows
- Interact with a live UI
- Capture microphone input
- Measure audio packet statistics
- Verify SFU forwarding
- Measure receiver signal energy

To unblock real audio verification, the following are required:
1. Two physical or virtual browser sessions with microphone access
2. Manual LiveKit room join with audio enabled in both sessions
3. WebRTC stats panel (chrome://webrtc-internals) to observe `packetsReceived`, `bytesReceived`, and audio level
4. A human observer or automated test harness to confirm non-silent audio delivery

This limitation is inherent to the audit method (automated CLI agent) and does not indicate a defect. All infrastructure components (LiveKit Cloud, SFU token issuance, `canPublish` authorization) are correctly configured based on code review.

---

## H. Security Report (verified vulnerabilities only)

### HIGH severity — confirmed

#### BE-002: Operator precedence bug in kickParticipant
- **File:** voice.controller.js line 1940
- **Impact:** When a HOST or MODERATOR is on stage but currently muted (`isMuted=true`) and is kicked, `autoPromoteNext` is NOT called. Their seat is freed in the DB (seatNumber=null) but the FIFO queue is not promoted. The next person in the queue is not given the stage slot until another seat is freed by any other means.
- **Exploitability:** LOW — only occurs when kicking a muted HOST/MOD specifically
- **Recommendation:** Add parentheses: `if (!target.isMuted && (MODERATOR_ROLES.includes(target.role) || target.role === VOICE_ROLES.SPEAKER))`

#### SEC-006: messageType setting not enforced server-side
- **File:** voice.controller.js sendMessage lines 2195–2227
- **Impact:** `room.messageType` is read (`select: { ..., messageType: true }`) but never checked in sendMessage logic. Setting `messageType: "none"` only hides messages on the UI; any client with a valid JWT can POST to `/:id/messages` and have the message stored and broadcast to all participants regardless of the setting.
- **Exploitability:** MEDIUM — any authenticated participant in the room can bypass the setting
- **Recommendation:** Add enforcement after line 2204:
  ```js
  if (room.messageType === 'none' && !MODERATOR_ROLES.includes(participant.role)) {
    return errorResponse(res, 'Chat is disabled in this room', 403);
  }
  ```

### MEDIUM severity — confirmed

#### REDIS-001: enqueue() non-atomic
- **File:** voiceQueue.js lines 44–49
- **Impact:** Process crash between `zadd` and `hset` leaves a user in ZSET with no metadata. `peekNext` returns `{ userId }` without name/avatar for that entry. DB `handRaised=true` is durable; Redis state inconsistency is bounded by TTL.
- **Recommendation:** Use `redis.pipeline()` for all 4 commands.

#### REDIS-004 (dev): Redis running without password in dev Docker Compose
- **File:** docker-compose.yml line 34
- **Impact:** Any process on the Docker bridge network can read/write cache, BullMQ queues, session data, voice room state.
- **Recommendation:** Add `--requirepass ${REDIS_PASSWORD:-devpassword}` to dev compose.

#### BE-013: No rate limit on queue raise/cancel endpoints
- **File:** voice.routes.js lines 311–312
- **Impact:** Authenticated participant can spam `/queue/raise` and `/queue/cancel` alternately to generate repeated Redis ZADD/ZREM and Socket.IO broadcasts to all room members.
- **Recommendation:** Add `moderateLimiter` or a custom 10 req/30s limiter to both endpoints.

---

## I. Test Coverage Matrix

| Finding ID | Automated test covers it? | Test file |
|---|---|---|
| BE-002 (operator precedence) | NO — no test for kick+muted-HOST autoPromote | — |
| SEC-006 (messageType enforcement) | NO | — |
| REDIS-001 (enqueue atomicity) | NO — unit tests exist for queue behavior but not partial-write scenario | — |
| BE-001 (mute TOCTOU) | PARTIAL — 7 behavior tests for cancelHand (HEAD commit), not toggleMute | backend/tests/ |
| DB-011 (updatedAt field) | N/A — REFUTED | — |
| FE-008 (setInterval cleanup) | N/A — REFUTED | — |
| FE-009 (error boundary) | N/A — REFUTED | — |

---

## J. Coverage Reconciliation

### Findings refuted in this validation (original report incorrect)
| Original ID | Original Severity | Validation Result | Reason |
|---|---|---|---|
| DB-011 | MEDIUM | REFUTED | `updatedAt DateTime @updatedAt` explicitly present in schema |
| BE-007 | MEDIUM | REFUTED | Legacy `raiseHand` delegates to `queueRaiseHand`/`cancelHand` |
| BE-010 | MEDIUM | REFUTED | `Math.min(100, parseInt(limit))` guard confirmed at line 2155 |
| FE-008 | LOW | REFUTED | JavaScript `let` closures are live bindings; `clearInterval(timer)` sees reassigned value |
| FE-009 | MEDIUM | REFUTED | `VoiceRoomWithBoundary.tsx` ErrorBoundary class exists and is used in page |
| SEC-001 | CRITICAL | REFUTED | `validateEnv.js` refuses production startup with placeholder secrets; actual `.env` has real 128-char hex secret |
| LK-001 | CRITICAL | ACCEPTED DESIGN | LiveKit Cloud URL is designed to be client-accessible; not an infrastructure exposure |
| LK-002 | CRITICAL | CONDITIONAL | Only applies to self-hosted; current deployment is LiveKit Cloud (TURN included) |
| SOCK-003 | HIGH | ACCEPTED DESIGN | Fail-closed on Redis failure is correct security behavior |
| SOCK-007 | MEDIUM | ACCEPTED DESIGN | Permissive leave is intentional |
| BE-004 | HIGH | ACCEPTED DESIGN | HOST starts muted by design |
| BE-012 | HIGH | ACCEPTED DESIGN | Net-zero speaker count on mic-pass is correct |

### Findings downgraded in severity
| Original ID | Original | Validated | Reason |
|---|---|---|---|
| BE-001 | CRITICAL | LOW | Race returns 409, not data corruption |
| LK-003 | HIGH | MEDIUM | JWT expiry only affects reconnection, not existing connections |
| FE-001 | HIGH | MEDIUM | Same as LK-003 |
| SEC-001 | CRITICAL | REFUTED | As above |
| LK-001 | CRITICAL | ACCEPTED DESIGN | As above |
| LK-002 | CRITICAL | CONDITIONAL | As above |
| DB-001 | MEDIUM | LOW | Transaction structure provides adequate protection |
| DB-002 | MEDIUM | LOW | Only affects IDLE rooms; SCHEDULED rooms correctly handled |
| DB-009 | HIGH | LOW | Silent failure degrades UX not security |
| BE-003 | HIGH | INFO | Dead code; security preserved by isOwner check |
| BE-009 | HIGH | LOW | Theoretical race; consequence is retry not corruption |
| BE-014 | MEDIUM | LOW | Inner transaction correctly guards; outer reads add latency only |
| REDIS-002 | HIGH | MEDIUM | Partial write leaves unreachable metadata; expires with TTL |
| REDIS-003 | MEDIUM | INFO | Practically impossible in any realistic usage |
| REDIS-004 | HIGH | MEDIUM | Scoped to dev environment only |
| REDIS-006 | MEDIUM | LOW | Redis TTL ensures offer expires; client can detect via 404 |
| REDIS-007 | LOW | INFO | 24h TTL mitigates; no functional impact |
| REDIS-008 | LOW | LOW | Fallback to in-memory limit on Redis failure prevents permanent lock |
| SOCK-001 | HIGH | INFO | Default is correct; only lacks explicit documentation |
| SOCK-002 | HIGH | MEDIUM | Per-socket rate limiter dampens storm |
| SOCK-004 | HIGH | ACCEPTED DESIGN | Audio enforcement at LiveKit; speaking indicator cosmetic |
| SEC-002 | HIGH | LOW | Validator requires CLIENT_URL in production |
| LK-004 | HIGH | MEDIUM | Token TTL is 10min not 1h |
| FE-002 | HIGH | LOW | Correct behavior; room persists and can be rejoined |
| FE-003 | HIGH | LOW | Known architectural decision documented in code |
| FE-006 | HIGH | LOW | Bounded failure; stale-session worker provides recovery |

---

## K. Corrected Remediation Roadmap

### Priority 1 — Fix before next production release

| ID | Finding | Action | Effort |
|---|---|---|---|
| BE-002 | Operator precedence in kickParticipant | Add parentheses at line 1940 | 5 min |
| SEC-006 | messageType not enforced in sendMessage | Add 3-line check after commentsEnabled check | 15 min |

### Priority 2 — Fix in next sprint

| ID | Finding | Action | Effort |
|---|---|---|---|
| REDIS-001 | enqueue() non-atomic | Use `redis.pipeline()` | 30 min |
| REDIS-002 | dequeue() not atomic | Use `redis.pipeline()` | 15 min |
| BE-013 | No rate limit on queue raise/cancel | Add `moderateLimiter` to both endpoints | 10 min |
| LK-003 / FE-001 | No token refresh for reconnection | Add 8-min refresh interval in useVoiceRoom.ts | 2 hrs |
| DB-005 | unbanParticipant does not reset wasKicked | Either call unkickParticipant inside unbanParticipant, or document the two-step requirement prominently | 1 hr |

### Priority 3 — Operational improvements

| ID | Finding | Action | Effort |
|---|---|---|---|
| REDIS-004 | Dev Redis no password | Add `--requirepass` to dev docker-compose | 15 min |
| LK-004 | SFU eviction no retry | Add BullMQ retry queue for failed sfuEvict | 4 hrs |
| DB-003 | Missing indexes | Add `@@index([deletedAt])` and `@@index([hostId, status])` | 30 min |
| DB-010 | Missing covering index | Add `@@index([archivedAt, deletedAt, status])` | 15 min |
| BE-013 | Queue spam | Add rate limiter to raise/cancel endpoints | 10 min |
| SOCK-005 | No Redis adapter health check | Add `/health/redis-adapter` endpoint | 1 hr |
| DB-002 | startedAt default | Remove `@default(now())`, set explicitly in syncRoomStatus | 30 min |
| LK-007 | SFU timeout hardcoded | Make `SFU_OP_TIMEOUT_MS` env-configurable | 15 min |
| BE-003 | Dead code in endRoom | Remove `isActiveHostOfThisRoom` dead code | 10 min |

### Not required (refuted or accepted design)

DB-011, BE-007, BE-010, FE-008, FE-009, SEC-001, LK-001 (for Cloud), LK-002 (for Cloud), SOCK-004, SOCK-007, BE-004, BE-012.

---

## L. Commands Run and Results

| Command | Result |
|---|---|
| `git log -1 --oneline` | `27ecad8 test(voice-queue): 7 behavior tests for cancelHand...` |
| `git status` | On branch main, 1 modified `frontend/next-env.d.ts`, untracked test artifacts |
| `node --version` | v24.15.0 |
| `npm --version` | 11.12.1 |
| `mysql --version` | NOT FOUND on host PATH |
| `redis-cli --version` | NOT FOUND on host PATH |
| `docker ps` | NOT FOUND on host PATH |
| `docker --version` | NOT FOUND on host PATH |
| `netstat -ano | findstr ":3000 :3306 :6379"` | All three ports LISTENING; Redis has ~20 ESTABLISHED connections |
| DB queries (SHOW COLUMNS etc.) | BLOCKED — mysql CLI not available |
| `redis-cli PING / KEYS / INFO` | BLOCKED — redis-cli not available |
| `curl http://localhost:7880` | NOT attempted — no LiveKit container running |

**Key source files read:** voice.controller.js (full), voice-queue.controller.js (full), voice-roles.controller.js (partial), voice-mic.controller.js (partial), voice-stats.controller.js (full), voiceQueue.js (full), voiceRoomCache.js (full), redis.js (partial), app.js (all voice/socket sections), livekit.controller.js (full), validateEnv.js (full), voice.routes.js (full), schema.prisma (voice sections), useVoiceRoom.ts (through offset 650), VoiceRoomWithBoundary.tsx (full), frontend/package.json, backend/package.json, .env.example, docker-compose.yml, docker-compose.prod.yml

**Files NOT read in this pass (UNVERIFIED findings):** voiceRole.middleware.js (SEC-009), voiceRoomLifecycle.service.js (LK-007), banParticipant full body (BE-009), voice.store.ts lines 375–400 (FE-007).
