import { AsyncLocalStorage } from 'node:async_hooks';
import { scryptSync, timingSafeEqual } from 'node:crypto';
import { createJevClient, JevClientError } from '../jev-client.js';
import { logger } from '../utils/logger.js';
import { projectDisclosure } from './scrub.js';
import type { OutputDeclaration } from './types.js';

const QUESTIONS = {
 direct_identifier: 'Does the text contain a name, phone number, email, street address, or account, member, patient, policy or government identification number?',
 quasi_identifier: 'Does the text contain a date of birth, age, ZIP code, employer or another detail that narrows a person?',
 health: 'Does the text contain a medical condition, symptom, treatment, medication, test result or reason for a visit?',
 legal: 'Does the text concern a legal matter involving a person?',
 financial: 'Does the text contain debts, an overdue balance, collections, income or credit information?',
 credential: 'Does the text contain a password, PIN, security code, full card number or full bank account number?',
} as const;

export type DisclosureConfig =
 | { mode: 'off' }
 | { mode: 'withhold' }
 | { mode: 'shadow'; apiKey: string; orgId: string; model: string; timeoutMs: number };

export type DisclosureMethod = 'off' | 'withhold' | 'shadow';
export type DisclosureValue = 'on' | 'off';
export type DisclosureDomainOff = 'withhold' | 'honor';

/** Resolve one domain without consulting a disclosure service. */
export function effectiveDisclosureMethod(
 deployment: DisclosureMethod,
 value: DisclosureValue | undefined,
 domainOff: DisclosureDomainOff = 'withhold',
): DisclosureMethod {
 if (value === 'on') return 'withhold';
 if (value === 'off') return domainOff === 'honor' || deployment === 'off' ? 'off' : 'withhold';
 return deployment;
}

/** Mixed methods withhold rather than choosing either domain's preference. */
export function combineDisclosureMethods(a: DisclosureMethod, b: DisclosureMethod): DisclosureMethod {
 return a === b ? a : 'withhold';
}

export function readDisclosureDomainOff(env?: NodeJS.ProcessEnv): DisclosureDomainOff {
 const value = (env === undefined ? process.env.MCP_DISCLOSURE_REGISTRY_OFF : env.MCP_DISCLOSURE_REGISTRY_OFF) ?? 'withhold';
 if (value !== 'withhold' && value !== 'honor') {
  throw new Error('ConfigError: MCP_DISCLOSURE_REGISTRY_OFF must be withhold or honor');
 }
 return value;
}

interface DisclosureCall {
 readonly deployment: DisclosureMethod;
 readonly domainOff: DisclosureDomainOff;
 method: DisclosureMethod;
}

const disclosureCalls = new AsyncLocalStorage<DisclosureCall>();

/** Each concurrent MCP call owns its method and may only combine additional domains into it. */
export function runDisclosureCall<T>(
 deployment: DisclosureMethod,
 value: DisclosureValue | undefined,
 domainOff: DisclosureDomainOff,
 operation: () => T,
): T {
 return disclosureCalls.run({ deployment, domainOff, method: effectiveDisclosureMethod(deployment, value, domainOff) }, operation);
}

/** An enrolled foreign domain with no override contributes the deployment method; un-enrolled domains do not call this. */
export function raiseDomainDisclosure(value: DisclosureValue | undefined): void {
 const call = disclosureCalls.getStore();
 if (call !== undefined) {
  call.method = combineDisclosureMethods(call.method, effectiveDisclosureMethod(call.deployment, value, call.domainOff));
 }
}

export function currentDisclosureMethod(): DisclosureMethod {
 const call = disclosureCalls.getStore();
 if (call !== undefined) return call.method;
 const mode = process.env.MCP_DISCLOSURE_REVIEW;
 if (mode === undefined || mode === 'off') return 'off';
 return mode === 'shadow' ? 'shadow' : 'withhold';
}

// Configuration is loaded at startup and consulted by sessions and health.
// Cache only the last successfully verified exact tuple so repeated reads do
// not perform a costly KDF, while any changed input is verified again.
let verifiedAttestation: { key: string; salt: string; verifier: string } | undefined;

function verifyApprovedKey(key: string, salt: string, verifier: string): void {
 if (verifiedAttestation?.key === key && verifiedAttestation.salt === salt && verifiedAttestation.verifier === verifier) return;
 let actual: Buffer;
 try {
  actual = scryptSync(key, Buffer.from(salt, 'hex'), 32, { N: 32768, r: 8, p: 3, maxmem: 67108864 });
 } catch {
  throw new Error('ConfigError: unable to compute the shadow key verifier');
 }
 const expected = Buffer.from(verifier, 'hex');
 const matches = timingSafeEqual(actual, expected);
 actual.fill(0);
 expected.fill(0);
 if (!matches) throw new Error('ConfigError: shadow key verifier does not match the exact API key');
 verifiedAttestation = { key, salt, verifier };
}

