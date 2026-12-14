# Audio E2E Runbook — HALQA Voice Club

**Phase 6 / D-6**  
**Branch:** `feat/lk007-phase6a`  
**Authority:** `08-phase5-authorization-package.md` §4.1 D-6, §12 (TURN design), §15 (CI)

---

## 1. Prerequisites

| Requirement | Version / Notes |
|---|---|
| Node.js (backend) | 22.x |
| Node.js (frontend) | 20.x |
| sox | ≥ 14.4.2 on PATH — currently **ABSENT** on local gate (prerequisite gap, not remediated here) |
| LiveKit binary or Docker | `livekit/livekit-server:v1.9.10` dev mode (devkey/secret, port 7880) |
| MariaDB/MySQL | Dedicated test DB `halqa_audio_test` (name must contain `test`) |
| Playwright browsers | `npx playwright install --with-deps chromium` (Playwright 1.65.1 pinned) |
| coturn | **TURN gate only** — see §4. Currently BLOCKED / under evaluation. |

---

## 2. Environment setup

Copy `.env.test.example` to `.env.test` in `frontend/e2e/voice-audio/` and fill in real values:

```powershell
$wt = "c:\Users\Public\class management\nurul yaqin class ms\.worktrees\lk007-phase6a"
Copy-Item "$wt\frontend\e2e\voice-audio\.env.test.example" `
          "$wt\frontend\e2e\voice-audio\.env.test"
# Edit .env.test: set passwords, user IDs, DB URL
```

The real `.env.test` is git-ignored by the root `.gitignore` (`.env.*` pattern). **Never commit it.**

---

## 3. Local gate execution procedure

### 3.1 Baseline verification

```powershell
$repo = "c:\Users\Public\class management\nurul yaqin class ms"
$wt   = "$repo\.worktrees\lk007-phase6a"
git -C $repo status                           # main intact, pre-existing noise only
git -C $wt   status                           # clean at branch tip
git -C $wt   log --oneline -1                 # e6ad64a (Phase 6A tip)
git -C $repo diff --shortstat main feat/lk007-phase6a   # growing after Phase 6 commits
```

### 3.2 Environment validation (fail fast)

```powershell
node --version          # expect 22.x (backend) or 20.x (frontend)
npm --version
sox --version           # MUST resolve >= 14.4.2 (currently ABSENT locally)
Get-Command sox -ErrorAction SilentlyContinue
Test-Path "$wt\frontend\node_modules\livekit-client"   # dependency install present
Test-Path "$wt\backend\node_modules\socket.io-client"
```

### 3.3 Fixture generation

```powershell
Set-Location "$wt\frontend\e2e\voice-audio\fixtures"
.\generate-fixtures.ps1    # writes 5 WAVs + SHA-256 records
# Verify validator passes (run after fixtures exist)
# node ..\helpers\fixture-validator.ts  (via tsx or the spec's beforeAll)
```

### 3.4 Service readiness

```powershell
Invoke-RestMethod http://127.0.0.1:5000/health
Invoke-WebRequest http://127.0.0.1:3000 -UseBasicParsing | Select-Object StatusCode
Test-NetConnection 127.0.0.1 -Port 7880   # LiveKit dev server
```

### 3.5 Account seeding

```powershell
Set-Location "$wt\backend"
$env:NODE_ENV = "test"
$env:TEST_DATABASE_URL = "mysql://audio_e2e:PASSWORD@127.0.0.1:3306/halqa_audio_test"
$env:AUDIO_E2E_HOST_EMAIL = "audio-host@halqa.test"
$env:AUDIO_E2E_HOST_PASSWORD = "<from operator vault>"
$env:AUDIO_E2E_PARTICIPANT_EMAIL = "audio-participant@halqa.test"
$env:AUDIO_E2E_PARTICIPANT_PASSWORD = "<from operator vault>"
node src\prisma\seed-audio-e2e-accounts.js
# prints {"hostUserId":"...","participantUserId":"...","emails":{...}}
```

### 3.6 Test execution

```powershell
# Audio E2E suite (all criteria AC-01..AC-14, TA-019 backend leg)
Set-Location "$wt\frontend"
npm run test:e2e:audio

# Calibration script (TA-003)
npm run test:e2e:audio:calibrate

