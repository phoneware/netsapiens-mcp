import { describe, expect, it, vi } from 'vitest';
import type * as Crypto from 'node:crypto';

vi.mock('node:crypto', async (importOriginal) => {
 const actual = await importOriginal<typeof Crypto>();
 return {
  ...actual,
  scryptSync: vi.fn((...args: Parameters<typeof actual.scryptSync>) => actual.scryptSync(...args)),
  timingSafeEqual: vi.fn((...args: Parameters<typeof actual.timingSafeEqual>) => actual.timingSafeEqual(...args)),
 };
});

import { scryptSync, timingSafeEqual } from 'node:crypto';
import { readDisclosureConfig } from '../governance/disclosure.js';

describe('shadow key verifier', () => {
 it('runs scrypt once for repeated config reads and rechecks a changed key', () => {
  const salt = '00112233445566778899aabbccddeeff';
  const verifier = scryptSync('fake-key', Buffer.from(salt, 'hex'), 32, {
   N: 32768, r: 8, p: 3, maxmem: 67108864,
  }).toString('hex');
  vi.mocked(scryptSync).mockClear();
  vi.mocked(timingSafeEqual).mockClear();
  const env = {
   MCP_DISCLOSURE_REVIEW: 'shadow', MCP_TYPESAFE_API_KEY: 'fake-key', MCP_TYPESAFE_ORG_ID: 'fake-org',
   MCP_TYPESAFE_MODEL: 'jev-1.2.3', MCP_TYPESAFE_BAA_SIGNED: 'true', MCP_TYPESAFE_ZDR_ENABLED: 'true',
   MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: salt, MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: verifier,
  };
  for (let i = 0; i < 20; i++) expect(readDisclosureConfig(env).mode).toBe('shadow');
  expect(scryptSync).toHaveBeenCalledTimes(1);
  expect(timingSafeEqual).toHaveBeenCalledTimes(1);
  const call = vi.mocked(scryptSync).mock.calls[0];
  expect(call[0]).toBe('fake-key');
  expect(Buffer.from(call[1] as Buffer).toString('hex')).toBe(salt);
  expect(call[2]).toBe(32);
  expect(call[3]).toEqual({ N: 32768, r: 8, p: 3, maxmem: 67108864 });
  expect(() => readDisclosureConfig({ ...env, MCP_TYPESAFE_API_KEY: 'rotated-key' })).toThrow(/verifier/);
  expect(scryptSync).toHaveBeenCalledTimes(2);
  expect(timingSafeEqual).toHaveBeenCalledTimes(2);
 });
});
