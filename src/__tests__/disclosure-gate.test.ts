import { createServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NetSapiensClient } from '../netsapiens-client.js';
import { protectToolResult, readDisclosureConfig } from '../governance/disclosure.js';
import { registerAllTools } from '../tools/index.js';
import { logger } from '../utils/logger.js';
import { allowView, createFakeEnforcer } from './support/fake-access-enforcer.js';
import type { AccessPolicyV1 } from '../access/contract.js';
import type { OutputDeclaration } from '../governance/types.js';

const testSalt = '00112233445566778899aabbccddeeff';
const testVerifier = (key: string, salt = testSalt) =>
 scryptSync(key, Buffer.from(salt, 'hex'), 32, { N: 32768, r: 8, p: 3, maxmem: 67108864 }).toString('hex');

const shadowEnv = {
 MCP_DISCLOSURE_REVIEW: 'shadow',
 MCP_TYPESAFE_API_KEY: 'fake-key',
 MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: testSalt,
 MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: testVerifier('fake-key'),
 MCP_TYPESAFE_ORG_ID: 'fake-org',
 MCP_TYPESAFE_MODEL: 'jev-1.2.3',
 MCP_TYPESAFE_BAA_SIGNED: 'true',
 MCP_TYPESAFE_ZDR_ENABLED: 'true',
 MCP_TYPESAFE_TIMEOUT_MS: '1000',
};
const transcriptOutput: OutputDeclaration = {
 rules: [{ path: 'transcription-text', field: { class: 'content', kind: 'transcript', media: 'text' } }],
};
const servers: HttpServer[] = [];
const clients: Client[] = [];

async function listen(handler: RequestListener): Promise<string> {
 const server = createServer(handler);
 servers.push(server);
 server.listen(0, '127.0.0.1');
 await once(server, 'listening');
 const address = server.address();
 if (!address || typeof address === 'string') throw new Error('no loopback listener');
 return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
 for (const client of clients.splice(0)) await client.close();
 for (const server of servers.splice(0)) {
  server.closeAllConnections();
  const closed = once(server, 'close');
  server.close();
  await closed;
 }
 vi.restoreAllMocks();
 vi.unstubAllEnvs();
});

async function session(origin: string, mode: 'off' | 'withhold' | 'shadow'): Promise<Client> {
 vi.stubEnv('MCP_DISCLOSURE_REVIEW', mode);
 for (const [key, value] of Object.entries(shadowEnv)) if (key !== 'MCP_DISCLOSURE_REVIEW') vi.stubEnv(key, value);
 const server = new Server({ name: 'disclosure-proof', version: '1' }, { capabilities: { tools: {} } });
 registerAllTools(server, new NetSapiensClient({ apiUrl: origin, apiToken: 'fake-token' }), 'domain_admin', 'fake-user');
 const client = new Client({ name: 'disclosure-client', version: '1' });
 const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
 await server.connect(serverTransport);
 await client.connect(clientTransport);
 clients.push(client);
 return client;
}

const calls = [
 { name: 'recent_calls', arguments: { domain: 'example.test' } },
 { name: 'read_voicemail', arguments: { voicemail_id: 'vm-fixture.wav', folder: 'new' } },
 { name: 'call_api', arguments: { tool_name: 'get_domains_by_domain_cdrs_1', args: { domain: 'example.test' } } },
] as const;

