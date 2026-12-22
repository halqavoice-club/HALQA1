// TRACK A (PR #258): Email ReDoS remediation regression tests — SAFE
// Justification: Pure unit tests for backend/src/utils/email.js. nodemailer is
// mocked and SMTP_USER/SMTP_PASS env vars are controlled per test (saved and
// restored), so no SMTP, DB, Redis, or network connection is ever made. Covers
// CodeQL js/polynomial-redos alert #2 at the former html?.replace(/<[^>]+>/g,
// '') fallback: adversarial completion timing, conversion correctness,
// legacy-regex output parity, the sendEmail text fallback chain, and the
// SMTP-unconfigured skip path.
'use strict';

// jest.mock() is hoisted above variable declarations by babel-jest, so we
// cannot reference a var from this scope inside the factory. Use a module-
// registry approach: store the spy on the module object returned by require()
// so tests can access it via nodemailer.createTransport().sendMail after the
// fact. Alternatively, use a shared object whose .fn property is set by the
// factory and read by the helper — the object reference is stable across hoisting.
const _sendMailHolder = { fn: null };

jest.mock('nodemailer', () => {
  const sendMailFn = jest.fn().mockResolvedValue({ messageId: 'test-message-id' });
  // Expose via holder so tests can access the spy after hoisting
  _sendMailHolder.fn = sendMailFn; // eslint-disable-line no-undef
  return {
    createTransport: jest.fn(() => ({
      sendMail: sendMailFn,
      verify: jest.fn().mockResolvedValue(true)
    }))
  };
});

const { sendEmail, htmlToText } = require('../utils/email');

// Legacy reference implementation — LOCAL TEST FIXTURE ONLY. It must never ship
// in production code (that regex was the CodeQL sink); adversarial fixtures fed
// to it are capped at 2000 chars so this suite itself can never hang CI.
const legacy = (h) => (typeof h === 'string' ? h.replace(/<[^>]+>/g, '') : '');

const SMTP_ENV_KEYS = ['SMTP_USER', 'SMTP_PASS', 'SMTP_HOST', 'SMTP_PORT', 'EMAIL_FROM'];
let savedEnv;

function sendMailCalls() {
  // The transporter is built lazily by email.js on first sendEmail call when
  // SMTP is configured. Access the mock via the holder set by the jest.mock factory.
  return (_sendMailHolder.fn || { mock: { calls: [] } }).mock.calls;
}

