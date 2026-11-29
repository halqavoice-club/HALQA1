# NEW-005 Runbook: Redis Outage and In-Memory Rate Limiter Fallback

## Purpose

Operational guidance for detecting a Redis outage, confirming that the in-memory rate limiter fallback is active, safely restarting the backend once Redis recovers, and understanding the multi-instance implications of the fallback.

## Points

1. **Limitation** — `createCachedUserRateLimiter` selects its backend (Redis or in-memory) on the first request and stores the result in `selectedLimiter` permanently for the lifetime of the process. After Redis recovers, the process continues using the in-memory limiter until it is restarted. There is no automatic re-connection and re-selection at runtime.

2. **Detecting a Redis outage** — Look for the log pattern `[userRateLimiter] Redis error` in the Winston logs (stdout or the PM2 log file, typically `~/.pm2/logs/halqa-backend-error.log`). A cluster of these entries appearing in quick succession indicates an ongoing Redis outage. The middleware downgrades silently to in-memory limiting after the first error; subsequent requests will not log further errors unless the connection attempt is retried.

3. **Verifying that the memory fallback is active** — Rate-limited requests will continue to succeed (or be rate-limited) without Redis errors being returned to the client. The in-memory counters are process-local, so cross-process request distribution is lost. You can confirm fallback mode by observing that `[userRateLimiter] Redis error` log entries have appeared and that requests are still being processed normally.

4. **Safe restart procedure** — Once Redis has recovered, verify the recovery with `redis-cli ping` (expected response: `PONG`) or via the application health endpoint. Then restart the backend with `pm2 restart halqa-backend`. The in-memory counters reset on restart, which is acceptable — any users who were close to their rate limit will have their counter cleared, but this is a minor and time-bounded inconsistency.

5. **Multi-instance warning** — The current deployment is single-process (`pm2 instances: 1`, fork mode). If the deployment is scaled to multiple processes or multiple nodes in the future, the in-memory fallback gives per-process limits only. The effective rate limit becomes `perProcessLimit × numberOfProcesses`, which may be significantly higher than intended. Redis is required for distributed enforcement in any multi-process or multi-node configuration.

6. **Monitoring recommendation** — Configure an alert on the log pattern `[userRateLimiter] Redis error` that fires after 3 or more occurrences within 60 seconds. This can be implemented via a Grafana/Prometheus log-based alert, or via a Slack/PagerDuty transport added to the Winston logger. Early detection minimises the window during which distributed rate limiting is degraded.
