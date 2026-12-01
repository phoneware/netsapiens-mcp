import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRedirectMatcher, parsePlatformEntry, reportEntryFor } from '../access/redirect.js';
import { createBlockedRedirectReporter } from '../access/report.js';
import { createAccessRegistryClient } from '../access/registry-client.js';
import type { AccessIdentity } from '../access/types.js';

const identity: AccessIdentity = { platform: 'https://pbx.example', tenant: 'example', user: 'user', subject: 'user@example', role: '', tier: 'user' };
const uri = 'https://ai.example/callback?secret=1';
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
afterEach(() => vi.useRealTimers());

describe('blocked redirect reports', () => {
  it('maps shared vectors to entries that approve the original URI', () => {
    const vectors = JSON.parse(readFileSync(new URL('./fixtures/access-report/redirect-entries.json', import.meta.url), 'utf8')) as { uri: string; entry: string | null }[];
    for (const vector of vectors) {
      const entry = reportEntryFor(vector.uri);
      expect(entry ?? null, vector.uri).toBe(vector.entry);
      if (entry) expect(buildRedirectMatcher([parsePlatformEntry(entry)!]).allows(vector.uri), vector.uri).toBe(true);
    }
  });

  it('sends immediately and coalesces subsequent refusals in the next window', async () => {
    vi.useFakeTimers();
    const report = vi.fn().mockResolvedValue(202);
    const refused = createBlockedRedirectReporter({ report });
    refused(identity, uri); await flush();
    refused(identity, uri); refused(identity, uri); await flush();
    expect(report).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1][0]).toEqual({ platform: identity.platform, tenant: identity.tenant, entry: 'https://ai.example/callback', count: 2 });
  });

  it.each([404, 405, 501])('disables all reporting on %s', async (status) => {
    vi.useFakeTimers();
    const report = vi.fn().mockResolvedValue(status);
    const refused = createBlockedRedirectReporter({ report });
    refused(identity, uri); await flush();
    refused(identity, 'https://other.example/');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('drops a 400 key for the process lifetime', async () => {
    vi.useFakeTimers();
    const report = vi.fn().mockResolvedValue(400);
    const refused = createBlockedRedirectReporter({ report });
    refused(identity, uri); await flush();
    refused(identity, uri); await vi.advanceTimersByTimeAsync(1_200_000);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it.each([429, 500, 'network'])('retains counts after %s', async (result) => {
    vi.useFakeTimers();
    const report = vi.fn();
    if (result === 'network') report.mockRejectedValueOnce(new Error('offline'));
    else report.mockResolvedValueOnce(result);
    report.mockResolvedValue(202);
    const refused = createBlockedRedirectReporter({ report });
    refused(identity, uri); await flush(); refused(identity, uri);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(report.mock.calls[1][0].count).toBe(2);
  });

  it('drops the timed-out count but reports later refusals', async () => {
    vi.useFakeTimers();
    const report = vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(202);
    const refused = createBlockedRedirectReporter({ report });
    refused(identity, uri); await flush();
    await vi.advanceTimersByTimeAsync(15_000);
    refused(identity, uri);
    await vi.advanceTimersByTimeAsync(585_000);
    expect(report.mock.calls[1][0].count).toBe(1);
  });

  it('shares credentials, strips subjects, and posts to the registry', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('', { status: 202 }));
    const client = createAccessRegistryClient({ enabled: true, baseUrl: 'http://127.0.0.1:1234', connector: 'connector', auth: { mode: 'bearer', token: 'secret' }, timeoutMs: 3000, maxStaleSeconds: 600 }, { fetch });
    await client.report({ platform: identity.platform, tenant: identity.tenant, entry: 'loopback', count: 1 }, new AbortController().signal);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:1234/v1/blocked-redirects');
    expect(init.headers.Authorization).toBe('Bearer secret');
    expect(JSON.parse(init.body)).toEqual({ version: 1, connector: 'connector', platform: identity.platform, tenant: identity.tenant, entry: 'loopback', count: 1 });
  });
});
