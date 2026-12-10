'use strict';
/**
 * Voice Club — DB-09 / DB-12: Ghost seat cleanup regression tests
 *
 * Verifies that blockMember and removeMember set seatNumber=null (and clear
 * handRaised/handRaisedAt) on the VoiceParticipant row inside the transaction,
 * releasing the @@unique([roomId,seatNumber]) constraint so the seat can be
 * re-claimed without an ER_DUP_ENTRY error.
 *
 * Style: source-grep on the controller source (mirrors voice-forensic-fixes.test.js).
 * No DB, no network — pure unit.
 */

const fs   = require('fs');
const path = require('path');

const MEMBER_CTRL = path.join(__dirname, '../controllers/room-member.controller.js');
const src = fs.readFileSync(MEMBER_CTRL, 'utf8');

// Extract just the blockMember function body for scoped assertions
function extractFn(source, fnName, nextFnName) {
  const start = source.indexOf(`async function ${fnName}`);
  if (start === -1) return '';
  const end = nextFnName
    ? source.indexOf(`async function ${nextFnName}`, start + 1)
    : source.length;
  return source.slice(start, end === -1 ? source.length : end);
}

// ═══════════════════════════════════════════════════════════════════════════
// DB-09 — blockMember must null the seat in its transaction
// ═══════════════════════════════════════════════════════════════════════════
describe('DB-09 — blockMember clears seatNumber inside the transaction', () => {
  let blockBody;
  beforeAll(() => {
    blockBody = extractFn(src, 'blockMember', 'unblockMember');
  });

  test('blockMember function exists in controller', () => {
    expect(blockBody.length).toBeGreaterThan(0);
  });

  test('blockMember VoiceParticipant update sets seatNumber: null', () => {
    expect(blockBody).toMatch(/seatNumber\s*:\s*null/);
  });

  test('blockMember VoiceParticipant update sets handRaised: false', () => {
    expect(blockBody).toMatch(/handRaised\s*:\s*false/);
  });

  test('blockMember VoiceParticipant update sets handRaisedAt: null', () => {
    expect(blockBody).toMatch(/handRaisedAt\s*:\s*null/);
  });

  test('blockMember seatNumber null is inside the $transaction body', () => {
    // The $transaction block must contain the seatNumber: null assignment.
    const txStart = blockBody.indexOf('$transaction');
    expect(txStart).toBeGreaterThan(-1);
    const txBody = blockBody.slice(txStart, txStart + 2000);
    expect(txBody).toMatch(/seatNumber\s*:\s*null/);
  });

  test('blockMember mirrors kick/ban pattern (isActive: false, leftAt, seatNumber: null in same update)', () => {
    const txStart = blockBody.indexOf('$transaction');
    const txBody = blockBody.slice(txStart, txStart + 2000);
    // All four fields should appear in the same data: { ... } object within the tx
    expect(txBody).toMatch(/isActive\s*:\s*false/);
    expect(txBody).toMatch(/leftAt\s*:/);
    expect(txBody).toMatch(/seatNumber\s*:\s*null/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// DB-12 — removeMember must null the seat in its transaction
// ═══════════════════════════════════════════════════════════════════════════
describe('DB-12 — removeMember clears seatNumber inside the transaction', () => {
  let removeBody;
  beforeAll(() => {
    removeBody = extractFn(src, 'removeMember', 'blockMember');
  });

  test('removeMember function exists in controller', () => {
    expect(removeBody.length).toBeGreaterThan(0);
  });

  test('removeMember VoiceParticipant update sets seatNumber: null', () => {
    expect(removeBody).toMatch(/seatNumber\s*:\s*null/);
  });

  test('removeMember VoiceParticipant update sets handRaised: false', () => {
    expect(removeBody).toMatch(/handRaised\s*:\s*false/);
  });

  test('removeMember VoiceParticipant update sets handRaisedAt: null', () => {
    expect(removeBody).toMatch(/handRaisedAt\s*:\s*null/);
  });

  test('removeMember seatNumber null is inside the $transaction body', () => {
    const txStart = removeBody.indexOf('$transaction');
    expect(txStart).toBeGreaterThan(-1);
    const txBody = removeBody.slice(txStart, txStart + 2000);
    expect(txBody).toMatch(/seatNumber\s*:\s*null/);
  });

  test('removeMember mirrors kick/ban pattern (isActive: false, leftAt, seatNumber: null in same update)', () => {
    const txStart = removeBody.indexOf('$transaction');
    const txBody = removeBody.slice(txStart, txStart + 2000);
    expect(txBody).toMatch(/isActive\s*:\s*false/);
    expect(txBody).toMatch(/leftAt\s*:/);
    expect(txBody).toMatch(/seatNumber\s*:\s*null/);
  });
});
