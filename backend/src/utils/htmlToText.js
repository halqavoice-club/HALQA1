'use strict';
/**
 * Linear HTML-to-text helpers — CodeQL remediation module.
 *
 * Replaces the last two polynomial regexes in the codebase:
 *  - backend/src/middleware/sanitize.js stripHtml()
 *    (js/bad-tag-filter alert #151; js/incomplete-multi-character-sanitization
 *     alerts #155/#156)
 *  - supersedes the inline htmlToText() formerly living in
 *    backend/src/utils/email.js (js/polynomial-redos alert #2, already fixed
 *    by commit c3a7ee0 — this module keeps that fix and shares it).
 *
 * All scans are single-pass with monotonically advancing indices: every loop
 * iteration either terminates the loop or moves the cursor past a consumed
 * substring, so worst-case cost is Θ(n) with no backtracking (CWE-1333/400).
 *
 * Output parity contract with the removed regexes:
 *  - removeTerminatedTags(s) === s.replace(/<[^>]+>/g, '') for every input,
 *    including '<>' (kept verbatim: the regex required at least one non-'>'
 *    char between the brackets) and unterminated '<' tails (kept verbatim).
 *  - removeScriptBlocks(s) === s.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
 *    for every input class exercised by the pinned corpora, including
 *    unterminated script opens (kept verbatim), '<scriptx' boundary failures,
 *    attributes containing '>', case-insensitive closes, and nested opens.
 *  - stripHtml(s) === legacy sanitize pipeline: script-block removal first,
 *    then tag removal, then trim. Non-string input is returned unchanged
 *    (legacy sanitize behavior).
 *  - htmlToText(h) === legacy email behavior: non-string/empty → '', no trim,
 *    no entity decoding, unterminated tails preserved.
 */

function removeTerminatedTags(str) {
  let out = '';
  let i = 0;
  const n = str.length;
  while (i < n) {
    const lt = str.indexOf('<', i);
    if (lt === -1) { out += str.slice(i); break; }
    if (lt > i) out += str.slice(i, lt);
    const gt = str.indexOf('>', lt + 1);
    if (gt === -1) { out += str.slice(lt); break; }        // unterminated tail: keep verbatim
    if (gt === lt + 1) { out += '<'; i = lt + 1; continue; } // '<>' never matched the legacy regex
    i = gt + 1;                                             // drop the whole '<...>' tag
  }
  return out;
}

function removeScriptBlocks(str) {
  let out = '';
  let i = 0;
  const lower = str.toLowerCase(); // one Θ(n) copy; case-insensitive parity with /gi
  while (true) {
    const s = lower.indexOf('<script', i);
    if (s === -1) { out += str.slice(i); return out; }
    const after = s + '<script'.length;
    const boundary = after >= str.length || !/[A-Za-z0-9_]/.test(str[after]); // \b parity
    if (!boundary) { out += str.slice(i, after); i = after; continue; }        // e.g. '<scriptx' is plain text
    const close = lower.indexOf('</script>', after);
    if (close === -1) { out += str.slice(i); return out; }                    // unterminated block: keep verbatim
    if (s > i) out += str.slice(i, s);
    i = close + '</script>'.length;
  }
}

function htmlToText(html) {
  if (typeof html !== 'string' || html.length === 0) return '';
  return removeTerminatedTags(html);
}

function stripHtml(str) {
  if (typeof str !== 'string') return str;
  return removeTerminatedTags(removeScriptBlocks(str)).trim();
}

module.exports = { htmlToText, stripHtml, removeTerminatedTags, removeScriptBlocks };
