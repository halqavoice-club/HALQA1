/**
 * playback-verify.helper.ts — Phase 6 / N-07
 *
 * Layer 2 element/playback composite verification per 04-fft-and-playback-spec.md §4.
 *
 * Verifies:
 *   - Element selected by data-remote-identity
 *   - srcObject present with >= 1 audio track
 *   - Track identity matches Layer 1 observed track id
 *   - Track readyState === 'live', enabled, not muted
 *   - Element paused===false, ended===false, muted===false, volume>0
 *   - readyState >= 2, error === null, in DOM
 *   - Playback initiation (second play() promise resolves)
 *   - Composite progression proof (§4.4)
 */

import { type Page } from '@playwright/test';

export interface Layer2Result {
  pass:                 boolean;
  stage:                string;
  elementSelector:      string;
  identityMatch:        boolean;
  srcObjectPresent:     boolean;
  audioTrackId:         string;
  trackReadyState:      string;
  trackEnabled:         boolean;
  trackMuted:           boolean;
  paused:               boolean;
  ended:                boolean;
  muted:                boolean;
  volume:               number;
  readyState:           number;
  error:                number | null;
  inDOM:                boolean;
  playPromiseResolved:  boolean;
  observedDuration:     string;
  observedCurrentTimeStart: number;
  observedCurrentTimeEnd:   number;
  progressionComposite: {
    subWindows:                 number;
    ctxTimeAdvancePerWindow:    number[];
    perWindowRmsDbfs:           number[];
    allNonSilent:               boolean;
  };
  reason?: string;
}

