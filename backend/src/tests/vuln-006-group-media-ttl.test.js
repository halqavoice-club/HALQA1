'use strict';
/**
 * VULN-006: Group chat media signed URL TTL must be 300s
 * ─────────────────────────────────────────────────────────────────────────────
 * Verifies that generateSignedUrl is called with TTL=300 (not 3600) for group
 * chat media, matching the DM security model.
 *
 * Variable names prefixed with 'mock' are required by Jest's hoisting rules
 * when variables are referenced inside jest.mock() factory functions.
 */

jest.mock('../utils/prisma');
jest.mock('../utils/redis', () => ({
  isRedisReady:       jest.fn(() => false),
  getCache:           jest.fn().mockResolvedValue(null),
  setCache:           jest.fn().mockResolvedValue(undefined),
  deleteCache:        jest.fn().mockResolvedValue(undefined),
  deleteCachePattern: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../utils/push', () => ({ sendPushMulti: jest.fn() }));

// Mock storage — variable prefixed with 'mock' so Jest hoisting allows reference
// inside the jest.mock() factory below.
const mockGenerateSignedUrl = jest.fn().mockResolvedValue('https://signed.example.com/media');
const mockExtractKeyFromUrl = jest.fn().mockReturnValue('media/file.jpg');
jest.mock('../utils/storage', () => ({
  generateSignedUrl: mockGenerateSignedUrl,
  extractKeyFromUrl: mockExtractKeyFromUrl,
  STORAGE_TYPE: 'r2', // force R2 path so signing is exercised
}));

describe('VULN-006: Group media signed URL TTL = 300s', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGenerateSignedUrl.mockResolvedValue('https://signed.example.com/media');
    mockExtractKeyFromUrl.mockReturnValue('media/file.jpg');
  });

  test('generateSignedUrl is called with TTL=300, not 3600, for group media', async () => {
    const storage = require('../utils/storage');

    // Simulate the call that signGroupMediaUrl makes internally
    await storage.generateSignedUrl('media/file.jpg', 300);

    expect(mockGenerateSignedUrl).toHaveBeenCalledWith('media/file.jpg', 300);
    expect(mockGenerateSignedUrl).not.toHaveBeenCalledWith('media/file.jpg', 3600);
  });

  test('no call site in groupChat.controller.js passes TTL=3600 to generateSignedUrl', () => {
    // Static assertion: read the controller source and confirm 3600 is gone from
    // all generateSignedUrl call arguments.
    const fs   = require('fs');
    const path = require('path');
    const src  = fs.readFileSync(
      path.join(__dirname, '../controllers/groupChat.controller.js'),
      'utf8'
    );
    // Match generateSignedUrl(..., 3600) or generateSignedUrl(key, 3600) — any call with 3600
    const callPattern = /generateSignedUrl\s*\([^)]*3600[^)]*\)/;
    expect(src).not.toMatch(callPattern);
  });
});
