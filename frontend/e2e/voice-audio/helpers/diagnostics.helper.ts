/**
 * diagnostics.helper.ts — AUTH-R10-001 (suite diagnostics instrumentation)
 *
 * Per-page capture attached to EVERY browser/context the audio E2E suite's
 * helpers launch (launchBrowserProcess / loginViaBrowser temp pages included):
 *   - console messages at ALL levels (debug/info/warning/error + timestamped
 *     serialization) — closes rerun9 investigation gap F-11/F-15: every early
 *     return in enableMic logs console.warn only, which the AUTH-R8-002
 *     error-level capture could not see.
 *   - pageerror events (unhandled page exceptions).
 *   - request/response events filtered to the voice-audio control-plane URL
 *     patterns /voice/, /livekit-token, /mic-status, /mute — method, status,
 *     and the parseable response-body fields canPublishAudio, sfuEnforced,
 *     sfuEnforcementReason (voice.controller.js unmute/mic-status responses).
 *
 * Security contract:
 *   - No Authorization headers, cookie values, or request bodies are recorded.
 *   - Only the response-body whitelist above is parsed out of response JSON —
 *     the raw body (which carries LiveKit JWTs on /livekit-token) is never kept.
 *   - URLs are recorded as pathname only (query strings dropped) and console
 *     text is scrubbed of Bearer/JWT-looking substrings before serialization.
 *
 * Artifacts follow the suite convention (AUDIO_E2E_ARTIFACTS_DIR override with
 * frontend/e2e/voice-audio/artifacts fallback) and are flushed per browser
 * process by closeBrowserProcess, so each test yields one JSON artifact per
 * launched browser (host/participant). No new npm dependencies.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { BrowserContext, Page } from '@playwright/test';

const ARTIFACTS_DIR =
  process.env.AUDIO_E2E_ARTIFACTS_DIR || path.join(__dirname, '..', 'artifacts');

// Control-plane URL pathname substrings worth recording for mic-enable triage.
// AUTH-R10-003: the '/voice' substring already covers every per-room control
// endpoint — including POST /:id/join, POST /:id/grab-mic, PATCH /:id/open-mic,
// and GET /:id/stage-state — so join/grab-mic statuses are captured alongside
// the mic-enable chain without widening the URL surface.
const URL_PATTERNS = ['/voice', '/livekit-token', '/mic-status', '/mute'];

// Response-body fields recorded when present (whitelist — nothing else is kept).
// AUTH-R10-003 additions: 'message', 'reason', 'error', 'code' are the SAFE error
// fields present in backend error responses ({ success:false, message, code }) —
// capturing them pins the escaping throw behind a grab-mic 500 or a join failure
// without ever retaining an Authorization header, cookie, token, query string,
// or raw body. Authorization headers/cookies/tokens are never recorded anywhere.
const RESPONSE_BODY_FIELDS = [
  'canPublishAudio', 'sfuEnforced', 'sfuEnforcementReason',
  'message', 'reason', 'error', 'code',
] as const;

// AUTH-R10-003 item 4 (+ review remediation): console text that marks a
// mic-enable failure — BOTH observed classes: the NotSupportedError throw from
// setMicrophoneEnabled ("NotSupportedError"/"Failed to enable microphone") and
// useLiveKit's connected-state pre-check warn ("Cannot enable microphone:
// Room not connected", the TA-011 locus). When observed, a one-shot media-device
// probe is captured into the same artifact.
const MEDIA_FAILURE_RE = /NotSupportedError|enable microphone/i;

// AUTH-R11-001 item 1: console warn/error text classes that mark a mic/LiveKit
// failure path whose THROW SITE must be visible from the artifact alone. Both
// observed mic-on classes are covered — useLiveKit's setMicrophoneEnabled
// failure warn ("Failed to enable microphone" + NotSupportedError/NotAllowedError)
// and its connected-state pre-check warn ("Cannot enable microphone:
// Room not connected", the TA-011 Mechanism B locus).
const STACK_CAPTURE_RE =
  /Failed to enable microphone|Cannot enable microphone|NotSupportedError|NotAllowedError|Room not connected/i;

export type AudioDiagnosticEvent =
  | { kind: 'console'; ts: string; level: string; text: string; stack?: string; location?: { url?: string; lineNumber?: number; columnNumber?: number } }
  | { kind: 'pageerror'; ts: string; message: string }
  | { kind: 'request'; ts: string; method: string; path: string }
  | { kind: 'response'; ts: string; method: string; path: string; status: number; bodyFields?: Record<string, unknown> }
  // Labels only — never track data, device descriptors, or stream contents.
  | { kind: 'mediadevices'; ts: string; ok: boolean; deviceCount?: number; audioInputs?: Array<{ kind: string; label: string }>; errorName?: string; errorMessage?: string };

interface ContextCapture {
  label:     string;
  startedAt: number;
  events:    AudioDiagnosticEvent[];
}

// WeakMap so captures never block context GC even when a flush is missed.
const captures = new WeakMap<BrowserContext, ContextCapture>();

function nowIso(): string {
  return new Date().toISOString();
}

function pathnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return '[unparseable-url]';
  }
}

function urlMatchesPath(pathname: string): boolean {
  return URL_PATTERNS.some((p) => pathname.includes(p));
}

/**
 * AUTH-R11-001 item 1: reduce a serialized error stack to file:line entries
 * only. Each stack frame line keeps just its script location reduced to the
 * last two path segments plus the line number — query strings, origins, full
 * local paths, and function-name free text are dropped, so no env value,
 * token, or credential-looking substring can ride along inside a frame line.
 */
