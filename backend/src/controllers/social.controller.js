/**
 * Social Controller — Follow + Friend Request system
 */
const { v4: uuidv4 } = require('uuid');
const prisma = require('../utils/prisma');
const { getIo } = require('../sockets');
const { successResponse, errorResponse } = require('../utils/response');
const { acquirePairLock } = require('../utils/pairLock');

const USER_SELECT = {
  id: true, firstName: true, lastName: true,
  email: true,
  avatarUrl: true, role: true, schoolId: true, bio: true
};

// CF-10 FIX: Public user select — omits email for list endpoints.
// SOC-001/002/003/004/026 FIX: All social list responses (search, friends,
// incoming requests, sent requests) must not expose email or schoolId.
// A friendship does not automatically authorize bulk disclosure of email.
//
// SOC-002 NOTE — mobile contact-import screens (add-student/teacher/guardian-from-friends.tsx):
// These screens read friend.email to pre-fill creation forms but already handle
// email being absent (email?: string optional type, "⚠️ No email" fallback UI,
// and "backend resolves from linkedUserId if missing" comment in add-student flow).
// Email is therefore safe to remove from the general friends-list response.
// If a future feature requires explicit email sharing, it must use a separate
// authorized endpoint with explicit consent semantics — PRODUCT DECISION PENDING.
const PUBLIC_USER_SELECT = {
  id: true, firstName: true, lastName: true,
  avatarUrl: true, role: true, bio: true
};

// SOCIAL_SEARCH_SELECT — also drops schoolId from search results (SOC-001/026).
const SOCIAL_SEARCH_SELECT = {
  id: true, firstName: true, lastName: true,
  avatarUrl: true, role: true, bio: true
};

function emitToUser(userId, event, data) {
  const io = getIo();
  if (io) io.to(`user:${userId}`).emit(event, data);
}

// ── BLOCK CHECK HELPER ────────────────────────────────────────────────────────

/**
 * SOC-005/006/007 FIX: Bilateral block enforcement helper.
 * Checks both directions: A blocks B, or B blocks A.
 * Throws a 403-shaped error if any block exists. Does not leak which direction.
 * @param {object} client - Prisma client or transaction client
 * @param {string} userAId
 * @param {string} userBId
 */
async function assertNotBlocked(client, userAId, userBId) {
  const block = await client.userBlock.findFirst({
    where: {
      OR: [
        { blockerId: userAId, blockedId: userBId },
        { blockerId: userBId, blockedId: userAId },
      ],
    },
  });
  if (block) {
    const err = new Error('Action not permitted');
    err.status = 403;
    throw err;
  }
}

// ── INTERNAL: accept friend request inside an open transaction ────────────────

/**
 * Phase 2A: Extracted inner work of acceptFriendRequest for use inside an
 * already-open transaction. Does NOT acquire pair locks (caller must have done
 * so already) and does NOT start a nested transaction.
 *
 * @param {object} tx - Active Prisma transaction client
 * @param {string} senderId - ID of the user who sent the request
 * @param {string} receiverId - ID of the user who is accepting the request
 */
async function _acceptRequestTx(tx, senderId, receiverId) {
  const request = await tx.friendRequest.findFirst({
    where: { senderId, receiverId, status: 'PENDING' }
  });
  if (!request) {
    const err = new Error('Request not found');
    err.status = 404;
    throw err;
  }

  await tx.friendRequest.update({
    where: { id: request.id },
    data: { status: 'ACCEPTED', updatedAt: new Date() }
  });

  // Deterministic lock ordering on follow upserts avoids deadlocks.
  const [firstId, secondId] = [receiverId, senderId].sort();
  await tx.follow.upsert({
    where: { followerId_followingId: { followerId: firstId, followingId: secondId } },
    create: { id: uuidv4(), followerId: firstId, followingId: secondId },
    update: {}
  });
  await tx.follow.upsert({
    where: { followerId_followingId: { followerId: secondId, followingId: firstId } },
    create: { id: uuidv4(), followerId: secondId, followingId: firstId },
    update: {}
  });
}

// ── FOLLOW ────────────────────────────────────────────────────────────────────