# Backend socket-auth integration (TA-019)
Set-Location "$wt\backend"
$env:DATABASE_URL = $env:TEST_DATABASE_URL
$env:JWT_SECRET   = "<test secret>"
node test-safety\run-integration.js src/tests/integration/voice-socket-auth.integration.test.js
```

### 3.7 Report inspection and cleanup

```powershell
Get-Content "$wt\frontend\e2e\voice-audio\artifacts\audio-analysis-result.json"
Get-Content "$wt\frontend\e2e\voice-audio\artifacts\audio-analysis-result-reverse.json"
Get-Content "$wt\frontend\e2e\voice-audio\fixtures\calibration-results.json"
# Optional: open HTML report
Start-Process "$wt\frontend\playwright.audio-report\index.html"
# Optional: wipe generated fixtures
Remove-Item "$wt\frontend\e2e\voice-audio\fixtures\*.wav" -ErrorAction SilentlyContinue
```

---

## 4. TURN gate design (D-2 — design only, not deployed)

### 4.1 coturn image evaluation

| Item | Value |
|---|---|
| Image under evaluation | `coturn/coturn:4.19.2-r0` |
| Digest status | **PENDING** — vulnerability and provenance verification required before pinning |
| Superseded image | `coturn/coturn:4.6.2` — do NOT use (per owner decision D-2) |
| Production deployment | **NOT AUTHORIZED** in this phase |

The full image digest must be verified via `docker manifest inspect` and cross-referenced against the coturn project's published release SHAs before any deployment. Update this runbook with the verified digest before provisioning.

### 4.2 coturn configuration (design)

```yaml
# docker-compose snippet (design only — not deployed)
# Replace <DIGEST> with the verified sha256 digest after provenance verification
services:
  coturn:
    image: coturn/coturn:4.19.2-r0@sha256:<DIGEST_PENDING_VERIFICATION>
    ports:
      - "3478:3478/udp"
      - "3478:3478/tcp"
    environment:
      DETECT_EXTERNAL_IP: "yes"
      TURN_REST_SHARED_SECRET: "${AUDIO_E2E_TURN_SHARED_SECRET}"
      MIN_PORT: 50000
      MAX_PORT: 50100
    command: >
      --log-file=stdout
      --external-ip=$(detect-external-ip)
      --listening-port=3478
      --relay-ip=$(detect-external-ip)
      --min-port=50000
      --max-port=50100
      --use-auth-secret
      --static-auth-secret=${AUDIO_E2E_TURN_SHARED_SECRET}
      --realm=halqa.test
      --prometheus
      --no-tlsv1
      --no-tlsv1_1
```

### 4.3 TURN credential rotation

- Rotation cadence: **7 days**
- Emergency rotation procedure: rotate `AUDIO_E2E_TURN_SHARED_SECRET` in GitHub Actions environment secrets and in the coturn deployment simultaneously; restart coturn; existing in-flight TURN sessions expire naturally (≤ 1 h credential TTL)
- Credential type: REST/HMAC time-limited (username = expiry timestamp, password = HMAC-SHA1 of shared secret)

### 4.4 LiveKit ICE advertisement

Configure only in the scheduled test environment via LiveKit runtime config — no repository production code changes:

```yaml
# LiveKit server config snippet (scheduled test environment only)
rtc:
  ice_config:
    ice_credential_timeout: 3600
    stun_servers:
      - url: "stun:<TURN_HOST>:3478"
    turn_servers:
      - url: "turn:<TURN_HOST>:3478?transport=udp"
        username: "${TURN_USERNAME}"
        credential: "${TURN_CREDENTIAL}"
      - url: "turn:<TURN_HOST>:3478?transport=tcp"
        username: "${TURN_USERNAME}"
        credential: "${TURN_CREDENTIAL}"
