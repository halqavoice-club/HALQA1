'use strict';
/**
 * NEW-002: generateSignedUrl default TTL reduced from 3600 s to 300 s.
 * Verifies that calling without an explicit expiresInSeconds uses 300,
 * and that an explicit value is forwarded correctly.
 */

// Assigned in beforeAll (before ../utils/storage is required) so the lazily
// evaluated mock factory returns a stable instance. mock-prefixed per Jest rules.
let mockGetSignedUrl;

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args) => mockGetSignedUrl(...args),
}));

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({})),
  GetObjectCommand: jest.fn().mockImplementation((params) => ({ ...params, _type: 'GetObjectCommand' })),
  PutObjectCommand: jest.fn().mockImplementation((params) => ({ ...params, _type: 'PutObjectCommand' })),
  DeleteObjectCommand: jest.fn().mockImplementation((params) => ({ ...params, _type: 'DeleteObjectCommand' })),
}));

describe('NEW-002: generateSignedUrl default TTL is 300 s', () => {
  let generateSignedUrl;

  beforeAll(() => {
    mockGetSignedUrl = jest.fn().mockResolvedValue('https://r2.example.com/signed-url');
    // Set STORAGE_TYPE=r2 (and R2 stubs) so the R2 path is taken, not the local fallback.
    process.env.STORAGE_TYPE         = 'r2';
    process.env.R2_BUCKET            = 'test-bucket';
    process.env.R2_ACCOUNT_ID        = 'test-account-id';
    process.env.R2_ACCESS_KEY_ID     = 'test-key-id';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret';

    // Fresh module registry so storage.js reads the env above at module load
    jest.resetModules();
    ({ generateSignedUrl } = require('../utils/storage'));
  });

  afterAll(() => {
    delete process.env.STORAGE_TYPE;
    delete process.env.R2_BUCKET;
    delete process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;
  });

  beforeEach(() => {
    mockGetSignedUrl.mockClear();
  });

  test('(1) no second argument → getSignedUrl called with expiresIn: 300', async () => {
    await generateSignedUrl('uploads/test-file.jpg');
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(1);
    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ expiresIn: 300 })
    );
    // Explicitly verify it is NOT the old 3600 default
    const callOptions = mockGetSignedUrl.mock.calls[0][2];
    expect(callOptions.expiresIn).not.toBe(3600);
  });

  test('(2) explicit 60 s → getSignedUrl called with expiresIn: 60', async () => {
    await generateSignedUrl('uploads/test-file.jpg', 60);
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(1);
    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ expiresIn: 60 })
    );
  });
});
