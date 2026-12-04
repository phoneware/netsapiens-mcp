import { scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server as HttpServer, type ServerResponse } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccessPolicyV1 } from '../access/contract.js';
import type { AccessView } from '../access/types.js';
import {
 combineDisclosureMethods, currentDisclosureMethod, disclosureEnabled, effectiveDisclosureMethod,
 raiseDomainDisclosure, readDisclosureConfig, readDisclosureDomainOff, runDisclosureCall,
 type DisclosureDomainOff, type DisclosureMethod, type DisclosureValue,
} from '../governance/disclosure.js';
import { NetSapiensClient } from '../netsapiens-client.js';
import { registerAllTools } from '../tools/index.js';
import { logger } from '../utils/logger.js';
import { allowView, createFakeEnforcer, type FakeEnforcer } from './support/fake-access-enforcer.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/disclosure/method-table.json', import.meta.url), 'utf8')) as {
 methods: Array<{ deployment: DisclosureMethod; value: DisclosureValue | null; domainOff: DisclosureDomainOff; expected: DisclosureMethod }>;
 combinations: Array<{ a: DisclosureMethod; b: DisclosureMethod; expected: DisclosureMethod }>;
};
const salt = '00112233445566778899aabbccddeeff';
const verifier = scryptSync('fake-key', Buffer.from(salt, 'hex'), 32, { N: 32768, r: 8, p: 3, maxmem: 67108864 }).toString('hex');
const shadowEnv = {
 MCP_TYPESAFE_API_KEY: 'fake-key', MCP_TYPESAFE_ORG_ID: 'fake-org', MCP_TYPESAFE_MODEL: 'jev-1.2.3',
 MCP_TYPESAFE_BAA_SIGNED: 'true', MCP_TYPESAFE_ZDR_ENABLED: 'true', MCP_TYPESAFE_TIMEOUT_MS: '1000',
 MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: salt, MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: verifier,
};
const clients: Client[] = [];
const servers: HttpServer[] = [];
const requests: string[] = [];
const waiting: Array<{ path: string; response: ServerResponse }> = [];

function policy(disclosure?: DisclosureValue): AccessPolicyV1 {
 return {
  tools: { allow: ['*'], deny: [] }, access: 'write', unclassifiedOutput: 'allow', platforms: ['*'],
  content: { call_recording: 'allow', transcript: 'allow', voicemail: 'allow', sms_text: 'allow', ai_summary: 'allow', fax_page: 'allow' },
  ...(disclosure === undefined ? {} : { disclosure }),
 };
}
function allow(disclosure?: DisclosureValue): AccessView {
 return allowView(policy(disclosure), `rev-${disclosure ?? 'unset'}`);
}
function respond(response: ServerResponse, path: string): void {
 response.setHeader('content-type', 'application/json');
 response.end(JSON.stringify([{ 'call-id': `meta-${path}`, 'call-intelligence-summary': `private-${path}` }]));
}
async function upstream(): Promise<string> {
 const server = createServer((request, response) => {
  const path = request.url ?? '';
  requests.push(path);
  if (path.includes('concurrent-on.example') || path.includes('concurrent-off.example')) {
   waiting.push({ path, response });
   if (waiting.length === 2) {
    for (const entry of waiting.splice(0)) respond(entry.response, entry.path);
   }
  } else respond(response, path);
 });
 servers.push(server);
 server.listen(0, '127.0.0.1');
 await once(server, 'listening');
 const address = server.address();
 if (!address || typeof address === 'string') throw new Error('no loopback listener');
 return `http://127.0.0.1:${address.port}`;
}
async function session(
 origin: string,
 deployment: DisclosureMethod,
 home: DisclosureValue | undefined,
 domainOff: DisclosureDomainOff,
 foreign: Readonly<Record<string, AccessView>> = {},
 role: 'domain_admin' | 'system_admin' = 'domain_admin',
 registryEnabled = true,
): Promise<{ client: Client; enforcer: FakeEnforcer }> {
 vi.stubEnv('MCP_DISCLOSURE_REVIEW', deployment);
 vi.stubEnv('MCP_DISCLOSURE_REGISTRY_OFF', domainOff);
 for (const [key, value] of Object.entries(shadowEnv)) vi.stubEnv(key, value);
 const enforcer = createFakeEnforcer(allow(home));
 for (const [domain, view] of Object.entries(foreign)) enforcer.setForeign(domain, view);
 const server = new Server({ name: 'domain-proof', version: '1' }, { capabilities: { tools: {} } });
 registerAllTools(server, new NetSapiensClient({ apiUrl: origin, apiToken: 'fake-token' }), role, undefined, undefined, registryEnabled ? enforcer : undefined);
 const client = new Client({ name: 'domain-client', version: '1' });
 const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
 const send = clientTransport.send.bind(clientTransport);
 clientTransport.send = (message, options) => send(message, {
  ...options,
  authInfo: { token: 'fake', clientId: 'fake', scopes: [], extra: { nsDomain: 'home.example', nsUser: 'fixture', nsScope: role === 'system_admin' ? 'Super User' : 'Office Manager', nsApiUrl: origin } },
 });
 await server.connect(serverTransport);
 await client.connect(clientTransport);
 clients.push(client);
 return { client, enforcer };
}
function call(client: Client, domain?: string) {
 return client.callTool({ name: 'recent_calls', arguments: domain === undefined ? {} : { domain } });
}
function fakeJev() {
 return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
  expect(String(url)).toBe('https://api.typesafe.ai/v1/systemone');
  const body = JSON.parse(String(init?.body)) as { model: string; questions: Record<string, unknown> };
  return Response.json({
   model: body.model,
   answers: Object.fromEntries(Object.keys(body.questions).map((name) => [name, { type: 'noul', noul: 0 }])),
   usage: { input_tokens: 1, output_tokens: 1 },
  });
 });
}
afterEach(async () => {
 for (const client of clients.splice(0)) await client.close();
 for (const server of servers.splice(0)) {
  server.closeAllConnections();
  const closed = once(server, 'close');
  server.close();
  await closed;
 }
 waiting.length = 0;
 requests.length = 0;
 vi.restoreAllMocks();
 vi.unstubAllEnvs();
});

