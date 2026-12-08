'use strict';
/**
 * BullMQ Integration Tests (WS7 / FEAT-007)
 *
 * BLOCKED: Requires an isolated Redis instance at process.env.ISOLATED_REDIS_URL
 * (default: redis://127.0.0.1:6390). BullMQ requires Redis for all queue
 * operations. Port 6379 (user's Memurai service) must never be used by tests.
 *
 * To unblock: start an isolated Redis/Memurai/Valkey instance on port 6390
 * (see redis-isolation-feasibility.md), then re-run:
 *   npm run test:integration -- --testPathPattern=bullmq-integration
 *
 * When unblocked, tests cover: queue creation, job processing, retry/backoff,
 * failed-job retention, dead-letter handling, reprocessing, duplicate-job
 * protection, worker interruption/recovery.
 *
 * All queues use the prefix 'halqa-itest-' and are cleaned up in afterAll.
 */

const { Queue, Worker, QueueEvents } = require('bullmq');
const net = require('net');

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

// BullMQ connection options derived from the isolated URL
function getConnection() {
  return { host: REDIS_HOST, port: REDIS_PORT };
}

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

// ─── Queue/worker registry for cleanup ───────────────────────────────────────
const _queuesToClose = [];
const _workersToClose = [];
const _queueEventsToClose = [];

function trackQueue(q)  { _queuesToClose.push(q); return q; }
function trackWorker(w) { _workersToClose.push(w); return w; }
function trackQE(qe)    { _queueEventsToClose.push(qe); return qe; }

// ─── Queue name helper — all names prefixed 'halqa-itest-' ───────────────────
let _queueSeq = 0;
function qname(label) {
  return `halqa-itest-${label}-${Date.now()}-${++_queueSeq}`;
}

// ─── beforeAll: probe, set BLOCKED_REASON if unreachable ─────────────────────
beforeAll(async () => {
  const reachable = await probePort(REDIS_HOST, REDIS_PORT);
  if (!reachable) {
    BLOCKED_REASON = `No isolated Redis at ${ISOLATED_REDIS_URL} — execution BLOCKED pending authorized isolated Redis instance (see redis-isolation-feasibility.md)`;
  }
}, 10000);

afterAll(async () => {
  // Close in reverse creation order: workers → queueEvents → queues
  for (const w of _workersToClose.reverse()) {
    await w.close().catch(() => {});
  }
  for (const qe of _queueEventsToClose.reverse()) {
    await qe.close().catch(() => {});
  }
  for (const q of _queuesToClose.reverse()) {
    await q.obliterate({ force: true }).catch(() => {});
    await q.close().catch(() => {});
  }
}, 30000);

// ─── Visible BLOCKED marker ───────────────────────────────────────────────────
it('BLOCKED: isolated Redis reachability (gate test)', () => {
  if (BLOCKED_REASON) {
    expect(BLOCKED_REASON).toBeTruthy();
    console.warn(`\n[BLOCKED] ${BLOCKED_REASON}\n`);
    return;
  }
  // If we reach here, the isolated Redis is reachable
  expect(REDIS_PORT).not.toBe(6379); // safety assertion: never 6379
});

// ─── Queue creation ───────────────────────────────────────────────────────────
describe('BullMQ integration — queue creation', () => {
  it('creates a queue and reports zero waiting jobs initially', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const q = trackQueue(new Queue(qname('create'), { connection: getConnection() }));
    const counts = await q.getJobCounts('waiting', 'active', 'completed', 'failed');
    expect(counts.waiting).toBe(0);
    expect(counts.active).toBe(0);
  });
});

