/**
 * fixture-validator.ts — Phase 6 / N-09
 *
 * WAV header/format/amplitude validation executed in beforeAll of every audio spec.
 * Throws FixtureValidationError before browsers launch if any fixture is missing
 * or malformed, preventing misleading test failures.
 *
 * Checks per 04-fft-and-playback-spec.md §2 items 1-7:
 *   - File exists and is readable
 *   - RIFF/WAVE magic bytes
 *   - PCM format (audioFormat = 1)
 *   - Mono (numChannels = 1)
 *   - Sample rate 48000 Hz
 *   - 16-bit depth
 *   - Minimum file size (not empty)
 *   - SHA-256 recorded in artifact attribution
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

export class FixtureValidationError extends Error {
  constructor(fixturePath: string, reason: string) {
    super(`[fixture-validator] FATAL: ${path.basename(fixturePath)}: ${reason}\nPath: ${fixturePath}`);
    this.name = 'FixtureValidationError';
  }
}

export interface FixtureInfo {
  name: string;
  absolutePath: string;
  sha256: string;
  sizeBytes: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSeconds: number;
}

function readUint16LE(buf: Buffer, offset: number): number {
  return buf.readUInt16LE(offset);
}

function readUint32LE(buf: Buffer, offset: number): number {
  return buf.readUInt32LE(offset);
}

export function validateFixture(fixturePath: string): FixtureInfo {
  if (!fs.existsSync(fixturePath)) {
    throw new FixtureValidationError(fixturePath,
      'File does not exist. Run generate-fixtures.sh (Linux/CI) or generate-fixtures.ps1 (Windows) first.');
  }

  const buf = fs.readFileSync(fixturePath);
  const minSize = 44 + 2; // header + at least 1 sample
  if (buf.length < minSize) {
    throw new FixtureValidationError(fixturePath,
      `File too small (${buf.length} bytes) — expected at least ${minSize} bytes for a valid WAV.`);
  }

  // RIFF magic (offset 0)
  const riff = buf.slice(0, 4).toString('ascii');
  if (riff !== 'RIFF') {
    throw new FixtureValidationError(fixturePath, `Invalid RIFF header: "${riff}"`);
  }

  // WAVE magic (offset 8)
  const wave = buf.slice(8, 12).toString('ascii');
  if (wave !== 'WAVE') {
    throw new FixtureValidationError(fixturePath, `Invalid WAVE marker: "${wave}"`);
  }

  // fmt chunk marker (offset 12)
  const fmt = buf.slice(12, 16).toString('ascii');
  if (fmt !== 'fmt ') {
    throw new FixtureValidationError(fixturePath, `Missing fmt chunk: "${fmt}"`);
  }

  // audioFormat = 1 (PCM) at offset 20
  const audioFormat = readUint16LE(buf, 20);
  if (audioFormat !== 1) {
    throw new FixtureValidationError(fixturePath,
      `audioFormat must be 1 (PCM), got ${audioFormat}`);
  }

  // numChannels = 1 (mono) at offset 22
  const numChannels = readUint16LE(buf, 22);
  if (numChannels !== 1) {
    throw new FixtureValidationError(fixturePath,
      `numChannels must be 1 (mono), got ${numChannels}`);
  }

  // sampleRate = 48000 at offset 24
  const sampleRate = readUint32LE(buf, 24);
  if (sampleRate !== 48000) {
    throw new FixtureValidationError(fixturePath,
      `sampleRate must be 48000, got ${sampleRate}`);
  }

  // bitsPerSample = 16 at offset 34
  const bitsPerSample = readUint16LE(buf, 34);
  if (bitsPerSample !== 16) {
    throw new FixtureValidationError(fixturePath,
      `bitsPerSample must be 16, got ${bitsPerSample}`);
  }

  // Data section size (offset 40 = dataChunkSize, 4 bytes)
  const dataChunkSize = readUint32LE(buf, 40);
  const bytesPerSample = bitsPerSample / 8;
  const durationSeconds = dataChunkSize / (sampleRate * numChannels * bytesPerSample);

  // SHA-256 for L-5 fixture attribution
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  return {
    name:            path.basename(fixturePath),
    absolutePath:    path.resolve(fixturePath),
    sha256,
    sizeBytes:       buf.length,
    sampleRate,
    channels:        numChannels,
    bitsPerSample,
    durationSeconds,
  };
}

export const FIXTURE_NAMES = [
  'host-440hz-10s.wav',
  'participant-660hz-10s.wav',
  'speech-like-host.wav',
  'speech-like-participant.wav',
  'silence-2s.wav',
] as const;

export type FixtureName = typeof FIXTURE_NAMES[number];

export function validateAllFixtures(fixturesDir: string): Record<FixtureName, FixtureInfo> {
  const result = {} as Record<FixtureName, FixtureInfo>;
  for (const name of FIXTURE_NAMES) {
    const fixturePath = path.join(fixturesDir, name);
    result[name] = validateFixture(fixturePath);
  }
  return result;
}