describe('domain disclosure methods', () => {
 it.each(fixture.methods)('$deployment / $value / $domainOff gives $expected', ({ deployment, value, domainOff, expected }) => {
  expect(effectiveDisclosureMethod(deployment, value ?? undefined, domainOff)).toBe(expected);
 });
 it.each(fixture.combinations)('$a combined with $b gives $expected', ({ a, b, expected }) => {
  expect(combineDisclosureMethods(a, b)).toBe(expected);
 });
 it('validates registry-off policy even with disclosure off', () => {
  expect(readDisclosureDomainOff({})).toBe('withhold');
  expect(readDisclosureDomainOff({ MCP_DISCLOSURE_REGISTRY_OFF: 'honor' })).toBe('honor');
  expect(() => readDisclosureConfig({ MCP_DISCLOSURE_REVIEW: 'off', MCP_DISCLOSURE_REGISTRY_OFF: 'invalid' })).toThrow(/MCP_DISCLOSURE_REGISTRY_OFF/);
 });
 it('keeps asynchronous call contexts separate', async () => {
  const deferred = Promise as PromiseConstructor & { withResolvers<T>(): { promise: Promise<T>; resolve: (value: T) => void } };
  const { promise, resolve } = deferred.withResolvers<void>();
  const on = runDisclosureCall('off', 'on', 'honor', async () => {
   await promise;
   return [currentDisclosureMethod(), disclosureEnabled()];
  });
  const off = runDisclosureCall('withhold', 'off', 'honor', async () => {
   raiseDomainDisclosure('off');
   resolve();
   await Promise.resolve();
   return [currentDisclosureMethod(), disclosureEnabled()];
  });
  expect(await Promise.all([on, off])).toEqual([['withhold', true], ['off', false]]);
 });
 it('preserves off output byte for byte when a domain off is honored, and on matches withhold', async () => {
  const origin = await upstream();
  const off = await session(origin, 'off', undefined, 'withhold');
  const baseline = await call(off.client);
  const honored = await session(origin, 'withhold', 'off', 'honor');
  expect(JSON.stringify(await call(honored.client))).toBe(JSON.stringify(baseline));
  const errorText = async (client: Client) => {
   const error: unknown = await client.callTool({ name: 'missing_tool', arguments: {} }).then(() => undefined, (reason: unknown) => reason);
   expect(error).toBeInstanceOf(Error);
   return String(error);
  };
  expect(await errorText(honored.client)).toBe(await errorText(off.client));
  const withhold = await session(origin, 'withhold', undefined, 'withhold');
  const protectedResult = await call(withhold.client);
  const on = await session(origin, 'off', 'on', 'withhold');
  expect(JSON.stringify(await call(on.client))).toBe(JSON.stringify(protectedResult));
  expect(JSON.stringify(protectedResult)).not.toMatch(/meta-|private-/);
 });
 it('never calls TypeSafe for on or off domains under shadow', async () => {
  const jev = fakeJev();
  const origin = await upstream();
  const unset = await session(origin, 'shadow', undefined, 'honor');
  await call(unset.client);
  expect(jev).toHaveBeenCalledTimes(1);
  for (const value of ['on', 'off'] as const) {
   const current = await session(origin, 'shadow', value, 'honor');
   const result = await call(current.client);
   if (value === 'on') expect(JSON.stringify(result)).not.toMatch(/meta-|private-/);
   else expect(JSON.stringify(result)).toMatch(/meta-|private-/);
   expect(jev).toHaveBeenCalledTimes(1);
  }
  const defaultOff = await session(origin, 'shadow', 'off', 'withhold');
  expect(JSON.stringify(await call(defaultOff.client))).not.toMatch(/meta-|private-/);
  for (const value of ['on', 'off'] as const) {
   const foreign = await session(origin, 'shadow', undefined, 'honor', { 'target.example': allow(value) });
   expect(JSON.stringify(await call(foreign.client, 'target.example'))).not.toMatch(/meta-|private-/);
   expect(jev).toHaveBeenCalledTimes(1);
  }
 });
 it('combines an enrolled foreign unset with the deployment but ignores an un-enrolled target', async () => {
  const jev = fakeJev();
  const origin = await upstream();
  const enrolled = await session(origin, 'shadow', 'off', 'honor', { 'target.example': allow() });
  const protectedResult = await call(enrolled.client, 'target.example');
  expect(JSON.stringify(protectedResult)).not.toMatch(/meta-|private-/);
  expect(jev).not.toHaveBeenCalled();
  const unEnrolled = await session(origin, 'shadow', 'off', 'honor');
  const original = await call(unEnrolled.client, 'unknown.example');
  expect(JSON.stringify(original)).toMatch(/meta-|private-/);
  expect(jev).not.toHaveBeenCalled();
 });
 it('applies foreign overrides independently to simultaneous calls on one session', async () => {
  const origin = await upstream();
  const sessionResult = await session(origin, 'off', undefined, 'honor', {
   'concurrent-on.example': allow('on'), 'concurrent-off.example': allow('off'),
  });
  const [on, off] = await Promise.all([
   call(sessionResult.client, 'concurrent-on.example'),
   call(sessionResult.client, 'concurrent-off.example'),
  ]);
  expect(JSON.stringify(on)).not.toMatch(/meta-|private-/);
  expect(JSON.stringify(off)).toContain('private-');
 });
 it.each(['get_accesslog', 'get_auditlog'])('%s protects an explicitly named foreign domain', async (tool) => {
  const origin = await upstream();
  const baseline = await session(origin, 'off', undefined, 'honor', { 'target.example': allow('off') }, 'system_admin');
  const unprotected = await baseline.client.callTool({ name: 'call_api', arguments: {
   tool_name: tool, args: { 'target-domain': 'target.example' },
  } });
  expect(JSON.stringify(unprotected)).toContain('private-');
  const current = await session(origin, 'off', undefined, 'honor', { 'target.example': allow('on') }, 'system_admin');
  const result = await current.client.callTool({ name: 'call_api', arguments: {
   tool_name: tool, args: { 'target-domain': ' TARGET.EXAMPLE ' },
  } });
  expect(JSON.stringify(result)).not.toMatch(/meta-|private-/);
  expect(current.enforcer.evaluations.some((entry) => entry.foreignTenant === 'target.example')).toBe(true);
  expect(requests).toHaveLength(2);
 });
 it.each(['get_accesslog', 'get_auditlog'])('%s refuses an unavailable explicit foreign domain before upstream', async (tool) => {
  const origin = await upstream();
  const current = await session(origin, 'off', undefined, 'honor', { 'target.example': { kind: 'unavailable' } }, 'system_admin');
  await expect(current.client.callTool({ name: 'call_api', arguments: {
   tool_name: tool, args: { 'target-domain': 'target.example' },
  } })).rejects.toThrow();
  expect(requests).toHaveLength(0);
 });
 it.each(['get_accesslog', 'get_auditlog'])('%s withholds when home and foreign methods disagree', async (tool) => {
  const origin = await upstream();
  const current = await session(origin, 'withhold', undefined, 'honor', { 'target.example': allow('off') }, 'system_admin');
  const result = await current.client.callTool({ name: 'call_api', arguments: {
   tool_name: tool, args: { 'target-domain': 'target.example' },
  } });
  expect(JSON.stringify(result)).not.toMatch(/meta-|private-/);
  expect(requests).toHaveLength(1);
 });
 it('matches legacy domain-only CDR calls and rejects unsafe selectors before a registry lookup', async () => {
  const origin = await upstream();
  const foreign = { 'target.example': allow() };
  const legacy = await session(origin, 'off', undefined, 'honor', foreign, 'domain_admin', false);
  const governed = await session(origin, 'off', undefined, 'honor', foreign);
  const cdrCall = {
   name: 'call_api',
   arguments: { tool_name: 'get_domains_by_domain_cdrs_1', args: { domain: 'target.example' } },
  };
  const legacyResult = await legacy.client.callTool(cdrCall);
  const governedResult = await governed.client.callTool(cdrCall);
  expect(governedResult).toEqual(legacyResult);
  const foreignEvaluations = governed.enforcer.evaluations.filter((entry) => entry.foreignTenant !== undefined);
  expect(foreignEvaluations.length).toBeGreaterThan(0);
  expect(foreignEvaluations.every((entry) => entry.foreignTenant === 'target.example')).toBe(true);
  expect(requests).toHaveLength(2);

  const evaluationsBefore = governed.enforcer.evaluations.length;
  const requestsBefore = requests.length;
  for (const args of [
   { domain: ['target.example', 'another.example'] },
   { domain: 'target.example', 'other-domain': 'another.example' },
  ]) {
   await expect(governed.client.callTool({
    name: 'call_api', arguments: { tool_name: 'get_domains_by_domain_cdrs_1', args },
   })).rejects.toThrow();
  }
  expect(governed.enforcer.evaluations).toHaveLength(evaluationsBefore);
  expect(requests).toHaveLength(requestsBefore);
 });

 it('rejects unknown fields and array selectors before any registry lookup or logging their values', async () => {
  const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const origin = await upstream();
  const current = await session(origin, 'off', undefined, 'honor');
  const marker = 'canary-invalid-tenant-value';
  for (const [name, args] of [
   ['search_api', { query: 'users', domain: marker }],
   ['recent_calls', { domain: [marker, 'another-invalid-value'] }],
   ['call_api', { tool_name: 'recent_calls', args: { domain: [marker] } }],
  ] as const) {
   await expect(current.client.callTool({ name, arguments: args })).rejects.toThrow();
  }
  expect(current.enforcer.evaluations).toEqual([]);
  expect(requests).toHaveLength(0);
  expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls])).not.toContain(marker);
 });
 it('refuses find_and_call for an on domain even through nested call_api', async () => {
  const origin = await upstream();
  const current = await session(origin, 'off', undefined, 'honor', { 'target.example': allow('on') });
  const before = requests.length;
  await expect(current.client.callTool({ name: 'call_api', arguments: {
   tool_name: 'call_api', args: { tool_name: 'find_and_call', args: { domain: 'target.example', query: 'fixture' } },
  } })).rejects.toThrow(/hidden match/);
  expect(requests).toHaveLength(before);
 });
 it('refuses unsafe operations if a foreign domain changes to on after the first judgment', async () => {
  const origin = await upstream();
  const current = await session(origin, 'off', undefined, 'honor', { 'target.example': allow('off') });
  const evaluate = current.enforcer.evaluate.bind(current.enforcer);
  let foreignJudgments = 0;
  current.enforcer.evaluate = async (identity, options) => {
   if (options?.foreignTenant === 'target.example') {
    foreignJudgments++;
    return allow(foreignJudgments === 1 ? 'off' : 'on');
   }
   return evaluate(identity, options);
  };
  const result = await current.client.callTool({ name: 'find_and_call', arguments: { domain: 'target.example', query: 'fixture' } });
  expect(foreignJudgments).toBeGreaterThan(1);
  expect(requests).toHaveLength(0);
  expect(JSON.stringify(result)).not.toMatch(/meta-|private-/);
 });
});