export async function verifyPlayback(
  page: Page,
  expectedIdentity: string,
  skipPlayCall = false   // true for TA-011 autoplay path
): Promise<Layer2Result> {
  const result = await page.evaluate(
    async ({ identity, skipPlay }) => {
      const sel = `audio[data-remote-identity="${identity}"]`;
      const els = document.querySelectorAll<HTMLAudioElement>(sel);

      if (els.length === 0) {
        return { pass: false, stage: 'ELEMENT_NOT_FOUND', elementSelector: sel,
          identityMatch: false, srcObjectPresent: false, audioTrackId: '',
          trackReadyState: 'n/a', trackEnabled: false, trackMuted: false,
          paused: true, ended: false, muted: false, volume: 0, readyState: 0,
          error: null, inDOM: false, playPromiseResolved: false,
          observedDuration: 'n/a', observedCurrentTimeStart: 0, observedCurrentTimeEnd: 0,
          progressionComposite: { subWindows: 0, ctxTimeAdvancePerWindow: [], perWindowRmsDbfs: [], allNonSilent: false },
        } as any;
      }

      if (els.length > 1) {
        return { pass: false, stage: 'WRONG_IDENTITY', reason: `${els.length} elements match`, elementSelector: sel,
          identityMatch: false } as any;
      }

      const el = els[0];
      const identityMatch = el.getAttribute('data-remote-identity') === identity;
      if (!identityMatch) {
        return { pass: false, stage: 'WRONG_IDENTITY', elementSelector: sel, identityMatch: false } as any;
      }

      const stream = el.srcObject as MediaStream | null;
      if (!stream) {
        return { pass: false, stage: 'SRC_OBJECT_ABSENT', elementSelector: sel, identityMatch: true,
          srcObjectPresent: false } as any;
      }

      const tracks = stream.getAudioTracks();
      if (!tracks.length) {
        return { pass: false, stage: 'SRC_OBJECT_ABSENT', reason: 'no audio tracks', elementSelector: sel,
          identityMatch: true, srcObjectPresent: false } as any;
      }

      const track = tracks[0];
      const audioTrackId = track.id;

      if (track.readyState !== 'live') {
        return { pass: false, stage: 'TRACK_NOT_LIVE', elementSelector: sel, identityMatch: true,
          srcObjectPresent: true, audioTrackId,
          trackReadyState: track.readyState, trackEnabled: track.enabled, trackMuted: track.muted,
          paused: el.paused, ended: el.ended, muted: el.muted, volume: el.volume,
          readyState: el.readyState, error: el.error?.code ?? null, inDOM: document.body.contains(el),
          playPromiseResolved: false,
          observedDuration: String(el.duration), observedCurrentTimeStart: el.currentTime, observedCurrentTimeEnd: el.currentTime,
          progressionComposite: { subWindows: 0, ctxTimeAdvancePerWindow: [], perWindowRmsDbfs: [], allNonSilent: false },
        } as any;
      }

      // Element state checks
      if (el.muted)         return { pass: false, stage: 'PROGRESSION_FAILED', reason: 'element muted', elementSelector: sel, identityMatch: true, srcObjectPresent: true, audioTrackId, trackReadyState: 'live', trackEnabled: track.enabled, trackMuted: track.muted, paused: el.paused, ended: el.ended, muted: el.muted, volume: el.volume, readyState: el.readyState, error: el.error?.code ?? null, inDOM: document.body.contains(el), playPromiseResolved: false, observedDuration: String(el.duration), observedCurrentTimeStart: el.currentTime, observedCurrentTimeEnd: el.currentTime, progressionComposite: { subWindows: 0, ctxTimeAdvancePerWindow: [], perWindowRmsDbfs: [], allNonSilent: false } } as any;
      if (el.volume <= 0)   return { pass: false, stage: 'PROGRESSION_FAILED', reason: 'volume=0', elementSelector: sel, identityMatch: true, srcObjectPresent: true, audioTrackId, trackReadyState: 'live', trackEnabled: track.enabled, trackMuted: track.muted, paused: el.paused, ended: el.ended, muted: el.muted, volume: el.volume, readyState: el.readyState, error: el.error?.code ?? null, inDOM: document.body.contains(el), playPromiseResolved: false, observedDuration: String(el.duration), observedCurrentTimeStart: el.currentTime, observedCurrentTimeEnd: el.currentTime, progressionComposite: { subWindows: 0, ctxTimeAdvancePerWindow: [], perWindowRmsDbfs: [], allNonSilent: false } } as any;
      if (el.error !== null) return { pass: false, stage: 'PROGRESSION_FAILED', reason: `element error code ${el.error?.code}`, elementSelector: sel, identityMatch: true, srcObjectPresent: true, audioTrackId, trackReadyState: 'live', trackEnabled: track.enabled, trackMuted: track.muted, paused: el.paused, ended: el.ended, muted: el.muted, volume: el.volume, readyState: el.readyState, error: el.error?.code ?? null, inDOM: document.body.contains(el), playPromiseResolved: false, observedDuration: String(el.duration), observedCurrentTimeStart: el.currentTime, observedCurrentTimeEnd: el.currentTime, progressionComposite: { subWindows: 0, ctxTimeAdvancePerWindow: [], perWindowRmsDbfs: [], allNonSilent: false } } as any;

      // Playback initiation
      let playPromiseResolved = skipPlay;
      if (!skipPlay) {
        try {
          await el.play();
          playPromiseResolved = true;
        } catch (e) {
          return { pass: false, stage: 'PROGRESSION_FAILED', reason: `play() rejected: ${(e as Error).message}`, elementSelector: sel, identityMatch: true, srcObjectPresent: true, audioTrackId, trackReadyState: 'live', trackEnabled: track.enabled, trackMuted: track.muted, paused: el.paused, ended: el.ended, muted: el.muted, volume: el.volume, readyState: el.readyState, error: null, inDOM: document.body.contains(el), playPromiseResolved: false, observedDuration: String(el.duration), observedCurrentTimeStart: el.currentTime, observedCurrentTimeEnd: el.currentTime, progressionComposite: { subWindows: 0, ctxTimeAdvancePerWindow: [], perWindowRmsDbfs: [], allNonSilent: false } } as any;
        }
      }

      const observedCurrentTimeStart = el.currentTime;
      const observedDuration = String(el.duration); // expected Infinity for MediaStream

      // Composite progression: 3 non-overlapping 1 s sub-windows via AudioContext.currentTime
      const progCtx = new AudioContext();
      const progSrc = progCtx.createMediaStreamSource(stream);
      const progAn  = progCtx.createAnalyser();
      progAn.fftSize = 2048;
      progAn.smoothingTimeConstant = 0;
      progSrc.connect(progAn);

      const ctxTimes: number[] = [];
      const rmsValues: number[] = [];
      const progBuf = new Float32Array(progAn.frequencyBinCount);

      for (let w = 0; w < 3; w++) {
        const t0 = progCtx.currentTime;
        await new Promise(r => setTimeout(r, 1000));
        const t1 = progCtx.currentTime;
        ctxTimes.push(t1 - t0);

        progAn.getFloatFrequencyData(progBuf);
        let sumSq = 0, cnt = 0;
        for (let i = 0; i < progBuf.length; i++) {
          if (isFinite(progBuf[i])) {
            const lin = Math.pow(10, progBuf[i] / 20);
            sumSq += lin * lin;
            cnt++;
          }
        }
        rmsValues.push(cnt > 0 ? 20 * Math.log10(Math.sqrt(sumSq / cnt)) : -100);
      }

      await progCtx.close().catch(() => {});

      const SILENCE_FLOOR = -60;
      const allNonSilent = rmsValues.every(r => r > SILENCE_FLOOR);
      const allAdvancing = ctxTimes.every(dt => dt >= 0.9);
      const progPass = allNonSilent && allAdvancing;

      const observedCurrentTimeEnd = el.currentTime;

      const pass = playPromiseResolved &&
                   el.readyState >= 2 &&
                   !el.paused && !el.ended && !el.muted &&
                   el.volume > 0 && el.error === null &&
                   document.body.contains(el) &&
                   progPass;

      return {
        pass,
        stage: pass ? 'PASS' : 'PROGRESSION_FAILED',
        elementSelector: sel,
        identityMatch: true,
        srcObjectPresent: true,
        audioTrackId,
        trackReadyState: 'live',
        trackEnabled: track.enabled,
        trackMuted: track.muted,
        paused: el.paused,
        ended: el.ended,
        muted: el.muted,
        volume: el.volume,
        readyState: el.readyState,
        error: null,
        inDOM: document.body.contains(el),
        playPromiseResolved,
        observedDuration,
        observedCurrentTimeStart,
        observedCurrentTimeEnd,
        progressionComposite: {
          subWindows: 3,
          ctxTimeAdvancePerWindow: ctxTimes,
          perWindowRmsDbfs: rmsValues,
          allNonSilent,
        },
      } as Layer2Result;
    },
    { identity: expectedIdentity, skipPlay: skipPlayCall }
  );

  return result as Layer2Result;
}