async function followUser(req, res, next) {
  try {
    const followerId = req.user.id;
    const followingId = req.params.userId;

    // Self-follow guard before the transaction.
    if (followerId === followingId) return errorResponse(res, 'Cannot follow yourself', 400);

    // Phase 2A: Wrap the entire follow mutation in a transaction with pair locks.
    // Socket emit happens AFTER the transaction resolves.
    let targetName = null;

    await prisma.$transaction(async (tx) => {
      // 1. Acquire pair locks (serializes against concurrent block/follow/request mutations).
      await acquirePairLock(tx, followerId, followingId);

      // 2. Verify target user exists (re-read inside tx for consistency).
      const target = await tx.user.findUnique({ where: { id: followingId }, select: PUBLIC_USER_SELECT });
      if (!target) {
        const err = new Error('User not found');
        err.status = 404;
        throw err;
      }
      targetName = target.firstName;

      // 3. Block check inside the transaction (after pair locks are held).
      await assertNotBlocked(tx, followerId, followingId);

      // 3b. Check target's allowPublicFollowers — INSIDE transaction using tx client.
      // Friends can always follow each other regardless of this setting.
      const targetUser = await tx.user.findUnique({
        where: { id: followingId },
        select: { allowPublicFollowers: true }
      });
      if (!targetUser.allowPublicFollowers) {
        // Check if they are already friends — friends can always follow each other.
        const isFriend = await tx.friendRequest.findFirst({
          where: {
            status: 'ACCEPTED',
            OR: [
              { senderId: followerId, receiverId: followingId },
              { senderId: followingId, receiverId: followerId }
            ]
          }
        });
        if (!isFriend) {
          const err = new Error('This user does not allow public followers');
          err.status = 403;
          throw err;
        }
      }

      // 4. Idempotent: return early if already following.
      const existing = await tx.follow.findUnique({
        where: { followerId_followingId: { followerId, followingId } }
      });
      if (existing) {
        // Signal the outer scope that this is an idempotent no-op.
        targetName = null;
        const err = new Error('__already_following__');
        err.status = 200;
        err.alreadyFollowing = true;
        throw err;
      }

      // 5. Create the follow record.
      await tx.follow.create({ data: { id: uuidv4(), followerId, followingId } });
    });

    // 6. Emit socket event AFTER transaction commit.
    emitToUser(followingId, 'social:followed', {
      follower: { id: req.user.id, firstName: req.user.firstName, lastName: req.user.lastName, avatarUrl: req.user.avatarUrl }
    });

    return successResponse(res, { following: true }, `Now following ${targetName}`);
  } catch (err) {
    // Handle the idempotent already-following sentinel.
    if (err.alreadyFollowing) {
      return successResponse(res, { following: true }, 'Already following');
    }
    next(err);
  }
}

async function unfollowUser(req, res, next) {
  try {
    const followerId = req.user.id;
    const followingId = req.params.userId;
    await prisma.follow.deleteMany({ where: { followerId, followingId } });
    emitToUser(followingId, 'social:unfollowed', { followerId });
    return successResponse(res, { following: false }, 'Unfollowed');
  } catch (err) { next(err); }
}

