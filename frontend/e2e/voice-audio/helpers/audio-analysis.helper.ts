/**
 * audio-analysis.helper.ts — Phase 6 / N-06
 *
 * Layer 1 WebAudio FFT analysis injected via page.evaluate.
 * Implements the 20-item specification from 04-fft-and-playback-spec.md §2.
 *
 * Key design decisions:
 *   - Single getFloatFrequencyData path (M-4): one AnalyserNode per run.
 *   - ctx.sampleRate used for all bin math (HIGH-2): never hard-coded 48000.
 *   - analysisGraphSelfCheck (M-5): oscillator test before analysis loop.
 *   - Distinct failure stages (§2.20).
 *   - Layer 3 always NOT_COLLECTED (§1.2).
 */

import { type Page } from '@playwright/test';

export type SignatureKind = 'tone' | 'broadband';
export interface ToneSignature  { kind: 'tone';      frequencyHz: number }
export interface BroadbandSignature { kind: 'broadband'; spectrum: 'white' | 'pink' }
export type AudioSignature = ToneSignature | BroadbandSignature;

export interface AnalysisThresholds {
  minMarginDb: number;  // floor 20 dB
  minRmsDbfs:  number;  // floor -60 dBFS
  source:      'calibration-results.json' | 'floor-defaults';
}

export const FLOOR_THRESHOLDS: AnalysisThresholds = {
  minMarginDb: 20,
  minRmsDbfs:  -60,
  source:      'floor-defaults',
};

export interface Layer1Result {
  pass:              boolean;
  stage:             string;
  ctxSampleRate:     number;
  ctxState:          string;
  fftSize:           number;
  deltaFHz:          number;
  expectedBin:       number;
  windowBins:        [number, number];
  windowPeakDb:      number;
  noiseFloorDb:      number;
  marginDb:          number;
  dominanceDb:       number;
  rmsDbfs:           number;
  peakBin:           number;
  peakFrequencyHz:   number;
  samplesScheduled:  number;
  samplesValid:      number;
  invalidSampleRatio: number;
  thresholds:        AnalysisThresholds;
  analysisGraphSelfCheck: boolean;
  reason?:           string;
}

export interface Layer3Result {
  status: 'NOT_COLLECTED';
  reason: 'PEER_CONNECTION_NOT_ACCESSIBLE';
}

export const LAYER3_NOT_COLLECTED: Layer3Result = {
  status: 'NOT_COLLECTED',
  reason: 'PEER_CONNECTION_NOT_ACCESSIBLE',
};

