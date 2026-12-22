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

  test('helper finishes at safe size with correct output for 4000 open brackets', () => {
    const input = '<'.repeat(4000);
    const started = Date.now();
    const out = htmlToText(input);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2000);
    // No '>' present: no tag closes, entire input is preserved verbatim.
    expect(out).toBe('<'.repeat(4000));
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
    expect(htmlToText('&amp; &lt; kept')).toBe('&amp; &lt; kept');
    expect(htmlToText('&copy; 2024 &amp; more')).toBe('&copy; 2024 &amp; more');
  });

  test('preserves whitespace — no trimming, no normalization', () => {
    expect(htmlToText('Line1<br>Line2')).toBe('Line1Line2');
    expect(htmlToText('  spaced  ')).toBe('  spaced  ');
    expect(htmlToText('a\n\n<b>b</b>\tc')).toBe('a\n\nb\tc');
  });
});

describe('htmlToText output parity with the legacy regex fixture', () => {
  // Hardcoded expected strings computed from the former legacy regex
  // h.replace(/<[^>]+>/g, '') run offline — deterministic, no regex in test.
  const corpus = [
    // [input, expected]
    // Normal templates resembling sendOtpEmail / sendAttendanceAlert /
    // sendGradeNotification output.
    [
      '<p>Dear Parent/Guardian,</p><p>This is to inform you that <strong>Ahmad</strong> was marked <strong>ABSENT</strong>.</p>',
      'Dear Parent/Guardian,This is to inform you that Ahmad was marked ABSENT.'
    ],
    [
      '<div>Your verification code is <strong>123456</strong>. It expires in 10 minutes.</div>',
      'Your verification code is 123456. It expires in 10 minutes.'
    ],
    [
      '<h2>Attendance Alert</h2><div><p>A new grade has been posted for <strong>Siti</strong>: 88/100 (A)</p></div>',
      'Attendance AlertA new grade has been posted for Siti: 88/100 (A)'
    ],
    // Plain markup shapes.
    ['<p>Hello</p><b>World</b>', 'HelloWorld'],
    ['<a href="x">link</a>', 'link'],
    // Nested / malformed tag shapes.
    // '<a<b>' — the regex matches '<a<b>' (first '<' to first '>'), leaving ''.
    ['<a<b>', ''],
    // '<p <b>text</p>' — '<p <b>' matched as one tag, leaving 'text'.
    ['<p <b>text</p>', 'text'],
    ['text<em>more</em>tail', 'textmoretail'],
    // Unterminated '<' tails — no closing '>' so regex finds no match; preserved verbatim.
    ['<abc', '<abc'],
    ['ok text <not a tag', 'ok text <not a tag'],
    // 'a < b and c > d' — '<space>b and c>' is matched as a tag, leaving 'a  d'.
    ['a < b and c > d', 'a  d'],
    // Adversarial shapes — no closing '>': entire input preserved verbatim.
    ['<'.repeat(2000), '<'.repeat(2000)],
    ['<' + 'x'.repeat(1999) + '<', '<' + 'x'.repeat(1999) + '<'],
    ['<a'.repeat(1000), '<a'.repeat(1000)],
    // One terminated tag '<aaa...>': tag stripped, 'trailing text' preserved.
    ['<' + 'a'.repeat(1998) + '>trailing text', 'trailing text'],
    // Mixed content.
    ['Hello <b>bold</b> &amp; <i>italic</i> <unterminated', 'Hello bold &amp; italic <unterminated'],
  ];

  test.each(corpus.map(([h, expected], idx) => [`corpus entry #${idx + 1}`, h, expected]))(
    'correct output for %s',
    (_label, h, expected) => {
      expect(htmlToText(h)).toBe(expected);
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
