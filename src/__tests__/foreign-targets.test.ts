/**
 * G (D3 (b)): explicit foreign targets over HTTP. A request that names an enrolled target domain is judged by that
 * target's own registry decision. Its foreignAccess and content denials refuse the request, its read-only access
 * refuses writes aimed at it, and its denied and stripped kinds are removed from that call's projection. An un-enrolled
 * target adds nothing. A breadth query names no target and follows the caller's own policy. The self sentinel "~" is
 * the home. Every refusal asserts that no request reached the fake NetSapiens.
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ContentKind } from '../access/contract.js';
import { getToolCatalogView } from '../access/groups.js';
import { normalizeIdentity } from '../access/identity.js';
import { compilePolicy } from '../access/policy.js';
import type { AccessView } from '../access/types.js';
import { currentDisclosureMethod, raiseDomainDisclosure, runDisclosureCall } from '../governance/disclosure.js';
import { createOperationGate, type ForeignTargets } from '../netsapiens/guarded-client.js';
import { MAX_FOREIGN_TENANTS } from '../netsapiens/tenant-selectors.js';
import { NetSapiensClient } from '../netsapiens-client.js';
import { foreignTargets, registerAllTools } from '../tools/index.js';
import { ALL_CONTENT_ALLOWED, authExtra, policyOf, standInServer, startFake, type FakeNetSapiens } from './support/enforcement-harness.js';
import { allowView, createFakeEnforcer } from './support/fake-access-enforcer.js';
import { connectClient, startMcpHttp, type ConnectedClient, type McpHttp } from './support/mcp-http.js';

const HOME = 'example.com';
const TARGET = 'clinic.example';
const SUMMARY = 'call-intelligence-summary';

const savedStateless = process.env.MCP_STATELESS;
let fake: FakeNetSapiens;
const open: Array<McpHttp | ConnectedClient> = [];

beforeAll(async () => {
  fake = await startFake();
  process.env.MCP_STATELESS = 'false';
});

afterAll(async () => {
  await fake.close();
  if (savedStateless !== undefined) process.env.MCP_STATELESS = savedStateless;
  else delete process.env.MCP_STATELESS;
});

afterEach(async () => {
  while (open.length > 0) await open.pop()!.close();
  vi.unstubAllEnvs();
});

/** A signed-in staff session at HOME, with the home view and the foreign views by tenant. */
async function staff(home: AccessView, foreign: Readonly<Record<string, AccessView>> = {}): Promise<Client> {
  const enforcer = createFakeEnforcer(home);
  for (const [tenant, view] of Object.entries(foreign)) enforcer.setForeign(tenant, view);
  const identities = new Map([['tok-staff', { nsDomain: HOME, nsUser: 'staff', nsScope: 'Office Manager', nsApiUrl: fake.origin }]]);
  const mcp = await startMcpHttp({ enforcer, apiUrl: fake.origin, identities, userIdentity: 'staff', stateless: false });
  open.push(mcp);
  const connected = await connectClient(mcp.url, 'tok-staff');
  open.push(connected);
  return connected.client;
}

const readDomain = (client: Client, domain: string) => client.callTool({ name: 'recent_calls', arguments: { domain } });
const writeDomain = (client: Client, domain: string) =>
  client.callTool({ name: 'call_api', arguments: { tool_name: 'post_domains_by_domain_users_by_user_calls', args: { domain, user: '1001' } } });
const transcriptsOf = (client: Client, domain: string) =>
  client.callTool({ name: 'call_api', arguments: { tool_name: 'get_domains_by_domain_transcriptions', args: { domain, id: 1, date: '202609', callid: 'fake-call' } } });