function scrubStack(stack: string): string {
  const lines: string[] = [];
  for (const rawLine of stack.split('\n')) {
    // Frame lines look like "  at fn (https://host/_next/static/chunks/x.js:1:2345)".
    const m = rawLine.match(/([^\s()]+):(\d+):(\d+)\)?\s*$/);
    if (!m) continue; // header/function-only lines carry no file:line evidence
    const filePart = m[1].split('?')[0]; // defense-in-depth query strip
    const segments = filePart.split('/').filter(Boolean);
    const file = segments.length >= 2
      ? `${segments[segments.length - 2]}/${segments[segments.length - 1]}`
      : segments[0] ?? filePart;
    lines.push(`${file}:${m[2]}`);
  }
  return scrub(lines.join('\n'));
}

/**
 * AUTH-R11-001 item 1: serialize the error objects behind a mic/LiveKit
 * failure console message into a scrubbed stack, attached to the already
 * recorded console event. Console args are page-side JSHandles; evaluating
 * each handle in page context reads `error.stack` without ever retaining the
 * object itself. Best-effort — stack capture must never fail or mask a test.
 */
async function attachConsoleStack(
  event: AudioDiagnosticEvent,
  msg: { args(): Array<{ evaluate(fn: (obj: unknown) => unknown): Promise<unknown> }> }
): Promise<void> {
  try {
    const stacks: string[] = [];
    for (const arg of msg.args()) {
      let stack: unknown;
      try {
        stack = await arg.evaluate((obj: unknown) =>
          obj instanceof Error ? (obj.stack ?? `${obj.name}: ${obj.message}`) : undefined);
      } catch {
        continue; // handle already disposed (page navigating/closing)
      }
      if (typeof stack === 'string' && stack.trim().length > 0) stacks.push(stack);
    }
    const scrubbed = scrubStack(stacks.join('\n'));
    if (scrubbed) (event as { stack?: string }).stack = scrubbed;
  } catch {
    // Never let diagnostics capture alter the test outcome.
  }
}

/** Strip credentials-looking substrings from any captured free text. */
function scrub(text: string): string {
  return text
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]');
}

function pushEvent(context: BrowserContext, event: AudioDiagnosticEvent): void {
  const capture = captures.get(context);
  if (capture) capture.events.push(event);
}

/**
 * AUTH-R10-003 item 4: probe the browser context's media-device surface at the
 * moment a mic-enable media failure is observed. Records enumerateDevices()
 * output reduced to audioinput device LABELS (plus the total device count) so a
 * later review can see whether a fake audio input exists in that context. Never
 * records device descriptors, stream/track data, or raw capture payloads.
 */
async function captureMediaDeviceLabels(page: Page, context: BrowserContext): Promise<void> {
  try {
    const probe = await page.evaluate(async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        return {
          ok: true,
          deviceCount: devices.length,
          audioInputs: devices
            .filter((d) => d.kind === 'audioinput')
            .map((d) => ({ kind: d.kind, label: d.label })),
        };
      } catch (err) {
        const e = err as Error;
        return { ok: false, errorName: e?.name, errorMessage: e?.message };
      }
    });
    // Review remediation: the probe's free-text error fields pass through the
    // same scrubber as console/pageerror text, keeping the credential-scrubbing
    // invariant uniform across every captured field.
    if (probe && probe.ok === false) {
      probe.errorName = probe.errorName !== undefined ? scrub(String(probe.errorName)) : undefined;
      probe.errorMessage = probe.errorMessage !== undefined ? scrub(String(probe.errorMessage)) : undefined;
    }
    pushEvent(context, { kind: 'mediadevices', ts: nowIso(), ...probe } as AudioDiagnosticEvent);
  } catch {
    // Page/context already closing — the console evidence alone still stands.
  }
}