/** Run Layer 1 analysis inside the page context via page.evaluate. */
export async function runLayer1Analysis(
  page: Page,
  expectedIdentity: string,
  expectedSignature: AudioSignature,
  competingSignature: AudioSignature,
  thresholds: AnalysisThresholds = FLOOR_THRESHOLDS,
  durationMs = 3000
): Promise<Layer1Result> {
  const result = await page.evaluate(
    async ({ identity, expected, competing, thresh, durMs }) => {
      // ── Locate element ─────────────────────────────────────────────────────
      const el = document.querySelector<HTMLAudioElement>(
        `audio[data-remote-identity="${identity}"]`
      );
      if (!el) return { pass: false, stage: 'ELEMENT_NOT_FOUND', ctxSampleRate: 0, ctxState: 'n/a', reason: 'selector empty' } as any;
      if (el.getAttribute('data-remote-identity') !== identity) {
        return { pass: false, stage: 'WRONG_IDENTITY', ctxSampleRate: 0, ctxState: 'n/a' } as any;
      }

      // ── srcObject check ────────────────────────────────────────────────────
      const stream = el.srcObject as MediaStream | null;
      if (!stream) return { pass: false, stage: 'SRC_OBJECT_ABSENT', ctxSampleRate: 0, ctxState: 'n/a' } as any;
      const tracks = stream.getAudioTracks();
      if (!tracks.length) return { pass: false, stage: 'SRC_OBJECT_ABSENT', ctxSampleRate: 0, ctxState: 'n/a', reason: 'no audio tracks' } as any;
      const track = tracks[0];
      if (track.readyState !== 'live') return { pass: false, stage: 'TRACK_NOT_LIVE', ctxSampleRate: 0, ctxState: 'n/a' } as any;

      // ── Build analysis graph ───────────────────────────────────────────────
      const ctx = new AudioContext();
      const N = 2048;

      try {
        // Self-check (M-5): oscillator → analyser positive control
        let selfCheckPass = false;
        try {
          const checkCtx = new AudioContext();
          const osc = checkCtx.createOscillator();
          const checkAn = checkCtx.createAnalyser();
          checkAn.fftSize = N;
          checkAn.smoothingTimeConstant = 0;
          osc.connect(checkAn);
          osc.start();
          await new Promise(r => setTimeout(r, 100));
          const checkBuf = new Float32Array(checkAn.frequencyBinCount);
          checkAn.getFloatFrequencyData(checkBuf);
          selfCheckPass = checkBuf.some(v => v > -100);
          osc.stop();
          await checkCtx.close();
        } catch {}

        // Resume context (HIGH-1): bounded 5 s race
        if (ctx.state === 'suspended') {
          await Promise.race([
            ctx.resume(),
            new Promise<void>((_, rej) => setTimeout(() => rej(new Error('resume timeout')), 5000)),
          ]).catch(() => {});
        }

        // Poll until running (up to 2 s)
        let waited = 0;
        while (ctx.state !== 'running' && waited < 2000) {
          await new Promise(r => setTimeout(r, 100));
          waited += 100;
        }
        if (ctx.state !== 'running') {
          return { pass: false, stage: 'CONTEXT_RESUME_TIMEOUT', ctxSampleRate: ctx.sampleRate, ctxState: ctx.state, analysisGraphSelfCheck: selfCheckPass } as any;
        }

        const src = ctx.createMediaStreamSource(stream);
        const an = ctx.createAnalyser();
        an.fftSize = N;
        an.smoothingTimeConstant = 0;
        src.connect(an);
        // Never connect to destination

        const fs = ctx.sampleRate;
        const deltaF = fs / N;

        // Bin selection (HIGH-2): live ctx.sampleRate
        function binFor(freq: number) { return Math.round(freq * N / fs); }
        function windowFor(freq: number): [number, number] {
          const k = binFor(freq);
          return [Math.max(1, k - 3), Math.min(N / 2 - 1, k + 3)];
        }

        const [winLo, winHi] = expected.kind === 'tone'
          ? windowFor(expected.frequencyHz)
          : windowFor(2000); // broadband: 2 kHz as window center placeholder

        const [compLo, compHi] = competing.kind === 'tone'
          ? windowFor(competing.frequencyHz)
          : windowFor(500);

        const sampleIntervalMs = 100;
        const totalSamples = Math.floor(durMs / sampleIntervalMs);
        let validSamples = 0;
        let sumMargin = 0;
        let sumRms = 0;
        let sumDominance = 0;
        let sumWindowPeak = 0;
        let globalPeakBin = 0;
        let globalPeakDb = -Infinity;
        let invalidCount = 0;

        const buf = new Float32Array(an.frequencyBinCount);

        for (let s = 0; s < totalSamples; s++) {
          await new Promise(r => setTimeout(r, sampleIntervalMs));
          an.getFloatFrequencyData(buf);

          // Exclude -Infinity entries
          const finiteCount = buf.filter(v => isFinite(v)).length;
          if (finiteCount === 0) { invalidCount++; continue; }

          // Window peak
          let windowPeak = -Infinity;
          for (let i = winLo; i <= winHi; i++) {
            if (isFinite(buf[i]) && buf[i] > windowPeak) windowPeak = buf[i];
          }
          if (!isFinite(windowPeak)) { invalidCount++; continue; }

          // Competing window peak
          let compPeak = -Infinity;
          for (let i = compLo; i <= compHi; i++) {
            if (isFinite(buf[i]) && buf[i] > compPeak) compPeak = buf[i];
          }

          // Noise floor: median of bins outside expected/competing windows and DC
          const floorBins: number[] = [];
          for (let i = 1; i < buf.length; i++) {
            if ((i >= winLo && i <= winHi) || (i >= compLo && i <= compHi)) continue;
            if (isFinite(buf[i])) floorBins.push(buf[i]);
          }
          floorBins.sort((a, b) => a - b);
          const noiseFloor = floorBins[Math.floor(floorBins.length / 2)] ?? -100;

          // Spectral RMS
          let sumSq = 0;
          let rmsCount = 0;
          for (let i = 0; i < buf.length; i++) {
            if (isFinite(buf[i])) {
              const lin = Math.pow(10, buf[i] / 20);
              sumSq += lin * lin;
              rmsCount++;
            }
          }
          const rmsDbfs = rmsCount > 0 ? 20 * Math.log10(Math.sqrt(sumSq / rmsCount)) : -100;

          const margin = windowPeak - noiseFloor;
          const dominance = isFinite(compPeak) ? windowPeak - compPeak : thresh.minMarginDb + 10;

          sumMargin    += margin;
          sumRms       += rmsDbfs;
          sumDominance += dominance;
          sumWindowPeak += windowPeak;
          validSamples++;

          // Global peak
          for (let i = 1; i < buf.length; i++) {
            if (isFinite(buf[i]) && buf[i] > globalPeakDb) {
              globalPeakDb = buf[i];
              globalPeakBin = i;
            }
          }
        }

        const invalidSampleRatio = invalidCount / totalSamples;
        if (validSamples < Math.floor(totalSamples * 0.7)) {
          // Check for all-silent — REMOTE_CAPTURE_GRAPH_SILENT vs instrument failure
          return {
            pass: false,
            stage: selfCheckPass ? 'REMOTE_CAPTURE_GRAPH_SILENT' : 'INSUFFICIENT_SAMPLES',
            ctxSampleRate: fs, ctxState: ctx.state,
            fftSize: N, deltaFHz: deltaF,
            samplesScheduled: totalSamples, samplesValid: validSamples,
            invalidSampleRatio, analysisGraphSelfCheck: selfCheckPass,
            thresholds: thresh,
          } as any;
        }

        const medMargin    = sumMargin    / validSamples;
        const medRms       = sumRms       / validSamples;
        const medDominance = sumDominance / validSamples;
        const medWindowPeak = sumWindowPeak / validSamples;

        const pass = medMargin >= thresh.minMarginDb &&
                     medRms    >= thresh.minRmsDbfs  &&
                     medDominance >= thresh.minMarginDb;

        return {
          pass,
          stage: pass ? 'PASS' : (medMargin < thresh.minMarginDb ? 'SIGNAL_BELOW_THRESHOLD' : 'WRONG_TRACK_DOMINANT'),
          ctxSampleRate: fs, ctxState: ctx.state,
          fftSize: N, deltaFHz: deltaF,
          expectedBin: binFor(expected.kind === 'tone' ? expected.frequencyHz : 2000),
          windowBins: [winLo, winHi],
          windowPeakDb: medWindowPeak,
          noiseFloorDb: (medWindowPeak - medMargin),
          marginDb:    medMargin,
          dominanceDb: medDominance,
          rmsDbfs:     medRms,
          peakBin:     globalPeakBin,
          peakFrequencyHz: globalPeakBin * deltaF,
          samplesScheduled: totalSamples, samplesValid: validSamples,
          invalidSampleRatio,
          thresholds: thresh,
          analysisGraphSelfCheck: selfCheckPass,
        } as Layer1Result;

      } finally {
        await ctx.close().catch(() => {});
      }
    },
    { identity: expectedIdentity, expected: expectedSignature, competing: competingSignature, thresh: thresholds, durMs: durationMs }
  );

  return result as Layer1Result;
}