// ─── Job processing ───────────────────────────────────────────────────────────
describe('BullMQ integration — job processing', () => {
  it('adds a job and a worker processes it successfully', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const queueName = qname('process');
    const q  = trackQueue(new Queue(queueName, { connection: getConnection() }));
    const qe = trackQE(new QueueEvents(queueName, { connection: getConnection() }));

    const processed = [];
    const worker = trackWorker(new Worker(
      queueName,
      async job => { processed.push(job.data); },
      { connection: getConnection(), concurrency: 1 }
    ));

    const job = await q.add('test-job', { value: 'hello-bullmq' });
    await job.waitUntilFinished(qe, 30000);

    expect(processed).toHaveLength(1);
    expect(processed[0].value).toBe('hello-bullmq');

    await worker.close();
  }, 15000);

  it('processes multiple jobs in order (FIFO)', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const queueName = qname('fifo');
    const q  = trackQueue(new Queue(queueName, { connection: getConnection() }));
    const qe = trackQE(new QueueEvents(queueName, { connection: getConnection() }));

    const order = [];
    const worker = trackWorker(new Worker(
      queueName,
      async job => { order.push(job.data.seq); },
      { connection: getConnection(), concurrency: 1 }
    ));

    const jobs = await Promise.all([
      q.add('j1', { seq: 1 }),
      q.add('j2', { seq: 2 }),
      q.add('j3', { seq: 3 }),
    ]);

    await Promise.all(jobs.map(j => j.waitUntilFinished(qe, 30000)));
    expect(order).toEqual([1, 2, 3]);

    await worker.close();
  }, 20000);
});

// ─── Retry / backoff ─────────────────────────────────────────────────────────
describe('BullMQ integration — retry and backoff', () => {
  it('retries a failing job the configured number of times', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const queueName = qname('retry');
    const q  = trackQueue(new Queue(queueName, { connection: getConnection() }));
    const qe = trackQE(new QueueEvents(queueName, { connection: getConnection() }));

    let attempts = 0;
    const worker = trackWorker(new Worker(
      queueName,
      async () => {
        attempts++;
        if (attempts < 3) throw new Error('transient failure');
      },
      { connection: getConnection(), concurrency: 1 }
    ));

    const job = await q.add('retry-job', { x: 1 }, {
      attempts: 3,
      backoff: { type: 'fixed', delay: 100 },
    });

    await job.waitUntilFinished(qe, 30000);
    expect(attempts).toBe(3);

    await worker.close();
  }, 20000);

  it('moves a job to failed state when all retries exhausted', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const queueName = qname('exhaust');
    const q  = trackQueue(new Queue(queueName, { connection: getConnection() }));
    const qe = trackQE(new QueueEvents(queueName, { connection: getConnection() }));

    const worker = trackWorker(new Worker(
      queueName,
      async () => { throw new Error('always fails'); },
      { connection: getConnection(), concurrency: 1 }
    ));

    const job = await q.add('fail-job', { x: 2 }, {
      attempts: 2,
      backoff: { type: 'fixed', delay: 50 },
    });

    await expect(job.waitUntilFinished(qe, 30000)).rejects.toThrow();

    const failedJobs = await q.getFailed();
    const found = failedJobs.find(j => j.id === job.id);
    expect(found).toBeDefined();
    expect(found.failedReason).toMatch(/always fails/);

    await worker.close();
  }, 20000);
});

// ─── Failed-job retention (dead-letter) ──────────────────────────────────────
describe('BullMQ integration — failed-job retention', () => {
  it('retains failed jobs up to removeOnFail count', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const queueName = qname('retention');
    const q  = trackQueue(new Queue(queueName, { connection: getConnection() }));
    const qe = trackQE(new QueueEvents(queueName, { connection: getConnection() }));

    const worker = trackWorker(new Worker(
      queueName,
      async () => { throw new Error('retained failure'); },
      { connection: getConnection(), concurrency: 1 }
    ));

    // Add 3 jobs that will all fail; retain up to 100 failed jobs
    const jobs = await Promise.all([
      q.add('rf1', {}, { attempts: 1, removeOnFail: { count: 100 } }),
      q.add('rf2', {}, { attempts: 1, removeOnFail: { count: 100 } }),
      q.add('rf3', {}, { attempts: 1, removeOnFail: { count: 100 } }),
    ]);

    await Promise.allSettled(jobs.map(j => j.waitUntilFinished(qe, 30000)));

    const failedCount = await q.getFailedCount();
    expect(failedCount).toBeGreaterThanOrEqual(3);

    await worker.close();
  }, 25000);
});