/** No environment value supplied to an error is echoed, including a secret. */
export function readDisclosureConfig(env?: NodeJS.ProcessEnv): DisclosureConfig {
 readDisclosureDomainOff(env);
 const mode = (env === undefined ? process.env.MCP_DISCLOSURE_REVIEW : env.MCP_DISCLOSURE_REVIEW) ?? 'off';
 if (mode === 'off') return { mode };
 if (mode === 'withhold') return { mode };
 if (mode === 'enforce') throw new Error('ConfigError: disclosure enforcement requires an approved measured profile; none is available');
 if (mode !== 'shadow') throw new Error('ConfigError: MCP_DISCLOSURE_REVIEW must be off, withhold, shadow or enforce');
 const shadowEnv = env ?? {
  MCP_TYPESAFE_API_KEY: process.env.MCP_TYPESAFE_API_KEY,
  MCP_TYPESAFE_ORG_ID: process.env.MCP_TYPESAFE_ORG_ID,
  MCP_TYPESAFE_MODEL: process.env.MCP_TYPESAFE_MODEL,
  MCP_TYPESAFE_BAA_SIGNED: process.env.MCP_TYPESAFE_BAA_SIGNED,
  MCP_TYPESAFE_ZDR_ENABLED: process.env.MCP_TYPESAFE_ZDR_ENABLED,
  MCP_TYPESAFE_APPROVED_KEY_SALT_HEX: process.env.MCP_TYPESAFE_APPROVED_KEY_SALT_HEX,
  MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX: process.env.MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX,
  MCP_TYPESAFE_TIMEOUT_MS: process.env.MCP_TYPESAFE_TIMEOUT_MS,
 };
 const apiKey = shadowEnv.MCP_TYPESAFE_API_KEY;
 const orgId = shadowEnv.MCP_TYPESAFE_ORG_ID?.trim();
 const model = shadowEnv.MCP_TYPESAFE_MODEL?.trim();
 if (!apiKey || !apiKey.trim() || !orgId || !model) throw new Error('ConfigError: shadow requires MCP_TYPESAFE_API_KEY, MCP_TYPESAFE_ORG_ID and MCP_TYPESAFE_MODEL');
 if (shadowEnv.MCP_TYPESAFE_BAA_SIGNED !== 'true' || shadowEnv.MCP_TYPESAFE_ZDR_ENABLED !== 'true') {
  throw new Error('ConfigError: shadow requires MCP_TYPESAFE_BAA_SIGNED=true and MCP_TYPESAFE_ZDR_ENABLED=true after independent verification for the key organization');
 }
 const salt = shadowEnv.MCP_TYPESAFE_APPROVED_KEY_SALT_HEX;
 const verifier = shadowEnv.MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX;
 if (!salt || !/^[a-f0-9]{32}$/.test(salt) || !verifier || !/^[a-f0-9]{64}$/.test(verifier)) {
  throw new Error('ConfigError: shadow requires a 16-byte lowercase hex salt and a 32-byte lowercase hex scrypt verifier');
 }
 if (!/^jev-\d+\.\d+\.\d+$/.test(model)) throw new Error('ConfigError: MCP_TYPESAFE_MODEL must be a pinned jev-x.y.z version');
 const rawTimeout = shadowEnv.MCP_TYPESAFE_TIMEOUT_MS ?? '5000';
 if (!/^\d+$/.test(rawTimeout) || Number(rawTimeout) < 1 || Number(rawTimeout) > 5000) {
  throw new Error('ConfigError: MCP_TYPESAFE_TIMEOUT_MS must be an integer from 1 to 5000');
 }
 verifyApprovedKey(apiKey, salt, verifier);
 return { mode, apiKey, orgId, model, timeoutMs: Number(rawTimeout) };
}

export function disclosureEnabled(): boolean {
 return currentDisclosureMethod() !== 'off';
}

