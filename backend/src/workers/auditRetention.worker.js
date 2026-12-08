'use strict';
/**
 * Audit Retention BullMQ Worker (P2-007)
 * ─────────────────────────────────────────────────────────────────────────────
 * Queue: audit-retention
 * Schedule: daily at 02:00 UTC
 * Job: delete AuditLog records older than AUDIT_RETENTION_DAYS (default 365)
 */
const { Worker, Queue } = require('bullmq');
const logger = require('../utils/logger');

const QUEUE_NAME = 'audit-retention';

function createAuditRetentionWorker(connection) {
  const worker = new Worker(QUEUE_NAME, async (job) => {
    try {
      const prisma = require('../utils/prisma');
      const retentionDays = parseInt(process.env.AUDIT_RETENTION_DAYS || '365', 10);
      const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

      const result = await prisma.auditLog.deleteMany({
        where: { createdAt: { lt: cutoffDate } }
      });

      logger.info(
        `[audit-retention] Deleted ${result.count} records older than ${retentionDays} days`
      );
    } catch (err) {
      // Retention failure must not crash the server
      logger.warn(`[audit-retention] Job failed: ${err.message}`);
    }
  }, { connection });

  worker.on('failed', (job, err) =>
    logger.warn(`[audit-retention] Job ${job?.id} failed: ${err.message}`)
  );

  return worker;
}

async function scheduleAuditRetention(connection) {
  const queue = new Queue(QUEUE_NAME, { connection });
  await queue.add('audit-retention-daily', {}, {
    repeat:  { pattern: '0 2 * * *' },
    jobId:   'audit-retention-daily',
  });
}

module.exports = { createAuditRetentionWorker, scheduleAuditRetention };
