#!/usr/bin/env node
// Exercises the installed package with real MCP client/server transports and loopback-only upstreams.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { scryptSync } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageDir = resolve(process.argv[2] ?? '');
const requireFromPackage = createRequire(`${packageDir}/package.json`);
const loadSdk = (name) => import(pathToFileURL(requireFromPackage.resolve(`@modelcontextprotocol/sdk/${name}`)).href);
const [{ Client }, { Server }, { InMemoryTransport }, { NetSapiensClient }, { registerAllTools },
 { compilePolicy }, { getToolCatalogView }, { normalizeIdentity }] = await Promise.all([
 loadSdk('client/index.js'), loadSdk('server/index.js'), loadSdk('inMemory.js'),
 import(pathToFileURL(`${packageDir}/build/netsapiens-client.js`).href),
 import(pathToFileURL(`${packageDir}/build/tools/index.js`).href),
 import(pathToFileURL(`${packageDir}/build/access/policy.js`).href),
 import(pathToFileURL(`${packageDir}/build/access/groups.js`).href),
 import(pathToFileURL(`${packageDir}/build/access/identity.js`).href),
]);
const listeners = [];
const clients = [];
async function listen(handler) {
 const server = createServer(handler);
 listeners.push(server);
 server.listen(0, '127.0.0.1');
 await once(server, 'listening');
 return `http://127.0.0.1:${server.address().port}`;
}
const originalFetch = globalThis.fetch;
let providerRequests = 0;
const testSalt = '00112233445566778899aabbccddeeff';
const testVerifier = scryptSync('fake-key', Buffer.from(testSalt, 'hex'), 32, { N: 32768, r: 8, p: 3, maxmem: 67108864 }).toString('hex');
let writes = 0;
const observed = [];
try {
 const upstream = await listen((req, res) => {
  if (req.method !== 'GET') writes++;
  res.setHeader('content-type', 'application/json');
  if (req.url.includes('error.test')) {
   res.statusCode = 500;
   res.end(JSON.stringify({ message: 'SECRET-error' }));
  } else if (req.url.includes('voicemails')) {
   if (req.url.includes('double-array')) {
    res.end(JSON.stringify([[{ filename: 'meta-filename', transcription: 'SECRET-double-array' }]]));
    return;
   }
   if (req.url.includes('single-array')) {
    res.end(JSON.stringify([{ filename: 'meta-filename', transcription: 'SECRET-single-array' }]));
    return;
   }
   const transcription = req.url.includes('malformed') ? '{"text":"SECRET-truncated","speaker":"meta-speaker"' : 'SECRET-voicemail';
   res.end(JSON.stringify({ filename: 'meta-filename', transcription, owner: 'meta-owner' }));
  } else {
   res.end(JSON.stringify([{
    'call-orig-caller-id': 'meta-caller', 'call-intelligence-summary': 'SECRET-transcript', 'call-id': 'meta-id',
    metadata: { 'call-intelligence-summary': 'SECRET-unreviewed' },
    diagnostics: { error: 'meta-error', 'call-intelligence-summary': 'SECRET-failure' },
   }]));
  }
 });
 const provider = await listen((req, res) => {
  let body = '';
  req.on('data', (part) => { body += part; });
  req.on('end', () => {
   const request = JSON.parse(body);
   observed.push(request);
   res.setHeader('content-type', 'application/json');
   res.end(JSON.stringify({ model: request.model, answers: Object.fromEntries(Object.keys(request.questions).map((name) => [name, { type: 'noul', noul: 0 }])), usage: { input_tokens: 1, output_tokens: 1 } }));
  });
 });
 // This replacement cannot contact TypeSafe: every matching request goes to the loopback fake.
 globalThis.fetch = (url, init) => {
  assert.equal(String(url), 'https://api.typesafe.ai/v1/systemone');
  providerRequests++;
  return originalFetch(`${provider}/v1/systemone`, init);
 };
 Object.assign(process.env, {
  MCP_TYPESAFE_API_KEY: 'fake-key', MCP_TYPESAFE_ORG_ID: 'fake-org', MCP_TYPESAFE_MODEL: 'jev-1.2.3',
  MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: testSalt, MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: testVerifier,
  MCP_TYPESAFE_BAA_SIGNED: 'true', MCP_TYPESAFE_ZDR_ENABLED: 'true', MCP_TYPESAFE_TIMEOUT_MS: '1000',
 });
 function fakeEnforcer(home, foreign = {}) {
  const view = (disclosure) => ({
   kind: 'allow',
   policy: compilePolicy({
    tools: { allow: ['*'], deny: [] }, access: 'write', unclassifiedOutput: 'allow', platforms: ['*'],
    content: { call_recording: 'allow', transcript: 'allow', voicemail: 'allow', sms_text: 'allow', ai_summary: 'allow', fax_page: 'allow' },
    ...(disclosure === undefined ? {} : { disclosure }),
   }, getToolCatalogView(), `proof-${disclosure ?? 'unset'}`),
  });
  const homeView = view(home);
  const foreignViews = new Map(Object.entries(foreign).map(([domain, value]) => [domain, view(value)]));
  const evaluations = [];
  return {
   evaluations,
   identityFromAuthInfo(extra) {
    if (extra === undefined) return undefined;
    return normalizeIdentity({ nsApiUrl: extra.nsApiUrl, domain: extra.nsDomain, user: extra.nsUser, scope: extra.nsScope });
   },
   async evaluate(identity, options) {
    evaluations.push({ tenant: identity.tenant, foreignTenant: options?.foreignTenant });
    return options?.foreignTenant === undefined
     ? homeView
     : foreignViews.get(options.foreignTenant) ?? { kind: 'deny', reason: 'tenant_not_enrolled' };
   },
  };
 }
 async function connect(mode, enforcer, domainOff = 'withhold') {
  process.env.MCP_DISCLOSURE_REVIEW = mode;
  process.env.MCP_DISCLOSURE_REGISTRY_OFF = domainOff;
  const server = new Server({ name: 'disclosure-proof', version: '1' }, { capabilities: { tools: {} } });
  registerAllTools(server, new NetSapiensClient({ apiUrl: upstream, apiToken: 'fake-token' }), 'domain_admin', 'fake-user', undefined, enforcer);
  const client = new Client({ name: 'disclosure-consumer', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  if (enforcer !== undefined) {
   const send = clientTransport.send.bind(clientTransport);
   clientTransport.send = (message, options) => send(message, {
    ...options,
    authInfo: {
     token: 'fake', clientId: 'fake', scopes: [],
     extra: { nsDomain: 'home.example', nsUser: 'fixture', nsScope: 'Office Manager', nsApiUrl: upstream },
    },
   });
  }
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  clients.push(client);
  return client;
 }
 const calls = [
  { name: 'recent_calls', arguments: { domain: 'example.test' } },
  { name: 'read_voicemail', arguments: { voicemail_id: 'vm-fixture.wav', folder: 'new' } },
  { name: 'call_api', arguments: { tool_name: 'get_domains_by_domain_cdrs_1', args: { domain: 'example.test' } } },
 ];
 const off = await connect('off');
 const offResults = [];
 for (const call of calls) offResults.push(await off.callTool(call));
 assert.match(JSON.stringify(offResults), /meta-caller/);
 assert.match(JSON.stringify(offResults), /SECRET-voicemail/);
 assert.equal(providerRequests, 0);
 const withhold = await connect('withhold');
 const withheld = [];
 for (const call of calls) withheld.push(await withhold.callTool(call));
 for (const result of withheld) {
  assert.doesNotMatch(JSON.stringify(result), /SECRET-|meta-/);
  assert.match(JSON.stringify(result.structuredContent), /_withheld/);
 }
 assert.equal(providerRequests, 0);
 assert.doesNotMatch(JSON.stringify(await withhold.callTool({ name: 'recent_calls', arguments: { domain: 'error.test' } })), /SECRET-/);
 const search = await withhold.callTool({ name: 'search_api', arguments: { query: 'cdr' } });
 assert.ok(search.structuredContent.matches);
 const shadow = await connect('shadow');
 const shadowResults = [];
 for (const call of calls) shadowResults.push(await shadow.callTool(call));
 assert.deepEqual(shadowResults, withheld);
 assert.equal(providerRequests, 3);
 assert.match(JSON.stringify(observed), /SECRET-transcript/);
 assert.match(JSON.stringify(observed), /SECRET-voicemail/);
 assert.doesNotMatch(JSON.stringify(observed), /meta-/);
 assert.doesNotMatch(JSON.stringify(observed), /SECRET-unreviewed|SECRET-failure/);
 await shadow.callTool({ name: 'read_voicemail', arguments: { voicemail_id: 'vm-malformed.wav', folder: 'new' } });
 assert.equal(providerRequests, 3);
 const nested = await shadow.callTool({ name: 'read_voicemail', arguments: { voicemail_id: 'vm-double-array.wav', folder: 'new' } });
 assert.doesNotMatch(JSON.stringify(nested), /SECRET-|meta-/);
 assert.equal(providerRequests, 3);
 const single = await shadow.callTool({ name: 'read_voicemail', arguments: { voicemail_id: 'vm-single-array.wav', folder: 'new' } });
 assert.doesNotMatch(JSON.stringify(single), /SECRET-|meta-/);
 assert.equal(providerRequests, 4);
 assert.match(JSON.stringify(observed), /SECRET-single-array/);
 assert.doesNotMatch(JSON.stringify(observed), /SECRET-double-array/);

 // A real packed compiler and catalog feed an in-process enforcer, with all network calls redirected to loopback fakes.
 const homeCall = { name: 'recent_calls', arguments: { domain: 'home.example' } };
 const unsetEnforcer = fakeEnforcer(undefined);
 const shadowUnset = await connect('shadow', unsetEnforcer, 'honor');
 const beforeUnset = providerRequests;
 await shadowUnset.callTool(homeCall);
 assert.equal(providerRequests - beforeUnset, 1, 'unset shadow domain must reach the fake reviewer');
 assert.ok(unsetEnforcer.evaluations.some((entry) => entry.foreignTenant === undefined));
 console.log('PASS disclosure: shadow unset domain makes one fake review request');

 for (const [value, domainOff, withheldResult] of [
  ['on', 'honor', true], ['off', 'honor', false], ['off', 'withhold', true],
 ]) {
  const enforcer = fakeEnforcer(value);
  const client = await connect('shadow', enforcer, domainOff);
  const before = providerRequests;
  const result = JSON.stringify(await client.callTool(homeCall));
  assert.equal(providerRequests - before, 0, `shadow ${value}/${domainOff} must not reach the fake reviewer`);
  if (withheldResult) {
   assert.doesNotMatch(result, /SECRET-|meta-/);
   assert.match(result, /_withheld/);
  } else {
   assert.match(result, /SECRET-transcript/);
   assert.match(result, /meta-caller/);
  }
  assert.ok(enforcer.evaluations.some((entry) => entry.foreignTenant === undefined));
  console.log(`PASS disclosure: shadow ${value}/${domainOff} domain makes zero fake review requests`);
 }
 for (const value of ['on', 'off']) {
  const enforcer = fakeEnforcer(undefined, { 'target.example': value });
  const client = await connect('shadow', enforcer, 'honor');
  const before = providerRequests;
  const result = JSON.stringify(await client.callTool({ name: 'recent_calls', arguments: { domain: 'target.example' } }));
  assert.equal(providerRequests - before, 0, `foreign shadow ${value} must not reach the fake reviewer`);
  assert.doesNotMatch(result, /SECRET-|meta-/);
  assert.match(result, /_withheld/);
  assert.ok(enforcer.evaluations.some((entry) => entry.foreignTenant === 'target.example'));
  console.log(`PASS disclosure: foreign shadow ${value} domain makes zero fake review requests`);
 }
 process.env.MCP_CONFIRM_DESTRUCTIVE = 'true';
 process.env.MCP_CONFIRM_FALLBACK = 'allow';
 await assert.rejects(withhold.callTool({ name: 'end_call', arguments: { call_id: 'SECRET-call' } }), /cannot be safely confirmed/);
 await assert.rejects(withhold.callTool({ name: 'call_api', arguments: { tool_name: 'end_call', args: { call_id: 'SECRET-call' } } }), /cannot be safely confirmed/);
 await assert.rejects(withhold.callTool({ name: 'place_call', arguments: { to: 'SECRET-destination' } }), /cannot be safely confirmed/);
 await assert.rejects(withhold.callTool({ name: 'call_api', arguments: { tool_name: 'v1_address_delete', args: { address_id: 'SECRET-id', domain: 'example.com', address_name: 'SECRET-address' } } }), /cannot be safely confirmed/);
 process.env.MCP_CONFIRM_DESTRUCTIVE = 'false';
 await assert.rejects(withhold.callTool({ name: 'find_and_call', arguments: { query: 'SECRET-name', confirm: true } }), /hidden match/);
 await assert.rejects(withhold.callTool({ name: 'deprovision_user', arguments: { user: 'SECRET-user' } }), /reviewable plan/);
 assert.equal(writes, 0);
 for (const [mode, expected, extra] of [
  ['enforce', /measured profile/, {}],
  ['shadow', /MCP_TYPESAFE_API_KEY/, {}],
  ['shadow', /verifier/, {
   MCP_TYPESAFE_API_KEY: 'rotated-key', MCP_TYPESAFE_ORG_ID: 'fake-org', MCP_TYPESAFE_MODEL: 'jev-1.2.3',
   MCP_TYPESAFE_BAA_SIGNED: 'true', MCP_TYPESAFE_ZDR_ENABLED: 'true',
   MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: testSalt, MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: testVerifier,
  }],
 ]) {
  const child = spawn(process.execPath, [`${packageDir}/build/index.js`], {
   env: { PATH: process.env.PATH, HOME: process.env.HOME, NETSAPIENS_API_URL: upstream, NETSAPIENS_API_TOKEN: 'fake-token', MCP_DISCLOSURE_REVIEW: mode, ...extra },
   stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), 3000);
  const [code, signal] = await once(child, 'exit');
  clearTimeout(timer);
  assert.equal(signal, null);
  assert.notEqual(code, 0);
  assert.match(stderr, expected);
 }
 assert.equal(providerRequests, 5);
 console.log('PASS disclosure: packed MCP off, withhold, shadow, errors and local fake Jev');
} finally {
 globalThis.fetch = originalFetch;
 for (const client of clients) await client.close();
 for (const server of listeners) {
  server.closeAllConnections();
  const closed = once(server, 'close');
  server.close();
  await closed;
 }
}