function payloadOf(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

const homeAllowed = (): AccessView => allowView(policyOf(), 'home-1');

describe('G D3 (b) explicit foreign targets over HTTP', () => {
  it('a read-only target refuses a write aimed at it, with zero requests', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: allowView(policyOf({ access: 'read' }), 'target-read') });
    const before = [...fake.requests];
    await expect(writeDomain(client, TARGET)).rejects.toBeInstanceOf(McpError);
    expect(fake.requests).toEqual(before);
  });

  it('a read-only target still serves a read aimed at it', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: allowView(policyOf({ access: 'read' }), 'target-read') });
    const before = fake.requests.length;
    await readDomain(client, TARGET);
    expect(fake.requests.length).toBe(before + 1);
  });

  it('a read-write target lets a write aimed at it reach the fake (control for the refusal above)', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: allowView(policyOf(), 'target-write') });
    const before = fake.requests.length;
    await writeDomain(client, TARGET).catch(() => undefined);
    expect(fake.requests.length).toBe(before + 1);
  });

  it('a target that denies transcript refuses a transcript read aimed at it, with zero requests', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: allowView(policyOf({ content: { ...ALL_CONTENT_ALLOWED, transcript: 'deny' } }), 'target-deny') });
    const before = [...fake.requests];
    await expect(transcriptsOf(client, TARGET)).rejects.toBeInstanceOf(McpError);
    expect(fake.requests).toEqual(before);
  });

  it('the same transcript read reaches the fake when the target allows transcripts (control for the refusal above)', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: allowView(policyOf(), 'target-allow') });
    const before = fake.requests.length;
    await transcriptsOf(client, TARGET).catch(() => undefined);
    expect(fake.requests.length).toBe(before + 1);
  });

  it('a target whose foreignAccess is denied refuses the read, with zero requests', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: { kind: 'deny', reason: 'foreign_access_denied' } });
    const before = [...fake.requests];
    await expect(readDomain(client, TARGET)).rejects.toBeInstanceOf(McpError);
    expect(fake.requests).toEqual(before);
  });

  it('a disabled target tenant refuses the read, with zero requests', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: { kind: 'deny', reason: 'tenant_disabled' } });
    const before = [...fake.requests];
    await expect(readDomain(client, TARGET)).rejects.toBeInstanceOf(McpError);
    expect(fake.requests).toEqual(before);
  });

  it('an unavailable target refuses the read, with zero requests', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: { kind: 'unavailable' } as AccessView });
    const before = [...fake.requests];
    await expect(readDomain(client, TARGET)).rejects.toBeInstanceOf(McpError);
    expect(fake.requests).toEqual(before);
  });

  it('a deny reason this server does not know still refuses the read, with zero requests', async () => {
    const client = await staff(homeAllowed(), { [TARGET]: { kind: 'deny', reason: 'some_future_reason' } });
    const before = [...fake.requests];
    await expect(readDomain(client, TARGET)).rejects.toBeInstanceOf(McpError);
    expect(fake.requests).toEqual(before);
  });

  it('an un-enrolled target adds nothing: the read goes through under the home policy, and keeps the summary', async () => {
    const client = await staff(homeAllowed());
    const before = fake.requests.length;
    const payload = payloadOf(await readDomain(client, TARGET));
    expect(fake.requests.length).toBe(before + 1);
    expect(JSON.stringify(payload)).toContain(SUMMARY);
  });

  it('a target strip removes its kinds from that call only; the home call keeps them', async () => {
    const client = await staff(homeAllowed(), {
      [TARGET]: allowView(policyOf({ content: { ...ALL_CONTENT_ALLOWED, ai_summary: 'strip' } }), 'target-strip'),
    });
    const foreign = payloadOf(await readDomain(client, TARGET));
    expect(JSON.stringify(foreign)).not.toContain(SUMMARY);
    expect(foreign._withheld).toHaveProperty('ai_summary');
    const home = payloadOf(await readDomain(client, HOME));
    expect(JSON.stringify(home)).toContain(SUMMARY);
  });

  it('a target denial of ai_summary strips its fields from a read that is not an ai_summary operation, and does not refuse it', async () => {
    const client = await staff(homeAllowed(), {
      [TARGET]: allowView(policyOf({ content: { ...ALL_CONTENT_ALLOWED, ai_summary: 'deny' } }), 'target-deny-summary'),
    });
    const before = fake.requests.length;
    const payload = payloadOf(await readDomain(client, TARGET));
    expect(fake.requests.length).toBe(before + 1);
    expect(JSON.stringify(payload)).not.toContain(SUMMARY);
    expect(payload._withheld).toHaveProperty('ai_summary');
  });
});

