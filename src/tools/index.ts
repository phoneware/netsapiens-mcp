/**
 * Tool registry — wraps the auto-generated tool registry in src/generated/
 * and layers on our own concerns: read/write annotations, disable patterns,
 * and the dispatch hookup for the MCP Server.
 *
 * The generated layer is produced by `npm run generate` from
 * spec/v2/45.0.json. Do not edit src/generated/ by hand.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
 CallToolRequestSchema,
 ErrorCode,
 ListToolsRequestSchema,
 McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation';
import { NetSapiensClient } from '../netsapiens-client.js';
import { toolRegistry as v2ToolRegistry } from '../generated/registry.js';
import { v1ToolRegistry } from '../generated/v1/registry.js';
import type { GenericApiClient, ToolDefinition } from '../generated/types.js';
import { ROLE_HIERARCHY, type UserRole } from '../auth/roles.js';
import { isStatelessMode } from '../server-info.js';
import type { AvailabilityContext, AvailabilityMeta } from '../netsapiens/availability.js';
import { createGuardedClient, createOperationGate, OperationRefusedError, type ForeignTargets, type ForeignVerdict } from '../netsapiens/guarded-client.js';
import { MAX_FOREIGN_TENANTS, resolveTenantSelectors } from '../netsapiens/tenant-selectors.js';
import { isDestructiveV1Action } from '../netsapiens/operation-key.js';
import type { AccessEnforcer, AccessIdentity, OperationRef } from '../access/types.js';
import { ALLOW_ALL, type CompiledPolicy } from '../access/policy.js';
import type { ContentKind } from '../governance/types.js';
import {
 currentDisclosureMethod, disclosureEnabled, protectToolResult, raiseDomainDisclosure,
 readDisclosureConfig, readDisclosureDomainOff, runDisclosureCall, type DisclosureConfig,
} from '../governance/disclosure.js';

function multipartAlternative(toolName: string): string {
 if (/greeting/.test(toolName)) {
  return 'Use the greeting tool that takes `script` (text-to-speech) or `base64_file` (audio inlined as base64) instead.';
 }
 if (/moh/.test(toolName)) {
  return 'Use the music-on-hold tool that takes `script` (text-to-speech) or `base64_file` (audio inlined as base64) instead.';
 }
 if (/msg/.test(toolName)) {
  return 'Use `set_hold_message`, which takes the audio as base64 and sends the multipart upload for you.';
 }
 if (/image/.test(toolName)) {
  return 'Use the image tool that takes the file inline as base64 instead.';
 }
 return 'Use the JSON variant of this operation, which takes the file inline rather than as an upload.';
}
import { CURATED_CATALOG, cdrScope } from './curated/catalog.js';
import type { CuratedTool } from './curated/types.js';
import { buildMetaTools } from './curated/meta.js';
import { logger } from '../utils/logger.js';
import { confirmDestructiveEnabled, elicitConfirmation } from './elicitation.js';
import { getPromotedToolNames, recordCallApiInvocation } from './promotion/index.js';

import { projectOutput, resourceDeclaration, scrubSecrets, withheldMarker } from '../governance/scrub.js';
import { OPERATION_OUTPUTS } from '../governance/operation-outputs.generated.js';
import { v1OperationKeyOf } from '../governance/content-operations.js';
import { isRecord } from '../utils/records.js';
import { NS_RESOURCE_FIELDS } from '../governance/ns-fields.generated.js';
import type { OutputDeclaration } from '../governance/types.js';
/** Set-equality helper used to detect promotion / demotion changes. */
function setsEqual(a: Set<string>, b: Set<string>): boolean {
 if (a.size !== b.size) return false;
 for (const v of a) if (!b.has(v)) return false;
 return true;
}

/**
 * Combined registry: v2 first (canonical), then v1 entries that don't collide.
 * Built locally without mutating the imported v2 map, so tests and tooling
 * that introspect the generated registries see them in their original shape.
 * v1 names are all `v1_*` so they sort and disable cleanly with
 * `MCP_DISABLED_TOOLS=v1_*`.
 */
const toolRegistry = new Map<string, ToolDefinition>();
for (const [name, def] of v2ToolRegistry) toolRegistry.set(name, def);
for (const [name, def] of v1ToolRegistry) {
 if (!toolRegistry.has(name)) toolRegistry.set(name, def);
}

// ---------------------------------------------------------------------------
// Read/write classification (annotations only — naming is left to the spec)
// ---------------------------------------------------------------------------

const READ_PREFIXES = ['get_', 'list_', 'count_', 'search_', 'test_', 'export_', 'download_', 'read_', 'find_', 'lookup_'];
const MIXED_PREFIXES = ['manage_'];
const DESTRUCTIVE_HINTS = ['delete_', 'revoke_', 'remove_', 'cancel_', 'destroy_', 'reset_', 'restart_', 'reboot_', 'restore_'];

/** The four annotation hints the current MCP spec defines on a tool. */
export interface ToolHints {
 readOnlyHint: boolean;
 destructiveHint: boolean;
 idempotentHint: boolean;
 openWorldHint: boolean;
}

/**
 * Fill in the two hints we can derive from the other two.
 *
 * `openWorldHint` is always true: every tool here reaches a live NetSapiens
 * platform whose state we do not own. `idempotentHint` follows the HTTP verb
 * the tool name encodes — reads, PUTs, and DELETEs land in the same place when
 * repeated; a POST/create generally does not.
 */
function withDerivedHints(name: string, base: { readOnlyHint: boolean; destructiveHint: boolean }): ToolHints {
 const nonIdempotent = name.startsWith('post_') || name.startsWith('create_') || name.startsWith('add_') || name.startsWith('send_');
 return {
  ...base,
  idempotentHint: base.readOnlyHint ? true : !nonIdempotent,
  openWorldHint: true,
 };
}

