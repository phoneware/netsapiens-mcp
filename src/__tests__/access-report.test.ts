import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRedirectMatcher, parsePlatformEntry, reportEntryFor } from '../access/redirect.js';
import { createBlockedRedirectReporter } from '../access/report.js';
import { createAccessRegistryClient } from '../access/registry-client.js';
import type { AccessIdentity } from '../access/types.js';

const identity: AccessIdentity = { platform: 'https://pbx.example', tenant: 'example', user: 'user', subject: 'user@example', role: '', tier: 'user' };
const uri = 'https://ai.example/callback?secret=1';
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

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

  it('suppresses a rejected key temporarily', async () => {
    vi.useFakeTimers();
    const report = vi.fn().mockResolvedValue(400);
    const refused = createBlockedRedirectReporter({ report });
    refused(identity, uri); await flush();
    refused(identity, uri);
    expect(report).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000);
    refused(identity, uri); await flush();
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('keeps the active queue available after 1000 rejected keys', async () => {
    vi.useFakeTimers();
    const report = vi.fn().mockResolvedValue(400);
    const refused = createBlockedRedirectReporter({ report });
    for (let i = 0; i < 1050; i++) {
      refused(identity, `https://ai.example/cb/${i}`);
      await flush();
    }
    report.mockResolvedValue(202);
    refused({ ...identity, tenant: 'another' }, uri);
    await flush();
    expect(report).toHaveBeenCalledTimes(1051);
    expect(report.mock.calls[1050][0].tenant).toBe('another');
  });

  it('bounds entry length and trims long slash paths in linear time', () => {
    const input = `https://ai.example/${'/'.repeat(8192)}x`;
    const start = performance.now();
    expect(reportEntryFor(input)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(20);
    expect(reportEntryFor(`https://ai.example/${'x'.repeat(2100)}`)).toBeUndefined();
  });

  it.each([401, 403])('backs off reports on %s without suppressing them forever', async (status) => {
    vi.useFakeTimers();
    const report = vi.fn().mockResolvedValueOnce(status).mockResolvedValue(202);
    const refused = createBlockedRedirectReporter({ report });
    refused(identity, uri); await flush();
    refused(identity, 'https://other.example/cb'); await flush();
    expect(report).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000);
    refused(identity, 'https://other.example/cb'); await flush();
    expect(report).toHaveBeenCalledTimes(2);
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
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    const report = vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(202);
    const refused = createBlockedRedirectReporter({ report });
    refused(identity, uri); await flush();
    // The request is bound to its own 15 second deadline, so a hung registry cannot hold the connection open.
    expect(deadline).toHaveBeenCalledWith(15_000);
    const signal = report.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    // The queue is freed at the same deadline: one refusal before it is still counted for the next send, and later refusals are reported.
    await vi.advanceTimersByTimeAsync(14_999);
    refused(identity, uri);
    await vi.advanceTimersByTimeAsync(1);
    refused(identity, uri);
    await vi.advanceTimersByTimeAsync(585_000);
    expect(report.mock.calls[1][0].count).toBe(2);
  });

  it('keeps the decision credential after report 403', async () => {
    const now = Date.now();
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 3600 })).toString('base64url');
    const token = `header.${payload}.signature`;
    const isMetadata = (url: string): boolean => new URL(url).hostname === 'metadata.test';
    const fetch = vi.fn(async (url: string) => {
      if (isMetadata(url)) {
        if (fetch.mock.calls.filter(([u]) => isMetadata(u)).length > 1) throw new Error('metadata unavailable');
        return new Response(token);
      }
      if (url.endsWith('/v1/blocked-redirects')) return new Response('', { status: 403 });
      return new Response(readFileSync(new URL('./fixtures/access/allow.json', import.meta.url), 'utf8'));
    });
    const client = createAccessRegistryClient({ enabled: true, baseUrl: 'http://127.0.0.1:1234', connector: 'connector', auth: { mode: 'google-id-token', audience: 'aud' }, timeoutMs: 3000, maxStaleSeconds: 0 }, { fetch, metadataUrl: 'http://metadata.test' });
    const query = { ...identity };
    expect((await client.decide(query)).decision?.decision).toBe('allow');
    expect(await client.report({ platform: identity.platform, tenant: identity.tenant, entry: 'loopback', count: 1 }, AbortSignal.timeout(5000))).toBe(403);
    expect((await client.decide({ ...query, tenant: 'another' })).decision?.decision).toBe('allow');
    expect(fetch.mock.calls.filter(([url]) => isMetadata(url))).toHaveLength(1);
  });

  it('aborts a hanging HTTP report so a child exits', async () => {
    const server = createServer((_req, _res) => {});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('missing address');
    const moduleUrl = new URL('../access/registry-client.ts', import.meta.url).href;
    const code = `import {createAccessRegistryClient} from ${JSON.stringify(moduleUrl)}; const c=createAccessRegistryClient({enabled:true,baseUrl:'http://127.0.0.1:${address.port}',connector:'x',auth:{mode:'none'},timeoutMs:3000,maxStaleSeconds:0}); c.report({platform:'https://pbx.example',tenant:'example',entry:'loopback',count:1},AbortSignal.timeout(2000)).catch(()=>{});`;
    let deadline: NodeJS.Timeout | undefined;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: 'ignore' });
    try {
      // This integration test observes a real socket and the runtime's real abort deadline.
      const exit = await Promise.race([once(child, 'exit'), new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('child stayed alive')), 20_000); })]);
      expect(exit[0]).toBe(0);
    } finally {
      clearTimeout(deadline);
      child.kill('SIGKILL');
      server.closeAllConnections();
      server.close();
    }
  }, 25_000);

  it('shares credentials, strips subjects, and posts to the registry', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('', { status: 202 }));
    const client = createAccessRegistryClient({ enabled: true, baseUrl: 'http://127.0.0.1:1234', connector: 'connector', auth: { mode: 'bearer', token: 'secret' }, timeoutMs: 3000, maxStaleSeconds: 600 }, { fetch });
    await client.report({ platform: identity.platform, tenant: identity.tenant, entry: 'loopback', count: 1 }, AbortSignal.timeout(5000));
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:1234/v1/blocked-redirects');
    expect(init.headers.Authorization).toBe('Bearer secret');
    expect(JSON.parse(init.body)).toEqual({ version: 1, connector: 'connector', platform: identity.platform, tenant: identity.tenant, entry: 'loopback', count: 1 });
  });
});