describe('foreign target preflight and bounded lookup', () => {
  it.each([
    { kind: 'unavailable' } as AccessView,
    { kind: 'deny', reason: 'foreign_access_denied' } as AccessView,
    allowView(policyOf({ access: 'read' }), 'target-read-only'),
  ])('refuses $kind before confirmation or upstream', async (targetView) => {
    vi.stubEnv('MCP_DISCLOSURE_REVIEW', 'off');
    vi.stubEnv('MCP_CONFIRM_DESTRUCTIVE', 'true');
    const enforcer = createFakeEnforcer(homeAllowed());
    enforcer.setForeign(TARGET, targetView);
    const stand = standInServer();
    registerAllTools(stand.server as unknown as Server, new NetSapiensClient({ apiUrl: fake.origin, apiToken: 'fake' }), 'domain_admin', undefined, undefined, enforcer);
    const before = fake.requests.length;
    await expect(stand.invoke(CallToolRequestSchema, { params: {
      name: 'delete_user', arguments: { domain: TARGET, user: '1001' },
    } }, authExtra(fake.origin))).rejects.toBeInstanceOf(McpError);
    expect(stand.elicitInput).not.toHaveBeenCalled();
    expect(fake.requests.length).toBe(before);
  });

  it('preserves un-enrolled targets, including a normal confirmation', async () => {
    vi.stubEnv('MCP_DISCLOSURE_REVIEW', 'off');
    vi.stubEnv('MCP_CONFIRM_DESTRUCTIVE', 'true');
    const enforcer = createFakeEnforcer(homeAllowed());
    const stand = standInServer();
    registerAllTools(stand.server as unknown as Server, new NetSapiensClient({ apiUrl: fake.origin, apiToken: 'fake' }), 'domain_admin', undefined, undefined, enforcer);
    const before = fake.requests.length;
    await stand.invoke(CallToolRequestSchema, { params: {
      name: 'delete_user', arguments: { domain: TARGET, user: '1001' },
    } }, authExtra(fake.origin));
    expect(stand.elicitInput).toHaveBeenCalledOnce();
    expect(fake.requests.length).toBe(before + 1);
  });

  it('caps distinct foreign targets while permitting a later recheck of an admitted target', async () => {
    const enforcer = createFakeEnforcer(homeAllowed());
    const identity = normalizeIdentity({ nsApiUrl: fake.origin, domain: HOME, user: 'staff', scope: 'Office Manager' });
    const targets = foreignTargets(enforcer, identity);
    for (let i = 0; i < MAX_FOREIGN_TENANTS; i++) {
      expect((await targets.judge(`domain-${i}.example`)).kind).toBe('allow');
    }
    expect(await targets.judge('excess.example')).toEqual({ kind: 'refuse', reason: 'too_many_targets' });
    expect(enforcer.evaluations).toHaveLength(MAX_FOREIGN_TENANTS);
    expect((await targets.judge('domain-0.example')).kind).toBe('allow');
    expect(enforcer.evaluations).toHaveLength(MAX_FOREIGN_TENANTS + 1);
  });
});