describe('disclosure review', () => {
 it('validates modes and refuses shadow without the operator safety attestation', () => {
  expect(readDisclosureConfig({})).toEqual({ mode: 'off' });
  expect(readDisclosureConfig({ MCP_DISCLOSURE_REVIEW: 'withhold' })).toEqual({ mode: 'withhold' });
  expect(() => readDisclosureConfig({ MCP_DISCLOSURE_REVIEW: 'enforce' })).toThrow(/no.*measured|measured.*none/i);
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_ORG_ID: '' })).toThrow(/ORG_ID/);
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_BAA_SIGNED: 'false' })).toThrow(/BAA/);
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_ZDR_ENABLED: 'false' })).toThrow(/ZDR/);
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: '' })).toThrow(/salt/);
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: '' })).toThrow(/verifier/);
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_API_KEY: 'rotated-key' })).toThrow(/verifier/);
  expect(readDisclosureConfig({
   ...shadowEnv, MCP_TYPESAFE_API_KEY: 'rotated-key',
   MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: testVerifier('rotated-key'),
  }).mode).toBe('shadow');
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_API_KEY: ' fake-key ' })).toThrow(/verifier/);
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_MODEL: 'jev-latest' })).toThrow(/pinned/);
  expect(() => readDisclosureConfig({ MCP_DISCLOSURE_REVIEW: 'unknown' })).toThrow(/MCP_DISCLOSURE_REVIEW/);
 });

 it('uses process settings only when no explicit environment is supplied', () => {
  vi.stubEnv('MCP_DISCLOSURE_REVIEW', 'withhold');
  expect(readDisclosureConfig()).toEqual({ mode: 'withhold' });
  expect(readDisclosureConfig({})).toEqual({ mode: 'off' });
 });

 it.each(['00', '0'.repeat(31), '0'.repeat(33), 'g'.repeat(32), 'A'.repeat(32)])(
  'rejects malformed salt %s', (salt) => {
   expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: salt })).toThrow(/salt/);
  },
 );

 it.each(['00', '0'.repeat(63), '0'.repeat(65), 'g'.repeat(64), 'A'.repeat(64)])(
  'rejects malformed verifier %s', (verifier) => {
   expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: verifier })).toThrow(/verifier/);
  },
 );

 it('revalidates changed salts and accepts valid encodings without claiming randomness', () => {
  const zeroSalt = '0'.repeat(32);
  expect(() => readDisclosureConfig({ ...shadowEnv, MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: zeroSalt })).toThrow(/verifier/);
  expect(readDisclosureConfig({
   ...shadowEnv, MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: zeroSalt,
   MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: testVerifier('fake-key', zeroSalt),
  }).mode).toBe('shadow');
  expect(readDisclosureConfig({ ...shadowEnv, MCP_DISCLOSURE_REVIEW: 'off', MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: 'bad' })).toEqual({ mode: 'off' });
 });

 it('projects actual MCP tool responses and sends only classified text to a local fake in shadow', async () => {
  const observed: unknown[] = [];
  const ns = await listen((req, res) => {
   res.setHeader('content-type', 'application/json');
   if (req.url?.includes('error.test')) {
    res.statusCode = 500;
    res.end(JSON.stringify({ message: 'SECRET-upstream-error' }));
   } else if (req.url?.includes('voicemails')) {
    if (req.url.includes('double-array')) {
     res.end(JSON.stringify([[{ filename: 'meta-file', transcription: 'SECRET-double-array' }]]));
     return;
    }
    if (req.url.includes('triple-array')) {
     res.end(JSON.stringify([[[{ filename: 'meta-file', transcription: 'SECRET-triple-array' }]]]));
     return;
    }
    if (req.url.includes('single-array')) {
     res.end(JSON.stringify([{ filename: 'meta-file', transcription: 'SECRET-single-array' }]));
     return;
    }
    const transcription = req.url.includes('malformed')
     ? '{"text":"SECRET-truncated","speaker":"meta-speaker"'
     : 'SECRET-voicemail-text';
    res.end(JSON.stringify({ filename: 'meta-filename', transcription, 'file-access-url': 'https://meta-url.test', owner: 'meta-owner' }));
   } else {
    res.end(JSON.stringify([{
     'call-orig-caller-id': 'meta-caller', 'call-intelligence-summary': 'SECRET-call-text',
     'call-id': 'meta-call-id', 'meta-dynamic-key': 'meta-extra',
     metadata: { 'call-intelligence-summary': 'SECRET-unreviewed-metadata' },
     diagnostics: { error: 'meta-error', 'call-intelligence-summary': 'SECRET-nested-error' },
    }]));
   }
  });
  const fakeJev = await listen((req, res) => {
   let body = '';
   req.on('data', (part: Buffer) => { body += part.toString(); });
   req.on('end', () => {
    const json = JSON.parse(body) as { model: string; questions: Record<string, unknown> };
    observed.push(json);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ model: json.model, answers: Object.fromEntries(Object.keys(json.questions).map((key) => [key, { type: 'noul', noul: 0 }])), usage: { input_tokens: 1, output_tokens: 1 } }));
   });
  });
  const originalFetch = globalThis.fetch;
  const jevFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
   expect(String(url)).toBe('https://api.typesafe.ai/v1/systemone');
   return originalFetch(`${fakeJev}/v1/systemone`, init);
  });
  const logInfo = vi.spyOn(logger, 'info');
  const logWarn = vi.spyOn(logger, 'warn');
  const off = await session(ns, 'off');
  const offResults = await Promise.all(calls.map((call) => off.callTool(call)));
  expect(JSON.stringify(offResults)).toContain('meta-caller');
  expect(JSON.stringify(offResults)).toContain('SECRET-voicemail-text');
  expect(jevFetch).not.toHaveBeenCalled();

  const withhold = await session(ns, 'withhold');
  const withheld = [];
  for (const call of calls) withheld.push(await withhold.callTool(call));
  expect(jevFetch).not.toHaveBeenCalled();
  for (const result of withheld) {
   expect(JSON.stringify(result)).not.toMatch(/SECRET-|meta-/);
   expect(JSON.stringify(result)).toContain('_withheld');
   expect(result.structuredContent).toBeDefined();
  }
  const search = await withhold.callTool({ name: 'search_api', arguments: { query: 'cdr' } });
  expect(JSON.stringify(search)).toContain('matches');
  const upstreamError = await withhold.callTool({ name: 'recent_calls', arguments: { domain: 'error.test' } });
  expect(JSON.stringify(upstreamError)).not.toContain('SECRET-upstream-error');
  await expect(withhold.callTool({ name: 'SECRET-unknown-tool', arguments: {} })).rejects.toThrow(/Tool request failed/);

  const shadow = await session(ns, 'shadow');
  const shadowResults = [];
  for (const call of calls) shadowResults.push(await shadow.callTool(call));
  expect(shadowResults).toEqual(withheld);
  expect(observed).toHaveLength(3);
  expect(JSON.stringify(observed)).toContain('SECRET-call-text');
  expect(JSON.stringify(observed)).toContain('SECRET-voicemail-text');
  expect(JSON.stringify(observed)).not.toMatch(/meta-|https:\/\/meta/);
  expect(JSON.stringify(observed)).not.toMatch(/SECRET-unreviewed-metadata|SECRET-nested-error/);
  const malformed = await shadow.callTool({ name: 'read_voicemail', arguments: { voicemail_id: 'vm-malformed.wav', folder: 'new' } });
  expect(JSON.stringify(malformed)).not.toMatch(/SECRET-|meta-/);
  expect(jevFetch).toHaveBeenCalledTimes(3);
  const reviewLogs = logInfo.mock.calls.filter(([message]) => message === 'Disclosure shadow review');
  expect(reviewLogs).toHaveLength(3);
  for (const [, entry] of reviewLogs) {
   expect(Object.keys(entry ?? {}).sort()).toEqual(['failed', 'mode', 'reviewed', 'skipped']);
  }
  for (const shape of ['double-array', 'triple-array']) {
   const result = await shadow.callTool({ name: 'read_voicemail', arguments: { voicemail_id: `vm-${shape}.wav`, folder: 'new' } });
   expect(JSON.stringify(result)).not.toMatch(/SECRET-|meta-/);
   expect(jevFetch).toHaveBeenCalledTimes(3);
  }
  const validArray = await shadow.callTool({ name: 'read_voicemail', arguments: { voicemail_id: 'vm-single-array.wav', folder: 'new' } });
  expect(JSON.stringify(validArray)).not.toMatch(/SECRET-|meta-/);
  expect(jevFetch).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(observed)).toContain('SECRET-single-array');
  expect(JSON.stringify(observed)).not.toMatch(/SECRET-double-array|SECRET-triple-array/);
  for (const role of ['user', 'domain_admin'] as const) {
   const policy: AccessPolicyV1 = {
    tools: { allow: ['*'], deny: [] }, access: 'write', unclassifiedOutput: 'allow', platforms: ['*'],
    content: { call_recording: 'allow', transcript: 'deny', voicemail: 'allow', sms_text: 'allow', ai_summary: 'deny', fax_page: 'allow' },
   };
   const enforcer = createFakeEnforcer(allowView(policy, 'fake-revision'));
   const handlers = new Map<unknown, (request: unknown, extra: unknown) => Promise<unknown>>();
   const stand = {
    setRequestHandler(schema: unknown, handler: (request: unknown, extra: unknown) => Promise<unknown>) { handlers.set(schema, handler); },
    sendToolListChanged: async () => undefined,
   };
   registerAllTools(stand as unknown as Server, new NetSapiensClient({ apiUrl: ns, apiToken: 'fake-token' }), role, 'alice', undefined, enforcer);
   const result = await handlers.get(CallToolRequestSchema)!(
    { params: { name: 'recent_calls', arguments: {} } },
    { authInfo: { extra: { nsDomain: 'example.com', nsUser: 'alice', nsScope: 'Office Manager', nsApiUrl: ns } } },
   );
   expect(JSON.stringify(result)).not.toMatch(/SECRET-|meta-/);
   expect(jevFetch).toHaveBeenCalledTimes(4);
  }
  expect(JSON.stringify(logInfo.mock.calls) + JSON.stringify(logWarn.mock.calls)).not.toMatch(/SECRET-|meta-/);
 });

 it.each(['withhold', 'shadow'] as const)('does not log registry identities or tool names in %s', async (mode) => {
  for (const [key, value] of Object.entries(shadowEnv)) vi.stubEnv(key, value);
  vi.stubEnv('MCP_DISCLOSURE_REVIEW', mode);
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  const enforcer = createFakeEnforcer({ kind: 'deny', reason: 'SECRET-reason' });
  const handlers = new Map<unknown, (request: unknown, extra: unknown) => Promise<unknown>>();
  const stand = {
   setRequestHandler(schema: unknown, handler: (request: unknown, extra: unknown) => Promise<unknown>) { handlers.set(schema, handler); },
   sendToolListChanged: async () => undefined,
  };
  const request = vi.fn();
  registerAllTools(stand as unknown as Server, { request } as unknown as NetSapiensClient, 'domain_admin', 'SECRET-user', undefined, enforcer);
  await expect(handlers.get(CallToolRequestSchema)!(
   { params: { name: 'recent_calls', arguments: { domain: 'example.com' } } },
   { authInfo: { extra: { nsDomain: 'example.com', nsUser: 'alice', nsScope: 'Office Manager', nsApiUrl: 'http://127.0.0.1:1' } } },
  )).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(enforcer.evaluations).toHaveLength(1);
  expect(JSON.stringify(info.mock.calls)).not.toContain('SECRET-');
  expect(JSON.stringify(info.mock.calls)).not.toContain('recent_calls');
  expect(JSON.stringify(info.mock.calls)).toContain('policyDenied');
 });

 it('refuses unreviewable actions and confirmations without sending prompts or writes', async () => {
  const operations: string[] = [];
  const ns = await listen((req, res) => {
   operations.push(req.method ?? '');
   res.setHeader('content-type', 'application/json');
   res.end('[]');
  });
  for (const [key, value] of Object.entries(shadowEnv)) vi.stubEnv(key, value);
  vi.stubEnv('MCP_CONFIRM_DESTRUCTIVE', 'true');
  vi.stubEnv('MCP_CONFIRM_FALLBACK', 'allow');
  vi.stubEnv('MCP_DISABLE_DESTRUCTIVE', 'false');

  async function connect(mode: 'off' | 'withhold' | 'shadow') {
   vi.stubEnv('MCP_DISCLOSURE_REVIEW', mode);
   const server = new Server({ name: 'write-proof', version: '1' }, { capabilities: { tools: {} } });
   registerAllTools(server, new NetSapiensClient({ apiUrl: ns, apiToken: 'fake-token' }), 'domain_admin');
   const client = new Client({ name: 'write-client', version: '1' }, { capabilities: { elicitation: { form: {} } } });
   const prompts: unknown[] = [];
   client.setRequestHandler(ElicitRequestSchema, async (request) => {
    prompts.push(request.params);
    return { action: 'accept', content: { confirm: 'yes' } };
   });
   const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
   await server.connect(serverTransport);
   await client.connect(clientTransport);
   clients.push(client);
   return { client, prompts };
  }

  const off = await connect('off');
  await off.client.callTool({ name: 'end_call', arguments: { call_id: 'SECRET-call' } });
  expect(operations.filter((method) => method === 'DELETE')).toHaveLength(1);
  expect(JSON.stringify(off.prompts)).toContain('SECRET-call');

  for (const mode of ['withhold', 'shadow'] as const) {
   const protectedClient = await connect(mode);
   for (const call of [
    { name: 'end_call', arguments: { call_id: 'SECRET-call' } },
    { name: 'call_api', arguments: { tool_name: 'end_call', args: { call_id: 'SECRET-call' } } },
    { name: 'call_api', arguments: { tool_name: 'call_api', args: { tool_name: 'end_call', args: { call_id: 'SECRET-call' } } } },
    { name: 'place_call', arguments: { to: 'SECRET-destination' } },
    { name: 'call_api', arguments: { tool_name: 'v1_address_delete', args: { address_id: 'SECRET-id', domain: 'example.com', address_name: 'SECRET-address' } } },
   ]) {
    await expect(protectedClient.client.callTool(call)).rejects.toThrow(/cannot be safely confirmed/);
   }
   expect(protectedClient.prompts).toHaveLength(0);
   expect(operations.filter((method) => method === 'DELETE')).toHaveLength(1);
   expect(operations.filter((method) => method === 'POST')).toHaveLength(0);
  }

  vi.stubEnv('MCP_CONFIRM_DESTRUCTIVE', 'false');
  const protectedClient = await connect('withhold');
  for (const call of [
   { name: 'find_and_call', arguments: { query: 'SECRET-name', confirm: true } },
   { name: 'deprovision_user', arguments: { user: 'SECRET-user' } },
   { name: 'call_api', arguments: { tool_name: 'deprovision_call_queue', args: { callqueue: 'SECRET-queue' } } },
  ]) {
   await expect(protectedClient.client.callTool(call)).rejects.toThrow(/hidden match|reviewable plan/);
  }
  expect(operations).toEqual(['DELETE']);
  vi.stubEnv('MCP_CONFIRM_DESTRUCTIVE', 'true');
  await protectedClient.client.callTool({ name: 'deprovision_user', arguments: { user: 'SECRET-user', dry_run: true } });
  expect(protectedClient.prompts).toHaveLength(0);
  expect(operations.filter((method) => method === 'GET')).toHaveLength(2);
  expect(operations.filter((method) => method === 'DELETE')).toHaveLength(1);
 });

 it('replaces non-JSON, multiple blocks and untrusted structured content', async () => {
  const inputs = [
   { content: [{ type: 'text', text: 'SECRET-plain' }], structuredContent: { secret: 'SECRET-structured' } },
   { content: [{ type: 'image', data: 'SECRET-image', mimeType: 'image/png' }] },
   { content: [{ type: 'text', text: '{"success":true}' }, { type: 'text', text: 'SECRET-second' }] },
  ];
  for (const input of inputs) {
   const output = await protectToolResult(input, 'unknown', undefined, { mode: 'withhold' });
   expect(JSON.stringify(output)).not.toContain('SECRET-');
   expect(JSON.stringify(output)).toContain('unclassifiable');
   expect(output).not.toHaveProperty('structuredContent');
  }
 });

 it('withholds upstream status values whose provenance is unreviewed', async () => {
  const input = { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { 'transcription-status': 'finished', id: 'meta-id' } }) }] };
  const output = await protectToolResult(input, 'unknown', undefined, { mode: 'withhold' });
  expect(JSON.stringify(output)).not.toMatch(/finished|meta-id/);
  expect(JSON.stringify(output)).toContain('success');
 });

 it('reviews only declared text, excluding nested metadata, failures, and malformed structured strings', async () => {
  const config = readDisclosureConfig(shadowEnv);
  if (config.mode !== 'shadow') throw new Error('expected shadow');
  const requests: unknown[] = [];
  const fakeFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
   const request = JSON.parse(String(init?.body)) as { model: string; questions: Record<string, unknown> };
   requests.push(request);
   return Response.json({
    model: request.model,
    answers: Object.fromEntries(Object.keys(request.questions).map((key) => [key, { type: 'noul', noul: 0 }])),
    usage: { input_tokens: 1, output_tokens: 1 },
   });
  });
  const declaration: OutputDeclaration = { rules: [{ path: 'data[]', resource: 'Voicemail' }] };
  const input = { content: [{ type: 'text', text: JSON.stringify({
   success: true,
   data: [
    { transcription: 'approved plain text', metadata: { transcription: 'SECRET-metadata' } },
    { transcription: 'SECRET-failed-record', error: 'meta-failure' },
    { transcription: '{"text":"approved structured text","speaker":"meta-speaker","url":"https://meta-url"}' },
    { transcription: '{"text":"SECRET-truncated","speaker":"meta-speaker"' },
    { transcription: '{"text":"SECRET-structured-error","error":"failed"}' },
   ],
  }) }] };
  const result = await protectToolResult(input, 'read_voicemail', declaration, config, fakeFetch);
  expect(JSON.stringify(result)).not.toMatch(/SECRET-|meta-|approved/);
  expect(fakeFetch).toHaveBeenCalledTimes(2);
  const undeclared = { content: [{ type: 'text', text: '{"transcription-text":"SECRET-undeclared"}' }] };
  await protectToolResult(undeclared, 'unknown', undefined, config, fakeFetch);
  expect(fakeFetch).toHaveBeenCalledTimes(2);
  const nestedRules: OutputDeclaration = { rules: [{ path: 'records[].entries[].transcription', field: { class: 'content', kind: 'transcript', media: 'text' } }] };
  const nested = { content: [{ type: 'text', text: JSON.stringify({
   records: [{ entries: [
    { transcription: 'approved nested field' },
    [{ transcription: 'SECRET-extra-dimension' }],
   ] }],
  }) }] };
  await protectToolResult(nested, 'unknown', nestedRules, config, fakeFetch);
  expect(fakeFetch).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(requests)).toContain('approved nested field');
  expect(JSON.stringify(requests)).not.toContain('SECRET-extra-dimension');
  const sent = JSON.stringify(requests);
  expect(sent).toContain('approved plain text');
  expect(sent).toContain('approved structured text');
  expect(sent).not.toMatch(/SECRET-|meta-/);
 });

 it.each([
  { isError: true },
  { success: false },
  { ok: false },
  { error: 'SECRET-upstream-error' },
 ])('never reviews content from an error response: %j', async (failure) => {
  const config = readDisclosureConfig(shadowEnv);
  if (config.mode !== 'shadow') throw new Error('expected shadow');
  const fetchFake = vi.fn(async () => new Response('', { status: 500 }));
  const input = {
   ...(failure.isError ? { isError: true } : {}),
   content: [{ type: 'text', text: JSON.stringify({ ...failure, 'transcription-text': 'SECRET-error-content' }) }],
  };
  const result = await protectToolResult(input, 'unknown', transcriptOutput, config, fetchFake);
  expect(fetchFake).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain('SECRET-');
 });

 it.each(['garbage', 'wrong-model', 'missing-answer', 'http', 'timeout'])(
  'withholds results after a %s provider fault and logs no body', async (fault) => {
  const info = vi.spyOn(logger, 'info');
  const fetchFake = vi.fn(async () => {
   if (fault === 'timeout') await delay(100);
   if (fault === 'garbage') return new Response('SECRET-provider-response', { status: 200 });
   if (fault === 'http') return new Response('SECRET-provider-response', { status: 500 });
   return Response.json({
    model: fault === 'wrong-model' ? 'other-model' : 'jev-1.2.3',
    answers: {},
    usage: { input_tokens: 1, output_tokens: 1 },
   });
  });
  const source = { content: [{ type: 'text', text: JSON.stringify({ 'transcription-text': 'SECRET-content', id: 'meta-id' }) }] };
  const config = readDisclosureConfig(shadowEnv);
  if (config.mode !== 'shadow') throw new Error('expected shadow');
  const protectedResult = await protectToolResult(source, 'recent_calls', transcriptOutput, { ...config, timeoutMs: 30 }, fetchFake);
  expect(JSON.stringify(protectedResult)).not.toMatch(/SECRET-|meta-/);
  expect(fetchFake).toHaveBeenCalledOnce();
  expect(JSON.stringify(info.mock.calls)).not.toMatch(/SECRET-|meta-/);
  expect(JSON.stringify(info.mock.calls)).toContain('failed');
 });

 it('caps concurrent provider calls across MCP sessions', async () => {
  const config = readDisclosureConfig(shadowEnv);
  if (config.mode !== 'shadow') throw new Error('expected shadow');
  let running = 0;
  let maximum = 0;
  const fetchFake = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
   running++;
   maximum = Math.max(maximum, running);
   await delay(15);
   running--;
   const request = JSON.parse(String(init?.body)) as { model: string; questions: Record<string, unknown> };
   return Response.json({
    model: request.model,
    answers: Object.fromEntries(Object.keys(request.questions).map((name) => [name, { type: 'noul', noul: 0 }])),
    usage: { input_tokens: 1, output_tokens: 1 },
   });
  });
  const source = { content: [{ type: 'text', text: JSON.stringify({ 'transcription-text': 'SECRET-content' }) }] };
  const results = await Promise.all(Array.from({ length: 8 }, () => protectToolResult(source, 'recent_calls', transcriptOutput, config, fetchFake)));
  expect(maximum).toBe(4);
  expect(fetchFake).toHaveBeenCalledTimes(8);
  expect(JSON.stringify(results)).not.toContain('SECRET-content');
 });

 it.each([429, 529, 500])('retries only a retryable provider status %s', async (status) => {
  const config = readDisclosureConfig(shadowEnv);
  if (config.mode !== 'shadow') throw new Error('expected shadow');
  const fetchFake = vi.fn(async () => new Response('SECRET-provider-error', { status }));
  const source = { content: [{ type: 'text', text: JSON.stringify({ 'transcription-text': 'SECRET-content' }) }] };
  const result = await protectToolResult(source, 'recent_calls', transcriptOutput, config, fetchFake);
  expect(fetchFake).toHaveBeenCalledTimes(status === 500 ? 1 : 2);
  expect(JSON.stringify(result)).not.toContain('SECRET-');
 });
});
