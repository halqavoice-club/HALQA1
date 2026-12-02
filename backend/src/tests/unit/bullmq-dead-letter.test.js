'use strict';
/**
 * REM-H12: BullMQ dead-letter observability tests.
 *
 * Verifies that the email and notification workers:
 *   1. Log structured JSON on job failure (jobId, queue, attempts, error).
 *   2. Retain up to 100 failed jobs (removeOnFail: { count: 100 }).
 *
 * All BullMQ Worker and logger calls are mocked — no Redis, no DB, no network.
 */

const EventEmitter = require('events');

// ─── Mock BullMQ ────────────────────────────────────────────────────────────
let capturedProcessor = null;
let capturedOptions   = null;

class MockWorker extends EventEmitter {
  constructor(queueName, processor, options) {
    super();
    this.queueName = queueName;
    capturedProcessor = processor;
    capturedOptions   = options;
  }
}

jest.mock('bullmq', () => ({ Worker: MockWorker }));

// ─── Mock logger ─────────────────────────────────────────────────────────────
const mockLoggerError = jest.fn();
const mockLoggerDebug = jest.fn();
const mockLoggerInfo  = jest.fn();
const mockLoggerWarn  = jest.fn();

jest.mock('../../utils/logger', () => ({
  error: mockLoggerError,
  debug: mockLoggerDebug,
  info:  mockLoggerInfo,
  warn:  mockLoggerWarn,
}));

// ─── Mock email utility ───────────────────────────────────────────────────────
jest.mock('../../utils/email', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

// ─── Mock prisma / sockets / push ────────────────────────────────────────────
jest.mock('../../utils/prisma', () => ({
  notification: { create: jest.fn().mockResolvedValue({ id: 'n1' }) },
  user:         { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
}));
jest.mock('../../sockets', () => ({ getIo: jest.fn().mockReturnValue(null) }));
jest.mock('../../utils/push',  () => ({ sendPush: jest.fn().mockResolvedValue(null) }));

// ─── Helpers ─────────────────────────────────────────────────────────────────
const fakeConnection = {};

function resetMocks() {
  mockLoggerError.mockClear();
  mockLoggerDebug.mockClear();
  capturedProcessor = null;
  capturedOptions   = null;
}

// ─── Email worker tests ───────────────────────────────────────────────────────
describe('REM-H12 — email worker dead-letter observability', () => {
  let worker;

  beforeEach(() => {
    resetMocks();
    jest.resetModules();
    // Re-apply mocks after resetModules
    jest.mock('bullmq', () => ({ Worker: MockWorker }));
    jest.mock('../../utils/logger', () => ({
      error: mockLoggerError,
      debug: mockLoggerDebug,
      info:  mockLoggerInfo,
      warn:  mockLoggerWarn,
    }));
    jest.mock('../../utils/email', () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));

    const { createEmailWorker } = require('../../workers/email.worker');
    worker = createEmailWorker(fakeConnection);
  });

  test('removeOnFail retains up to 100 failed jobs', () => {
    expect(capturedOptions).toBeDefined();
    expect(capturedOptions.removeOnFail).toEqual({ count: 100 });
  });

  test('failed event logs structured JSON with jobId, queue, attempts, error', () => {
    const fakeJob = { id: 'email-job-42', attemptsMade: 3 };
    const fakeErr = new Error('SMTP connection refused');

    worker.emit('failed', fakeJob, fakeErr);

    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(mockLoggerError.mock.calls[0][0]);
    expect(logged.event).toBe('worker.job.failed');
    expect(logged.queue).toBe('email');
    expect(logged.jobId).toBe('email-job-42');
    expect(logged.attempts).toBe(3);
    expect(logged.error).toBe('SMTP connection refused');
  });

  test('failed event handles undefined job gracefully (null fields)', () => {
    const fakeErr = new Error('Worker crash');

    worker.emit('failed', undefined, fakeErr);

    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(mockLoggerError.mock.calls[0][0]);
    expect(logged.jobId).toBeNull();
    expect(logged.attempts).toBeNull();
    expect(logged.error).toBe('Worker crash');
  });
});

// ─── Notification worker tests ────────────────────────────────────────────────
describe('REM-H12 — notification worker dead-letter observability', () => {
  let worker;

  beforeEach(() => {
    resetMocks();
    jest.resetModules();
    jest.mock('bullmq', () => ({ Worker: MockWorker }));
    jest.mock('../../utils/logger', () => ({
      error: mockLoggerError,
      debug: mockLoggerDebug,
      info:  mockLoggerInfo,
      warn:  mockLoggerWarn,
    }));
    jest.mock('../../utils/prisma', () => ({
      notification: { create: jest.fn().mockResolvedValue({ id: 'n1' }) },
      user:         { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
    }));
    jest.mock('../../sockets', () => ({ getIo: jest.fn().mockReturnValue(null) }));
    jest.mock('../../utils/push',  () => ({ sendPush: jest.fn().mockResolvedValue(null) }));

    const { createNotificationWorker } = require('../../workers/notification.worker');
    worker = createNotificationWorker(fakeConnection);
  });

  test('removeOnFail retains up to 100 failed jobs', () => {
    expect(capturedOptions).toBeDefined();
    expect(capturedOptions.removeOnFail).toEqual({ count: 100 });
  });

  test('failed event logs structured JSON with jobId, queue, attempts, error', () => {
    const fakeJob = { id: 'notif-job-99', attemptsMade: 1 };
    const fakeErr = new Error('Prisma connection lost');

    worker.emit('failed', fakeJob, fakeErr);

    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(mockLoggerError.mock.calls[0][0]);
    expect(logged.event).toBe('worker.job.failed');
    expect(logged.queue).toBe('notifications');
    expect(logged.jobId).toBe('notif-job-99');
    expect(logged.attempts).toBe(1);
    expect(logged.error).toBe('Prisma connection lost');
  });

  test('failed event handles undefined job gracefully (null fields)', () => {
    const fakeErr = new Error('Unexpected error');

    worker.emit('failed', undefined, fakeErr);

    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(mockLoggerError.mock.calls[0][0]);
    expect(logged.jobId).toBeNull();
    expect(logged.attempts).toBeNull();
    expect(logged.error).toBe('Unexpected error');
  });
});