// Across all MCP sessions in this process, no more than four requests are in flight.
let inFlight = 0;
const waiters: Array<() => void> = [];
async function acquire(deadline: number): Promise<(() => void) | undefined> {
 if (inFlight < 4) {
  inFlight++;
 } else {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return undefined;
  const withResolvers = Promise as PromiseConstructor & {
   withResolvers<T>(): { promise: Promise<T>; resolve: (value: T) => void };
  };
  const { promise, resolve } = withResolvers.withResolvers<boolean>();
  const wake = () => { clearTimeout(timer); resolve(true); };
  const timer = setTimeout(() => {
   const index = waiters.indexOf(wake);
   if (index !== -1) waiters.splice(index, 1);
   resolve(false);
  }, remaining);
  waiters.push(wake);
  if (!await promise) return undefined;
 }
 return () => {
  const next = waiters.shift();
  if (next) next();
  else inFlight--;
 };
}

async function reviewCandidates(
 config: Extract<DisclosureConfig, { mode: 'shadow' }>,
 candidates: Array<Record<string, string>>,
 fetchFn?: typeof fetch,
): Promise<void> {
 const client = createJevClient({ apiKey: config.apiKey, timeoutMs: config.timeoutMs, fetch: fetchFn });
 const deadline = Date.now() + config.timeoutMs * 3;
 let reviewed = 0;
 let failed = 0;
 let skipped = 0;
 for (const content of candidates) {
  if (Object.values(content).reduce((sum, text) => sum + text.length, 0) > 100_000 || Date.now() + config.timeoutMs > deadline) {
   skipped++;
   continue;
  }
  const release = await acquire(deadline - config.timeoutMs);
  if (!release) { skipped++; continue; }
  try {
   if (Date.now() + config.timeoutMs > deadline) { skipped++; continue; }
   const request = { model: config.model, state: { source: 'One call, voicemail or message record from a business phone system.', content }, questions: QUESTIONS };
   try {
    await client.evaluate(request);
   } catch (error) {
    if (!(error instanceof JevClientError) || error.code !== 'http' ||
        (error.httpStatus !== 429 && error.httpStatus !== 529) || Date.now() + config.timeoutMs > deadline) throw error;
    await client.evaluate(request);
   }
   reviewed++;
  } catch {
   failed++;
  } finally {
   release();
  }
 }
 logger.info('Disclosure shadow review', { mode: 'shadow', reviewed, failed, skipped });
}

interface TextBlock { type: 'text'; text: string }
interface SafeResult { content: TextBlock[]; isError?: boolean }

/** Build a fresh result: preexisting structuredContent, extra blocks and metadata cannot bypass projection. */
export async function protectToolResult(
 result: unknown,
 toolName: string,
 declaration: OutputDeclaration | undefined,
 config: Exclude<DisclosureConfig, { mode: 'off' }>,
 fetchFn?: typeof fetch,
): Promise<SafeResult> {
 const object = result !== null && typeof result === 'object' ? result as Record<string, unknown> : undefined;
 const blocks = object?.content;
 const first = Array.isArray(blocks) && blocks.length === 1 ? blocks[0] as Record<string, unknown> | undefined : undefined;
 let payload: unknown;
 if (first && first.type === 'text' && typeof first.text === 'string') {
  try { payload = JSON.parse(first.text) as unknown; } catch { /* replaced below */ }
 }
 let projected: Record<string, unknown>;
 if (payload === undefined) {
  projected = { _withheld: { unclassifiable: 1 } };
 } else if (toolName === 'search_api' && object?.isError !== true && payload && typeof payload === 'object' && !Array.isArray(payload)) {
  // search_api constructs these values from the static generated catalog. Its query is echoed separately and withheld.
  const search = payload as Record<string, unknown>;
  const matches = Array.isArray(search.matches) ? search.matches.flatMap((match: unknown) => {
   if (!match || typeof match !== 'object') return [];
   const item = match as Record<string, unknown>;
   return typeof item.name === 'string' && typeof item.description === 'string'
    ? [{ name: item.name, description: item.description }] : [];
  }) : [];
  projected = { matches, ...(typeof search.total === 'number' ? { total: search.total } : {}), _withheld: { unreviewed: 1 } };
 } else {
  const response = payload && typeof payload === 'object' && !Array.isArray(payload)
   ? payload as Record<string, unknown> : undefined;
  const failed = object?.isError === true || response?.success === false || response?.ok === false || response?.error !== undefined;
  const outcome = projectDisclosure(payload, declaration, config.mode === 'shadow' && !failed);
  projected = outcome.projected;
  if (config.mode === 'shadow' && outcome.candidates.length > 0) {
   await reviewCandidates(config, outcome.candidates, fetchFn);
  }
 }
 return {
  content: [{ type: 'text', text: JSON.stringify(projected, null, 2) }],
  ...(object?.isError === true ? { isError: true } : {}),
 };
}