async function getFollowers(req, res, next) {
  try {
    const { userId } = req.params;
    const limit  = Math.min(parseInt(req.query.limit) || 50, 100);
    const cursor = req.query.cursor; // format: "isoDate_id"

    const where = { followingId: userId };
    if (cursor) {
      // Cursor format: "isoDate_uuid" — ISO 8601 (T:.-Z) and UUID v4 (hyphens, 36
      // chars) contain no underscores, so the first '_' is the sole separator.
      const underscoreIdx = cursor.indexOf('_');
      if (underscoreIdx === -1) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      const cursorTime = cursor.slice(0, underscoreIdx);
      const cursorId   = cursor.slice(underscoreIdx + 1);
      const cursorDate = new Date(cursorTime);
      if (isNaN(cursorDate.getTime()) || !cursorId || cursorId.length !== 36) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      where.OR = [
        { createdAt: { lt: cursorDate } },
        { createdAt: cursorDate, id: { lt: cursorId } }
      ];
    }

    const rows = await prisma.follow.findMany({
      where,
      include: { follower: { select: PUBLIC_USER_SELECT } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1
    });

    const hasMore = rows.length > limit;
    const items   = hasMore ? rows.slice(0, limit) : rows;

    const myFollowing = await prisma.follow.findMany({
      where: { followerId: req.user.id, followingId: { in: items.map(r => r.followerId) } },
      select: { followingId: true }
    });
    const followingSet = new Set(myFollowing.map(f => f.followingId));

    const nextCursor = hasMore && items.length > 0
      ? `${items[items.length - 1].createdAt.toISOString()}_${items[items.length - 1].id}`
      : null;

    return successResponse(res, {
      items:      items.map(r => ({ ...r.follower, followedAt: r.createdAt, iFollowThem: followingSet.has(r.followerId) })),
      nextCursor,
      hasMore,
    });
  } catch (err) { next(err); }
}

async function getFollowing(req, res, next) {
  try {
    const { userId } = req.params;
    const limit  = Math.min(parseInt(req.query.limit) || 50, 100);
    const cursor = req.query.cursor; // format: "isoDate_id"

    const where = { followerId: userId };
    if (cursor) {
      // Cursor format: "isoDate_uuid" — ISO 8601 (T:.-Z) and UUID v4 (hyphens, 36
      // chars) contain no underscores, so the first '_' is the sole separator.
      const underscoreIdx = cursor.indexOf('_');
      if (underscoreIdx === -1) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      const cursorTime = cursor.slice(0, underscoreIdx);
      const cursorId   = cursor.slice(underscoreIdx + 1);
      const cursorDate = new Date(cursorTime);
      if (isNaN(cursorDate.getTime()) || !cursorId || cursorId.length !== 36) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      where.OR = [
        { createdAt: { lt: cursorDate } },
        { createdAt: cursorDate, id: { lt: cursorId } }
      ];
    }

    const rows = await prisma.follow.findMany({
      where,
      include: { following: { select: PUBLIC_USER_SELECT } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1
    });

    const hasMore = rows.length > limit;
    const items   = hasMore ? rows.slice(0, limit) : rows;

    const nextCursor = hasMore && items.length > 0
      ? `${items[items.length - 1].createdAt.toISOString()}_${items[items.length - 1].id}`
      : null;

    return successResponse(res, {
      items:      items.map(r => ({ ...r.following, followedAt: r.createdAt })),
      nextCursor,
      hasMore,
    });
  } catch (err) { next(err); }
}

async function getSocialCounts(req, res, next) {
  try {
    const { userId } = req.params;
    const meId = req.user.id;

    const [followers, following, friends, posts, pendingRequestsCount, sentRequestsCount] = await Promise.all([
      prisma.follow.count({ where: { followingId: userId } }),
      prisma.follow.count({ where: { followerId: userId } }),
      // SOC-023: friends count — ACCEPTED FriendRequest rows where userId is sender OR receiver.
      // The schema stores one canonical row per pair (senderId < receiverId is NOT enforced, but
      // sendFriendRequest always creates a single row). If legacy data has two accepted rows per
      // pair (A→B and B→A both ACCEPTED), this query counts 2 for that pair. That is a known
      // limitation documented in SOC-023; a full dedup would require a subquery or migration.
      // For clean data (one row per pair) this count is exact.
      prisma.friendRequest.count({
        where: { status: 'ACCEPTED', OR: [{ senderId: userId }, { receiverId: userId }] }
      }),
      // Count published (non-draft, non-deleted) posts for profile stat display
      prisma.post.count({ where: { authorId: userId, deletedAt: null, isDraft: false } }),
      // Phase 2B.1: authoritative pending-incoming count for the badge.
      // Single COUNT query — never a findMany of every pending row.
      // Correct for 51+ pending where items.length of the first page is wrong.
      prisma.friendRequest.count({
        where: { receiverId: userId, status: 'PENDING' }
      }),
      // SOC-023: authoritative pending-sent count. Only meaningful when meId === userId
      // (viewing own profile), but returned unconditionally so callers never need a
      // separate request. Always a DB COUNT — never page-length-capped.
      prisma.friendRequest.count({
        where: { senderId: userId, status: 'PENDING' }
      }),
    ]);

    let isFollowing = false;
    let friendStatus = 'none';

    if (meId !== userId) {
      isFollowing = !!(await prisma.follow.findUnique({
        where: { followerId_followingId: { followerId: meId, followingId: userId } }
      }));

      const fr = await prisma.friendRequest.findFirst({
        where: { OR: [{ senderId: meId, receiverId: userId }, { senderId: userId, receiverId: meId }] }
      });
      if (fr) {
        if (fr.status === 'ACCEPTED') friendStatus = 'friends';
        else if (fr.status === 'PENDING')
          friendStatus = fr.senderId === meId ? 'pending_sent' : 'pending_received';
      }
    }

    // Mutual friends count
    // SOC-023 / SOC-015: mutualFriends loads ALL accepted friendship rows for both users
    // into memory. This is acceptable for typical friend-list sizes but becomes expensive
    // when users have thousands of friends. A future optimisation (tracked as SOC-015)
    // should replace this with a SQL COUNT using a self-join or subquery.
    let mutualFriends = 0;
    if (meId !== userId) {
      const [myFR, theirFR] = await Promise.all([
        prisma.friendRequest.findMany({
          where: { status: 'ACCEPTED', OR: [{ senderId: meId }, { receiverId: meId }] },
          select: { senderId: true, receiverId: true }
        }),
        prisma.friendRequest.findMany({
          where: { status: 'ACCEPTED', OR: [{ senderId: userId }, { receiverId: userId }] },
          select: { senderId: true, receiverId: true }
        })
      ]);
      const myIds    = new Set(myFR.map(r => r.senderId === meId ? r.receiverId : r.senderId));
      const theirIds = new Set(theirFR.map(r => r.senderId === userId ? r.receiverId : r.senderId));
      mutualFriends  = [...myIds].filter(id => theirIds.has(id) && id !== meId && id !== userId).length;
    }

    // Fetch target's allowPublicFollowers so the UI can decide whether to show the Follow button.
    const targetUserSettings = await prisma.user.findUnique({
      where: { id: userId },
      select: { allowPublicFollowers: true }
    });

    return successResponse(res, {
      followers, following, friends, posts,
      isFollowing, friendStatus, mutualFriends,
      pendingRequestsCount,
      sentRequestsCount,
      targetAllowsPublicFollowers: targetUserSettings?.allowPublicFollowers ?? true,
    });
  } catch (err) { next(err); }
}

async function sendFriendRequest(req, res, next) {
  try {
    const senderId = req.user.id;
    const receiverId = req.params.userId;

    // Self-request guard before the transaction.
    if (senderId === receiverId) return errorResponse(res, 'Cannot add yourself', 400);

    // Phase 2A: Wrap the entire sendFriendRequest mutation in a transaction with pair locks.
    // Socket emits happen AFTER the transaction resolves.
    let emitEvents = null; // { targetId, event, payload } or null
    let emitFollowEvent = false; // set inside tx, consumed after commit

    await prisma.$transaction(async (tx) => {
      // 1. Acquire pair locks (serializes against concurrent block/follow/request mutations).
      await acquirePairLock(tx, senderId, receiverId);

      // 2. Verify receiver exists (inside tx for consistency).
      const receiver = await tx.user.findUnique({ where: { id: receiverId }, select: PUBLIC_USER_SELECT });
      if (!receiver) {
        const err = new Error('User not found');
        err.status = 404;
        throw err;
      }

      // 3. Block check inside the transaction (after pair locks are held).
      await assertNotBlocked(tx, senderId, receiverId);

      const existing = await tx.friendRequest.findFirst({
        where: { OR: [{ senderId, receiverId }, { senderId: receiverId, receiverId: senderId }] }
      });

      if (existing) {
        if (existing.status === 'ACCEPTED') {
          const err = new Error('Already friends');
          err.status = 400;
          throw err;
        }
        if (existing.status === 'PENDING') {
          if (existing.senderId === receiverId) {
            // 4. Reverse-pending: auto-accept directly inside this transaction (no nested tx).
            await _acceptRequestTx(tx, receiverId, senderId);
            emitEvents = { type: 'accepted', targetId: receiverId };
            return;
          }
          const err = new Error('Request already sent');
          err.status = 400;
          throw err;
        }
        // Was rejected — allow re-send by updating the existing record.
        await tx.friendRequest.update({
          where: { id: existing.id },
          data: { status: 'PENDING', senderId, receiverId, updatedAt: new Date() }
        });
      } else {
        await tx.friendRequest.create({ data: { id: uuidv4(), senderId, receiverId } });
      }

      // Auto-follow A→B if recipient allows public followers — INSIDE transaction using tx client.
      // Contract §3: automatic follow is persistent, not a UI state.
      // Does NOT apply when _acceptRequestTx ran (reverse-pending path already returned above).
      const targetUserSettings = await tx.user.findUnique({
        where: { id: receiverId },
        select: { allowPublicFollowers: true }
      });
      if (targetUserSettings && targetUserSettings.allowPublicFollowers) {
        await tx.follow.upsert({
          where: { followerId_followingId: { followerId: senderId, followingId: receiverId } },
          create: { id: uuidv4(), followerId: senderId, followingId: receiverId },
          update: {}
        });
        emitFollowEvent = true;
      }

      emitEvents = { type: 'request', targetId: receiverId };
    });

    // 5. Emit socket events AFTER transaction commit.
    if (emitEvents) {
      if (emitEvents.type === 'request') {
        emitToUser(emitEvents.targetId, 'social:friend_request', {
          sender: { id: req.user.id, firstName: req.user.firstName, lastName: req.user.lastName, avatarUrl: req.user.avatarUrl }
        });
      } else if (emitEvents.type === 'accepted') {
        emitToUser(emitEvents.targetId, 'social:request_accepted', {
          friend: { id: req.user.id, firstName: req.user.firstName, lastName: req.user.lastName, avatarUrl: req.user.avatarUrl }
        });
      }
    }
    // Emit follow event after commit — only when auto-follow was created inside the tx.
    if (emitFollowEvent) {
      emitToUser(emitEvents.targetId, 'social:followed', { followerId: senderId });
    }

    // Return 'accepted' when the reverse-pending auto-accept path ran.
    const responseStatus = emitEvents && emitEvents.type === 'accepted' ? 'accepted' : 'pending';
    const responseMessage = responseStatus === 'accepted' ? 'Friend request accepted' : 'Friend request sent';
    return successResponse(res, { status: responseStatus }, responseMessage);
  } catch (err) { next(err); }
}

async function acceptFriendRequest(req, res, next) {
  try {
    const receiverId = req.user.id;
    const senderId = req.params.userId;

    // SOC-007 + SOC-008 + Phase 2A FIX: Wrap in an interactive transaction with pair locks.
    // The pair lock serializes this operation against concurrent blockUser/followUser/sendFriendRequest.
    // emitToUser calls are placed OUTSIDE the transaction callback.
    let emitTargetId = null;
    let emitPayload = null;

    await prisma.$transaction(async (tx) => {
      // 1. Acquire pair locks first.
      await acquirePairLock(tx, senderId, receiverId);

      // 2. Block check inside the transaction (after pair locks are held).
      await assertNotBlocked(tx, senderId, receiverId);

      // 3. Perform the ACCEPTED transition + reciprocal follows via shared inner function.
      await _acceptRequestTx(tx, senderId, receiverId);

      emitTargetId = senderId;
      emitPayload = {
        friend: { id: req.user.id, firstName: req.user.firstName, lastName: req.user.lastName, avatarUrl: req.user.avatarUrl }
      };
    });

    // Emit socket event OUTSIDE the transaction.
    if (emitTargetId) {
      emitToUser(emitTargetId, 'social:request_accepted', emitPayload);
    }

    return successResponse(res, { status: 'accepted' }, 'Friend request accepted');
  } catch (err) { next(err); }
}

async function rejectFriendRequest(req, res, next) {
  try {
    const receiverId = req.user.id;
    const senderId = req.params.userId;

    const request = await prisma.friendRequest.findFirst({
      where: { senderId, receiverId, status: 'PENDING' }
    });
    if (!request) return errorResponse(res, 'Request not found', 404);

    await prisma.friendRequest.update({
      where: { id: request.id },
      data: { status: 'REJECTED', updatedAt: new Date() }
    });

    emitToUser(senderId, 'social:request_rejected', { receiverId });
    return successResponse(res, { status: 'rejected' }, 'Request rejected');
  } catch (err) { next(err); }
}

async function removeFriend(req, res, next) {
  try {
    const meId = req.user.id;
    const otherId = req.params.userId;

    await prisma.friendRequest.deleteMany({
      where: {
        status: 'ACCEPTED',
        OR: [{ senderId: meId, receiverId: otherId }, { senderId: otherId, receiverId: meId }]
      }
    });

    emitToUser(otherId, 'social:friend_removed', { userId: meId });
    return successResponse(res, null, 'Friend removed');
  } catch (err) { next(err); }
}

async function getFriends(req, res, next) {
  try {
    const meId     = req.user.id;
    const rawLimit = req.query.limit;
    const cursor   = req.query.cursor;
    const search   = req.query.search?.trim();

    // Default 50, max 100. Invalid/negative values clamp to 50 (consistent with
    // getFollowers/getFollowing — not a 400).
    const limit = rawLimit === undefined
      ? 50
      : Math.max(1, Math.min(parseInt(rawLimit, 10) || 50, 100));

    const where = {
      status: 'ACCEPTED',
      OR: [{ senderId: meId }, { receiverId: meId }]
    };

    if (cursor) {
      // Cursor format: "isoDate_uuid"
      // Safety: ISO 8601 timestamps use T, :, ., -, Z — none of which are underscores.
      // Prisma UUID v4 fields are 36 chars (xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx) —
      // hyphens only, no underscores. Splitting on '_' is therefore unambiguous.
      const underscoreIdx = cursor.indexOf('_');
      if (underscoreIdx === -1) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      const cursorTime = cursor.slice(0, underscoreIdx);
      const cursorId   = cursor.slice(underscoreIdx + 1);
      const cursorDate = new Date(cursorTime);
      // Guard: reject non-date, missing ID, or non-UUID-length ID (must be 36 chars)
      if (isNaN(cursorDate.getTime()) || !cursorId || cursorId.length !== 36) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      // Keyset: rows where updatedAt < cursorDate, OR same updatedAt with id < cursorId
      where.AND = [{
        OR: [
          { updatedAt: { lt: cursorDate } },
          { updatedAt: cursorDate, id: { lt: cursorId } }
        ]
      }];
    }

    // Server-side name search: filter friend rows where the other user's name matches.
    // Prisma does not support filtering on included relations in findMany directly,
    // so we filter on the sender/receiver relation depending on direction.
    // We use an OR across both directions: either the sender (when receiver = me) or
    // the receiver (when sender = me) has a matching name.
    // This preserves correct pagination — only matching rows are counted toward the limit.
    if (search && search.length >= 1) {
      const nameFilter = {
        OR: [
          { firstName: { contains: search } },
          { lastName:  { contains: search } }
        ]
      };
      // Rows where I am receiver and sender matches, OR I am sender and receiver matches
      where.AND = [
        ...(where.AND ?? []),
        {
          OR: [
            { senderId: meId,   receiver: nameFilter },
            { receiverId: meId, sender:   nameFilter }
          ]
        }
      ];
    }

    // SOC-002 FIX: Use PUBLIC_USER_SELECT — no email, no schoolId (see constant above).
    // Phase 2B: cursor pagination replaces the 200-row hard cap (SOC-014).
    const rows = await prisma.friendRequest.findMany({
      where,
      include: {
        sender:   { select: PUBLIC_USER_SELECT },
        receiver: { select: PUBLIC_USER_SELECT }
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1
    });

    const hasMore = rows.length > limit;
    const items   = hasMore ? rows.slice(0, limit) : rows;

    // ── FriendRequest directional-uniqueness dedup (Phase 2B.1) ──────────────
    // @@unique([senderId, receiverId]) is directional: (A→B) and (B→A) can
    // coexist as two ACCEPTED rows for the same pair (e.g. legacy data before
    // the reverse-pending auto-accept path existed). Dedup by the OTHER user's
    // id so each friend appears once, regardless of which direction the row is.
    const seenIds = new Set();
    const deduped = items.filter(r => {
      const otherId = r.senderId === meId ? r.receiverId : r.senderId;
      if (seenIds.has(otherId)) return false;
      seenIds.add(otherId);
      return true;
    });

    // PUBLIC_USER_SELECT — no email, no schoolId
    const friends = deduped.map(r => r.senderId === meId ? r.receiver : r.sender);

    // IMPORTANT: nextCursor is derived from the LAST RAW ROW (items), NOT from
    // `deduped`. The keyset pagination boundary is the last raw row returned by
    // the DB — deriving it from the deduped list would skip rows between the
    // last-kept and last-raw positions on the next page.
    const nextCursor = hasMore && items.length > 0
      ? `${items[items.length - 1].updatedAt.toISOString()}_${items[items.length - 1].id}`
      : null;

    return successResponse(res, { items: friends, nextCursor, hasMore });
  } catch (err) { next(err); }
}

async function getIncomingRequests(req, res, next) {
  try {
    const rawLimit = req.query.limit;
    const cursor   = req.query.cursor;

    const limit = rawLimit === undefined
      ? 50
      : Math.max(1, Math.min(parseInt(rawLimit, 10) || 50, 100));

    const where = { receiverId: req.user.id, status: 'PENDING' };

    if (cursor) {
      // Cursor format: "isoDate_uuid" — ISO 8601 (T:.-Z) and UUID v4 (hyphens, 36
      // chars) contain no underscores, so the first '_' is the sole separator.
      const underscoreIdx = cursor.indexOf('_');
      if (underscoreIdx === -1) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      const cursorTime = cursor.slice(0, underscoreIdx);
      const cursorId   = cursor.slice(underscoreIdx + 1);
      const cursorDate = new Date(cursorTime);
      if (isNaN(cursorDate.getTime()) || !cursorId || cursorId.length !== 36) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      where.AND = [{
        OR: [
          { createdAt: { lt: cursorDate } },
          { createdAt: cursorDate, id: { lt: cursorId } }
        ]
      }];
    }

    // SOC-003 FIX: Use PUBLIC_USER_SELECT — no email, no schoolId.
    // Phase 2B: bounded with cursor pagination (SOC-013) — take: limit + 1, no unbounded findMany.
    const rows = await prisma.friendRequest.findMany({
      where,
      include: { sender: { select: PUBLIC_USER_SELECT } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1
    });

    const hasMore = rows.length > limit;
    const items   = hasMore ? rows.slice(0, limit) : rows;

    const nextCursor = hasMore && items.length > 0
      ? `${items[items.length - 1].createdAt.toISOString()}_${items[items.length - 1].id}`
      : null;

    // PUBLIC_USER_SELECT — no email, no schoolId
    return successResponse(res, {
      items:      items.map(r => ({ requestId: r.id, user: r.sender, sentAt: r.createdAt })),
      nextCursor,
      hasMore
    });
  } catch (err) { next(err); }
}

async function getSentRequests(req, res, next) {
  try {
    const rawLimit = req.query.limit;
    const cursor   = req.query.cursor;

    const limit = rawLimit === undefined
      ? 50
      : Math.max(1, Math.min(parseInt(rawLimit, 10) || 50, 100));

    const where = { senderId: req.user.id, status: 'PENDING' };

    if (cursor) {
      // Cursor format: "isoDate_uuid" — ISO 8601 (T:.-Z) and UUID v4 (hyphens, 36
      // chars) contain no underscores, so the first '_' is the sole separator.
      const underscoreIdx = cursor.indexOf('_');
      if (underscoreIdx === -1) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      const cursorTime = cursor.slice(0, underscoreIdx);
      const cursorId   = cursor.slice(underscoreIdx + 1);
      const cursorDate = new Date(cursorTime);
      if (isNaN(cursorDate.getTime()) || !cursorId || cursorId.length !== 36) {
        return errorResponse(res, 'Invalid cursor', 400);
      }
      where.AND = [{
        OR: [
          { createdAt: { lt: cursorDate } },
          { createdAt: cursorDate, id: { lt: cursorId } }
        ]
      }];
    }

    // SOC-004 FIX: Use PUBLIC_USER_SELECT — no email, no schoolId.
    // Phase 2B: bounded with cursor pagination (SOC-013) — take: limit + 1, no unbounded findMany.
    const rows = await prisma.friendRequest.findMany({
      where,
      include: { receiver: { select: PUBLIC_USER_SELECT } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1
    });

    const hasMore = rows.length > limit;
    const items   = hasMore ? rows.slice(0, limit) : rows;

    const nextCursor = hasMore && items.length > 0
      ? `${items[items.length - 1].createdAt.toISOString()}_${items[items.length - 1].id}`
      : null;

    // PUBLIC_USER_SELECT — no email, no schoolId
    return successResponse(res, {
      items:      items.map(r => ({ requestId: r.id, user: r.receiver, sentAt: r.createdAt })),
      nextCursor,
      hasMore
    });
  } catch (err) { next(err); }
}

// GET /social/search?q=  — search users to follow/add
async function searchUsers(req, res, next) {
  try {
    const { q, limit = 20 } = req.query;
    const meId = req.user.id;

    if (!q || q.trim().length < 2) return successResponse(res, []);

    // SOC-P1-01 FIX: Social user search is a PLATFORM-WIDE feature.
    // The previous code applied a school filter that restricted search results
    // to only users from the same school. This violated the Social/Education
    // boundary — a MEMBER with no school couldn't find MEMBER users with a school,
    // and a MEMBER with school A couldn't find MEMBER users at school B.
    // Social discovery must be platform-wide — no schoolId filter here.
    // Education-scoped search (students/teachers/classes) lives at GET /api/v1/search.

    // MF-002 FIX: Exclude bilaterally blocked users from search results.
    // Fetch all block relationships involving the searcher in one query, then
    // pass the excluded IDs into the main findMany to avoid N+1.
    const myBlocks = await prisma.userBlock.findMany({
      where: { OR: [{ blockerId: meId }, { blockedId: meId }] },
      select: { blockerId: true, blockedId: true }
    }).catch(() => []);
    const blockedUserIds = [...new Set(
      myBlocks.flatMap(b => [b.blockerId, b.blockedId]).filter(id => id !== meId)
    )];

    // SOC-001/026 FIX: Use SOCIAL_SEARCH_SELECT (no email, no schoolId).
    // Remove email from the WHERE OR clause — email fragment search enables
    // account enumeration via social discovery.
    const users = await prisma.user.findMany({
      where: {
        deletedAt: null,
        id: { not: meId },
        // MF-002: exclude blocked/blocking users
        ...(blockedUserIds.length > 0 && { NOT: { id: { in: blockedUserIds } } }),
        OR: [
          { firstName: { contains: q.trim() } },
          { lastName:  { contains: q.trim() } },
        ]
      },
      select: SOCIAL_SEARCH_SELECT,
      take: Math.min(parseInt(limit), 50)
    });

    // Enrich with social status
    const userIds = users.map(u => u.id);

    const [myFollows, friendRequests] = await Promise.all([
      prisma.follow.findMany({
        where: { followerId: meId, followingId: { in: userIds } },
        select: { followingId: true }
      }),
      prisma.friendRequest.findMany({
        where: {
          OR: [
            { senderId: meId,   receiverId: { in: userIds } },
            { senderId: { in: userIds }, receiverId: meId }
          ]
        }
      })
    ]);

    const followingSet = new Set(myFollows.map(f => f.followingId));
    const frMap = new Map();
    friendRequests.forEach(fr => {
      const otherId = fr.senderId === meId ? fr.receiverId : fr.senderId;
      frMap.set(otherId, fr);
    });

    return successResponse(res, users.map(u => {
      const fr = frMap.get(u.id);
      let friendStatus = 'none';
      if (fr) {
        if (fr.status === 'ACCEPTED') friendStatus = 'friends';
        else if (fr.status === 'PENDING')
          friendStatus = fr.senderId === meId ? 'pending_sent' : 'pending_received';
      }
      return { ...u, isFollowing: followingSet.has(u.id), friendStatus };
    }));
  } catch (err) { next(err); }
}

// DELETE /social/friends/request/:userId — cancel own sent request
async function cancelFriendRequest(req, res, next) {
  try {
    const senderId = req.user.id;
    const receiverId = req.params.userId;

    const request = await prisma.friendRequest.findFirst({
      where: { senderId, receiverId, status: 'PENDING' }
    });
    if (!request) return errorResponse(res, 'Request not found', 404);

    await prisma.friendRequest.delete({ where: { id: request.id } });
    return successResponse(res, null, 'Request cancelled');
  } catch (err) { next(err); }
}

module.exports = {
  followUser, unfollowUser, getFollowers, getFollowing, getSocialCounts,
  sendFriendRequest, acceptFriendRequest, rejectFriendRequest, removeFriend,
  cancelFriendRequest, getFriends, getIncomingRequests, getSentRequests, searchUsers,
  // Export internal helper for direct use in integration tests
  _acceptRequestTx, assertNotBlocked
};
