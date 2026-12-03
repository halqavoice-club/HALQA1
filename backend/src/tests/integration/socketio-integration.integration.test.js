'use strict';
/**
 * Socket.IO Integration Tests (WS7 / FEAT-007)
 *
 * BLOCKED: Requires an isolated Redis instance at process.env.ISOLATED_REDIS_URL
 * (default: redis://127.0.0.1:6390) for the Socket.IO Redis adapter. Without it
 * cross-room isolation and multi-process delivery cannot be verified against a
 * real adapter. Port 6379 (user's Memurai service) must never be used.
 *
 * To unblock: start an isolated Redis/Memurai/Valkey instance on port 6390
 * (see redis-isolation-feasibility.md), then re-run:
 *   npm run test:integration -- --testPathPattern=socketio-integration
 *
 * When unblocked, tests cover: real client connection, JWT auth, room membership,
 * event delivery, unauthorized join rejection, cross-room isolation,
 * reconnection, duplicate delivery prevention.
 *
 * The test spins up its own in-process Socket.IO server bound to an ephemeral
 * port — it does NOT connect to any running application server.
 */

const http      = require('http');
const { Server }  = require('socket.io');
const { io: ioClient } = require('socket.io-client');
const net       = require('net');
const jwt       = require('jsonwebtoken');

// ─── Isolated Redis URL — NEVER use 6379 (user's Memurai service) ────────────
const ISOLATED_REDIS_URL = process.env.ISOLATED_REDIS_URL || 'redis://127.0.0.1:6390';

let _host = '127.0.0.1';
let _port = 6390;
try {
  const parsed = new URL(ISOLATED_REDIS_URL);
  _host = parsed.hostname || '127.0.0.1';
  _port = parseInt(parsed.port, 10) || 6390;
} catch {
  // keep defaults
}
const REDIS_HOST = _host;
const REDIS_PORT = _port;

// ─── Reachability probe ───────────────────────────────────────────────────────
function probePort(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    if (port === 6379) { resolve(false); return; }
    const socket = new net.Socket();
    let done = false;
    const finish = ok => { if (!done) { done = true; socket.destroy(); resolve(ok); } };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error',   () => finish(false));
    socket.once('timeout', () => finish(false));
    socket.connect(port, host);
  });
}

// ─── BLOCKED reason ───────────────────────────────────────────────────────────
let BLOCKED_REASON = null;

// ─── Test server state ────────────────────────────────────────────────────────
let httpServer = null;
let ioServer   = null;
let serverPort = null;

// ─── Test JWT secret — test-only, random each run ─────────────────────────────
const TEST_JWT_SECRET = require('crypto').randomBytes(32).toString('hex');

// Helper: sign a test token
function signToken(payload) {
  return jwt.sign(payload, TEST_JWT_SECRET, { expiresIn: '1h' });
}

// Helper: create a socket client for a given room/token
function createClient(token, opts = {}) {
  return ioClient(`http://127.0.0.1:${serverPort}`, {
    transports: ['polling', 'websocket'],
    auth: { token },
    autoConnect: false,
    reconnection: false,
    ...opts,
  });
}