```

### 4.5 D-3 relay-forcing gate

The `NEXT_PUBLIC_AUDIO_E2E_FORCE_RELAY_ICE=1` env var is consumed in `frontend/src/hooks/useLiveKit.ts` (Phase 6 D-3 addition). It must:

- **NEVER** be set in production builds or `.env.production`
- Only be set in `frontend/e2e/voice-audio/.env.test` on the designated local gate machine
- Always be accompanied by `NEXT_PUBLIC_AUDIO_E2E_TURN_URLS`, `NEXT_PUBLIC_AUDIO_E2E_TURN_USERNAME`, `NEXT_PUBLIC_AUDIO_E2E_TURN_CREDENTIAL`

The TA-018 test **must** assert the selected ICE candidate pair is `relay`. A non-relay pair with this flag active counts as FAIL (invalid coverage).

---

## 5. Scheduled suite cadence (D-5)

| Trigger | Workflow | Tests run |
|---|---|---|
| Nightly 03:00 UTC | `audio-e2e-scheduled.yml` | TA-016 (TTL), TA-017/TA-018 (TURN) |
| Release-candidate dispatch | `audio-e2e-scheduled.yml` (workflow_dispatch, `release_gate: true`) | Same |
| PR/push | `audio-e2e.yml` | TA-001..TA-015, TA-019; TA-016/017/018 deferred |

The release gate **fails** unless every mandatory criterion reads `EXECUTED_PASS` from the `scheduled-audio-results` artifact no older than 36 hours. A stale artifact yields `BLOCKED_STALE_SCHEDULED_RESULTS`.

**No silent skips** — every deferred or blocked criterion prints an explicit status line.

---

## 6. Calibration procedure and recalibration triggers

### 6.1 Initial calibration

Run the calibration script after any fresh environment setup:

```powershell
Set-Location "$wt\frontend"
npm run test:e2e:audio:calibrate
# Writes: frontend/e2e/voice-audio/fixtures/calibration-results.json
```

Calibration FAILS (and must be investigated) when `measuredMarginDb < 30 dB`. **Never** loosen thresholds below the 20 dB floor.

### 6.2 Recalibration triggers

Recalibration is **mandatory** when any of the following change:

| Change | Action |
|---|---|
| LiveKit server image/binary version | Recalibrate immediately |
| Playwright/Chromium revision | Recalibrate immediately |
| `audioCaptureDefaults` or publish defaults in `useLiveKit.ts` | Recalibrate immediately |
| Fixture amplitude/format | Regenerate fixtures and recalibrate |
| Runner OS image change | Recalibrate on the new image |

A fingerprint mismatch logs a mandatory recalibration notice and downgrades tone criteria to the hard floors until recalibration executes.

---

## 7. Troubleshooting

### 7.1 Fixtures fail validation

```
FixtureValidationError: host-440hz-10s.wav: File does not exist
```

Run `generate-fixtures.sh` (Linux) or `generate-fixtures.ps1` (Windows). sox must be on PATH.

### 7.2 Backend socket-auth test `JWT_SECRET is required`

Set `$env:JWT_SECRET` before invoking `run-integration.js`.

### 7.3 `ELEMENT_NOT_FOUND` in Layer 1 analysis

The `data-remote-identity` attribute is missing from the audio element. Verify the Phase 6 `attachAudio` change is present in `useLiveKit.ts`:

```
el.setAttribute('data-remote-identity', identity)
```

### 7.4 `CONTEXT_RESUME_TIMEOUT` in Layer 1 analysis

AudioContext could not resume within 5 s. Verify the browser process group has `--autoplay-policy=no-user-gesture-required` (flag-permissive group) or that the Enable Audio gesture was performed (TA-011 path).

### 7.5 Backend unit count guard fails (`npm test`)

Expected: `DESTRUCTIVE_TESTS` 32, `discovered` 268. If a new integration test was added without updating `safe-test-manifest.js`, append its path to `DESTRUCTIVE_TESTS` and update the count in `prisma-client-unit-guard.test.js`.

### 7.6 TA-017/TA-018 always BLOCKED

Expected — TURN infrastructure is not deployed. Status is BLOCKED, never silently skipped. Deploy coturn per §4 and provision the `audio-e2e-self-hosted` runner to unblock.

### 7.7 `wait-on` version pinning

All `wait-on` invocations use exact-version `npx wait-on@8.0.1` (D-4). If a different version is installed globally, the pinned invocation still uses 8.0.1 — this is correct behavior.

---

## 8. Status vocabulary

| Status | Meaning |
|---|---|
| `EXECUTED_PASS` | Test ran and passed |
| `EXECUTED_FAIL` | Test ran and failed |
| `DEFERRED_TO_SCHEDULED_SUITE` | Criterion runs only in the nightly/dispatch scheduled suite |
| `BLOCKED` | Named infrastructure or runner prerequisite is missing |
| `NOT_APPLICABLE` | Criterion is out of scope (e.g., mobile criteria, optional NRB adjuncts) |

A criterion is **never silently skipped**. Every criterion must have one of the above statuses in every pipeline run.

---

*End of runbook. See `08-phase5-authorization-package.md` for full acceptance criteria, design decisions, and rollback procedure.*