function attachPage(context: BrowserContext, page: Page): void {
  // One-shot flag: a single media-device probe per page is sufficient evidence.
  let mediaProbeDone = false;

  page.on('console', (msg) => {
    const text = msg.text();
    const loc = msg.location() as { url?: string; lineNumber?: number; columnNumber?: number } | undefined;
    const event: AudioDiagnosticEvent = {
      kind:   'console',
      ts:     nowIso(),
      level:  msg.type(),
      text:   scrub(text),
      location: loc
        ? {
            url: loc.url ? pathnameOf(loc.url) : undefined,
            lineNumber: loc.lineNumber,
            columnNumber: loc.columnNumber,
          }
        : undefined,
    };
    pushEvent(context, event);
    // AUTH-R11-001 item 1: warn/error entries on a mic/LiveKit failure path
    // additionally carry the serialized, scrubbed error stack so the throw
    // site of Mechanism A's NotSupportedError (getUserMedia vs SDK publish vs
    // permission) is visible from the artifact alone.
    if (
      (msg.type() === 'warning' || msg.type() === 'error') &&
      STACK_CAPTURE_RE.test(text)
    ) {
      void attachConsoleStack(event, msg);
    }
    // AUTH-R10-003: on the mic-enable NotSupportedError warn, capture the
    // context's audioinput device labels into the same diagnostics artifact.
    if (!mediaProbeDone && MEDIA_FAILURE_RE.test(text)) {
      mediaProbeDone = true;
      void captureMediaDeviceLabels(page, context);
    }
  });

  page.on('pageerror', (err: Error) => {
    pushEvent(context, {
      kind:    'pageerror',
      ts:      nowIso(),
      message: scrub(err.message),
    });
  });

  page.on('request', (req) => {
    const pathname = pathnameOf(req.url());
    if (!urlMatchesPath(pathname)) return;
    pushEvent(context, {
      kind:   'request',
      ts:     nowIso(),
      method: req.method(),
      path:   pathname,
    });
  });

  page.on('response', async (res) => {
    const pathname = pathnameOf(res.url());
    if (!urlMatchesPath(pathname)) return;
    const request = res.request();
    const event: AudioDiagnosticEvent = {
      kind:   'response',
      ts:     nowIso(),
      method: request.method(),
      path:   pathname,
      status: res.status(),
    };
    pushEvent(context, event);

    // Parse only the whitelisted diagnostic fields from the response body.
    // Raw bodies (LiveKit JWTs on /livekit-token) are never retained.
    try {
      const body = await res.json();
      const source = (body?.data ?? body ?? {}) as Record<string, unknown>;
      const fields: Record<string, unknown> = {};
      for (const key of RESPONSE_BODY_FIELDS) {
        if (source[key] !== undefined) fields[key] = source[key];
      }
      if (Object.keys(fields).length > 0) {
        (event as { bodyFields?: Record<string, unknown> }).bodyFields = fields;
      }
    } catch {
      // Non-JSON body (or body already gone) — method/status are still recorded.
    }
  });
}

/**
 * Attach per-page diagnostics capture to a context. Every page opened inside the
 * context (including loginViaBrowser's temporary login page) is instrumented.
 */
export function attachContextDiagnostics(context: BrowserContext, label: string): void {
  if (!captures.has(context)) {
    captures.set(context, { label, startedAt: Date.now(), events: [] });
    context.on('page', (page) => attachPage(context, page));
    // Pages that already exist (persistent context's initial page) are attached too.
    for (const page of context.pages()) attachPage(context, page);
  }
}

/**
 * Persist the captured diagnostics for one browser process as a JSON artifact in
 * the suite's artifacts directory. Always writes (even when empty) so a rerun can
 * prove the listeners ran, mirroring the AUTH-R8-002 artifact convention.
 */
export async function flushContextDiagnostics(context: BrowserContext): Promise<string | null> {
  const capture = captures.get(context);
  if (!capture) return null;
  try {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
    const artifactPath = path.join(
      ARTIFACTS_DIR,
      `audio-diagnostics-${capture.label}-${capture.startedAt}.json`
    );
    fs.writeFileSync(artifactPath, JSON.stringify({
      capturedAt: new Date().toISOString(),
      label: capture.label,
      eventCount: capture.events.length,
      countsByKind: capture.events.reduce<Record<string, number>>((acc, e) => {
        acc[e.kind] = (acc[e.kind] ?? 0) + 1;
        return acc;
      }, {}),
      events: capture.events,
    }, null, 2));
    console.log(`[AUTH-R10-001] diagnostics artifact written: ${artifactPath} (${capture.events.length} events)`);
    return artifactPath;
  } catch (err) {
    // Diagnostics must never fail or mask a test result.
    console.warn(`[AUTH-R10-001] diagnostics artifact write failed: ${(err as Error).message}`);
    return null;
  }
}