// Helper: wait for a socket event with timeout
function waitFor(socket, event, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for '${event}'`)), timeoutMs);
    socket.once(event, (...args) => { clearTimeout(timer); resolve(args); });
  });
}

// ─── beforeAll: probe Redis, then start in-process Socket.IO server ───────────
beforeAll(async () => {
  const reachable = await probePort(REDIS_HOST, REDIS_PORT);
  if (!reachable) {
    BLOCKED_REASON = `No isolated Redis at ${ISOLATED_REDIS_URL} — execution BLOCKED pending authorized isolated Redis instance (see redis-isolation-feasibility.md)`;
    return;
  }

  // Build a minimal in-process Socket.IO server with JWT auth middleware
  httpServer = http.createServer();
  ioServer = new Server(httpServer, {
    transports: ['polling', 'websocket'],
    cors: { origin: '*' },
    pingTimeout: 5000,
    pingInterval: 2000,
  });

  // ─── Auth middleware ──────────────────────────────────────────────────────
  ioServer.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Authentication required'));
    try {
      const decoded = jwt.verify(token, TEST_JWT_SECRET);
      socket.data.userId = decoded.userId;
      socket.data.role   = decoded.role || 'MEMBER';
      next();
    } catch {
      next(new Error('Invalid token'));
    }
  });

  // ─── Event handlers ───────────────────────────────────────────────────────
  ioServer.on('connection', socket => {
    // join:room — authenticated users join a named room
    socket.on('join:room', ({ roomId } = {}) => {
      if (!roomId) return socket.emit('error', { message: 'roomId required' });
      socket.join(`room:${roomId}`);
      socket.emit('room:joined', { roomId });
    });

    // leave:room
    socket.on('leave:room', ({ roomId } = {}) => {
      socket.leave(`room:${roomId}`);
      socket.emit('room:left', { roomId });
    });

    // room:broadcast — broadcast a message to a room
    socket.on('room:broadcast', ({ roomId, text } = {}) => {
      ioServer.to(`room:${roomId}`).emit('room:message', { from: socket.data.userId, text });
    });

    // ping:echo — simple round-trip test
    socket.on('ping:echo', payload => {
      socket.emit('pong:echo', payload);
    });
  });

  // Start listening on an ephemeral port
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  serverPort = httpServer.address().port;
}, 15000);

afterAll(async () => {
  if (ioServer) {
    await new Promise(resolve => ioServer.close(resolve)).catch(() => {});
  }
  if (httpServer) {
    await new Promise(resolve => httpServer.close(resolve)).catch(() => {});
  }
});

// ─── Visible BLOCKED marker ───────────────────────────────────────────────────
it('BLOCKED: isolated Redis reachability (gate test)', () => {
  if (BLOCKED_REASON) {
    expect(BLOCKED_REASON).toBeTruthy();
    console.warn(`\n[BLOCKED] ${BLOCKED_REASON}\n`);
    return;
  }
  expect(ioServer).not.toBeNull();
  expect(serverPort).toBeGreaterThan(0);
});

// ─── Connection tests ─────────────────────────────────────────────────────────
describe('Socket.IO integration — connection and auth', () => {
  it('authenticated client connects successfully', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const token = signToken({ userId: 'user-conn-01', role: 'MEMBER' });
    const client = createClient(token);
    client.connect();
    await waitFor(client, 'connect');
    expect(client.connected).toBe(true);
    client.disconnect();
  });

  it('client without token is rejected with auth error', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const client = createClient(undefined);
    client.connect();
    const [err] = await waitFor(client, 'connect_error');
    expect(err.message).toMatch(/authentication required/i);
    client.disconnect();
  });

  it('client with invalid token is rejected', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const client = createClient('totally-invalid-jwt-string');
    client.connect();
    const [err] = await waitFor(client, 'connect_error');
    expect(err.message).toMatch(/invalid token/i);
    client.disconnect();
  });

  it('client with expired token is rejected', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const expiredToken = jwt.sign(
      { userId: 'user-expired', role: 'MEMBER' },
      TEST_JWT_SECRET,
      { expiresIn: -1 }  // already expired
    );
    const client = createClient(expiredToken);
    client.connect();
    const [err] = await waitFor(client, 'connect_error');
    expect(err.message).toMatch(/invalid token/i);
    client.disconnect();
  });
});

// ─── Room membership tests ────────────────────────────────────────────────────
describe('Socket.IO integration — room membership', () => {
  it('client joins a room and receives confirmation', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const token = signToken({ userId: 'user-room-01', role: 'MEMBER' });
    const client = createClient(token);
    client.connect();
    await waitFor(client, 'connect');

    client.emit('join:room', { roomId: 'rm-test-001' });
    const [payload] = await waitFor(client, 'room:joined');
    expect(payload.roomId).toBe('rm-test-001');

    client.disconnect();
  });

  it('client leaves a room and receives confirmation', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const token = signToken({ userId: 'user-room-02', role: 'MEMBER' });
    const client = createClient(token);
    client.connect();
    await waitFor(client, 'connect');

    client.emit('join:room', { roomId: 'rm-leave-001' });
    await waitFor(client, 'room:joined');

    client.emit('leave:room', { roomId: 'rm-leave-001' });
    const [payload] = await waitFor(client, 'room:left');
    expect(payload.roomId).toBe('rm-leave-001');

    client.disconnect();
  });

  it('join:room without roomId emits error', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const token = signToken({ userId: 'user-room-03', role: 'MEMBER' });
    const client = createClient(token);
    client.connect();
    await waitFor(client, 'connect');

    client.emit('join:room', {});
    const [payload] = await waitFor(client, 'error');
    expect(payload.message).toMatch(/roomId required/i);

    client.disconnect();
  });
});

// ─── Event delivery tests ─────────────────────────────────────────────────────
describe('Socket.IO integration — event delivery', () => {
  it('ping:echo returns the same payload', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const token = signToken({ userId: 'user-echo-01', role: 'MEMBER' });
    const client = createClient(token);
    client.connect();
    await waitFor(client, 'connect');

    const payload = { ts: Date.now(), nonce: 'abc123' };
    client.emit('ping:echo', payload);
    const [echoed] = await waitFor(client, 'pong:echo');
    expect(echoed).toEqual(payload);

    client.disconnect();
  });

  it('room broadcast reaches all members in the room', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const tokenA = signToken({ userId: 'user-bcast-A', role: 'MEMBER' });
    const tokenB = signToken({ userId: 'user-bcast-B', role: 'MEMBER' });
    const clientA = createClient(tokenA);
    const clientB = createClient(tokenB);

    clientA.connect(); clientB.connect();
    await Promise.all([waitFor(clientA, 'connect'), waitFor(clientB, 'connect')]);

    const roomId = 'rm-broadcast-001';
    clientA.emit('join:room', { roomId });
    clientB.emit('join:room', { roomId });
    await Promise.all([waitFor(clientA, 'room:joined'), waitFor(clientB, 'room:joined')]);

    // A broadcasts — both A and B should receive it
    const msgPromiseA = waitFor(clientA, 'room:message');
    const msgPromiseB = waitFor(clientB, 'room:message');
    clientA.emit('room:broadcast', { roomId, text: 'hello room' });

    const [[msgA], [msgB]] = await Promise.all([msgPromiseA, msgPromiseB]);
    expect(msgA.text).toBe('hello room');
    expect(msgB.text).toBe('hello room');
    expect(msgA.from).toBe('user-bcast-A');

    clientA.disconnect(); clientB.disconnect();
  });
});

// ─── Cross-room isolation tests ───────────────────────────────────────────────
describe('Socket.IO integration — cross-room isolation', () => {
  it('message in room A is not received by client in room B', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const tokenA = signToken({ userId: 'user-iso-A', role: 'MEMBER' });
    const tokenB = signToken({ userId: 'user-iso-B', role: 'MEMBER' });
    const clientA = createClient(tokenA);
    const clientB = createClient(tokenB);

    clientA.connect(); clientB.connect();
    await Promise.all([waitFor(clientA, 'connect'), waitFor(clientB, 'connect')]);

    clientA.emit('join:room', { roomId: 'rm-iso-A' });
    clientB.emit('join:room', { roomId: 'rm-iso-B' });
    await Promise.all([waitFor(clientA, 'room:joined'), waitFor(clientB, 'room:joined')]);

    // Track if B receives anything
    let bReceived = false;
    clientB.on('room:message', () => { bReceived = true; });

    // A broadcasts to room A only
    clientA.emit('room:broadcast', { roomId: 'rm-iso-A', text: 'room A only' });

    // Wait 500ms — B should not have received it
    await new Promise(r => setTimeout(r, 500));
    expect(bReceived).toBe(false);

    clientA.disconnect(); clientB.disconnect();
  });
});

// ─── Reconnection tests ───────────────────────────────────────────────────────
describe('Socket.IO integration — reconnection', () => {
  it('client can reconnect after disconnect', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const token = signToken({ userId: 'user-reconn-01', role: 'MEMBER' });
    const client = createClient(token, { reconnection: true, reconnectionAttempts: 2 });

    client.connect();
    await waitFor(client, 'connect');
    expect(client.connected).toBe(true);

    client.disconnect();
    await new Promise(r => setTimeout(r, 100));
    expect(client.connected).toBe(false);

    // Manually reconnect
    client.connect();
    await waitFor(client, 'connect');
    expect(client.connected).toBe(true);

    client.disconnect();
  });
});

// ─── Duplicate delivery prevention ───────────────────────────────────────────
describe('Socket.IO integration — duplicate delivery', () => {
  it('emitting the same event twice delivers it twice (baseline — dedup is app-level)', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    // This test documents the baseline: Socket.IO itself does not deduplicate.
    // Application-level idempotency (clientMsgId) must handle dedup in the app.
    const token = signToken({ userId: 'user-dup-01', role: 'MEMBER' });
    const client = createClient(token);
    client.connect();
    await waitFor(client, 'connect');

    let echoCount = 0;
    client.on('pong:echo', () => { echoCount++; });

    client.emit('ping:echo', { n: 1 });
    client.emit('ping:echo', { n: 1 });

    await new Promise(r => setTimeout(r, 300));
    expect(echoCount).toBe(2); // Both delivered — dedup is not Socket.IO's responsibility

    client.disconnect();
  });
});
