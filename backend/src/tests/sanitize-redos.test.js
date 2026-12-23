// V1 (sanitize middleware linearization): sanitize/stripHtml ReDoS remediation
// regression tests — SAFE
// Justification: Pure unit tests for backend/src/utils/htmlToText.js (shared
// linear scanner) and backend/src/middleware/sanitize.js. No DB, no SMTP, no
// Redis, no network — only plain objects and jest.fn(). Covers CodeQL alerts
// #151 (js/bad-tag-filter) and #155/#156
// (js/incomplete-multi-character-sanitization): adversarial completion timing
// for the former regexes, byte-exact output parity with the legacy
// R1(script-block) → R2(tag-strip) → trim pipeline, shared-core htmlToText
// parity with the email-side legacy regex, and the middleware contract
// (rawBody-before-mutation ordering, deep traversal incl. arrays, query
// sanitization, params untouched, Stripe-webhook Buffer skip, missing
// body/query tolerance).
'use strict';

const { htmlToText, stripHtml } = require('../utils/htmlToText');
const sanitize = require('../middleware/sanitize');

describe('stripHtml adversarial timing (former sanitize regexes)', () => {
  const adversarial = [
    '<'.repeat(100000),
    '<' + 'a'.repeat(100000),
    '<a'.repeat(50000),
    '<' + 'x'.repeat(99999) + '<',
    // Unterminated script open: no '</script>' anywhere, so no block matches
    // and the whole input is trailing text preserved verbatim.
    '<script' + 'a'.repeat(100000),
    // Repeated terminated blocks: each block is consumed in one scan step.
    '<script>alert(1)</script>'.repeat(2000),
    // Nested-open stress: first '<script' open is never terminated.
    '<scr' + '<script>'.repeat(20000)
  ];

  test.each(adversarial.map((input, idx) => [`adversarial input #${idx + 1}`, input]))(
    'completes linearly on %s',
    (_label, input) => {
      const started = Date.now();
      const out = stripHtml(input);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(2000);
      // Inputs without any '>': no tag or block ever terminates, so the entire
      // input is trailing text and must be preserved verbatim — regex parity.
      if (!input.includes('>')) {
        expect(out).toHaveLength(input.length);
      }
    }
  );

  test('repeated terminated script blocks all strip to the empty string', () => {
    const input = '<script>alert(1)</script>'.repeat(2000);
    expect(stripHtml(input)).toBe('');
  });

  test('nested-open stress leaves no visible text (first tag spans the prefix)', () => {
    const input = '<scr' + '<script>'.repeat(20000);
    // Block pass keeps everything verbatim (no '</script>'); the tag pass then
    // treats the first '<' through the first '>' — which spans '<scr<script>'
    // — as a single tag and removes it, then every remaining '<script>' tag.
    // Byte-exact parity with the legacy tag regex on the same input.
    expect(stripHtml(input)).toBe('');
  });
});

describe('stripHtml parity with the legacy sanitize pipeline', () => {
  // Hardcoded expected strings computed offline from the legacy pipeline
  // s.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
  //  .replace(/<[^>]+>/g, '')
  //  .trim()
  // and cross-verified against the shared linear module — deterministic, no
  // regex in the test body.
  const corpus = [
    // [input, expected]
    // Normal markup shapes.
    ['hello <b>world</b>', 'hello world'],
    ['<img src=x onerror=alert(1)>ok', 'ok'],
    ['<a href="javascript:alert(1)">click me</a>', 'click me'],
    // Script-block removal including the body text (R1 before R2).
    ['<script>alert(1)</script>hello', 'hello'],
    ['<script>alert(1)</script>', ''],
    ['<b></b><i></i>', ''],
    // Malformed / nested-tag shapes — first '<' through next '>'.
    ['a < b and c > d', 'a  d'],
    ['<a<b>', ''],
    ['<p <b>text</p>', 'text'],
    // Unterminated '<' tail — no closing '>': preserved verbatim.
    ['ok <not a tag', 'ok <not a tag'],
    // '<>' never matched the legacy tag regex (it needs ≥1 non-'>' char).
    ['<>', '<>'],
    // '<scriptx' — \b boundary failure: block pass untouched, tag pass strips.
    ['<scriptx>alert</script>y', 'alerty'],
    // Nested script opens: first open pairs with the first close.
    ['<script>a<script>b</script>c</script>d', 'cd'],
    ['<scr<script>z</script>t', '<scrt'],
    // Trim semantics: only leading/trailing whitespace removed.
    ['  spaced  ', 'spaced'],
    ['   ', ''],
    // Entities are never decoded — byte parity with the legacy pipeline.
    ['&lt;b&gt; &amp;', '&lt;b&gt; &amp;'],
    // Unicode passes through untouched apart from tag removal and trim.
    ['سلام <b>عليكم</b> 🌟', 'سلام عليكم 🌟'],
    // Body containing '<' that is not '</script>' still consumes to the close.
    ['<script>if(a<b)x</script>tail', 'tail'],
    // '<script/>' — boundary passes ('/' is non-word), block unterminated, so
    // the tag pass removes the open tag itself.
    ['<script/>', ''],
    // Attribute containing '>' — the block still consumes to the real close.
    ['<script src="a>b"></script>z', 'z'],
    // Case-insensitive close, per the legacy /gi flag.
    ['<script>a</SCRIPT>z', 'z'],
    // Unterminated script open — block pass untouched, tag pass strips the tag.
    ['<script>alert(1)', 'alert(1)']
  ];

  test.each(corpus.map(([input, expected], idx) => [`corpus entry #${idx + 1}`, input, expected]))(
    'correct output for %s',
    (_label, input, expected) => {
      expect(stripHtml(input)).toBe(expected);
    }
  );

  test('non-string input passes through unchanged (legacy sanitize behavior)', () => {
    expect(stripHtml(42)).toBe(42);
    expect(stripHtml(null)).toBe(null);
    expect(stripHtml(undefined)).toBe(undefined);
    expect(stripHtml(true)).toBe(true);
  });
});