export function classifyTool(name: string, def?: ToolDefinition): ToolHints {
 if (!def) {
  const mapping = buildNameMapping();
  const regKey = mapping.exposedToRegistry.get(name) ?? name;
  def = toolRegistry.get(regKey);
 }
 if (def?.operation?.family === 'v2') {
  const method = String(def.operation.method).toUpperCase();
  if (method === 'GET') {
   return withDerivedHints(name, { readOnlyHint: true, destructiveHint: false });
  }
  if (method === 'DELETE') {
   return withDerivedHints(name, { readOnlyHint: false, destructiveHint: true });
  }
  if (method === 'POST') {
   return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  }
  if (method === 'PUT' || method === 'PATCH') {
   return { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  }
 }
 if (READ_PREFIXES.some((p) => name.startsWith(p))) {
  return withDerivedHints(name, { readOnlyHint: true, destructiveHint: false });
 }
 if (MIXED_PREFIXES.some((p) => name.startsWith(p))) {
  return withDerivedHints(name, { readOnlyHint: false, destructiveHint: true });
 }
 // HTTP verbs in the spec map cleanly: GET → read, DELETE → destructive, PUT/PATCH/POST → write.
 if (name.startsWith('get_')) return withDerivedHints(name, { readOnlyHint: true, destructiveHint: false });
 if (name.startsWith('delete_')) return withDerivedHints(name, { readOnlyHint: false, destructiveHint: true });
 if (name.startsWith('put_') || name.startsWith('patch_') || name.startsWith('post_')) {
  return withDerivedHints(name, { readOnlyHint: false, destructiveHint: false });
 }
 const destructive = DESTRUCTIVE_HINTS.some((p) => name.startsWith(p));
 return withDerivedHints(name, { readOnlyHint: false, destructiveHint: destructive });
}

// ---------------------------------------------------------------------------
// Display titles
//
// Since the 2025-06-18 revision a tool carries both a machine `name` and a
// human `title`. Clients show the title in permission prompts and tool lists,
// so `get_domains_by_domain_users` should read as "Get Domain Users" there
// while the name stays stable for dispatch.
// ---------------------------------------------------------------------------

const TITLE_ACRONYMS = new Set(['api', 'cdr', 'cdrs', 'sms', 'mms', 'sip', 'dns', 'ssl', 'url', 'uid', 'ui', 'id', 'ip', 'moh', 'sfu', 'jwt', 'mfa', 'v1', 'v2']);

/** Turn a snake_case tool name into a human-readable title. */
export function toolTitle(name: string): string {
 return name
  .split('_')
  .filter((w) => w && w !== 'by')
  .map((w) => (TITLE_ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
  .join(' ');
}

/** The shape we hand back to MCP clients for each tool. */
export interface ExposedTool {
 name: string;
 title: string;
 description: string;
 inputSchema: object;
 annotations: ToolHints;
 _meta?: {
  'netsapiens-mcp/availability'?: AvailabilityMeta;
  [key: string]: unknown;
 };
}

// ---------------------------------------------------------------------------
// Disabled-tool patterns (MCP_DISABLED_TOOLS, MCP_DISABLED_ACTIONS)
// ---------------------------------------------------------------------------

function compileToolPatterns(patterns: string): RegExp | null {
 const list = patterns.split(',').map((s) => s.trim()).filter(Boolean);
 if (list.length === 0) return null;
 const regexParts = list.map((pat) =>
  pat
   .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
   .replace(/\*/g, '.*'),
 );
 return new RegExp(`^(${regexParts.join('|')})$`);
}

let disabledPatternsCache: { source: string; regex: RegExp | null } | null = null;
function getDisabledPattern(): RegExp | null {
 const env = process.env.MCP_DISABLED_TOOLS || '';
 if (!disabledPatternsCache || disabledPatternsCache.source !== env) {
  disabledPatternsCache = { source: env, regex: compileToolPatterns(env) };
 }
 return disabledPatternsCache.regex;
}

export function isToolDisabled(name: string): boolean {
 const re = getDisabledPattern();
 return re ? re.test(name) : false;
}

let disabledActionsCache: { source: string; set: Set<string> } | null = null;
function getDisabledActions(): Set<string> {
 const env = process.env.MCP_DISABLED_ACTIONS || '';
 if (!disabledActionsCache || disabledActionsCache.source !== env) {
  const set = new Set(env.split(',').map((s) => s.trim()).filter(Boolean));
  disabledActionsCache = { source: env, set };
 }
 return disabledActionsCache.set;
}

export function isActionDisabled(action: unknown): boolean {
 if (typeof action !== 'string') return false;
 const set = getDisabledActions();
 if (set.size === 0) return false;
 return set.has(action);
}

// ---------------------------------------------------------------------------
// Coarse role-tier filtering
//
// NetSapiens has no per-endpoint capability introspection — authorization is
// scope-tier + ownership, enforced server-side (403). We hide the clearly-
// privileged resource families from lower tiers as a UX nicety; NS remains the
// real gatekeeper for everything else. The map is intentionally small and
// conservative: only families we are confident require a given tier are listed,
// so we never hide a tool a user could legitimately call. Anything unmatched
// defaults to 'user' (visible to all).
//
// Patterns match the tool name (which encodes the resource). Disable the whole
// behavior with MCP_DISABLE_ROLE_FILTER=true.
// ---------------------------------------------------------------------------

const TIER_RULES: Array<{ role: UserRole; patterns: RegExp[] }> = [
 {
  role: 'system_admin',
  patterns: [
   /certificate/i,
   /(^|_)template(s)?(_|$)/i,
   /(^|_)image(s)?(_|$)/i,
   /(^|_)route(s)?(_|$)/i,
   /connection/i,
   /firebase/i,
   /backup/i,
   /restore/i,
   /accesslog|access_log/i,
   /auditlog|audit_log/i,
   /(^|_)sfu(_|$)/i,
   /(^|_)insight(_|$)/i,
   /configuration|config_definition|configdef/i,
   // system-wide dial policy (domain-scoped variants contain "domain")
   /^(get|post|put|delete|read|create|update)_dialpolicy/i,
   /v1_(configuration|template|image|route|connection|firebase|backup|restore|accesslog|auditlog|sfu|insight|uiconfigdef)/i,
  ],
 },
 {
  role: 'reseller',
  patterns: [
   /reseller/i,
   /(^|_)sipflow(_|$)|(^|_)cradle2grave(_|$)|get_sip_flow|get_call_trace/i,
   /^create_domain$|^delete_domain$|^domain_billing$|^count_domains$/i,
   /v1_reseller/i,
  ],
 },
];

/** Minimum role required to see a tool. Defaults to 'user' if unmatched. */
export function toolMinRole(name: string): UserRole {
 for (const rule of TIER_RULES) {
  if (rule.patterns.some((p) => p.test(name))) return rule.role;
 }
 return 'user';
}

function roleFilterEnabled(): boolean {
 return process.env.MCP_DISABLE_ROLE_FILTER !== 'true';
}

/** True if a user of `userRole` is allowed to see/use a tool requiring `minRole`. */
function roleAllows(userRole: UserRole | undefined, name: string): boolean {
 if (!userRole || !roleFilterEnabled()) return true;
 const required = toolMinRole(name);
 return ROLE_HIERARCHY[userRole] >= ROLE_HIERARCHY[required];
}

// ---------------------------------------------------------------------------
// Semantic destructive filter (MCP_DISABLE_DESTRUCTIVE)
//
// MCP_DISABLED_TOOLS matches *names* — useful for power users, but it won't
// catch composites like `end_call` that are destructive in effect even though
// they don't start with `delete_`. This semantic toggle hides everything
// classified as destructive (composite metadata first, then the prefix
// inference fallback) from the tool list, dispatch, AND search_api results.
// ---------------------------------------------------------------------------

function disableDestructiveEnabled(): boolean {
 return process.env.MCP_DISABLE_DESTRUCTIVE === 'true';
}

/**
 * True when the tool is destructive in effect. Looks at explicit composite
 * metadata first (`CuratedTool.destructive`), then falls back to the
 * prefix-based heuristic the generated registry uses.
 */
export function isToolDestructive(name: string): boolean {
 const curated = CURATED_CATALOG.find((t) => t.schema.name === name);
 if (curated && curated.destructive !== undefined) return curated.destructive;
 return classifyTool(name).destructiveHint;
}

// ---------------------------------------------------------------------------
// Name shortening
//
// MCP clients (Claude, ChatGPT) cap tool names at 64 characters. Several
// OpenAPI-generated names from deep paths blow past that, so we apply a set
// of deterministic abbreviations that collapse REST verbiage like
// `domains_by_domain_users_by_user` → `domain_user`. The mapping is built
// once at module load and cached for dispatch.
// ---------------------------------------------------------------------------

const SHORTEN_RULES: Array<[RegExp, string]> = [
 [/domains_by_domain/g, 'domain'],
 [/users_by_user/g, 'user'],
 [/conferences_by_conference/g, 'conference'],
 [/participants_by_participant/g, 'participant'],
 [/callqueues_by_callqueue/g, 'callqueue'],
 [/calls_by_call_id/g, 'call'],
 [/meetings_by_id/g, 'meeting'],
 [/instance_by_instance/g, 'instance'],
 [/devices_by_device/g, 'device'],
 [/dialplans_by_dialplan/g, 'dialplan'],
 [/dialpolicy_by_policy/g, 'dialpolicy'],
 [/sites_by_site/g, 'site'],
 [/resellers_by_reseller/g, 'reseller'],
 [/schedule_by_schedule_name/g, 'schedule'],
 [/timeframes_by_timeframe/g, 'timeframe'],
 [/contacts_by_contact_id/g, 'contact'],
 [/agents_by_agent/g, 'agent'],
];

function shortenName(name: string): string {
 let out = name;
 for (const [pattern, replacement] of SHORTEN_RULES) {
  out = out.replace(pattern, replacement);
 }
 return out;
}

const MCP_MAX_NAME_LEN = 64;

interface NameMapping {
 // exposed name (what MCP clients see) → registry key (original generated name)
 exposedToRegistry: Map<string, string>;
 // registry key → exposed name (for ListTools rendering)
 registryToExposed: Map<string, string>;
}

let nameMappingCache: NameMapping | null = null;
function buildNameMapping(): NameMapping {
 if (nameMappingCache) return nameMappingCache;
 const exposedToRegistry = new Map<string, string>();
 const registryToExposed = new Map<string, string>();
 const collisions: string[] = [];
 for (const [registryKey] of toolRegistry) {
  let exposed = registryKey;
  if (registryKey.length > MCP_MAX_NAME_LEN) {
   exposed = shortenName(registryKey);
  }
  if (exposed.length > MCP_MAX_NAME_LEN) {
   // Still too long — truncate with a deterministic hash suffix.
   const hash = Buffer.from(registryKey).toString('base64url').slice(0, 6);
   exposed = `${exposed.slice(0, MCP_MAX_NAME_LEN - 7)}_${hash}`;
  }
  if (exposedToRegistry.has(exposed)) {
   collisions.push(`${registryKey} → ${exposed}`);
   // Disambiguate with a short hash suffix.
   const hash = Buffer.from(registryKey).toString('base64url').slice(0, 4);
   exposed = `${exposed.slice(0, MCP_MAX_NAME_LEN - 5)}_${hash}`;
  }
  exposedToRegistry.set(exposed, registryKey);
  registryToExposed.set(registryKey, exposed);
 }
 if (collisions.length) {
  // eslint-disable-next-line no-console
  console.warn('[tools] shortened-name collisions resolved with hashes:', collisions);
 }
 nameMappingCache = { exposedToRegistry, registryToExposed };
 return nameMappingCache;
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Tool mode (curated vs full)
//
// `MCP_TOOL_MODE=curated` (the default) exposes the small task-shaped
// catalog in src/tools/curated/ plus search_api/call_api. This is what AI
// clients actually want: a focused surface they can choose from quickly,
// with an escape hatch to the long tail when needed.
// `MCP_TOOL_MODE=full` exposes all 700+ generated tools (legacy behavior).
// ---------------------------------------------------------------------------

type ToolMode = 'curated' | 'full';

function getToolMode(): ToolMode {
 const v = (process.env.MCP_TOOL_MODE || '').toLowerCase();
 return v === 'full' ? 'full' : 'curated';
}

/**
 * Visibility predicate for the generated registry. Returns true when a tool
 * should appear in search results / promoted into a user's catalog.
 */
export const MUTATING_CURATED_TOOLS = new Set([
 'place_call',
 'transfer_call',
 'end_call',
 'forward_voicemail',
 'send_message',
 'agent_login',
 'agent_logout',
 'update_my_answer_rule',
 'switch_queue',
 'find_and_call',
 'schedule_forwarding',
 'provision_user',
 'deprovision_user',
 'provision_call_queue',
 'deprovision_call_queue',
 'set_hold_message',
]);

export function isReadOnlyMode(): boolean {
 return process.env.MCP_READ_ONLY === 'true';
}

export function isToolReadOnly(name: string): boolean {
 if (name === 'search_api') return true;
 if (name === 'call_api') return true;

 if (MUTATING_CURATED_TOOLS.has(name)) {
  return false;
 }

 const curated = CURATED_CATALOG.find((t) => t.schema.name === name);
 if (curated) {
  if (curated.readOnly !== undefined) return curated.readOnly;
  if (curated.destructive) return false;
  return true;
 }

 const mutatingPrefixes = [
  'post_', 'put_', 'patch_', 'delete_', 'create_', 'update_',
  'remove_', 'add_', 'set_', 'send_', 'switch_', 'end_', 'place_',
  'transfer_', 'forward_', 'schedule_', 'provision_', 'deprovision_',
  'v1_create_', 'v1_update_', 'v1_delete_', 'v1_post_', 'v1_put_',
  'v1_patch_', 'agent_login', 'agent_logout'
 ];
 if (mutatingPrefixes.some((p) => name.startsWith(p))) {
  return false;
 }

 const unv1 = name.startsWith('v1_') ? name.slice(3) : name;
 const hints = classifyTool(unv1);
 return hints.readOnlyHint && !hints.destructiveHint;
}

/** A tool the access policy refuses. The client sees a generic message; the reason is for the audit log. */
export class PolicyRefusedError extends McpError {
 readonly reason: string;

 constructor(toolName: string, reason: string) {
  super(ErrorCode.InvalidParams, `Tool '${toolName}' is not permitted for this account.`);
  this.reason = reason;
 }
}

/** What one registry-mode projection removed, for the audit log. */
interface Projection {
 readonly withheld?: Readonly<Record<string, number>>;
 readonly undeclaredDropped: number;
 readonly internalDropped: number;
 readonly secrets: number;
}

const NO_PROJECTION: Projection = { undeclaredDropped: 0, internalDropped: 0, secrets: 0 };

interface ProjectionOptions {
 readonly stripKinds: readonly ContentKind[];
 readonly allowlist: boolean;
}

/** A result the projection cannot read safely. The client gets an error and no content. */
function unprojectable(): McpError {
 return new McpError(ErrorCode.InternalError, 'The tool returned a result this connector cannot project safely.');
}

/** The declaration a dispatch projects by: the curated tool's own output, else the reviewed operation map. */
function projectionDeclaration(curated: CuratedTool | undefined, def: ToolDefinition | undefined): OutputDeclaration | undefined {
 if (curated !== undefined) return curated.output;
 const operation = def?.operation;
 if (operation === undefined) return undefined;
 const key = operation.family === 'v1' ? v1OperationKeyOf(operation.key) : operation.key;
 if (key === undefined || !Object.hasOwn(OPERATION_OUTPUTS, key)) return undefined;
 return resourceDeclaration(OPERATION_OUTPUTS[key]);
}

/** Projects one payload. It is re-serialized only when something was removed, so an unchanged result keeps its bytes. */
function projectPayload(
 payload: unknown,
 declaration: OutputDeclaration | undefined,
 options: ProjectionOptions,
): { readonly payload: unknown; readonly projection: Projection; readonly changed: boolean } {
 // An allowlist names the paths the declaration allows. Without a declaration it would empty the payload, so refuse.
 if (options.allowlist && declaration === undefined) throw unprojectable();
 const projected = projectOutput(payload, declaration, {
  stripKinds: options.stripKinds,
  dropInternal: true,
  allowlist: options.allowlist,
 });
 const stripped = Object.values(projected.stripped).reduce((sum, count) => sum + (count ?? 0), 0);
 const changed = stripped + projected.undeclaredDropped + projected.internalDropped > 0 || projected.secrets > 0;
 const withheld = changed ? withheldMarker(projected) : undefined;
 const out = withheld !== undefined && isRecord(projected.projected) ? { ...projected.projected, _withheld: withheld } : projected.projected;
 return {
  payload: changed ? out : payload,
  projection: {
   withheld,
   undeclaredDropped: projected.undeclaredDropped,
   internalDropped: projected.internalDropped,
   secrets: projected.secrets,
  },
  changed,
 };
}

/**
 * Projects a registry-mode result once: content of every kind the policy denies or strips, and internal fields, are
 * removed; with `unclassifiedOutput: deny` every path the declaration does not name is removed as well. A result with
 * more than one content block, or a block that is not text, is refused.
 */
function projectRegistryResult(
 result: unknown,
 declaration: OutputDeclaration | undefined,
 options: ProjectionOptions,
): { readonly result: unknown; readonly projection: Projection } {
 if (!isRecord(result)) return { result, projection: NO_PROJECTION };
 if (!('content' in result)) {
  const projected = projectPayload(result, declaration, options);
  return { result: projected.payload, projection: projected.projection };
 }
 const blocks = result.content;
 if (!Array.isArray(blocks) || blocks.length > 1) throw unprojectable();
 const block: unknown = blocks[0];
 if (block === undefined) return { result, projection: NO_PROJECTION };
 if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') throw unprojectable();
 let payload: unknown;
 try {
  payload = JSON.parse(block.text);
 } catch {
  return { result, projection: NO_PROJECTION }; // Plain text: nothing structured to project.
 }
 const projected = projectPayload(payload, declaration, options);
 if (projected.changed) block.text = JSON.stringify(projected.payload, null, 2);
 return { result, projection: projected.projection };
}

function isGeneratedToolVisible(
 toolName: string,
 userRole?: UserRole,
 availabilityContext?: AvailabilityContext,
 policy?: CompiledPolicy,
): boolean {
 if (isToolDisabled(toolName)) return false;
 const mapping = buildNameMapping();
 const registryKey = mapping.exposedToRegistry.get(toolName) ?? toolName;
 const def = toolRegistry.get(registryKey);
 // Needs a file upload we cannot send; a JSON sibling covers the same job.
 if (def?.operation?.multipartOnly) return false;
 if (!roleAllows(userRole, toolName)) return false;
 if (disableDestructiveEnabled() && classifyTool(toolName, def).destructiveHint) return false;
 if (isReadOnlyMode() && !isToolReadOnly(toolName)) return false;
 if (availabilityContext && def?.operation) {
  if (!availabilityContext.isAvailable(def.operation.key)) return false;
 }
 if (policy !== undefined && !policy.toolDecision(toolName).allowed) return false;
 return true;
}

/**
 * The curated tools, plus search_api / call_api, plus any tools promoted into
 * the user's catalog through repeated call_api invocations. All entries are
 * filtered by scope, disable patterns, and the destructive toggle.
 *
 * `userIdentity` is the NetSapiens username from the bearer token; promotion
 * is keyed on it so each NS user's catalog reflects their own muscle memory.
 */
async function curatedExposedTools(
 userRole?: UserRole,
 userIdentity?: string,
 availabilityContext?: AvailabilityContext,
 policy?: CompiledPolicy,
): Promise<ExposedTool[]> {
 const meta = buildMetaTools(
  toolRegistry,
  async (name, args, client) => {
   // Reuse handleToolCall so every filter (disable, action, role, name
   // mapping, destructive) applies to call_api invocations too.
    return handleToolCall(client as unknown as NetSapiensClient, name, args, userRole, userIdentity, availabilityContext, policy);
  },
  // search_api visibility: hide anything the operator has disabled, anything
  // above the user's role tier, and (when MCP_DISABLE_DESTRUCTIVE=true)
  // destructive tools don't leak into search results that call_api would
  // just reject anyway.
  (toolName) => isGeneratedToolVisible(toolName, userRole, availabilityContext, policy),
  availabilityContext,
 );
 const all = [...CURATED_CATALOG, ...meta];
 const tools: ExposedTool[] = [];
 const seen = new Set<string>();
 for (const t of all) {
  if (userRole && ROLE_HIERARCHY[userRole] < ROLE_HIERARCHY[t.minRole] && roleFilterEnabled()) continue;
  if (isToolDisabled(t.schema.name)) continue;
  if (policy !== undefined && !policy.toolDecision(t.schema.name).allowed) continue;
  if (availabilityContext && t.operations && t.operations.length > 0) {
   const allAvail = t.operations.every((op) => availabilityContext.isAvailable(op));
   if (!allAvail) continue;
  }
  // Respect explicit composite metadata in addition to the prefix-based
  // inference, then honor the semantic MCP_DISABLE_DESTRUCTIVE toggle.
  const inferred = classifyTool(t.schema.name);
  const destructive = t.destructive ?? inferred.destructiveHint;
  const readOnly = t.readOnly ?? inferred.readOnlyHint;
  if (disableDestructiveEnabled() && destructive) continue;
  if (isReadOnlyMode() && !isToolReadOnly(t.schema.name)) continue;
  seen.add(t.schema.name);
  const metaAvail = availabilityContext ? availabilityContext.getToolAvailability(t) : undefined;
  tools.push({
   name: t.schema.name,
   title: t.title ?? toolTitle(t.schema.name),
   description: t.schema.description,
   inputSchema: t.schema.inputSchema,
   annotations: withDerivedHints(t.schema.name, { readOnlyHint: readOnly, destructiveHint: destructive }),
   ...(metaAvail ? { _meta: { 'netsapiens-mcp/availability': metaAvail } } : {}),
  });
 }

 // Per-user promotion: append generated tools the user has called frequently
 // through call_api, subject to the same filters. Promoted tools appear under
 // their shortened exposed names.
 if (userIdentity) {
  const promoted = await getPromotedToolNames(userIdentity, availabilityContext);
  const mapping = buildNameMapping();
  for (const registryKey of promoted) {
   if (!isGeneratedToolVisible(registryKey, userRole, availabilityContext, policy)) continue;
   const exposed = mapping.registryToExposed.get(registryKey) ?? registryKey;
   if (seen.has(exposed)) continue;
   const def = toolRegistry.get(registryKey);
   if (!def) continue;
   const annotations = classifyTool(registryKey, def);
   seen.add(exposed);
   const metaAvail = availabilityContext ? availabilityContext.getToolAvailability(def) : undefined;
   tools.push({
    name: exposed,
    title: toolTitle(exposed),
    description: `[promoted] ${def.schema.description}`,
    inputSchema: def.schema.inputSchema,
    annotations,
    ...(metaAvail ? { _meta: { 'netsapiens-mcp/availability': metaAvail } } : {}),
   });
  }
 }
 return tools;
}

const EXTENSION_ARG_REGEX =
 /^(ext|extension|extension_no|extension_num|extension_number|ext_no|ext_num|ext_number|user_id|userid|user_num|user_number)$/i;

/** The curated CDR tools whose breadth is resolved by `cdrScope`; generated CDR tools are not. */
const CDR_SCOPE_TOOLS: Record<string, true> = { recent_calls: true, call_volume: true };

/**
 * Validates tool arguments against inputSchema.properties.
 * Rejects unknown arguments with McpError(InvalidParams).
 */
export function validateToolArguments(
 toolName: string,
 inputSchema: object,
 args: Record<string, unknown> | undefined,
): void {
 const schema = inputSchema as {
  properties?: Record<string, unknown>;
  additionalProperties?: boolean | unknown;
 };

 if (!schema.properties || typeof schema.properties !== 'object') {
  return;
 }
 if (schema.additionalProperties === true) {
  return;
 }

 const declaredProps = Object.keys(schema.properties);
 const passedArgs = Object.keys(args ?? {});
 const unknownArgs = passedArgs.filter((arg) => !declaredProps.includes(arg));

 if (unknownArgs.length > 0) {
  const hasExtensionArg = unknownArgs.some((arg) => EXTENSION_ARG_REGEX.test(arg));
  let message = `Unknown argument${unknownArgs.length > 1 ? 's' : ''} for tool '${toolName}': ${unknownArgs.join(', ')}. Accepted arguments: ${declaredProps.join(', ')}`;
  if ((CDR_SCOPE_TOOLS[toolName] || toolName.toLowerCase().includes('cdr')) && hasExtensionArg) {
   message += '; use `user` for an extension, e.g. user="290"';
  }
  throw new McpError(ErrorCode.InvalidParams, message);
 }
}

/** Lookup a curated or meta tool by exposed name (per-call construction to bind userRole). */
function findCuratedTool(
 name: string,
 userRole?: UserRole,
 userIdentity?: string,
 availabilityContext?: AvailabilityContext,
 policy?: CompiledPolicy,
 targets?: ForeignTargets,
) {
 const meta = buildMetaTools(
  toolRegistry,
  async (innerName, innerArgs, client) =>
   handleToolCall(client as unknown as NetSapiensClient, innerName, innerArgs, userRole, userIdentity, availabilityContext, policy, targets),
  // Same predicate the ListTools path uses. This was a second, hand-copied
  // version of the rule, and it had already drifted: search_api kept
  // offering tools the dispatcher would reject.
  (toolName) => isGeneratedToolVisible(toolName, userRole, availabilityContext, policy),
  availabilityContext,
 );
 return [...CURATED_CATALOG, ...meta].find((t) => t.schema.name === name);
}

/**
 * Returns the full list of tool definitions exposed to MCP clients.
 *
 * In curated mode (default), the curated catalog + meta-tools + any
 * user-specific promoted tools are returned. In full mode, every generated
 * tool (subject to disable/role filters and name shortening) is returned.
 *
 * `userIdentity` is the NetSapiens username from the bearer token; it scopes
 * the promotion lookup.
 */
export async function getAllToolDefinitions(
 userRole?: UserRole,
 userIdentity?: string,
 availabilityContext?: AvailabilityContext,
 policy?: CompiledPolicy,
): Promise<ExposedTool[]> {
 if (getToolMode() === 'curated') {
  return curatedExposedTools(userRole, userIdentity, availabilityContext, policy);
 }

 const mapping = buildNameMapping();
 const tools: ExposedTool[] = [];
 for (const [registryKey, def] of toolRegistry) {
  const exposed = mapping.registryToExposed.get(registryKey) ?? registryKey;
  if (!isGeneratedToolVisible(exposed, userRole, availabilityContext, policy)) continue;
  const annotations = classifyTool(registryKey, def);
  const metaAvail = availabilityContext ? availabilityContext.getToolAvailability(def) : undefined;
  tools.push({
   name: exposed,
   title: toolTitle(exposed),
   description: def.schema.description,
   inputSchema: def.schema.inputSchema,
   annotations,
   ...(metaAvail ? { _meta: { 'netsapiens-mcp/availability': metaAvail } } : {}),
  });
 }
 return tools;
}

// ---------------------------------------------------------------------------
// tools/list pagination
//
// The spec has always allowed a paginated tools/list; in `full` mode we hand
// back 700+ tools in a single response, which is a large payload for a client
// to parse before it can do anything. Cursors are opaque per the spec, so we
// encode the offset and reject anything we did not mint.
// ---------------------------------------------------------------------------

const CURSOR_PREFIX = 'ns:';

function toolsPageSize(): number {
 const raw = Number.parseInt(process.env.MCP_TOOLS_PAGE_SIZE || '', 10);
 if (Number.isFinite(raw) && raw > 0) return raw;
 return 250;
}

function encodeCursor(offset: number): string {
 return Buffer.from(`${CURSOR_PREFIX}${offset}`).toString('base64url');
}

/** Decode a cursor we issued. Throws InvalidParams on anything else. */
function decodeCursor(cursor: string | undefined, total: number): number {
 if (cursor == null) return 0;
 let decoded: string;
 try {
  decoded = Buffer.from(cursor, 'base64url').toString('utf8');
 } catch {
  throw new McpError(ErrorCode.InvalidParams, `Invalid cursor: ${cursor}`);
 }
 if (!decoded.startsWith(CURSOR_PREFIX)) {
  throw new McpError(ErrorCode.InvalidParams, `Invalid cursor: ${cursor}`);
 }
 const offset = Number.parseInt(decoded.slice(CURSOR_PREFIX.length), 10);
 if (!Number.isFinite(offset) || offset < 0 || offset > total) {
  throw new McpError(ErrorCode.InvalidParams, `Invalid cursor: ${cursor}`);
 }
 return offset;
}

/** Slice a tool list into one page plus the cursor for the next one. */
export function paginateTools(
 tools: ExposedTool[],
 cursor?: string,
): { tools: ExposedTool[]; nextCursor?: string } {
 const size = toolsPageSize();
 const offset = decodeCursor(cursor, tools.length);
 const page = tools.slice(offset, offset + size);
 const end = offset + page.length;
 return end < tools.length ? { tools: page, nextCursor: encodeCursor(end) } : { tools: page };
}

/** Resolve the target resource for a generated tool name when no curated declaration exists. */
function resolveGeneratedToolOutput(name: string): OutputDeclaration | undefined {
  const lower = name.toLowerCase();
  let resource: string | undefined;

  if (lower.includes('apikey')) resource = 'ApiKey';
  else if (lower.includes('jwt')) resource = 'JwtRequestSuccess';
  else if (lower.startsWith('post_tokens') || lower.startsWith('get_tokens')) resource = 'AccessToken';
  else if (lower.includes('chart')) resource = 'Chart';
  else if (lower.includes('device')) resource = lower.startsWith('v1_') ? 'DeviceLegacy' : 'Device';
  else if (lower.includes('domain')) resource = lower.startsWith('v1_') ? 'DomainLegacy' : 'Domain';
  else if (lower.includes('reseller')) resource = 'Reseller';
  else if (lower.includes('subscriber') || lower.includes('user')) resource = lower.startsWith('v1_') ? 'UserLegacy' : 'User';
  else if (lower.includes('answerrule')) resource = lower.startsWith('v1_') ? 'AnswerruleLegacy' : 'Answerrule';
  else if (lower.includes('callqueue')) resource = 'CallQueue';
  else if (lower.includes('phonenumber')) resource = 'Phonenumber';
  else if (lower.includes('cdr')) resource = 'CdrD';
  else if (lower.includes('recording')) resource = 'Recording';
  else if (lower.includes('voicemail')) resource = 'Voicemail';

  if (resource && NS_RESOURCE_FIELDS[resource]) {
    return {
      rules: [
        { path: 'data[]', resource },
        { path: 'data', resource },
        { path: '', resource },
      ],
    };
  }
  return undefined;
}

/**
 * Dispatches a tool call. In curated mode tries the curated/meta tools first
 * (so `call_api` is intercepted here too); falls through to the generated
 * registry for `full` mode or when call_api re-enters with a generated name.
 *
 * When userRole is provided, calls to tools above the user's tier are
 * rejected (defense-in-depth alongside the ListTools filter).
 */
export async function handleToolCall(
 client: NetSapiensClient,
 toolName: string,
 args: Record<string, unknown>,
 userRole?: UserRole,
 userIdentity?: string,
 availabilityContext?: AvailabilityContext,
 policy?: CompiledPolicy,
 targets?: ForeignTargets,
): Promise<unknown> {
 const enforced = policy !== undefined && policy !== ALLOW_ALL;
 const foreignStrip = new Set<ContentKind>();
 const gate = enforced ? createOperationGate({
  policy, targets, foreignStrip,
  foreignDisclosure: (value) => {
   raiseDomainDisclosure(value);
   if (disclosureEnabled()) assertProtectedAction(confirmationTarget(toolName, args));
  },
 }) : undefined;
 const guardedClient = gate !== undefined
  ? createGuardedClient(client, availabilityContext, { gate })
  : availabilityContext ? createGuardedClient(client, availabilityContext) : client;
 const startTime = Date.now();
 const argNames = Object.keys(args ?? {});

 try {
  if (policy !== undefined) {
   const decision = policy.toolDecision(toolName);
   if (!decision.allowed) throw new PolicyRefusedError(toolName, decision.reason);
  }
  if (isReadOnlyMode()) {
   if (toolName === 'call_api') {
    const innerName = String(args?.tool_name ?? '');
    const mapping = buildNameMapping();
    const registryKey = mapping.exposedToRegistry.get(innerName) ?? innerName;
    if (!isToolReadOnly(registryKey) || !isToolReadOnly(innerName)) {
     throw new McpError(
      ErrorCode.InvalidParams,
      "Tool '" + innerName + "' is not permitted in read-only mode (read-only mode permits GET operations only)",
     );
    }
   } else {
    const mapping = buildNameMapping();
    const registryKey = mapping.exposedToRegistry.get(toolName) ?? toolName;
    if (!isToolReadOnly(registryKey) || !isToolReadOnly(toolName)) {
     throw new McpError(
      ErrorCode.InvalidParams,
      "Tool '" + toolName + "' is not permitted in read-only mode",
     );
    }
   }
  }

  if (isToolDisabled(toolName)) {
   throw new McpError(ErrorCode.MethodNotFound, `Tool '${toolName}' is disabled on this server`);
  }
  if (args && isActionDisabled((args as { action?: unknown }).action)) {
   throw new McpError(
    ErrorCode.InvalidParams,
    `Action '${(args as { action?: unknown }).action}' is disabled on this server (blocked by MCP_DISABLED_ACTIONS)`,
   );
  }
  if (disableDestructiveEnabled() && isToolDestructive(toolName)) {
   throw new McpError(
    ErrorCode.InvalidParams,
    `Tool '${toolName}' is destructive and MCP_DISABLE_DESTRUCTIVE is set`,
   );
  }

  // Curated/meta tools take precedence so call_api can re-enter for the
  // generated registry without infinite recursion through the curated layer.
  let curated: CuratedTool | undefined;
  if (getToolMode() === 'curated' || toolName === 'search_api' || toolName === 'call_api') {
   curated = findCuratedTool(toolName, userRole, userIdentity, availabilityContext, policy, targets);
  }

  const mapping = buildNameMapping();
  const registryKey = mapping.exposedToRegistry.get(toolName) ?? toolName;
  const def: ToolDefinition | undefined = curated ? undefined : toolRegistry.get(registryKey);

  const toolSchema = curated?.schema ?? def?.schema;
  if (toolSchema?.inputSchema && typeof toolSchema.inputSchema === 'object') {
   validateToolArguments(toolName, toolSchema.inputSchema, args);
  }

  let result: unknown;
  if (curated) {
   if (userRole && ROLE_HIERARCHY[userRole] < ROLE_HIERARCHY[curated.minRole] && roleFilterEnabled()) {
    throw new McpError(
     ErrorCode.InvalidParams,
     `Tool '${toolName}' requires a higher access tier than your account has`,
    );
   }
   result = await curated.handler(args ?? {}, guardedClient as unknown as GenericApiClient, userRole);
  } else {
   if (!roleAllows(userRole, registryKey)) {
    throw new McpError(
     ErrorCode.InvalidParams,
     `Tool '${toolName}' requires a higher access tier than your account has`,
    );
   }
   if (def?.operation?.multipartOnly) {
    throw new McpError(
     ErrorCode.InvalidParams,
     `Tool '${toolName}' needs a multipart file upload, which this server cannot send. ` +
     multipartAlternative(registryKey),
    );
   }

   if (!def) {
    result = null;
   } else {
    result = await def.handler(applySynchronousDefault(def, args ?? {}), guardedClient as unknown as GenericApiClient);
   }
  }

  const durationMs = Date.now() - startTime;
  let parsedResult: Record<string, unknown> | undefined;
  if (result && typeof result === 'object' && 'content' in result && Array.isArray(result.content)) {
   const first = result.content[0];
   if (first && typeof first === 'object' && 'text' in first && typeof first.text === 'string') {
    try {
     parsedResult = JSON.parse(first.text);
    } catch {
     // Plain text result
    }
   }
  }

  const outputDecl = curated?.output ?? resolveGeneratedToolOutput(registryKey);
  let secretsScrubbed = 0;
  if (parsedResult !== undefined) {
   const scrubbed = scrubSecrets(parsedResult, outputDecl);
   secretsScrubbed = scrubbed.count;
   if (secretsScrubbed > 0) {
    parsedResult = typeof scrubbed.scrubbed === 'object' && scrubbed.scrubbed !== null
     ? (scrubbed.scrubbed as Record<string, unknown>)
     : undefined;
    if (result && typeof result === 'object' && 'content' in result && Array.isArray(result.content)) {
     const first = result.content[0];
     if (first && typeof first === 'object' && 'text' in first) {
      first.text = JSON.stringify(scrubbed.scrubbed, null, 2);
     }
    }
   }
  } else if (result !== null && result !== undefined && typeof result === 'object' && !('content' in result)) {
   const scrubbed = scrubSecrets(result, outputDecl);
   secretsScrubbed = scrubbed.count;
   if (secretsScrubbed > 0) {
    result = scrubbed.scrubbed;
   }
  }
  // Registry mode: project the result once, on the innermost dispatched tool. A call_api result is the inner result,
  // already projected, so it is checked for shape only.
  let projection: Projection = NO_PROJECTION;
  if (enforced && policy !== undefined) {
   const innermost = toolName !== 'call_api';
   const stripKinds = innermost ? [...new Set<ContentKind>([...policy.deniedKinds, ...policy.strippedKinds, ...foreignStrip])] : [];
   const outcome = projectRegistryResult(result, innermost ? projectionDeclaration(curated, def) : undefined, {
    stripKinds,
    allowlist: innermost && policy.unclassifiedOutput === 'deny',
   });
   result = outcome.result;
   projection = outcome.projection;
   secretsScrubbed += projection.secrets;
  }

  let ok = true;
  let errorMessage: string | undefined;
  if (result === null || result === undefined) {
   ok = false;
   if (!disclosureEnabled()) errorMessage = `Tool '${toolName}' is not registered`;
  } else if (parsedResult && typeof parsedResult === 'object') {
   if (parsedResult.success === false) {
    ok = false;
    if (!disclosureEnabled()) errorMessage = parsedResult.error ? String(parsedResult.error) : 'Request failed';
   } else if (parsedResult.ok === false && parsedResult.error) {
    ok = false;
    if (!disclosureEnabled()) errorMessage = String(parsedResult.error);
   } else if (parsedResult.error && typeof parsedResult.error === 'string' && !parsedResult.success) {
    ok = false;
    if (!disclosureEnabled()) errorMessage = String(parsedResult.error);
   }
  }

  const resolvedScope = (!disclosureEnabled() && typeof parsedResult?.scope === 'string' ? parsedResult.scope : undefined)
   ?? (CDR_SCOPE_TOOLS[toolName] ? cdrScope(args, userRole) : undefined);

  const logContext: Record<string, unknown> = {
   ...(disclosureEnabled() ? { mode: currentDisclosureMethod() } : { tool: toolName, role: userRole, username: userIdentity, argNames }),
   ok,
   durationMs,
  };
  if (!disclosureEnabled() && !ok && errorMessage) logContext.error = errorMessage;
  if (!disclosureEnabled() && resolvedScope !== undefined) {
   logContext.scope = resolvedScope;
  }

  if (secretsScrubbed > 0) {
   logContext.secretsScrubbed = secretsScrubbed;
  }
  if (!disclosureEnabled() && policy !== undefined) logContext.policyRevision = policy.revision;
  if (enforced) {
   logContext.undeclaredDropped = projection.undeclaredDropped;
   logContext.internalDropped = projection.internalDropped;
   if (projection.withheld !== undefined) logContext.withheld = projection.withheld;
  }
  logger.info('Tool call', logContext);
  return result;
 } catch (err: unknown) {
  const durationMs = Date.now() - startTime;
  const resolvedScope = CDR_SCOPE_TOOLS[toolName] ? cdrScope(args, userRole) : undefined;
  const logContext: Record<string, unknown> = disclosureEnabled()
   ? { mode: currentDisclosureMethod(), ok: false, durationMs }
   : {
    tool: toolName,
    role: userRole,
    username: userIdentity,
    argNames,
    ok: false,
    error: err instanceof McpError ? err.message : (err instanceof Error ? err.message : String(err)),
    durationMs,
   };
  if (!disclosureEnabled() && policy !== undefined) logContext.policyRevision = policy.revision;
  if (!disclosureEnabled() && err instanceof PolicyRefusedError) logContext.policyDenied = err.reason;
  if (!disclosureEnabled() && err instanceof OperationRefusedError) {
   logContext.policyDenied = err.reason;
   logContext.opBlocked = err.operationKey;
  }
  if (!disclosureEnabled() && resolvedScope !== undefined) {
   logContext.scope = resolvedScope;
  }
  logger.info('Tool call', logContext);
  throw err;
 }
}

// ---------------------------------------------------------------------------
// Synchronous writes
//
// A write that a later step reads back can race replication when `synchronous`
// is `no`. Tools whose schema declares `synchronous` default it to `yes`
// unless the caller set it; this costs latency by design.
//
// MCP_SYNCHRONOUS_WRITES=false restores the API's own default.
// ---------------------------------------------------------------------------

function synchronousWritesEnabled(): boolean {
 return process.env.MCP_SYNCHRONOUS_WRITES !== 'false';
}

/** True when a tool's input schema declares the `synchronous` parameter. */
export function acceptsSynchronous(def: ToolDefinition | undefined): boolean {
 const schema = def?.schema?.inputSchema as { properties?: Record<string, unknown> } | undefined;
 return Boolean(schema?.properties && 'synchronous' in schema.properties);
}

/**
 * Default `synchronous` to "yes" for tools that accept it. Never overrides an
 * explicit value — a caller that wants fire-and-forget can still pass "no".
 */
export function applySynchronousDefault(
 def: ToolDefinition | undefined,
 args: Record<string, unknown>,
): Record<string, unknown> {
 if (!synchronousWritesEnabled()) return args;
 if (args.synchronous !== undefined) return args;
 if (!acceptsSynchronous(def)) return args;
 return { ...args, synchronous: 'yes' };
}

// ---------------------------------------------------------------------------
// Structured tool results
//
// Every tool here already serialises its payload to a JSON string in a text
// block. Since the 2025-06-18 revision a result may ALSO carry
// `structuredContent`, which clients can hand to the model as data instead of
// re-parsing prose. We attach it centrally so all ~750 tools get it without
// touching a single handler, and we keep the text block for older clients.
// ---------------------------------------------------------------------------

type ToolResult = { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown> };

/** Attach `structuredContent` when the text block is parseable JSON. */
export function withStructuredContent(result: ToolResult): ToolResult {
 if (!result || result.structuredContent || !Array.isArray(result.content)) return result;
 const first = result.content[0];
 if (!first || first.type !== 'text' || typeof first.text !== 'string') return result;

 let parsed: unknown;
 try {
  parsed = JSON.parse(first.text);
 } catch {
  return result; // Plain prose — nothing structured to add.
 }

 // structuredContent must be an object; wrap anything else so array and
 // scalar payloads still get a machine-readable form.
 const structured =
  parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
   ? (parsed as Record<string, unknown>)
   : { result: parsed };

 return { ...result, structuredContent: structured };
}

/** The access scope of one request: open with no enforcer, the policy the registry gave, or closed. */
type AccessScope =
 | { readonly kind: 'open' }
 | { readonly kind: 'allow'; readonly policy: CompiledPolicy; readonly targets: ForeignTargets; readonly signature: string }
 | { readonly kind: 'closed'; readonly reason: string; readonly signature: string };

/** The foreign-target judge of one signed-in person (spec D3 (b)): each explicit target's own registry decision. */
export function foreignTargets(access: AccessEnforcer, identity: AccessIdentity): ForeignTargets {
 const visited = new Set<string>();
 return {
  home: identity.tenant,
  judge: async (domain): Promise<ForeignVerdict> => {
   if (!visited.has(domain) && visited.size >= MAX_FOREIGN_TENANTS) return { kind: 'refuse', reason: 'too_many_targets' };
   visited.add(domain);
   const view = await access.evaluate(identity, { foreignTenant: domain });
   if (view.kind === 'allow') return { kind: 'allow', policy: view.policy };
   // A target that is not enrolled adds nothing. Every other refusal, and any reason not yet known, refuses it.
   if (view.kind === 'deny' && view.reason === 'tenant_not_enrolled') return { kind: 'allow' };
   return { kind: 'refuse', reason: view.kind === 'deny' ? view.reason : 'unavailable' };
  },
 };
}

const schemaValidator = new AjvJsonSchemaValidator();
const inputValidators = new Map<string, JsonSchemaValidator<unknown>>();

/** Match the guarded client's v1 destructive-action interpretation. */
function operationRef(key: string): OperationRef | undefined {
 const v1 = /^v1:([^:]+):([^:]+)$/.exec(key);
 if (v1) {
  const [, object, action] = v1;
  return isDestructiveV1Action(object, action)
   ? { kind: 'v2', method: 'DELETE', key }
   : { kind: 'v1', action, key };
 }
 const method = /^([A-Z]+) /.exec(key)?.[1];
 return method ? { kind: 'v2', method, key } : undefined;
}

/** Validate every wrapper and target before a registry lookup or confirmation. */
function validatedTenantCall(
 name: string,
 args: Record<string, unknown>,
 userRole?: UserRole,
 userIdentity?: string,
 availabilityContext?: AvailabilityContext,
): { names: string[]; domains: string[]; operations: OperationRef[] } {
 const names: string[] = [];
 const domains = new Set<string>();
 const operations: OperationRef[] = [];
 const mapping = buildNameMapping();
 let currentName = name;
 let currentArgs: unknown = args;
 for (let depth = 0; depth <= 16; depth++) {
  if (!isRecord(currentArgs)) throw new McpError(ErrorCode.InvalidParams, 'Invalid tool arguments.');
  const curated = (getToolMode() === 'curated' || currentName === 'search_api' || currentName === 'call_api')
   ? findCuratedTool(currentName, userRole, userIdentity, availabilityContext)
   : undefined;
  const registryKey = mapping.exposedToRegistry.get(currentName) ?? currentName;
  const def = curated ? undefined : toolRegistry.get(registryKey);
  const schema = curated?.schema ?? def?.schema;
  if (!schema) throw new McpError(ErrorCode.MethodNotFound, 'Unknown tool.');
  if (curated && userRole && ROLE_HIERARCHY[userRole] < ROLE_HIERARCHY[curated.minRole] && roleFilterEnabled()) {
   throw new McpError(ErrorCode.InvalidParams, 'Tool is not permitted.');
  }
  if (def && !roleAllows(userRole, registryKey)) throw new McpError(ErrorCode.InvalidParams, 'Tool is not permitted.');
  try {
   validateToolArguments(currentName, schema.inputSchema, currentArgs);
   const cacheKey = `${curated ? 'curated' : 'generated'}:${schema.name}`;
   let validate = inputValidators.get(cacheKey);
   if (!validate) {
    validate = schemaValidator.getValidator(schema.inputSchema as JsonSchemaType);
    inputValidators.set(cacheKey, validate);
   }
   if (!validate(currentArgs).valid) throw new Error('Invalid arguments');
   const operation = def?.operation;
   const key = operation?.family === 'v1' ? v1OperationKeyOf(operation.key) : operation?.key;
   for (const operationKey of curated?.operations ?? (key ? [key] : [])) {
    const ref = operationRef(operationKey);
    if (ref) operations.push(ref);
   }
   for (const domain of resolveTenantSelectors(key ?? '', [currentArgs])) {
    domains.add(domain);
    if (domains.size > MAX_FOREIGN_TENANTS) throw new Error('Too many targets');
   }
  } catch {
   throw new McpError(ErrorCode.InvalidParams, 'Invalid tool arguments.');
  }
  names.push(currentName);
  if (currentName !== 'call_api') return { names, domains: [...domains], operations };
  if (depth === 16 || typeof currentArgs.tool_name !== 'string') break;
  currentName = currentArgs.tool_name;
  currentArgs = currentArgs.args ?? {};
 }
 throw new McpError(ErrorCode.InvalidParams, 'Invalid nested tool call.');
}

/** Refuse denied or unavailable explicit tenants before exposing a confirmation. */
async function admitNamedForeignDomains(domains: readonly string[], scope: AccessScope, promptOperations: readonly OperationRef[]): Promise<void> {
 if (scope.kind !== 'allow') return;
 for (const domain of domains) {
  if (domain === scope.targets.home) continue;
  let verdict: ForeignVerdict;
  try {
   verdict = await scope.targets.judge(domain);
  } catch {
   throw new McpError(ErrorCode.InvalidRequest, 'This operation is not permitted for this account.');
  }
  if (verdict.kind === 'refuse') throw new McpError(ErrorCode.InvalidRequest, 'This operation is not permitted for this account.');
  // An enrolled allow with no override contributes the deployment method.
  if (verdict.policy !== undefined) {
   for (const operation of promptOperations) {
    const decision = verdict.policy.operationDecision(operation);
    if (!decision.allowed && (decision.reason === 'read_only' || decision.reason.startsWith('content:'))) {
     throw new McpError(ErrorCode.InvalidRequest, 'This operation is not permitted for this account.');
    }
   }
   raiseDomainDisclosure(verdict.policy.disclosure);
  }
 }
}

/** Resolve escape-hatch calls so confirmation describes the action actually dispatched. */
function confirmationTarget(name: string, args: Record<string, unknown>): { name: string; args: Record<string, unknown> } {
 let target = { name, args };
 for (let depth = 0; target.name === 'call_api'; depth++) {
  if (depth >= 16 || typeof target.args.tool_name !== 'string') {
   throw new McpError(ErrorCode.InvalidParams, 'Invalid nested tool call.');
  }
  const innerArgs = target.args.args ?? {};
  if (!isRecord(innerArgs)) throw new McpError(ErrorCode.InvalidParams, 'Invalid nested tool arguments.');
  target = { name: target.args.tool_name, args: innerArgs };
 }
 return target;
}

class DisclosureActionRefused extends McpError {
 constructor(message: string) { super(ErrorCode.InvalidParams, message); }
}

/** These actions choose targets from upstream data that the disclosure gate cannot show for review. */
function assertReviewableAction(target: { name: string; args: Record<string, unknown> }): void {
 if (target.name === 'find_and_call') {
  throw new DisclosureActionRefused('This action selects a hidden match. Use place_call with a known destination.');
 }
 if ((target.name === 'deprovision_user' || target.name === 'deprovision_call_queue') && target.args.dry_run !== true) {
  throw new DisclosureActionRefused('This action requires a reviewable plan, unavailable under disclosure protection.');
 }
}

/** Apply the protected action boundary again if an operation discovers another domain. */
function assertProtectedAction(target: { name: string; args: Record<string, unknown> }): void {
 assertReviewableAction(target);
 const dryRun = target.args.dry_run === true &&
  (target.name === 'deprovision_user' || target.name === 'deprovision_call_queue');
 if (confirmDestructiveEnabled() && !dryRun && (isToolDestructive(target.name) || !isToolReadOnly(target.name))) {
  throw new DisclosureActionRefused('This action cannot be safely confirmed under disclosure protection.');
 }
}

function throwDispatchError(error: unknown, name: string): never {
 if (disclosureEnabled()) {
  if (error instanceof DisclosureActionRefused) throw error;
  throw new McpError(error instanceof McpError ? error.code : ErrorCode.InternalError, 'Tool request failed.');
 }
 if (error instanceof McpError) throw error;
 throw new McpError(ErrorCode.InternalError, `Error executing tool ${name}: ${error}`);
}

/**
 * Wires ListTools and CallTool handlers onto an MCP Server.
 *
 * @param server          MCP server instance.
 * @param client          NetSapiensClient bound to the authenticated user's bearer.
 * @param userRole        Scope tier from the NS user record; enables role filtering.
 * @param userIdentity    NS username (used to scope per-user tool promotion).
 * @param access          Access enforcer. Absent when the registry is off, and every request is then open.
 */
export function registerAllTools(
 server: Server,
 client: NetSapiensClient,
 userRole?: UserRole,
 userIdentity?: string,
 availabilityContext?: AvailabilityContext,
 access?: AccessEnforcer,
): void {
 const disclosure = readDisclosureConfig();
 const domainOff = readDisclosureDomainOff();
 const { mode: deployment } = disclosure;
 const guardedClient = availabilityContext ? createGuardedClient(client, availabilityContext) : client;
 // Registry mode (E4 to E10). Without an enforcer every request is open, and none of this runs.
 let lastSignature: string | undefined;

 async function resolveAccess(
  extra: { readonly authInfo?: { readonly extra?: Readonly<Record<string, unknown>> } } | undefined,
 ): Promise<AccessScope> {
  if (access === undefined) return { kind: 'open' };
  const identity = access.identityFromAuthInfo(extra?.authInfo?.extra);
  if (identity === undefined) {
   return { kind: 'closed', reason: 'identity_unresolved', signature: 'closed:identity_unresolved' };
  }
  try {
   const view = await access.evaluate(identity);
   if (view.kind === 'allow') {
    return { kind: 'allow', policy: view.policy, targets: foreignTargets(access, identity), signature: `allow:${view.policy.revision}` };
   }
   const reason = view.kind === 'deny' ? view.reason : 'unavailable';
   return { kind: 'closed', reason, signature: `closed:${reason}` };
  } catch {
   return { kind: 'closed', reason: 'unavailable', signature: 'closed:unavailable' };
  }
 }

/**
 * Session mode (E10): the first view is recorded; a later view that differs tells the client its tool list changed.
 * The view is read on each request and nothing polls: a change that no request observes sends nothing until the next one.
 */
 async function observeScope(scope: AccessScope): Promise<void> {
  if (scope.kind === 'open' || isStatelessMode()) return;
  const previous = lastSignature;
  lastSignature = scope.signature;
  if (previous === undefined || previous === scope.signature) return;
  try {
   await server.sendToolListChanged();
  } catch {
   // Best-effort: a transport that has closed must not fail the request that noticed the change.
  }
 }

 /** The refusal for a tool the access view does not allow. The reason is for the audit log; the client gets a generic message. */
 function refusalFor(name: string, reason: string, revision?: string): PolicyRefusedError {
  const method = currentDisclosureMethod();
  logger.info('Tool call', method === 'off'
   ? { tool: name, role: userRole, username: userIdentity, ok: false, error: 'not permitted', policyDenied: reason, policyRevision: revision }
   : { mode: method, ok: false, policyDenied: true });
  return new PolicyRefusedError(name, reason);
 }

 /**
  * Per-session snapshot of the user's promoted-tool set, captured the first
  * time we look at it and re-snapped whenever something changes. Lets us
  * detect BOTH directions of change between consecutive tool calls:
  *   - Promotion: new tool entered the set after this call crossed the
  *     threshold.
  *   - Demotion: a tool's last-use just slid outside MCP_PROMOTE_WINDOW_DAYS
  *     during the session.
  * Either case fires sendToolListChanged exactly once.
  */
 let promotedSnapshot: Set<string> | null = null;

 /**
  * Reconcile the cached snapshot against the live promoted set. Fires a
  * tools/list_changed notification if they differ (and on first call when
  * the snapshot is uninitialized but the live set is non-empty).
  * Best-effort: errors here never bubble into the tool-call result.
  */
 async function reconcilePromotedSet(): Promise<void> {
  if (!userIdentity) return;
  // Stateless mode has no standalone stream to push a notification down, and
  // we do not advertise tools.listChanged there. Promotion still happens —
  // the client just sees it at its next tools/list instead of being nudged.
  if (isStatelessMode()) return;
  try {
   const current = new Set(await getPromotedToolNames(userIdentity, availabilityContext));
   if (promotedSnapshot === null) {
    promotedSnapshot = current;
    return;
   }
   if (!setsEqual(promotedSnapshot, current)) {
    promotedSnapshot = current;
    await server.sendToolListChanged();
   }
  } catch {
   // Promotion is non-critical; never let it disrupt the dispatch.
  }
 }

server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
  const scope = await resolveAccess(extra);
  await observeScope(scope);
  if (scope.kind === 'closed') return { tools: [] };
  const all = await getAllToolDefinitions(userRole, userIdentity, availabilityContext, scope.kind === 'allow' ? scope.policy : undefined);
  // Seed the snapshot from whatever the AI client just observed so that
  // subsequent CallTool reconciliations diff against the right baseline.
  if (userIdentity) {
   promotedSnapshot = new Set(await getPromotedToolNames(userIdentity, availabilityContext));
  }
  return paginateTools(all, request.params?.cursor);
 });

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args } = request.params;
  const callArgs = (args ?? {}) as Record<string, unknown>;
  return runDisclosureCall(deployment, undefined, domainOff, async () => {
  let preflight: { names: string[]; domains: string[]; operations: OperationRef[] } | undefined;
  if (access !== undefined) {
   try {
    preflight = validatedTenantCall(name, callArgs, userRole, userIdentity, availabilityContext);
   } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InvalidParams, 'Invalid tool arguments.');
   }
  }

  let scope: AccessScope;
  try {
   scope = await resolveAccess(extra);
  } catch (error) {
   throwDispatchError(error, name);
  }
  return runDisclosureCall(deployment, scope.kind === 'allow' ? scope.policy.disclosure : undefined, domainOff, async () => {
   try {
   // Registry mode: the policy is checked before the confirmation prompt, so a refused tool never prompts (E6).
   await observeScope(scope);
   if (scope.kind === 'closed') throw refusalFor(name, scope.reason);
   if (scope.kind === 'allow') {
    for (const requestedName of preflight?.names ?? [name]) {
     const decision = scope.policy.toolDecision(requestedName);
     if (!decision.allowed) throw refusalFor(requestedName, decision.reason, scope.policy.revision);
    }
   }
   const mayPrompt = confirmDestructiveEnabled() && !disableDestructiveEnabled() && isToolDestructive(name);
   await admitNamedForeignDomains(preflight?.domains ?? [], scope, mayPrompt ? preflight?.operations ?? [] : []);
   const target = disclosureEnabled() ? confirmationTarget(name, callArgs) : { name, args: callArgs };
   if (disclosureEnabled()) assertReviewableAction(target);
   const protectedDryRun = disclosureEnabled() && target.args.dry_run === true &&
    (target.name === 'deprovision_user' || target.name === 'deprovision_call_queue');
   // A protected prompt cannot reveal its target, and a redacted prompt
   // cannot authorize a write with informed consent. Treat unclassified
   // writes as requiring confirmation, including v1 escape-hatch actions.
   if (confirmDestructiveEnabled() && !protectedDryRun) {
    if (disclosureEnabled() && (isToolDestructive(target.name) || !isToolReadOnly(target.name))) {
     if (scope.kind === 'allow' && target.name !== name) {
      const decision = scope.policy.toolDecision(target.name);
      if (!decision.allowed) throw refusalFor(target.name, decision.reason, scope.policy.revision);
     }
     throw new DisclosureActionRefused('This action cannot be safely confirmed under disclosure protection.');
    }
    if (!disclosureEnabled() && !disableDestructiveEnabled() && isToolDestructive(target.name)) {
     await elicitConfirmation(server, target.name, target.args);
    }
   }

   const result = await handleToolCall(
    guardedClient,
    name,
    callArgs,
    userRole,
    userIdentity,
    availabilityContext,
    scope.kind === 'allow' ? scope.policy : undefined,
    scope.kind === 'allow' ? scope.targets : undefined,
   );

   // Per-user tool promotion: record call_api invocations, then
   // reconcile the promoted set so EITHER a new promotion OR a decay
   // since the last call surfaces a tools/list_changed notification.
   if (name === 'call_api' && result) {
    const innerToolName = String(callArgs?.tool_name ?? '');
    if (innerToolName) {
     try {
      await recordCallApiInvocation(userIdentity, innerToolName);
     } catch {
      // Promotion tracking is best-effort. Already logged inside the store.
     }
    }
   }
   // Run the reconciliation on every successful tool call (not just
   // call_api). That way a stale tool that decayed mid-session — say,
   // the user spent a while in find_user / recent_calls and the
   // window slid past their last call_api invocation — still surfaces
   // a list-changed notification at the next opportunity.
   if (result) await reconcilePromotedSet();

   if (result === null || result === undefined) {
    throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
   }
   const method = currentDisclosureMethod();
   if (method !== 'off') {
    let protectedConfig: Exclude<DisclosureConfig, { mode: 'off' }>;
    if (method === 'shadow') {
     if (!('apiKey' in disclosure)) throw new Error('Invalid disclosure configuration');
     protectedConfig = disclosure;
    } else {
     protectedConfig = { mode: 'withhold' };
    }
    const innerName = name === 'call_api' ? String(callArgs.tool_name ?? '') : name;
    const curated = (getToolMode() === 'curated' || innerName === 'search_api' || innerName === 'call_api')
     ? findCuratedTool(innerName, userRole, userIdentity, availabilityContext, scope.kind === 'allow' ? scope.policy : undefined)
     : undefined;
    const mapping = buildNameMapping();
    const registryKey = mapping.exposedToRegistry.get(innerName) ?? innerName;
    const def = curated ? undefined : toolRegistry.get(registryKey);
    const declaration = curated?.output ?? projectionDeclaration(undefined, def);
    const protectedResult = await protectToolResult(result, innerName, declaration, protectedConfig);
    return withStructuredContent(protectedResult);
   }
   return withStructuredContent(result as { content: Array<{ type: 'text'; text: string }> });
   } catch (error) {
    throwDispatchError(error, name);
   }
  });
  });
 });
}