// ─── Reprocessing (retry failed jobs) ────────────────────────────────────────
describe('BullMQ integration — reprocessing', () => {
  it('retries a previously failed job and it succeeds on the second attempt', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const queueName = qname('reprocess');
    const q  = trackQueue(new Queue(queueName, { connection: getConnection() }));
    const qe = trackQE(new QueueEvents(queueName, { connection: getConnection() }));

    // First worker: always fails
    const failWorker = trackWorker(new Worker(
      queueName,
      async () => { throw new Error('first attempt fails'); },
      { connection: getConnection(), concurrency: 1 }
    ));

    const job = await q.add('reprocess-job', { data: 'x' }, {
      attempts: 1,
      removeOnFail: false,
    });

    await expect(job.waitUntilFinished(qe, 30000)).rejects.toThrow();
    await failWorker.close();

    // Retry the failed job manually
    const failedJobs = await q.getFailed();
    const failedJob = failedJobs.find(j => j.id === job.id);
    expect(failedJob).toBeDefined();

    // Second worker: always succeeds
    let reprocessed = false;
    const successWorker = trackWorker(new Worker(
      queueName,
      async () => { reprocessed = true; },
      { connection: getConnection(), concurrency: 1 }
    ));

    // Retry via moveToDelayed(0) → waiting
    await failedJob.retry('failed');

    // Wait for the retried job to complete
    await new Promise(r => setTimeout(r, 3000));
    expect(reprocessed).toBe(true);

    await successWorker.close();
  }, 25000);
});

// ─── Duplicate-job protection ────────────────────────────────────────────────
describe('BullMQ integration — duplicate-job protection', () => {
  it('jobId deduplication: second add with same jobId is ignored', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const queueName = qname('dedup');
    const q  = trackQueue(new Queue(queueName, { connection: getConnection() }));
    const qe = trackQE(new QueueEvents(queueName, { connection: getConnection() }));

    const processed = [];
    const worker = trackWorker(new Worker(
      queueName,
      async job => { processed.push(job.id); },
      { connection: getConnection(), concurrency: 1 }
    ));

    const jobId = `dedup-fixed-id-${Date.now()}`;
    const job1 = await q.add('dedup-job', { n: 1 }, { jobId });
    const job2 = await q.add('dedup-job', { n: 2 }, { jobId }); // duplicate

    // job2 should return the same job as job1
    expect(job2.id).toBe(job1.id);

    await job1.waitUntilFinished(qe, 30000);

    // Only one job should have been processed
    const uniqueIds = [...new Set(processed)];
    expect(uniqueIds).toHaveLength(1);
    expect(uniqueIds[0]).toBe(jobId);

    await worker.close();
  }, 20000);
});

// ─── Worker interruption and recovery ────────────────────────────────────────
describe('BullMQ integration — worker interruption and recovery', () => {
  it('jobs queued while worker is down are processed after worker restarts', async () => {
    if (BLOCKED_REASON) { console.warn(`[BLOCKED] ${BLOCKED_REASON}`); return; }
    const queueName = qname('interrupt');
    const q  = trackQueue(new Queue(queueName, { connection: getConnection() }));
    const qe = trackQE(new QueueEvents(queueName, { connection: getConnection() }));

    // Add jobs while no worker is running
    const jobs = await Promise.all([
      q.add('queued-1', { seq: 1 }),
      q.add('queued-2', { seq: 2 }),
    ]);

    // Verify jobs are waiting (no worker yet)
    const waitingCount = await q.getWaitingCount();
    expect(waitingCount).toBeGreaterThanOrEqual(2);

    // Start a worker — it should pick up all queued jobs
    const processed = [];
    const worker = trackWorker(new Worker(
      queueName,
      async job => { processed.push(job.data.seq); },
      { connection: getConnection(), concurrency: 2 }
    ));

    await Promise.all(jobs.map(j => j.waitUntilFinished(qe, 30000)));
    expect(processed.sort()).toEqual([1, 2]);

    await worker.close();
  }, 25000);
});