describe('htmlToText shared-core parity with the email-side legacy regex', () => {
  test('removes tags and keeps text content', () => {
    expect(htmlToText('<p>Hello</p><b>World</b>')).toBe('HelloWorld');
  });

  test('preserves whitespace verbatim — no trim, no normalization', () => {
    expect(htmlToText('  spaced  ')).toBe('  spaced  ');
  });

  test('returns empty string for empty and non-string input', () => {
    expect(htmlToText('')).toBe('');
    expect(htmlToText(undefined)).toBe('');
    expect(htmlToText(null)).toBe('');
    expect(htmlToText(12345)).toBe('');
  });

  test('keeps <> verbatim — regex-exact parity restoration', () => {
    expect(htmlToText('<>')).toBe('<>');
  });

  test('keeps unterminated tails verbatim', () => {
    expect(htmlToText('<abc')).toBe('<abc');
  });
});

describe('sanitize middleware contract', () => {
  function makeNext() {
    return jest.fn();
  }

  test('snapshots req.rawBody before mutating req.body', () => {
    const next = makeNext();
    const req = { path: '/api/v1/voice/messages', body: { body: '<b>x</b> y' } };
    sanitize(req, {}, next);
    expect(req.rawBody.body).toBe('<b>x</b> y');
    expect(req.body.body).toBe('x y');
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('traverses nested objects and arrays; rawBody keeps original references', () => {
    const next = makeNext();
    const nested = { b: '<i>z</i>' };
    const originalBody = { a: nested, c: ['<u>k</u>', 'plain', 7] };
    const req = { path: '/api/v1/x', body: originalBody };
    sanitize(req, {}, next);
    expect(req.body.a.b).toBe('z');
    expect(req.body.c).toEqual(['k', 'plain', 7]);
    expect(req.body.c).not.toBe(originalBody.c);
    expect(req.rawBody.a).toBe(nested);
    expect(req.rawBody.a.b).toBe('<i>z</i>');
    expect(req.body.a).not.toBe(nested);
    expect(req.body.a).not.toBe(req.rawBody.a);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('sanitizes req.query and leaves req.params untouched', () => {
    const next = makeNext();
    const req = {
      path: '/api/v1/x',
      body: { note: 'ok' },
      query: { q: ' <b>t</b> ' },
      params: { id: '<b>x</b>' }
    };
    sanitize(req, {}, next);
    expect(req.query.q).toBe('t');
    expect(req.params).toEqual({ id: '<b>x</b>' });
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('skips the Stripe webhook route and leaves the Buffer body untouched', () => {
    const next = makeNext();
    const raw = Buffer.from('{"id":"evt_1"}');
    const req = { path: '/api/v1/stripe/webhook', body: raw };
    sanitize(req, {}, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.rawBody).toBeUndefined();
    expect(req.body).toBe(raw);
  });

  test('tolerates a missing body and query', () => {
    const next = makeNext();
    expect(() => sanitize({ path: '/api/v1/x' }, {}, next)).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });
});
