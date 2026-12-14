#!/usr/bin/env bash
# generate-fixtures.sh — deterministic sox fixture generation (Linux/CI)
# Phase 6 / N-01 — produces exactly 5 WAV files consumed by all audio E2E specs.
#
# Usage: bash generate-fixtures.sh
# Requires: sox >= 14.4.2 on PATH
# Output dir: same directory as this script (frontend/e2e/voice-audio/fixtures/)
# Generated files are git-ignored (root .gitignore).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$SCRIPT_DIR"

echo "[generate-fixtures] sox version: $(sox --version 2>&1 || echo 'NOT FOUND')"
if ! command -v sox &>/dev/null; then
  echo "[generate-fixtures] FATAL: sox is not on PATH. Install sox >= 14.4.2 before running E2E." >&2
  exit 1
fi

# Tone fixtures: 10 s mono 48 kHz 16-bit PCM at -6 dBFS (amplitude 0.5)
echo "[generate-fixtures] Generating host-440hz-10s.wav ..."
sox -n -r 48000 -c 1 -b 16 "$OUT/host-440hz-10s.wav"       synth 10 sine 440 vol 0.5

echo "[generate-fixtures] Generating participant-660hz-10s.wav ..."
sox -n -r 48000 -c 1 -b 16 "$OUT/participant-660hz-10s.wav" synth 10 sine 660 vol 0.5

# Broadband fixtures: 5 s mono 48 kHz 16-bit PCM at -10 dBFS (amplitude 0.3)
echo "[generate-fixtures] Generating speech-like-host.wav (white noise) ..."
sox -n -r 48000 -c 1 -b 16 "$OUT/speech-like-host.wav"      synth 5  whitenoise vol 0.3

echo "[generate-fixtures] Generating speech-like-participant.wav (pink noise) ..."
sox -n -r 48000 -c 1 -b 16 "$OUT/speech-like-participant.wav" synth 5 pinknoise vol 0.3

# Silence fixture: 2 s — version-safe trim form
echo "[generate-fixtures] Generating silence-2s.wav ..."
sox -n -r 48000 -c 1 -b 16 "$OUT/silence-2s.wav"           synth 2.0 sine 0 vol 0

# SHA-256 hashes for fixture-validator.ts attribution
echo "[generate-fixtures] Computing SHA-256 hashes ..."
for f in host-440hz-10s.wav participant-660hz-10s.wav speech-like-host.wav speech-like-participant.wav silence-2s.wav; do
  if command -v sha256sum &>/dev/null; then
    sha256sum "$OUT/$f"
  else
    shasum -a 256 "$OUT/$f"
  fi
done

echo "[generate-fixtures] Done — 5 fixtures generated in $OUT"
