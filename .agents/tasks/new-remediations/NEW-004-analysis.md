# NEW-004 Analysis: invalidateUserCache Not Required for Membership Revocation

## Finding

Investigation of whether `invalidateUserCache` must be called alongside `invalidateMembershipCache` when a school membership is mutated.

## Points

1. **Why `invalidateUserCache` is not needed for the HTTP flow** — The `authenticate` middleware caches user status fields only (e.g., `isBanned`, `isActive` on the User record), not `SchoolMembership.status`. Removing or suspending a membership does not change the User record's cached fields, so the user cache does not become stale and does not need invalidation.

2. **The 30-second membership cache TTL and existing invalidation calls** — `schoolAuth.middleware.js` defines `MEMBERSHIP_CACHE_TTL = 30` at line 32, giving a 30-second maximum staleness window. `invalidateMembershipCache` is called after every mutation in `schoolMembership.routes.js` at lines 207, 321, 430, 511, 549, and 711, covering all create/update/delete paths. This ensures the cache is cleared on every change rather than waiting for TTL expiry.

3. **The socket-layer gap** — `app.js` line 241 sets `socket.userSchoolId` once at socket connect time from `user.schoolId` on the User record, not from `SchoolMembership.status`. Once a socket connection is established, a subsequent membership revocation does not cause the socket-layer guard to re-evaluate membership status. A revoked membership is therefore not enforced for existing open socket connections.

4. **OPEN-SOCKET-001 tracking** — The socket-layer gap described in point 3 is tracked as **OPEN-SOCKET-001** for a future task. Two remediation options exist: (a) emit a `membership:revoked` event to the affected socket so the client disconnects gracefully; or (b) add a per-event membership re-check in the socket middleware that queries `SchoolMembership.status` before authorising each school-scoped socket event.

5. **Verdict** — No HTTP code change is required. The `invalidateMembershipCache` call is correct and sufficient for the HTTP flow. The `invalidateUserCache` call is not needed because the user cache does not store membership status. OPEN-SOCKET-001 is a separate follow-up task.
