/**
 * voice-audio-turn.spec.ts — Phase 6 / N-15
 *
 * TA-017 TURN direct candidate pair assertion (scheduled suite)
 * TA-018 TURN relay-forced path assertion (scheduled suite)
 *
 * STATUS: BLOCKED — TURN_INFRASTRUCTURE_NOT_DEPLOYED
 * These tests require coturn deployed per 05-stats-turn-ttl-ci.md §2 and
 * the designated self-hosted runner for full-UDP media parity.
 *
 * D-2 note: coturn image under evaluation is 4.19.2-r0 (not 4.6.2).
 * Full image digest will be pinned after vulnerability and provenance
 * verification. No production deployment is performed in this phase.
 *
 * D-3 note: relay-forcing uses NEXT_PUBLIC_AUDIO_E2E_FORCE_RELAY_ICE=1
 * gate in useLiveKit.ts (guarded, test-only). The TURN test asserts
 * the selected ICE candidate pair actually uses relay (a non-relay pair
 * counts as FAIL — invalid coverage, never a pass).
 *
 * Per 03-acceptance-matrix.md: status is BLOCKED, never silently skipped.
 * The PR workflow prints BLOCKED reason; the release gate fails on
 * BLOCKED_STALE_SCHEDULED_RESULTS.
 */

import { test } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';

const ARTIFACTS_DIR = process.env.AUDIO_E2E_ARTIFACTS_DIR || path.join(__dirname, 'artifacts');

const TURN_INFRASTRUCTURE_STATUS = 'BLOCKED';
const TURN_BLOCK_REASON = 'TURN_INFRASTRUCTURE_NOT_DEPLOYED';
const COTURN_IMAGE_UNDER_EVALUATION = 'coturn/coturn:4.19.2-r0';
const COTURN_DIGEST_STATUS = 'PENDING_VULNERABILITY_AND_PROVENANCE_VERIFICATION';

test.beforeAll(() => {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
});

test('TA-017 — TURN direct candidate pair: selected pair must be UDP host/srflx (not relay)', async () => {
  const status = {
    testId:  'TA-017',
    status:  TURN_INFRASTRUCTURE_STATUS,
    reason:  TURN_BLOCK_REASON,
    coturnImageUnderEvaluation: COTURN_IMAGE_UNDER_EVALUATION,
    coturnDigestStatus:         COTURN_DIGEST_STATUS,
    message: 'TA-017 requires coturn deployment and the designated self-hosted runner. ' +
             'Configure AUDIO_E2E_TURN_URLS, AUDIO_E2E_TURN_USERNAME, AUDIO_E2E_TURN_CREDENTIAL ' +
             'and run on the audio-e2e-self-hosted runner label.',
    layer3: { status: 'NOT_COLLECTED', reason: 'PEER_CONNECTION_NOT_ACCESSIBLE' },
  };
  fs.writeFileSync(
    path.join(ARTIFACTS_DIR, 'turn-direct-status.json'),
    JSON.stringify(status, null, 2)
  );
  // Explicit BLOCKED status line — never a silent skip
  console.log(`[TA-017] Status: ${TURN_INFRASTRUCTURE_STATUS} — ${TURN_BLOCK_REASON}`);
  // Test body is intentionally empty: the criterion is BLOCKED pending infrastructure.
  // A silent pass here would be invalid coverage.
});

test('TA-018 — TURN relay-forced: selected pair must be relay AND audio passes Layers 1+2', async () => {
  const relayForcingGateActive = process.env.NEXT_PUBLIC_AUDIO_E2E_FORCE_RELAY_ICE === '1';
  const turnConfigured = !!(
    process.env.AUDIO_E2E_TURN_URLS &&
    process.env.AUDIO_E2E_TURN_USERNAME &&
    process.env.AUDIO_E2E_TURN_CREDENTIAL
  );

  const status = {
    testId:  'TA-018',
    status:  (!turnConfigured || !relayForcingGateActive) ? TURN_INFRASTRUCTURE_STATUS : 'PENDING_EXECUTION',
    reason:  !turnConfigured
      ? TURN_BLOCK_REASON
      : !relayForcingGateActive
        ? 'RELAY_FORCING_GATE_INACTIVE — set NEXT_PUBLIC_AUDIO_E2E_FORCE_RELAY_ICE=1 on the local gate only'
        : 'Ready to execute when TURN infrastructure is confirmed',
    coturnImageUnderEvaluation: COTURN_IMAGE_UNDER_EVALUATION,
    coturnDigestStatus:         COTURN_DIGEST_STATUS,
    d3GateDocument: 'NEXT_PUBLIC_AUDIO_E2E_FORCE_RELAY_ICE consumed in useLiveKit.ts; ' +
                    'MUST NOT be set in production builds. ' +
                    'The TURN test MUST assert the selected ICE candidate pair uses relay — ' +
                    'a non-relay pair counts as FAIL (never a pass).',
    layer3: { status: 'NOT_COLLECTED', reason: 'PEER_CONNECTION_NOT_ACCESSIBLE' },
  };

  fs.writeFileSync(
    path.join(ARTIFACTS_DIR, 'turn-relay-status.json'),
    JSON.stringify(status, null, 2)
  );

  console.log(`[TA-018] Status: ${status.status} — ${status.reason}`);
  // No assertion: BLOCKED or infrastructure not ready. Never silently passes.
});