beforeEach(() => {
  savedEnv = {};
  for (const key of SMTP_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  if (_sendMailHolder.fn) _sendMailHolder.fn.mockClear();
});

afterEach(() => {
  for (const key of SMTP_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function configureSmtp() {
  process.env.SMTP_USER = 'alerts@halqa.example'; // length >= 8, not a placeholder
  process.env.SMTP_PASS = 'supersecret123';
  process.env.SMTP_HOST = 'smtp.example.test'; // no gmail/hotmail shortcut
}

describe('htmlToText adversarial timing (CodeQL js/polynomial-redos)', () => {
  const adversarial = [
    '<'.repeat(100000),
    '<' + 'a'.repeat(100000),
    '<a'.repeat(50000),
    '<' + 'x'.repeat(99999) + '<'
  ];

  test.each(adversarial.map((input, idx) => [`adversarial input #${idx + 1}`, input]))(
    'completes linearly on %s',
    (_label, input) => {
      const started = Date.now();
      const out = htmlToText(input);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(2000);
      // No '>' anywhere in these inputs: no tag can match, so the whole input
      // is trailing text and must be preserved verbatim — regex parity.
      expect(out).toHaveLength(input.length);
    }
  );

  test('legacy fixture and helper both finish at safe size with identical output', () => {
    const input = '<'.repeat(4000);
    const legacyStarted = Date.now();
    const legacyOut = legacy(input);
    const legacyElapsed = Date.now() - legacyStarted;
    const helperStarted = Date.now();
    const helperOut = htmlToText(input);
    const helperElapsed = Date.now() - helperStarted;
    expect(legacyElapsed).toBeLessThan(2000);
    expect(helperElapsed).toBeLessThan(2000);
    expect(helperOut).toBe(legacyOut);
  });
});

describe('htmlToText conversion correctness', () => {
  test('removes tags and keeps text content', () => {
    expect(htmlToText('<p>Hello</p><b>World</b>')).toBe('HelloWorld');
    expect(htmlToText('<div>A</div><div>B</div>')).toBe('AB');
  });

  test('preserves plain text verbatim', () => {
    expect(htmlToText('Hello')).toBe('Hello');
  });

  test('returns empty string for empty and non-string input', () => {
    expect(htmlToText('')).toBe('');
    expect(htmlToText(undefined)).toBe('');
    expect(htmlToText(null)).toBe('');
    expect(htmlToText(12345)).toBe('');
  });
});

describe('htmlToText entities and whitespace parity with the legacy regex', () => {
  test('preserves entities verbatim — no decoding', () => {
    const inputs = ['&amp; &lt; kept', '&copy; 2024 &amp; more'];
    for (const h of inputs) expect(htmlToText(h)).toBe(legacy(h));
    expect(htmlToText('&amp; &lt; kept')).toBe('&amp; &lt; kept');
  });

  test('preserves whitespace — no trimming, no normalization', () => {
    const inputs = ['Line1<br>Line2', '  spaced  ', 'a\n\n<b>b</b>\tc'];
    for (const h of inputs) expect(htmlToText(h)).toBe(legacy(h));
    expect(htmlToText('  spaced  ')).toBe('  spaced  ');
    expect(htmlToText('Line1<br>Line2')).toBe('Line1Line2');
  });
});

describe('htmlToText output parity with the legacy regex fixture', () => {
  const corpus = [
    // Normal templates resembling sendOtpEmail / sendAttendanceAlert /
    // sendGradeNotification output.
    '<p>Dear Parent/Guardian,</p><p>This is to inform you that <strong>Ahmad</strong> was marked <strong>ABSENT</strong>.</p>',
    '<div>Your verification code is <strong>123456</strong>. It expires in 10 minutes.</div>',
    '<h2>Attendance Alert</h2><div><p>A new grade has been posted for <strong>Siti</strong>: 88/100 (A)</p></div>',
    // Plain markup shapes.
    '<p>Hello</p><b>World</b>',
    '<a href="x">link</a>',
    // Nested / malformed tag shapes.
    '<a<b>', // regex removes through the first '>'
    '<p <b>text</p>',
    'text<em>more</em>tail',
    // Unterminated '<' tails (regex non-match → preserved verbatim).
    '<abc',
    'ok text <not a tag',
    'a < b and c > d',
    // Adversarial shapes capped at 2000 chars for the legacy fixture.
    '<'.repeat(2000),
    '<' + 'x'.repeat(1999) + '<',
    '<a'.repeat(1000),
    '<' + 'a'.repeat(1998) + '>trailing text',
    // Mixed content.
    'Hello <b>bold</b> &amp; <i>italic</i> <unterminated'
  ];

  test.each(corpus.map((h, idx) => [`corpus entry #${idx + 1}`, h]))(
    'matches legacy output for %s',
    (_label, h) => {
      expect(htmlToText(h)).toBe(legacy(h));
    }
  );
});

describe('sendEmail text fallback chain (nodemailer mocked)', () => {
  test('explicit text wins and htmlToText is not consulted', async () => {
    configureSmtp();
    const result = await sendEmail({ to: 'parent@example.test', subject: 'Subj', html: '<p>Html</p>', text: 'PLAIN' });
    expect(result.success).toBe(true);
    const calls = sendMailCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][0].text).toBe('PLAIN');
  });

  test('html-only derives text via htmlToText', async () => {
    configureSmtp();
    const html = '<p>Hello</p><b>World</b>';
    const result = await sendEmail({ to: 'parent@example.test', subject: 'Subj', html });
    expect(result.success).toBe(true);
    const calls = sendMailCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][0].text).toBe(htmlToText(html));
    expect(calls[0][0].text).toBe('HelloWorld');
  });

  test('html that strips to empty falls back to the subject', async () => {
    configureSmtp();
    const result = await sendEmail({ to: 'parent@example.test', subject: 'Fallback Subject', html: '<p></p><br>' });
    expect(result.success).toBe(true);
    const calls = sendMailCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][0].text).toBe('Fallback Subject');
  });

  test('neither text nor html falls back to the subject', async () => {
    configureSmtp();
    const result = await sendEmail({ to: 'parent@example.test', subject: 'Only Subject' });
    expect(result.success).toBe(true);
    const calls = sendMailCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][0].text).toBe('Only Subject');
  });

  test('SMTP unconfigured returns skipped:true and never calls sendMail', async () => {
    const result = await sendEmail({ to: 'parent@example.test', subject: 'Subj', html: '<p>Html</p>' });
    expect(result).toEqual({ success: false, error: 'SMTP not configured', skipped: true });
    expect(sendMailCalls()).toHaveLength(0);
  });
});
