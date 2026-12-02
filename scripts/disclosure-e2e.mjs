#!/usr/bin/env node
// Exercises the installed package with real MCP client/server transports and loopback-only upstreams.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageDir = resolve(process.argv[2] ?? '');
const requireFromPackage = createRequire(`${packageDir}/package.json`);
const loadSdk = (name) => import(pathToFileURL(requireFromPackage.resolve(`@modelcontextprotocol/sdk/${name}`)).href);
const [{ Client }, { Server }, { InMemoryTransport }, { NetSapiensClient }, { registerAllTools }] = await Promise.all([
 loadSdk('client/index.js'), loadSdk('server/index.js'), loadSdk('inMemory.js'),
 import(pathToFileURL(`${packageDir}/build/netsapiens-client.js`).href),
 import(pathToFileURL(`${packageDir}/build/tools/index.js`).href),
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
const observed = [];
try {
 const upstream = await listen((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url.includes('error.test')) {
   res.statusCode = 500;
   res.end(JSON.stringify({ message: 'SECRET-error' }));
  } else if (req.url.includes('voicemails')) {
   res.end(JSON.stringify({ filename: 'meta-filename', transcription: 'SECRET-voicemail', owner: 'meta-owner' }));
  } else {
   res.end(JSON.stringify([{ 'call-orig-caller-id': 'meta-caller', 'transcription-text': 'SECRET-transcript', 'call-id': 'meta-id' }]));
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
  MCP_TYPESAFE_BAA_SIGNED: 'true', MCP_TYPESAFE_ZDR_ENABLED: 'true', MCP_TYPESAFE_TIMEOUT_MS: '1000',
 });
 async function connect(mode) {
  process.env.MCP_DISCLOSURE_REVIEW = mode;
  const server = new Server({ name: 'disclosure-proof', version: '1' }, { capabilities: { tools: {} } });
  registerAllTools(server, new NetSapiensClient({ apiUrl: upstream, apiToken: 'fake-token' }), 'domain_admin', 'fake-user');
  const client = new Client({ name: 'disclosure-consumer', version: '1' });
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
 for (const [mode, expected] of [['enforce', /measured profile/], ['shadow', /MCP_TYPESAFE_API_KEY/]]) {
  const child = spawn(process.execPath, [`${packageDir}/build/index.js`], {
   env: { PATH: process.env.PATH, HOME: process.env.HOME, NETSAPIENS_API_URL: upstream, NETSAPIENS_API_TOKEN: 'fake-token', MCP_DISCLOSURE_REVIEW: mode },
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
 assert.equal(providerRequests, 3);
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