describe('G D3 (b) at the gate: breadth queries and the self sentinel', () => {
  /** A gate whose targets are judged by a recording judge that allows every target. */
  function gateRecording(judged: string[]) {
    const targets: ForeignTargets = {
      home: HOME,
      judge: async (domain) => {
        judged.push(domain);
        return { kind: 'allow' };
      },
    };
    const policy = compilePolicy(policyOf(), getToolCatalogView(), 'rev-breadth');
    return createOperationGate({ policy, targets, foreignStrip: new Set<ContentKind>() });
  }

  it('a breadth query names no target: no target is judged and the caller\'s own policy decides', async () => {
    const judged: string[] = [];
    await gateRecording(judged).admit({ kind: 'v2', method: 'GET', pathTemplate: '/domains', pathParams: undefined, queryParams: undefined });
    expect(judged).toEqual([]);
  });

  it('the self sentinel "~" and an empty domain name no target: neither is judged', async () => {
    const judged: string[] = [];
    const gate = gateRecording(judged);
    await gate.admit({ kind: 'v2', method: 'GET', pathTemplate: '/domains', pathParams: undefined, queryParams: { domain: '~' } });
    await gate.admit({ kind: 'v2', method: 'GET', pathTemplate: '/domains', pathParams: undefined, queryParams: { domain: '' } });
    expect(judged).toEqual([]);
  });
  it.each(['GET /accesslog', 'GET /auditlog'])('judges both explicit filters of %s', async (key) => {
    const judged: string[] = [];
    await gateRecording(judged).admit({
      kind: 'v2', method: 'GET', pathTemplate: key.slice(4), pathParams: undefined,
      queryParams: { 'target-domain': 'TARGET.EXAMPLE', 'by-domain': 'actor.example' },
    });
    expect(judged).toEqual(['target.example', 'actor.example']);
  });

  it('refuses an unsupported selector instead of silently ignoring it', async () => {
    const judged: string[] = [];
    await expect(gateRecording(judged).admit({
      kind: 'v2', method: 'GET', pathTemplate: '/domains/{domain}/cdrs',
      pathParams: { domain: HOME }, queryParams: { 'target-domain': TARGET },
    })).rejects.toBeInstanceOf(McpError);
    expect(judged).toEqual([]);
  });

  it('judges both explicitly named v1 copy domains', async () => {
    const judged: string[] = [];
    await gateRecording(judged).admit({
      kind: 'v1', object: 'address', action: 'copyEndpoint',
      params: { original_domain: 'source.example', to_domain: 'destination.example' },
    });
    expect(judged).toEqual(['source.example', 'destination.example']);
  });

  it('reports enrolled disclosure decisions, including unset, but not un-enrolled or refused targets', async () => {
    const values: Array<'on' | 'off' | undefined> = [];
    const targets: ForeignTargets = {
      home: HOME,
      judge: async (domain) => {
        if (domain === 'missing.example') return { kind: 'allow' };
        if (domain === 'denied.example') return { kind: 'refuse', reason: 'denied' };
        return {
          kind: 'allow',
          policy: compilePolicy(policyOf(domain === 'on.example' ? { disclosure: 'on' } : {}), getToolCatalogView(), 'foreign'),
        };
      },
    };
    const gate = createOperationGate({
      policy: compilePolicy(policyOf(), getToolCatalogView(), 'home'), targets,
      foreignStrip: new Set<ContentKind>(), foreignDisclosure: (value) => { values.push(value); raiseDomainDisclosure(value); },
    });
    const admit = (domain: string) => gate.admit({
      kind: 'v2', method: 'GET', pathTemplate: '/domains/{domain}/cdrs',
      pathParams: { domain }, queryParams: undefined,
    });
    await admit('on.example');
    await runDisclosureCall('shadow', 'off', 'honor', async () => {
      expect(currentDisclosureMethod()).toBe('off');
      await admit('unset.example');
      expect(currentDisclosureMethod()).toBe('withhold');
    });
    await admit('missing.example');
    await expect(admit('denied.example')).rejects.toBeInstanceOf(McpError);
    expect(values).toEqual(['on', undefined]);
  });
});
