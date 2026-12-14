# generate-fixtures.ps1 — deterministic sox fixture generation (Windows local gate)
# Phase 6 / N-02 — produces exactly 5 WAV files consumed by all audio E2E specs.
#
# Usage: .\generate-fixtures.ps1
# Requires: sox >= 14.4.2 on PATH
# Output dir: same directory as this script (frontend/e2e/voice-audio/fixtures/)
# Generated files are git-ignored (root .gitignore).

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Out = $ScriptDir

$soxVersion = & sox --version 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Error "[generate-fixtures] FATAL: sox is not on PATH. Install sox >= 14.4.2 before running E2E."
    exit 1
}
Write-Host "[generate-fixtures] sox version: $soxVersion"

# Tone fixtures: 10 s mono 48 kHz 16-bit PCM at -6 dBFS (amplitude 0.5)
Write-Host "[generate-fixtures] Generating host-440hz-10s.wav ..."
& sox -n -r 48000 -c 1 -b 16 "$Out\host-440hz-10s.wav"       synth 10 sine 440 vol 0.5
if ($LASTEXITCODE -ne 0) { Write-Error "sox failed for host-440hz-10s.wav"; exit 1 }

Write-Host "[generate-fixtures] Generating participant-660hz-10s.wav ..."
& sox -n -r 48000 -c 1 -b 16 "$Out\participant-660hz-10s.wav" synth 10 sine 660 vol 0.5
if ($LASTEXITCODE -ne 0) { Write-Error "sox failed for participant-660hz-10s.wav"; exit 1 }

# Broadband fixtures: 5 s mono 48 kHz 16-bit PCM at -10 dBFS (amplitude 0.3)
Write-Host "[generate-fixtures] Generating speech-like-host.wav (white noise) ..."
& sox -n -r 48000 -c 1 -b 16 "$Out\speech-like-host.wav"      synth 5  whitenoise vol 0.3
if ($LASTEXITCODE -ne 0) { Write-Error "sox failed for speech-like-host.wav"; exit 1 }

Write-Host "[generate-fixtures] Generating speech-like-participant.wav (pink noise) ..."
& sox -n -r 48000 -c 1 -b 16 "$Out\speech-like-participant.wav" synth 5 pinknoise vol 0.3
if ($LASTEXITCODE -ne 0) { Write-Error "sox failed for speech-like-participant.wav"; exit 1 }

# Silence fixture: 2 s
Write-Host "[generate-fixtures] Generating silence-2s.wav ..."
& sox -n -r 48000 -c 1 -b 16 "$Out\silence-2s.wav"           synth 2.0 sine 0 vol 0
if ($LASTEXITCODE -ne 0) { Write-Error "sox failed for silence-2s.wav"; exit 1 }

# SHA-256 hashes for fixture-validator.ts attribution
Write-Host "[generate-fixtures] Computing SHA-256 hashes ..."
$fixtures = @('host-440hz-10s.wav','participant-660hz-10s.wav','speech-like-host.wav','speech-like-participant.wav','silence-2s.wav')
foreach ($f in $fixtures) {
    $hash = Get-FileHash "$Out\$f" -Algorithm SHA256
    Write-Host "$($hash.Hash)  $f"
}

Write-Host "[generate-fixtures] Done — 5 fixtures generated in $Out"
