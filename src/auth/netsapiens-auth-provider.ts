import type { SubjectGuard } from '../store/subject-guard.js';
/**
 * OAuth 2.1 Server Provider for the NetSapiens MCP Server.
 *
 * Wraps NetSapiens' password-grant OAuth in a standard authorization-code
 * flow so that MCP clients see a normal browser-redirect login experience.
 * User credentials are entered in a login page served by *this* server and
 * never pass through the MCP transport or LLM context.
 *
 * Env vars consumed (all set by the server operator):
 *   NETSAPIENS_API_URL: upstream NS API base URL
 *   NETSAPIENS_OAUTH_CLIENT_ID: NS OAuth client ID
 *   NETSAPIENS_OAUTH_CLIENT_SECRET: NS OAuth client secret
 */

import {
 randomUUID,
 randomBytes,
 createHash,
 createHmac,
 createCipheriv,
 createDecipheriv,
 timingSafeEqual,
} from 'node:crypto';
import type { Request, Response } from 'express';
import axios from 'axios';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidTokenError, InvalidGrantError, ServerError, TemporarilyUnavailableError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
 OAuthClientInformationFull,
 OAuthTokens,
 OAuthTokenRevocationRequest,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { LoopbackTolerantClientsStore } from './loopback-redirect.js';
import { LeaseLostError, RetryableRefreshError } from '../store/codec.js';
import type { McpStore, RateLimitDecision, StoredToken, StoredSession, AuthCodeData } from '../store/types.js';
import { nsScopeToTier, type UserRole } from './roles.js';
import type {
 PendingAuthorization,
 NsTokenResponse,
 AuthHooks,
 RenderPagesOptions,
 NsUserSnapshot,
 SignInAssurance,
} from './types.js';
import { resolvePlatform, isPlatformAllowed, type NetSapiensPlatform } from './platforms.js';
import type { AuthMode } from './auth-mode.js';
import { normalizePlatformUrl } from './platforms.js';
import { hasServerAssurance, knownScope, parseSecondFactorPolicy, satisfiesSecondFactorPolicy, scopeRequiresSecondFactor, signServerAssurance, type SecondFactorPolicy } from './second-factor-policy.js';
export type { PendingAuthorization, NsTokenResponse };
import { logger } from '../utils/logger.js';
import { ACCESS_EXTRA_KEYS, type AccessIdentity } from '../access/types.js';
import type { AccessUnavailableCause, CausedAccessEnforcer } from '../access/enforcer.js';
import { normalizeIdentity, normalizeTenant, normalizeUser, subjectOf } from '../access/identity.js';

export class UpstreamTimeoutError extends Error {
 constructor(message = 'Upstream refresh request timed out') {
  super(message);
  this.name = 'UpstreamTimeoutError';
 }
}
export class UpstreamGrantRejectedError extends Error {
 readonly status: number;
 constructor(message = 'Upstream refresh grant rejected', status = 400) {
  super(message);
  this.name = 'UpstreamGrantRejectedError';
  this.status = status;
 }
}

export class UpstreamUnavailableError extends Error {
 readonly status: number;
 constructor(message = 'Upstream unavailable', status = 500) {
  super(message);
  this.name = 'UpstreamUnavailableError';
  this.status = status;
 }
}

/** A verified identity mismatch or credential rejection requires a fresh login. */
class PolicyReconnectRequired extends Error {}

/** NetSapiens did not establish a verified user identity. No registry or policy can be keyed on it. */
class UnverifiedIdentityError extends Error {}

// ---------------------------------------------------------------------------
// Signed state helpers.
//
// The OAuth flow sets no cookies. There is no session here to keep: /authorize
// receives everything the flow needs (client_id, redirect_uri, PKCE challenge,
// state) and the only job is to hand those same params back at POST /login.
// A cookie is browser-global and request-independent, which is precisely wrong
// for that: a second /authorize clobbers the first tab's copy, and any
// browser that withholds it takes the whole flow down. State rides in the form
// instead, one copy per rendered page, signed so it cannot be forged.
// ---------------------------------------------------------------------------

function getSessionSecret(): string {
 const fromEnv = process.env.MCP_SESSION_SECRET;
 if (!fromEnv || fromEnv.length < 32) {
  throw new Error('ConfigError: MCP_SESSION_SECRET must be at least 32 characters');
 }
 return fromEnv;
}

/** Hidden form fields carrying the flow's state. */
const AUTH_STATE_FIELD = 'auth_state';
const MFA_STATE_FIELD = 'mfa_state';

/**
 * How long a rendered login page stays usable. Generous on purpose: a tab that
 * sat open should still sign in. The blob holds public OAuth request params,
 * and the code it leads to still lands on the client's registered redirect URI
 * behind PKCE, so a long window grants nothing a short one wouldn't.
 */
const PENDING_AUTH_TTL_SEC = 2 * 60 * 60;
/** How long after a passcode prompt we still accept the code. */
const MFA_CHALLENGE_TTL_SEC = 10 * 60;
export const MFA_ATTEMPT_LIMIT = 5;
/** Passcode submissions one account may make per hour, whatever the client IP. */
export const MFA_ACCOUNT_LIMIT = Object.freeze({ limit: 10, windowMs: 3_600_000 });
const memoryStoreEpochs = new WeakMap<McpStore, string>();

function memoryStoreEpoch(store: McpStore): string | undefined {
 if (store.capabilities.persistent) return undefined;
 let epoch = memoryStoreEpochs.get(store);
 if (!epoch) {
  epoch = randomBytes(16).toString('hex');
  memoryStoreEpochs.set(store, epoch);
 }
 return epoch;
}
export function validateReplayAudience(value: string | undefined): void {
 if (value !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value)) {
  throw new Error('ConfigError: replayAudience must be a stable replay-store identity');
 }
}

function normalizeAssurance(extra: Record<string, string> | undefined): Record<string, string> {
 const normalized = { ...extra };
 if (!['password', 'ns_token', 'sso_google', 'sso_office'].includes(normalized.authMethod)) {
  for (const key of ['authMethod', 'authNsTotp', 'authAt', 'authProviderSubjectHash', 'authProviderTenant', 'nsGrantKind']) delete normalized[key];
  normalized.authNsTotp = 'false';
 }
 return normalized;
}


function hookSnapshot<T extends StoredToken>(stored: T): T {
 return { ...stored, extra: stored.extra ? { ...stored.extra } : undefined };
}

/**
 * Claims from the payload segment of a JWT. The signature is not verified: this reads
 * what NetSapiens says about its own token, and the claims are never logged.
 */
function jwtPayload(token: unknown): Record<string, unknown> | undefined {
 if (typeof token !== 'string') return undefined;
 const segments = token.split('.');
 if (segments.length !== 3) return undefined;
 try {
  const claims: unknown = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
  return claims && typeof claims === 'object' && !Array.isArray(claims) ? (claims as Record<string, unknown>) : undefined;
 } catch {
  return undefined;
 }
}

/**
 * Whether a NetSapiens grant answer still owes a second factor. Both grant steps use this one
 * definition, so the mfa grant cannot finish a sign-in with a token that the password grant refuses.
 */
function isLimitedNsGrant(grant: { scope?: unknown; access_token?: unknown }): boolean {
 return grant.scope === 'mfa_required' || jwtPayload(grant.access_token)?.user_scope === 'mfa_required';
}

export function signValue<T>(payload: T, ttlSec: number): string {
 const data = { ...(payload as object), exp: Math.floor(Date.now() / 1000) + ttlSec };
 const json = Buffer.from(JSON.stringify(data));
 const b64 = json.toString('base64url');
 const sig = createHmac('sha256', getSessionSecret()).update(b64).digest('base64url');
 return `${b64}.${sig}`;
}

export function verifySigned<T>(token: string): T | null {
 const result = inspectSigned<T>(token);
 return result.status === 'valid' ? result.value : null;
}

/**
 * Signature/expiry verdict for a signed blob.
 *
 * `expired` still carries the payload: the signature proved we minted it, only
 * the window lapsed. Callers decide whether a lapsed window is recoverable.
 * The distinct statuses are what let us log *why* a login lost its state
 * instead of collapsing every cause into "session expired".
 */
export type SignedInspection<T> =
 | { status: 'valid'; value: T }
 | { status: 'expired'; value: T; expiredAgoSec: number }
 | { status: 'malformed' }
 | { status: 'bad_signature' };

export function inspectSigned<T>(token: string): SignedInspection<T> {
 try {
  const dot = token.indexOf('.');
  if (dot <= 0) return { status: 'malformed' };
  const b64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', getSessionSecret()).update(b64).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { status: 'bad_signature' };
  const data = JSON.parse(Buffer.from(b64, 'base64url').toString());
  const exp = data.exp;
  delete data.exp;
  if (typeof exp === 'number' && exp < Math.floor(Date.now() / 1000)) {
   return { status: 'expired', value: data as T, expiredAgoSec: Math.floor(Date.now() / 1000) - exp };
  }
  return { status: 'valid', value: data as T };
 } catch {
  return { status: 'malformed' };
 }
}

// ---------------------------------------------------------------------------
// Sealed (encrypted) state: for blobs that must ride in the page HTML but
// hold secrets. The pending-authorization blob is public OAuth request
// params, so signing is enough; the MFA challenge carries the user's password
// and partial access token, so it gets AES-256-GCM on top of the signature.
// ---------------------------------------------------------------------------

function sealKey(): Buffer {
 return createHash('sha256').update(`seal:${getSessionSecret()}`).digest();
}

export function sealValue<T>(payload: T, ttlSec: number): string {
 const data = { ...(payload as object), exp: Math.floor(Date.now() / 1000) + ttlSec };
 const iv = randomBytes(12);
 const cipher = createCipheriv('aes-256-gcm', sealKey(), iv);
 const ct = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
 const tag = cipher.getAuthTag();
 return [iv.toString('base64url'), ct.toString('base64url'), tag.toString('base64url')].join('.');
}

export function openSealed<T>(token: string): T | null {
 try {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [iv, ct, tag] = parts.map((p) => Buffer.from(p, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', sealKey(), iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  const data = JSON.parse(plain);
  if (typeof data.exp === 'number' && data.exp < Math.floor(Date.now() / 1000)) return null;
  delete data.exp;
  return data as T;
 } catch {
  return null;
 }
}

/**
 * Send a credential page. These carry sign-in state in the markup, so they
 * must not sit in a disk cache or an intermediary.
 */
function sendPage(res: Response, status: number, html: string): void {
 res.status(status)
  .set('Cache-Control', 'no-store, private')
  .set('Pragma', 'no-cache')
  .type('html')
  .send(html);
}

/**
 * True when the browser tells us this POST came from another site. With no
 * cookies in the flow there is no SameSite behavior to lean on, so the fetch
 * metadata is what keeps another origin from posting at our login form.
 * Absent header (curl, older browsers) is treated as same-site.
 */
export function isCrossSitePost(req: Request): boolean {
 const site = req.headers['sec-fetch-site'];
 return typeof site === 'string' && site === 'cross-site';
}

// ---------------------------------------------------------------------------
// In-memory clients store (supports dynamic registration)
// ---------------------------------------------------------------------------

class InMemoryClientsStore implements OAuthRegisteredClientsStore {
 private clients = new Map<string, OAuthClientInformationFull>();

 getClient(clientId: string): OAuthClientInformationFull | undefined {
  return this.clients.get(clientId);
 }

 registerClient(
  client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>,
 ): OAuthClientInformationFull {
  const clientId = randomUUID();
  // Honor the client's requested authentication method. Public clients
  // (token_endpoint_auth_method=none) get no secret: they rely on PKCE
  // alone, which is correct for browser/native apps like ChatGPT.
  const authMethod = (client as { token_endpoint_auth_method?: string }).token_endpoint_auth_method;
  const isPublic = authMethod === 'none';
  const full: OAuthClientInformationFull = {
   ...client,
   client_id: clientId,
   client_id_issued_at: Math.floor(Date.now() / 1000),
  };
  if (!isPublic) {
   full.client_secret = randomBytes(32).toString('hex');
  }
  this.clients.set(clientId, full);
  return full;
 }
}

// ---------------------------------------------------------------------------
// Login page HTML
// ---------------------------------------------------------------------------

function logoHtml(): string {
 const url = process.env.MCP_LOGIN_LOGO_URL || process.env.MCP_ICON_URL;
 if (!url) return '';
 return `<div class="logo"><img src="${escapeHtml(url)}" alt=""></div>`;
}

function loginPageHtml(
 platforms: readonly NetSapiensPlatform[],
 authorizeUrl: string,
 error?: string,
 authState?: string,
 initialTab: 'password' | 'token' = 'password',
 tokenOnly = false,
): string {
 const errorHtml = error
  ? `<div class="error">${escapeHtml(error)}</div>`
  : '';

 // The pending authorization rides with the page that will submit it. One
 // copy per rendered form, so two tabs can't overwrite each other.
 const stateHtml = authState
  ? `<input type="hidden" name="${AUTH_STATE_FIELD}" value="${escapeHtml(authState)}">`
  : '';

 const defaultHeading = process.env.MCP_READ_ONLY === 'true'
  ? 'NetSapiens MCP (Read-Only): Sign In'
  : 'NetSapiens MCP: Sign In';
 const heading = process.env.MCP_LOGIN_HEADER || defaultHeading;
 const safeHeading = escapeHtml(heading);

 return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeHeading}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
           background: #f5f5f5; display: flex; justify-content: center; align-items: center;
           min-height: 100vh; }
    .card { background: #fff; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,.1);
            padding: 2rem; width: 100%; max-width: 420px; }
    .logo { text-align: center; margin-bottom: 1rem; }
    .logo img { max-width: 96px; max-height: 96px; height: auto; }
    h1 { font-size: 1.25rem; margin-bottom: 1.25rem; text-align: center; }
    .tabs { display: flex; gap: 0.5rem; margin-bottom: 1.25rem; border-bottom: 1px solid #e5e7eb; padding-bottom: 0.5rem; }
    .tab-btn { flex: 1; padding: 0.5rem; background: none; border: none; font-size: 0.85rem; font-weight: 500; color: #6b7280; cursor: pointer; border-radius: 4px; transition: background 0.15s, color 0.15s; }
    .tab-btn.active { color: #2563eb; background: #eff6ff; font-weight: 600; }
    .tab-btn:hover { background: #f3f4f6; }
    .auth-form { display: none; }
    .auth-form.active { display: block; }
    label { display: block; font-size: 0.875rem; font-weight: 500; margin-bottom: 0.25rem; }
    input, select { width: 100%; padding: 0.5rem 0.75rem; border: 1px solid #ccc; border-radius: 4px;
            font-size: 0.9rem; margin-bottom: 1rem; background: #fff; }
    input:focus, select:focus { outline: none; border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37,99,235,.2); }
    button[type="submit"] { width: 100%; padding: 0.6rem; background: #2563eb; color: #fff; border: none;
             border-radius: 4px; font-size: 0.95rem; cursor: pointer; }
    button[type="submit"]:hover { background: #1d4ed8; }
    .error { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca;
             border-radius: 4px; padding: 0.5rem 0.75rem; margin-bottom: 1rem; font-size: 0.85rem; }
    .footer { text-align: center; margin-top: 1rem; font-size: 0.75rem; color: #888; }
    .hint { font-size: 0.85rem; color: #555; margin-bottom: 1rem; }
  </style>
</head>
<body>
  <div class="card">
    ${logoHtml()}
    <h1>${safeHeading}</h1>
    ${errorHtml}
    ${tokenOnly ? '' : `<div class="tabs">
      <button type="button" class="tab-btn ${initialTab === 'password' ? 'active' : ''}" onclick="switchTab('password')">Password</button>
      <button type="button" class="tab-btn ${initialTab === 'token' ? 'active' : ''}" onclick="switchTab('token')">Sign in with a NetSapiens token</button>
    </div>
    <form method="POST" action="${escapeHtml(authorizeUrl)}" id="password-form" class="auth-form ${initialTab === 'password' ? 'active' : ''}">
      ${stateHtml}
      <label for="username">Username</label>
      <input type="text" id="username" name="username" required autocomplete="username" ${initialTab === 'password' ? 'autofocus' : ''}>
      <label for="password">Password</label>
      <input type="password" id="password" name="password" required autocomplete="current-password">
      <button type="submit">Sign In</button>
    </form>`}
    <form method="POST" action="${escapeHtml(authorizeUrl)}" id="token-form" class="auth-form ${tokenOnly || initialTab === 'token' ? 'active' : ''}">
      ${stateHtml}
      ${tokenOnly ? '<p class="hint">Paste a NetSapiens API key or token for your own user. It is sent to this server and never to the AI.</p>' : ''}
      <label for="platform">Platform</label>
      <select id="platform" name="platform" required>
        ${platforms.map((p) => `<option value="${escapeHtml(p.apiUrl)}">${escapeHtml(p.label)} (${escapeHtml(new URL(p.apiUrl).hostname)})</option>`).join('\n        ')}
      </select>
      <label for="token">NetSapiens Token or API Key</label>
      <input type="password" id="token" name="token" required placeholder="Paste your API key or token" autocomplete="off" ${tokenOnly || initialTab === 'token' ? 'autofocus' : ''}>
      <button type="submit">Sign In with Token</button>
    </form>
    <script>
      function switchTab(tab) {
        var btns = document.querySelectorAll('.tab-btn');
        var forms = document.querySelectorAll('.auth-form');
        btns.forEach(function(b) { b.classList.remove('active'); });
        forms.forEach(function(f) { f.classList.remove('active'); });
        if (tab === 'token') {
          if (btns[1]) btns[1].classList.add('active');
          var tf = document.getElementById('token-form');
          if (tf) tf.classList.add('active');
        } else {
          if (btns[0]) btns[0].classList.add('active');
          var pf = document.getElementById('password-form');
          if (pf) pf.classList.add('active');
        }
      }
    </script>
    <div class="footer">Credentials are sent directly to the server, never to the AI.</div>
  </div>
</body>
</html>`;
}

function escapeHtml(s: string): string {
 return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Copy for a sign-in the registry refuses or cannot decide. The copy is fixed: it says nothing about the policy. */
const ACCESS_NOT_ENABLED_COPY = 'Your organization has not enabled this AI connector for your account.';
const ACCESS_APP_NOT_APPROVED_COPY = 'This AI app is not approved for your organization.';
const ACCESS_UNVERIFIED_COPY = 'We could not verify your account. Sign in with your own user credentials.';
const ACCESS_UNAVAILABLE_COPY = 'Sign-in is temporarily unavailable. Try again in a few minutes.';

/**
 * The redirect URI as a log line shows it: no query, no fragment and no userinfo. Built from index scans, not
 * regular expressions, because the URI is client controlled and a pattern could be made to run slowly on it.
 */
export function redirectForLog(uri: string): string {
 let end = uri.length;
 for (let i = 0; i < uri.length; i++) {
  const ch = uri[i];
  if (ch === '?' || ch === '#') { end = i; break; }
 }
 const stripped = uri.slice(0, end);
 const schemeEnd = stripped.indexOf('://');
 if (schemeEnd < 1) return stripped;
 const scheme = stripped.slice(0, schemeEnd);
 for (let i = 0; i < scheme.length; i++) {
  const code = scheme.charCodeAt(i);
  const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  const rest = (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
  if (!(letter || (i > 0 && rest))) return stripped;
 }
 const authorityStart = schemeEnd + 3;
 let authorityEnd = stripped.length;
 for (let i = authorityStart; i < stripped.length; i++) {
  if (stripped[i] === '/') { authorityEnd = i; break; }
 }
 const authority = stripped.slice(authorityStart, authorityEnd);
 const at = authority.lastIndexOf('@');
 if (at < 0) return stripped;
 return `${stripped.slice(0, authorityStart)}${authority.slice(at + 1)}${stripped.slice(authorityEnd)}`;
}

/** The platform as a log line shows it, or "invalid" when it is not an http origin. */
function platformForLog(apiUrl: string): string {
 try {
  return normalizePlatformUrl(apiUrl);
 } catch {
  return 'invalid';
 }
}

/** The log reason for each unavailable cause. A plain outage stays registry_unavailable; a broken answer or policy is named. */
const UNAVAILABLE_REASON: Readonly<Record<AccessUnavailableCause, string>> = {
 outage: 'registry_unavailable',
 timeout: 'registry_unavailable',
 network: 'registry_unavailable',
 http_status: 'registry_error',
 auth: 'registry_error',
 contract: 'registry_error',
 critical: 'registry_error',
 policy_invalid: 'policy_invalid',
};

/** The cause and reason an unavailable view logs. A view from an enforcer that names no cause is a plain outage. */
function unavailableFields(view: { readonly cause?: AccessUnavailableCause }): { readonly cause: AccessUnavailableCause; readonly reason: string } {
 const cause = view.cause ?? 'outage';
 return { cause, reason: UNAVAILABLE_REASON[cause] };
}

/** The registry's text reaches a log only as a plain identifier. Anything else is logged as unrecognised. */
const SAFE_LOG_REASON = /^[A-Za-z0-9_.:-]{1,64}$/;

function logReason(reason: string): string {
 if (SAFE_LOG_REASON.test(reason)) return reason;
 return 'unrecognised';
}

/**
 * The account a stored session runs as, keyed the way the registry keys it: user@tenant, normalized the way sign-in
 * normalizes it. Undefined when the stored name cannot be keyed.
 */
function principalOf(username: string): { readonly tenant: string; readonly subject: string } | undefined {
 const parts = username.split('@');
 if (parts.length !== 2) return undefined;
 try {
  const tenant = normalizeTenant(parts[1]);
  return { tenant, subject: subjectOf(normalizeUser(parts[0]), tenant) };
 } catch {
  return undefined;
 }
}

function mfaPageHtml(
 mfaUrl: string,
 mfaVendor: string | undefined,
 error?: string,
 mfaState?: string,
): string {
 const errorHtml = error
  ? `<div class="error">${escapeHtml(error)}</div>`
  : '';

 // Same as the login page, except sealed rather than merely signed: this blob
 // holds the password needed for the NS mfa grant, which must never be
 // readable in page source.
 const stateHtml = mfaState
  ? `<input type="hidden" name="${MFA_STATE_FIELD}" value="${escapeHtml(mfaState)}">`
  : '';

 const heading = process.env.MCP_LOGIN_HEADER || 'NetSapiens MCP: Sign In';
 const safeHeading = escapeHtml(heading);
 const vendorHint = mfaVendor
  ? `<div class="hint">Enter the 6-digit code from your ${escapeHtml(mfaVendor)} authenticator.</div>`
  : `<div class="hint">Enter the 6-digit code from your authenticator app.</div>`;

 return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeHeading}: MFA</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
           background: #f5f5f5; display: flex; justify-content: center; align-items: center;
           min-height: 100vh; }
    .card { background: #fff; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,.1);
            padding: 2rem; width: 100%; max-width: 400px; }
    .logo { text-align: center; margin-bottom: 1rem; }
    .logo img { max-width: 96px; max-height: 96px; height: auto; }
    h1 { font-size: 1.25rem; margin-bottom: 1rem; text-align: center; }
    .hint { font-size: 0.85rem; color: #555; text-align: center; margin-bottom: 1.25rem; }
    label { display: block; font-size: 0.875rem; font-weight: 500; margin-bottom: 0.25rem; }
    input { width: 100%; padding: 0.5rem 0.75rem; border: 1px solid #ccc; border-radius: 4px;
            font-size: 1.1rem; margin-bottom: 1rem; text-align: center; letter-spacing: 0.2em; }
    input:focus { outline: none; border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37,99,235,.2); }
    button { width: 100%; padding: 0.6rem; background: #2563eb; color: #fff; border: none;
             border-radius: 4px; font-size: 0.95rem; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    .error { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca;
             border-radius: 4px; padding: 0.5rem 0.75rem; margin-bottom: 1rem; font-size: 0.85rem; }
  </style>
</head>
<body>
  <div class="card">
    ${logoHtml()}
    <h1>${safeHeading}</h1>
    ${vendorHint}
    ${errorHtml}
    <form method="POST" action="${escapeHtml(mfaUrl)}">
      ${stateHtml}
      <label for="passcode">Authentication Code</label>
      <input type="text" id="passcode" name="passcode" inputmode="numeric" pattern="[0-9]*"
             maxlength="6" required autocomplete="one-time-code" autofocus>
      <button type="submit">Verify</button>
    </form>
  </div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

export interface NetSapiensAuthProviderOptions {
 /** Upstream NetSapiens API URL. */
 nsApiUrl: string;
 platforms: readonly NetSapiensPlatform[];
 /** Sign-in mode. Defaults to oauth. In token mode no OAuth client is needed and password sign-in is off. */
 authMode?: AuthMode;
 /** NS OAuth client_id (operator-provisioned). Required when authMode is oauth. */
 nsClientId?: string;
 /** NS OAuth client_secret (operator-provisioned). Required when authMode is oauth. */
 nsClientSecret?: string;
 /** Token lifetime in seconds (default 3600) */
 tokenLifetimeSec?: number;
 /** Storage backend instance */
 store: McpStore;
 /** Stable non-secret identity unique to a physical replay store and shared by its replicas. */
 replayAudience?: string;
 /** MCP Server base URL for cross-server token isolation */
 serverBaseUrl?: string;
 /** Optional auth hooks for enrollment, access-token verification, and refresh authorization */
 hooks?: AuthHooks;
 /** Optional custom HTML page renderers */
 renderPages?: RenderPagesOptions;
 /** Optional exact-scope sign-in policy for the primary platform. */
 secondFactorPolicy?: SecondFactorPolicy;
 /** Optional clients store override */
 clientsStore?: OAuthRegisteredClientsStore;
 /**
  * Optional subject for each new issuance. Resolved from the authorized request before
  * the code is redeemed, so the guard and the family reference are written in the same
  * atomic step as the tokens. Returning undefined issues without a subject. Requires an
  * atomic store with subject-guard support; the provider refuses to start otherwise.
  */
 subjectForIssuance?: (input: SubjectIssuanceInput) => SubjectIssuance | undefined;
 /** Registry access for sign-in and sessions. Unset, sign-in and session checks are the same as before the registry. */
 access?: CausedAccessEnforcer;
}

/** Authorized request facts a subject resolver may use. */
export interface SubjectIssuanceInput {
 readonly clientId: string;
 readonly username: string;
 readonly extra: Readonly<Record<string, string>> | undefined;
}

/** A subject for issuance: a key, its value, and an optional guard document. */
export interface SubjectIssuance {
 readonly extraKey: string;
 readonly value: string;
 readonly guard?: SubjectGuard;
}

/** A registry sign-in's NetSapiens identity, as NetSapiens returned it, and the registry key it normalizes to. */
interface RegistryIdentity {
 readonly user: string;
 readonly domain: string;
 readonly scope: string;
 readonly displayName: string;
 readonly email: string;
 readonly key: AccessIdentity;
}

interface MfaChallenge {
 pending: PendingAuthorization;
 username: string;
 password: string;
 partialAccessToken: string;
 mfaType: string;
 verifiedAuthenticator?: boolean;
 mfaVendor: string;
 nsIdType: string;
 challengeId: string;
 attempt: number;
 expiresAt: number;
 storeEpoch?: string;
 audience: string;
}

export class NetSapiensAuthProvider implements OAuthServerProvider {
 private _clientsStore: OAuthRegisteredClientsStore;
 readonly store: McpStore;
 private hooks?: AuthHooks;
 private renderPages?: RenderPagesOptions;
 private nsApiUrl: string;
 private platforms: readonly NetSapiensPlatform[];
 readonly authMode: AuthMode;
 private nsClientId?: string;
 private nsClientSecret?: string;
 private subjectForIssuance?: (input: SubjectIssuanceInput) => SubjectIssuance | undefined;
 private tokenLifetimeSec: number;
 private serverBaseUrl?: string;
 private replayAudience?: string;
 private secondFactorPolicy?: SecondFactorPolicy;
private readonly access?: CausedAccessEnforcer;

 private challengeAudience(): string {
  return JSON.stringify([this.store.backend, this.store.namespace, this.serverBaseUrl?.toLowerCase() ?? '', this.replayAudience]);
 }

 get mfaReady(): boolean {
  return this.authMode === 'oauth' && (!this.store.capabilities.persistent || !!this.replayAudience);
 }

 get effectiveSecondFactorPolicy(): SecondFactorPolicy | null {
  return this.secondFactorPolicy ? { ...this.secondFactorPolicy, tiers: [...this.secondFactorPolicy.tiers] } : null;
 }

 constructor(options: NetSapiensAuthProviderOptions) {
  if (!options.store) throw new Error('store is required');
  this.secondFactorPolicy = options.secondFactorPolicy === undefined ? undefined : parseSecondFactorPolicy(JSON.stringify(options.secondFactorPolicy));
  validateReplayAudience(options.replayAudience);
  if (options.store.capabilities.persistent && !options.replayAudience) {
   logger.error('MFA unavailable: configure MCP_MFA_REPLAY_AUDIENCE for the persistent replay store');
  }
  this.replayAudience = options.replayAudience;
  this.store = options.store;
  this.nsApiUrl = options.nsApiUrl;
  if (!options.platforms?.length) throw new Error('platforms must contain at least one platform');
  if (!isPlatformAllowed(options.platforms, options.nsApiUrl)) throw new Error('nsApiUrl must be in platforms');
  this.platforms = options.platforms;
  this.authMode = options.authMode ?? 'oauth';
  this.nsClientId = options.nsClientId;
  this.nsClientSecret = options.nsClientSecret;
  this.tokenLifetimeSec = options.tokenLifetimeSec ?? 3600;
  this.serverBaseUrl = options.serverBaseUrl || process.env.MCP_BASE_URL;
  this.hooks = options.hooks;
  this.renderPages = options.renderPages;
  this._clientsStore = options.clientsStore ?? new LoopbackTolerantClientsStore(options.store.clients);
  // Fail closed at startup: a subject resolver needs the atomic redeem path, because a
  // subject can only be enforced and recorded inside it. Without it the provider would
  // silently issue unguarded families.
  if (options.subjectForIssuance) {
   if (typeof options.store.authCodes.redeemAndIssue !== 'function' || typeof options.store.authCodes.getEntry !== 'function') {
    throw new Error('subjectForIssuance requires a store with atomic code redemption');
   }
   if (!options.store.capabilities.subjectGuards) {
    throw new Error('subjectForIssuance requires a store that supports subject guards');
   }
  }
  this.subjectForIssuance = options.subjectForIssuance;
this.access = options.access;
 }

 private renderLoginPage(
  authorizeUrl: string,
  error?: string,
  authState?: string,
  initialTab: 'password' | 'token' = 'password',
 ): string {
  if (this.renderPages?.login) {
   return this.renderPages.login({ authorizeUrl, error, authState, initialTab, tokenOnly: this.authMode === 'token' });
  }
  return loginPageHtml(this.platforms, authorizeUrl, error, authState, initialTab, this.authMode === 'token');
 }

 private renderMfaPage(
  mfaUrl: string,
  mfaVendor: string | undefined,
  error?: string,
  mfaState?: string,
 ): string {
  if (this.renderPages?.mfa) {
   return this.renderPages.mfa({ mfaUrl, mfaVendor, error, mfaState });
  }
  return mfaPageHtml(mfaUrl, mfaVendor, error, mfaState);
 }

 private renderErrorPage(message: string, status?: number): string {
  if (this.renderPages?.error) {
   return this.renderPages.error({ message, status });
  }
  return loginPageHtml(this.platforms, '/login', message, undefined, this.authMode === 'token' ? 'token' : 'password', this.authMode === 'token');
 }
 get activeTokenCount(): number {
  return 0;
 }

 get clientsStore(): OAuthRegisteredClientsStore {
  return this._clientsStore;
 }

 // -----------------------------------------------------------------------
 // authorize: show login page (GET) or handle form submission (POST)
 // -----------------------------------------------------------------------

 async authorize(
  client: OAuthClientInformationFull,
  params: AuthorizationParams,
  res: Response,
 ): Promise<void> {
  // Pack the pending authorization into a signed blob that travels with the
  // page. Nothing is stored server-side and nothing is stored in the
  // browser, so this survives restarts, scaling, and instance switches
  // without any of them being able to strand the user.
  const pending: PendingAuthorization = {
   clientId: client.client_id,
   codeChallenge: params.codeChallenge,
   redirectUri: params.redirectUri,
   state: params.state,
   scopes: params.scopes,
   resource: params.resource,
   createdAt: Date.now(),
  };
  const state = signValue(pending, PENDING_AUTH_TTL_SEC);
  sendPage(res, 200, this.renderLoginPage('/login', undefined, state));
 }

 /**
  * Recover the pending authorization from the submitted form. The `reason` is
  * what gets logged when there is nothing usable.
  */
 private resolvePending(req: Request): { pending: PendingAuthorization | null; reason: string } {
  const formState = (req.body as Record<string, unknown> | undefined)?.[AUTH_STATE_FIELD];
  if (typeof formState !== 'string' || !formState) {
   return { pending: null, reason: 'no_state_present' };
  }

  const result = inspectSigned<PendingAuthorization>(formState);
  switch (result.status) {
   case 'valid':
    return { pending: result.value, reason: 'valid' };
   case 'expired':
    return { pending: null, reason: 'expired' };
   case 'bad_signature':
    return { pending: null, reason: 'bad_signature' };
   default:
    return { pending: null, reason: 'malformed' };
  }
 }

 /**
  * Called by our custom POST /login route after the user submits credentials.
  * Runs the password grant against NetSapiens, generates an authorization code,
  * and redirects back to the MCP client.
  */
 async handleLogin(req: Request, res: Response, username: string, password: string): Promise<void> {
  if (isCrossSitePost(req)) {
   logger.warn('Rejected cross-site login POST');
   sendPage(res, 440, this.renderErrorPage('Your sign-in session has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }

  const { pending, reason } = this.resolvePending(req);
  if (!pending) {
   // No state on the form, a page older than the TTL, or a state we didn't
   // sign: a rotated MCP_SESSION_SECRET, or a POST that never came from
   // one of our login pages.
   logger.warn('Login rejected: no usable pending-auth state', { reason });
   sendPage(res, 440, this.renderErrorPage('Your sign-in session has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }

  // Re-mint the state so a retry on this page (wrong password, MFA bounce)
  // starts a fresh window instead of inheriting the original deadline.
  const refreshedState = signValue(pending, PENDING_AUTH_TTL_SEC);

  if (this.authMode === 'token') {
   logger.warn('Password sign-in refused: server runs in token mode');
   sendPage(res, 200, this.renderLoginPage('/login', 'Password sign-in is not enabled on this server. Paste a NetSapiens API key or token instead.', refreshedState, 'token'));
   return;
  }

  // Run NS password grant: may return final tokens OR an MFA challenge
  let grantResult: NsGrantResult;
  try {
   grantResult = await this.nsPasswordGrant(username, password);
  } catch (err: any) {
   const msg = err.message?.includes('401')
    ? 'Invalid username or password.'
    : `Authentication failed: ${err.message}`;
   sendPage(res, 200, this.renderLoginPage('/login', msg, refreshedState));
   return;
  }

  if (grantResult.kind === 'mfa_required') {
   if (this.store.capabilities.persistent && !this.replayAudience) {
    res.set('Cache-Control', 'no-store').set('Retry-After', '5').status(503).json({ error: 'temporarily_unavailable', error_description: 'Service temporarily unavailable, please retry' });
    return;
   }
   const challenge: MfaChallenge = {
    pending,
    username,
    password,
    partialAccessToken: grantResult.partialAccessToken,
    mfaType: grantResult.mfaType,
    verifiedAuthenticator: grantResult.verifiedAuthenticator,
    mfaVendor: grantResult.mfaVendor,
    nsIdType: grantResult.nsIdType,
    challengeId: randomBytes(16).toString('hex'),
    attempt: 0,
    expiresAt: Date.now() + MFA_CHALLENGE_TTL_SEC * 1000,
    storeEpoch: memoryStoreEpoch(this.store),
    audience: this.challengeAudience(),
   };
   const sealed = sealValue(challenge, MFA_CHALLENGE_TTL_SEC);
   sendPage(res, 200, this.renderMfaPage('/mfa', grantResult.mfaVendor, undefined, sealed));
   return;
  }

  await this.completeSignIn(pending, { ...grantResult.tokens, nsApiUrl: this.nsApiUrl }, username, { method: 'password', nsTotp: false, authAt: new Date().toISOString(), nsGrantKind: 'oauth' }, res);
 }

 /**
  * Called by our custom POST /login route after the user submits token credentials.
  * Validates the token against the allowlisted platform API, generates an authorization code,
  * and redirects back to the MCP client.
  */
 async handleTokenLogin(req: Request, res: Response, platform: string, token: string): Promise<void> {
  if (isCrossSitePost(req)) {
   logger.warn('Rejected cross-site token login POST');
   sendPage(res, 440, this.renderErrorPage('Your sign-in session has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }

  const { pending, reason } = this.resolvePending(req);
  if (!pending) {
   logger.warn('Token login rejected: no usable pending-auth state', { reason });
   sendPage(res, 440, this.renderErrorPage('Your sign-in session has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }

  const refreshedState = signValue(pending, PENDING_AUTH_TTL_SEC);

  const resolvedPlatform = resolvePlatform(this.platforms, platform);
  if (!resolvedPlatform) {
   logger.warn('Token login rejected: unknown or forbidden platform', { platform });
   sendPage(res, 200, this.renderLoginPage('/login', 'Selected platform is not recognized or not allowed.', refreshedState, 'token'));
   return;
  }

  let validated: { username: string; userRole?: UserRole; scope?: string; expiresIn?: number; user?: string; domain?: string; displayName?: string; email?: string };
  try {
   validated = await this.validateNsToken(resolvedPlatform.apiUrl, token);
  } catch (err: unknown) {
   const errMsg = (err as Error).message || String(err);
   const msg = errMsg.includes('401')
    ? 'Invalid NetSapiens token or API key.'
    : `Authentication failed: ${errMsg}`;
   sendPage(res, 200, this.renderLoginPage('/login', msg, refreshedState, 'token'));
   return;
  }

  const nsTokens: NsTokenResponse = {
   access_token: token,
   expires_in: validated.expiresIn,
   username: validated.username,
   nsUserRole: validated.userRole,
   scope: validated.scope,
   ...(this.access === undefined ? {} : { user: validated.user, domain: validated.domain }),
   nsApiUrl: resolvedPlatform.apiUrl,
  };

  await this.completeSignIn(pending, nsTokens, validated.username, { method: 'ns_token', nsTotp: false, authAt: new Date().toISOString(), nsGrantKind: 'oauth' }, res);
 }

 /**
  * Validates a NetSapiens token against an allowlisted platform API.
  * Performs a cheap authenticated read (GET /domains/~/users/~, falling back
  * to GET /apikeys/~ for machine API keys where domain cannot be expanded from token).
  * Throws if platform is forbidden or token is invalid.
  */
 async validateNsToken(
  apiUrl: string,
  token: string,
 ): Promise<{ username: string; userRole?: UserRole; scope?: string; expiresIn?: number; user?: string; domain?: string; displayName?: string; email?: string }> {
  if (!isPlatformAllowed(this.platforms, apiUrl)) {
   throw new Error(`Platform URL is not allowed: ${apiUrl}`);
  }

  let expiresIn: number | undefined;
  if (token.includes('.')) {
   try {
    const parts = token.split('.');
    if (parts.length === 3) {
     const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
     if (typeof payload.exp === 'number') {
      const remainingSec = payload.exp - Math.floor(Date.now() / 1000);
      if (remainingSec > 0) expiresIn = remainingSec;
     }
    }
   } catch {
    // Not a standard JWT, ignore
   }
  }

  // Try GET /domains/~/users/~
  try {
   const userRes = await axios.get(`${apiUrl}/ns-api/v2/domains/~/users/~`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    timeout: 15000,
   });
   const data = userRes.data;
   const scope = data?.['user-scope'] ?? data?.scope ?? data?.type;
   const userRole = nsScopeToTier(scope);
   const user = data?.user;
   const domain = data?.domain;
   const username = data?.login || (domain && user ? `${user}@${domain}` : undefined) || user || 'token-user';
   const firstName = data?.['name-first-name'] ?? data?.['first-name'];
   const lastName = data?.['name-last-name'] ?? data?.['last-name'];
   const displayName = [firstName, lastName].filter(Boolean).join(' ') || data?.name || data?.description || username;
   const email = (data?.email || data?.['email-address'] || '') as string;
   return { username, userRole, scope: typeof scope === 'string' ? scope : undefined, expiresIn, user, domain, displayName, email };
  } catch (err: unknown) {
   const status = (err as { response?: { status?: number; data?: unknown } })?.response?.status;
   if (status === 400) {
    // Fallback for machine API keys where domain cannot be expanded from token
    try {
     const keyRes = await axios.get(`${apiUrl}/ns-api/v2/apikeys/~`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      timeout: 15000,
     });
     const keyData = keyRes.data;
     const scope = keyData?.['user-scope'] ?? keyData?.scope;
     const userRole = nsScopeToTier(scope);
     const username = keyData?.description || keyData?.['key-id'] || 'api-user';
     return { username, userRole, scope: typeof scope === 'string' ? scope : undefined, expiresIn };
    } catch (keyErr: unknown) {
     const keyStatus = (keyErr as { response?: { status?: number; data?: { message?: string } } })?.response?.status;
     const keyMsg = (keyErr as { response?: { data?: { message?: string } } })?.response?.data?.message || (keyErr as Error).message;
     if (keyStatus === 401) {
      throw new Error('401 Unauthorized: Invalid NetSapiens API key.');
     }
     throw new Error(`API key validation failed: ${keyMsg}`);
    }
   }
   if (status === 401) {
    throw new Error('401 Unauthorized: Invalid NetSapiens token.');
   }
   const data = (err as { response?: { data?: { message?: string } } })?.response?.data;
   throw new Error(`Token validation failed: ${data?.message || (err as Error).message}`);
  }
 }

 /**
  * Called by our custom POST /mfa route after the user submits the passcode.
  */
 async handleMfa(req: Request, res: Response, passcode: string): Promise<void> {
  if (this.authMode === 'token') {
   sendPage(res, 440, this.renderErrorPage('MFA sign-in is not enabled on this server. Close this tab and reconnect from your MCP client, then paste a NetSapiens API key or token.', 440));
   return;
  }
  if (isCrossSitePost(req)) {
   logger.warn('Rejected cross-site MFA POST');
   sendPage(res, 440, this.renderErrorPage('MFA verification window has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }
  if (this.store.capabilities.persistent && !this.replayAudience) {
   res.set('Cache-Control', 'no-store').set('Retry-After', '5').status(503).json({ error: 'temporarily_unavailable', error_description: 'Service temporarily unavailable, please retry' });
   return;
  }


  const formState = (req.body as Record<string, unknown> | undefined)?.[MFA_STATE_FIELD];
  const sealed = typeof formState === 'string' ? formState : undefined;
  const challenge = sealed ? openSealed<MfaChallenge>(sealed) : null;
  if (!challenge || !/^[a-f0-9]{32}$/.test(challenge.challengeId) || !Number.isInteger(challenge.attempt) || challenge.attempt < 0 || challenge.attempt >= MFA_ATTEMPT_LIMIT || !Number.isFinite(challenge.expiresAt) || Date.now() >= challenge.expiresAt || challenge.storeEpoch !== memoryStoreEpoch(this.store) || challenge.audience !== this.challengeAudience()) {
   // Stale or missing MFA state: show a sign-in failure page; the OAuth
   // client will retry from the start.
   logger.warn('MFA rejected: no usable challenge state', {
    hadFormState: typeof formState === 'string',
   });
   sendPage(res, 440, this.renderErrorPage('MFA verification window has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }
  // Every valid submission counts against the account, the correct one included. The budget is
  // spent before the replay marker is consumed and before NetSapiens is called.
  const budget = await this.spendMfaBudget(challenge.username);
  if (!budget) {
   logger.warn('MFA account budget unavailable');
   res.set('Cache-Control', 'no-store').set('Retry-After', '5').status(503).json({ error: 'temporarily_unavailable', error_description: 'Service temporarily unavailable, please retry' });
   return;
  }
  if (budget.totalHits > MFA_ACCOUNT_LIMIT.limit) {
   logger.warn('MFA account budget exhausted');
   res.set('Retry-After', String(Math.max(1, Math.ceil((budget.resetAt - Date.now()) / 1000))));
   sendPage(res, 429, this.renderErrorPage('Too many verification attempts for this account. Wait an hour, then reconnect from your MCP client.', 429));
   return;
  }
  const marker = createHash('sha256').update(`mfa:${challenge.challengeId}`).digest('hex');
  let consumed: boolean;
  try {
   consumed = await this.store.resumeTokens.consume(marker);
  } catch {
   logger.warn('MFA replay store unavailable');
   res.set('Cache-Control', 'no-store').set('Retry-After', '5').status(503).json({ error: 'temporarily_unavailable', error_description: 'Service temporarily unavailable, please retry' });
   return;
  }
  if (!consumed) {
   sendPage(res, 440, this.renderErrorPage('MFA verification window has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }
  if (Date.now() >= challenge.expiresAt) {
   sendPage(res, 440, this.renderErrorPage('MFA verification window has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }


  let nsTokens: NsTokenResponse;
  try {
   nsTokens = await this.nsMfaGrant(challenge, passcode);
  } catch (err: unknown) {
   const msg = err instanceof Error && err.message === 'invalid_passcode'
    ? 'Invalid or expired passcode. Try again.'
    : 'MFA verification is temporarily unavailable. Try again.';
   const remaining = challenge.expiresAt - Date.now();
   if (challenge.attempt + 1 >= MFA_ATTEMPT_LIMIT || remaining <= 0) {
    sendPage(res, 440, this.renderErrorPage('MFA verification window has expired. Close this tab and reconnect from your MCP client to start over.', 440));
    return;
   }
   const resealed = sealValue({ ...challenge, attempt: challenge.attempt + 1, challengeId: randomBytes(16).toString('hex') }, Math.ceil(remaining / 1000));
   sendPage(res, 200, this.renderMfaPage('/mfa', challenge.mfaVendor, msg, resealed));
   return;
  }

  if (Date.now() >= challenge.expiresAt) {
   sendPage(res, 440, this.renderErrorPage('MFA verification window has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }
  await this.completeSignIn(challenge.pending, { ...nsTokens, nsApiUrl: this.nsApiUrl }, challenge.username, { method: 'password', nsTotp: challenge.verifiedAuthenticator === true, authAt: new Date().toISOString(), nsGrantKind: 'oauth' }, res);
 }

 /**
  * Counts one passcode submission against the account. Returns undefined when the store cannot
  * count it or answers with something unusable, so the caller fails closed.
  */
 private async spendMfaBudget(username: string): Promise<RateLimitDecision | undefined> {
  let decision: RateLimitDecision;
  try {
   decision = await this.store.rateLimits.hit('mfa_account', username.trim().toLowerCase(), MFA_ACCOUNT_LIMIT);
  } catch {
   return undefined;
  }
  if (!decision || !Number.isSafeInteger(decision.totalHits) || decision.totalHits < 1 || decision.totalHits > MFA_ACCOUNT_LIMIT.limit + 1 || !Number.isSafeInteger(decision.resetAt) || decision.resetAt <= Date.now() || !Number.isFinite(new Date(decision.resetAt).getTime())) return undefined;
  return decision;
 }

 /**
  * Shared finalization: detect role, issue auth code, redirect back to MCP client.
  */
 async completeSignIn(
  pending: PendingAuthorization,
  nsTokens: NsTokenResponse,
  username: string,
  assurance: SignInAssurance,
  res: Response,
 ): Promise<void> {
  return this.finishSignIn(pending, nsTokens, username, assurance, res);
 }

 /**
  * The NetSapiens identity a registry sign-in is keyed on (E1). Token mode carries the user record that validateNsToken
  * read. Otherwise NetSapiens is asked strictly, as the policy path asks. A refusal sends its page and returns undefined.
  */
 private async resolveRegistryIdentity(
  res: Response,
  pending: PendingAuthorization,
  nsTokens: NsTokenResponse,
  username: string,
 ): Promise<RegistryIdentity | undefined> {
  const apiUrl = nsTokens.nsApiUrl ?? this.nsApiUrl;
  const logBase = { platform: platformForLog(apiUrl), clientId: pending.clientId, redirectUri: redirectForLog(pending.redirectUri) };
  let record: { user: string; domain: string; scope: string; displayName: string; email: string };
  if (nsTokens.user && nsTokens.domain) {
   record = { user: nsTokens.user, domain: nsTokens.domain, scope: nsTokens.scope ?? '', displayName: username, email: '' };
  } else {
   try {
    const detected = await this.detectNsUserInfo(nsTokens.access_token, apiUrl, username, true);
    record = { user: detected.user, domain: detected.domain, scope: detected.scope, displayName: detected.displayName, email: detected.email };
   } catch (err) {
    if (err instanceof UnverifiedIdentityError) {
     logger.info('Access sign-in', { ...logBase, outcome: 'identity_unresolved', reason: 'no_verified_user_record' });
     sendPage(res, 403, this.renderErrorPage(ACCESS_UNVERIFIED_COPY, 403));
    } else {
     logger.info('Access sign-in', { ...logBase, outcome: 'unavailable', reason: 'identity_lookup_failed' });
     sendPage(res, 503, this.renderErrorPage('Unable to verify your account role. Please try again.', 503));
    }
    return undefined;
   }
  }
  try {
   const key = normalizeIdentity({ nsApiUrl: apiUrl, domain: record.domain, user: record.user, scope: record.scope });
   return { ...record, key };
  } catch {
   logger.info('Access sign-in', { ...logBase, outcome: 'identity_unresolved', reason: 'identity_not_keyable' });
   sendPage(res, 403, this.renderErrorPage(ACCESS_UNVERIFIED_COPY, 403));
   return undefined;
  }
 }

 /** The registry's decision for a sign-in (E1). A refusal sends its page and returns false. */
private async admitRegistrySignIn(res: Response, pending: PendingAuthorization, identity: AccessIdentity, access: CausedAccessEnforcer): Promise<boolean> {
  const view = await access.evaluate(identity);
  const logBase = {
   platform: identity.platform,
   tenant: identity.tenant,
   subject: identity.subject,
   clientId: pending.clientId,
   redirectUri: redirectForLog(pending.redirectUri),
  };
  if (view.kind === 'unavailable') {
   logger.info('Access sign-in', { ...logBase, outcome: 'unavailable', ...unavailableFields(view) });
   sendPage(res, 503, this.renderErrorPage(ACCESS_UNAVAILABLE_COPY, 503));
   return false;
  }
  if (view.kind === 'deny') {
   logger.info('Access sign-in', { ...logBase, outcome: 'deny', reason: logReason(view.reason) });
   sendPage(res, 403, this.renderErrorPage(ACCESS_NOT_ENABLED_COPY, 403));
   return false;
  }
  if (!view.policy.allowsRedirect(pending.redirectUri)) {
   logger.info('Access sign-in', { ...logBase, outcome: 'platform_denied', reason: 'redirect_not_approved', revision: view.policy.revision });
   try { access.reportBlockedRedirect?.(identity, pending.redirectUri); } catch { /* Reporting never changes sign-in. */ }
   sendPage(res, 403, this.renderErrorPage(ACCESS_APP_NOT_APPROVED_COPY, 403));
   return false;
  }
  logger.info('Access sign-in', { ...logBase, outcome: 'allow', revision: view.policy.revision });
  return true;
 }

 private async finishSignIn(
  pending: PendingAuthorization,
  nsTokens: NsTokenResponse,
  username: string,
  assurance: SignInAssurance,
  res: Response,
  tokenExtra?: Record<string, string>,
  skipHooks = false,
 ): Promise<void> {
  // A provider identity is a trusted sign-in method, not evidence of NS TOTP.
  if (assurance.method !== 'password') assurance = { ...assurance, nsTotp: false };
  let nsUserRole = nsTokens.nsUserRole;
  let whoUser = username;
  let whoDomain = '';
  let whoScope = nsTokens.scope ?? '';
  let displayName = username;
  let email = '';
  let verifiedUsername: string | undefined;

  let registryIdentity: RegistryIdentity | undefined;
  if (this.access) {
   const resolved = await this.resolveRegistryIdentity(res, pending, nsTokens, username);
   if (resolved === undefined) return;
   if (!(await this.admitRegistrySignIn(res, pending, resolved.key, this.access))) return;
   registryIdentity = resolved;
   whoUser = resolved.user;
   whoDomain = resolved.domain;
   whoScope = resolved.scope;
   verifiedUsername = `${resolved.user}@${resolved.domain}`;
   username = verifiedUsername;
   nsUserRole = nsScopeToTier(resolved.scope);
   displayName = resolved.displayName;
   email = resolved.email;
  } else if (!nsUserRole || !whoScope || this.policyAppliesToPlatform(nsTokens.nsApiUrl)) {
   try {
    const detected = await this.detectNsUserInfo(nsTokens.access_token, nsTokens.nsApiUrl, username, this.policyAppliesToPlatform(nsTokens.nsApiUrl));
    if (detected.verifiedIdentity && this.policyAppliesToPlatform(nsTokens.nsApiUrl)) {
     verifiedUsername = `${detected.user}@${detected.domain}`;
     whoUser = detected.user;
     whoDomain = detected.domain;
     whoScope = detected.scope;
     nsUserRole = detected.role;
    } else {
     if (!nsUserRole) nsUserRole = detected.role;
     if (!whoUser || whoUser === username) whoUser = detected.user;
     if (!whoDomain) whoDomain = detected.domain;
     if (!whoScope) whoScope = detected.scope;
    }
    if (!displayName || displayName === username) displayName = detected.displayName;
    if (!email) email = detected.email;
   } catch (err) {
    if (this.policyAppliesToPlatform(nsTokens.nsApiUrl)) {
     sendPage(res, 503, this.renderErrorPage('Unable to verify your account role. Please try again.', 503));
     return;
    }
    logger.warn('Failed to detect user role, defaulting to user', { error: String(err) });
   }
  } else {
   if (username.includes('@')) {
    const parts = username.split('@');
    whoUser = parts[0];
    whoDomain = parts[1];
   }
  }
  if (this.policyAppliesToPlatform(nsTokens.nsApiUrl)) {
   if (!verifiedUsername || !knownScope(whoScope)) {
    sendPage(res, 503, this.renderErrorPage('Unable to verify your account identity and role. Please try again.', 503));
    return;
   }
   username = verifiedUsername;
   const candidate = { authMethod: assurance.method, authNsTotp: String(assurance.nsTotp) };
   if (scopeRequiresSecondFactor(this.secondFactorPolicy!, whoScope) && !satisfiesSecondFactorPolicy(this.secondFactorPolicy!, candidate)) {
    sendPage(res, 403, this.renderErrorPage('This account requires an approved sign-in method.', 403));
    return;
   }
  }

  const tier: UserRole = nsScopeToTier(whoScope || nsUserRole);
  const who: NsUserSnapshot = {
   user: whoUser,
   domain: whoDomain,
   scope: whoScope,
   displayName,
   email,
  };

  if (!skipHooks && this.hooks?.onLogin) {
   const nonce = randomBytes(16).toString('hex');
   const resumeToken = sealValue(
    {
     nonce,
     pending,
     nsTokens: { ...nsTokens, username, nsUserRole },
     username,
     who,
     tier,
     assurance,
    },
    PENDING_AUTH_TTL_SEC,
   );

   const decision = await this.hooks.onLogin({
    who,
    tier,
    assurance: { ...assurance },
    clientId: pending.clientId,
    nsAccessToken: nsTokens.access_token,
    nsApiUrl: nsTokens.nsApiUrl || this.nsApiUrl,
    resumeToken,
   });

   if (decision.kind === 'deny') {
    sendPage(res, decision.status, decision.html);
    return;
   }
   if (decision.kind === 'interstitial') {
    const html = decision.html.replaceAll('{{RESUME_TOKEN}}', resumeToken);
    sendPage(res, 200, html);
    return;
   }
   if (decision.kind === 'continue') {
    tokenExtra = { ...tokenExtra, ...decision.tokenExtra };
   }
  }
  const safeExtra = { ...tokenExtra };
  for (const key of ['authMethod', 'authNsTotp', 'authAt', 'authProviderSubjectHash', 'authProviderTenant', 'nsGrantKind', 'authAssuranceSig', ...ACCESS_EXTRA_KEYS]) delete safeExtra[key];
  Object.assign(safeExtra, {
   authMethod: assurance.method,
   authNsTotp: String(assurance.method === 'password' && assurance.nsTotp),
   authAt: assurance.authAt,
   nsGrantKind: assurance.nsGrantKind,
  });
  if (registryIdentity !== undefined) {
   Object.assign(safeExtra, { nsDomain: registryIdentity.domain, nsUser: registryIdentity.user, nsScope: registryIdentity.scope, authRedirectUri: pending.redirectUri });
  }
  if (assurance.providerSubjectHash !== undefined) safeExtra.authProviderSubjectHash = assurance.providerSubjectHash;
  if (assurance.providerTenant !== undefined) safeExtra.authProviderTenant = assurance.providerTenant;
  if (verifiedUsername) signServerAssurance(safeExtra, verifiedUsername, normalizePlatformUrl(nsTokens.nsApiUrl ?? this.nsApiUrl), getSessionSecret());


  const code = randomBytes(32).toString('hex');
  const authCodeData: AuthCodeData = {
   pending,
   nsTokens: { ...nsTokens, username, nsUserRole },
   extra: safeExtra,
   serverBaseUrl: this.serverBaseUrl,
   clientId: pending.clientId,
  };

  await this.store.authCodes.put(code, authCodeData);

  const redirectUrl = new URL(pending.redirectUri);
  redirectUrl.searchParams.set('code', code);
  if (pending.state) {
   redirectUrl.searchParams.set('state', pending.state);
  }
  res.redirect(redirectUrl.toString());
 }

 /**
  * Resumes login after an interstitial page posts back to a host route.
  */
 async resumeLogin(
  res: Response,
  resumeToken: string,
  extra?: Record<string, string>,
 ): Promise<void> {
  const payload = openSealed<{
   nonce?: string;
   pending: PendingAuthorization;
   nsTokens: NsTokenResponse;
   username: string;
   who: NsUserSnapshot;
   tier: UserRole;
   assurance?: SignInAssurance;
  }>(resumeToken);

  if (!payload || !payload.assurance) {
   sendPage(res, 440, this.renderErrorPage('Your sign-in session has expired. Close this tab and reconnect from your MCP client to start over.', 440));
   return;
  }

  // Atomically consume continuation before minting a code.
  // Key by the canonical authenticated payload nonce, or the hash of decoded envelope
  // bytes for fallback, so equivalent base64/base64url re-encodings cannot replay.
  const parts = resumeToken.split('.');
  const canonicalDecodedBytes = Buffer.concat(parts.map((p) => Buffer.from(p, 'base64url')));
  const resumeId = payload.nonce
   ? createHash('sha256').update(`nonce:${payload.nonce}`).digest('hex')
   : createHash('sha256').update(canonicalDecodedBytes).digest('hex');
  const consumed = await this.store.resumeTokens.consume(resumeId);
  if (!consumed) {
   sendPage(res, 400, this.renderErrorPage('This sign-in session has already been completed. Close this tab and reconnect from your MCP client.', 400));
   return;
  }

  await this.finishSignIn(
   payload.pending,
   payload.nsTokens,
   payload.username,
   payload.assurance,
   res,
   extra,
   true,
  );
 }

 // -----------------------------------------------------------------------
 // Token exchange
 // -----------------------------------------------------------------------

 async challengeForAuthorizationCode(
  client: OAuthClientInformationFull,
  authorizationCode: string,
 ): Promise<string> {
  const challenge = await this.store.authCodes.getChallenge(authorizationCode, {
   serverBaseUrl: this.serverBaseUrl,
   clientId: client.client_id,
  });
  if (!challenge) {
   throw new InvalidGrantError('Invalid authorization code');
  }
  return challenge;
 }

 async exchangeAuthorizationCode(
  client: OAuthClientInformationFull,
  authorizationCode: string,
 ): Promise<OAuthTokens> {
  const expected = {
   serverBaseUrl: this.serverBaseUrl,
   clientId: client.client_id,
  };

  if (this.store.authCodes.redeemAndIssue && this.store.authCodes.getEntry) {
   const preview = await this.store.authCodes.getEntry(authorizationCode, expected);
   if (!preview) {
    throw new InvalidGrantError('Invalid authorization code');
   }

   const accessToken = randomBytes(32).toString('base64url');
   const refreshToken = randomBytes(32).toString('base64url');
   const expiresAt = Date.now() + this.tokenLifetimeSec * 1000;
   const username = preview.data.nsTokens.username;
   if (!username) {
    throw new InvalidGrantError('Missing username in authorization code');
   }

   const nsExpiresAt = preview.data.nsTokens.expires_in
    ? Date.now() + preview.data.nsTokens.expires_in * 1000
    : undefined;

   const stored: StoredToken = {
    clientId: preview.data.pending.clientId,
    expiresAt,
    extra: preview.data.extra,
    nsAccessToken: preview.data.nsTokens.access_token,
    nsRefreshToken: preview.data.nsTokens.refresh_token,
    nsExpiresAt,
    nsUsername: username,
    nsUserRole: preview.data.nsTokens.nsUserRole,
    nsApiUrl: preview.data.nsTokens.nsApiUrl,
    serverBaseUrl: this.serverBaseUrl,
   };

   // Resolved from the authorized request before the code is consumed. The atomic redeem
   // checks the guard and writes the reference in the same transaction as the tokens.
   const subject = this.subjectForIssuance?.({
    clientId: preview.data.pending.clientId,
    username,
    extra: preview.data.extra ? Object.freeze({ ...preview.data.extra }) : undefined,
   });
   const redeemed = await this.store.authCodes.redeemAndIssue(
    authorizationCode,
    expected,
    { accessToken, refreshToken },
    stored,
    preview.sealed,
    subject,
   );
   if (!redeemed) {
    throw new InvalidGrantError('Invalid authorization code');
   }

   return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: this.tokenLifetimeSec,
    refresh_token: refreshToken,
   };
  }

  const entry = await this.store.authCodes.redeem(authorizationCode, expected);
  if (!entry) {
   throw new InvalidGrantError('Invalid authorization code');
  }
  return this.issueTokens(entry.pending.clientId, entry.nsTokens, entry.extra);
 }

 async exchangeRefreshToken(
  client: OAuthClientInformationFull,
  refreshToken: string,
 ): Promise<OAuthTokens> {
  try {
   const now = Date.now();
   const lookup = await this.store.sessions.lookupRefresh(refreshToken, client?.client_id ?? '', now);
   if (lookup.status === 'missing') {
    logger.warn('Refresh token presented but unknown: user will be asked to reconnect');
    throw new InvalidGrantError('Invalid refresh token');
   }

   if (lookup.status === 'replay') {
    logger.warn('Refresh token replay detected outside retry window: family revoked', {
     familyId: lookup.familyId,
    });
    throw new InvalidGrantError('Invalid refresh token');
   }

   const { familyId, generation } = lookup;
   const session = { ...lookup.session, extra: normalizeAssurance(lookup.session.extra) };
   if (this.access !== undefined) {
    const refusal = await this.sessionAccessRefusal(session, this.access);
    if (refusal !== undefined) {
     await this.store.sessions.revokeFamily(familyId);
     throw new InvalidGrantError(refusal);
    }
   }
   // A retry returns an existing successor; never bypass policy on this path.
   // Refresh an expired upstream bearer before role verification.
   const checkAfterRefresh = lookup.status !== 'retry' && !!session.nsRefreshToken &&
    !!session.nsExpiresAt && session.nsExpiresAt <= now + 60_000;
   if (!checkAfterRefresh) await this.enforceRefreshPolicy(session, familyId);

   if (this.hooks?.onVerify) {
    try {
     await this.hooks.onVerify(hookSnapshot(session));
    } catch (err: unknown) {
     if (err instanceof InvalidTokenError) {
      await this.store.sessions.revokeFamily(familyId);
      throw new InvalidGrantError(err.message);
     }
     logger.warn('Refresh authorization check failed with operational error', {
      error: err instanceof Error ? err.message : String(err),
     });
     throw new TemporarilyUnavailableError('Refresh authorization check temporarily unavailable');
    }
   }

   if (lookup.status === 'retry') {
    logger.info('Refresh token response-lost retry inside grace window returned successor pair', {
     familyId,
    });
    return {
     access_token: lookup.tokens.accessToken,
     token_type: 'Bearer',
     expires_in: Math.max(1, Math.round((session.expiresAt - now) / 1000)),
     refresh_token: lookup.tokens.refreshToken,
     scope: session.nsUserRole,
    };
   }

   let refreshedSession: StoredSession;
   if (session.nsRefreshToken) {
    try {
     refreshedSession = await this.store.sessions.refreshUpstream(
      familyId,
      async (current) => {
       const refreshed = await this.nsRefreshGrant(current.nsRefreshToken!, current.nsApiUrl);
       return {
        access_token: refreshed.access_token,
        refresh_token: refreshed.refresh_token,
        expires_in: refreshed.expires_in,
       };
      },
      { force: true },
     );
    } catch (err: unknown) {
     if (err instanceof UpstreamGrantRejectedError) {
      logger.warn('Upstream NS refresh grant rejected definitively by NetSapiens', {
       familyId,
       username: session.nsUsername,
       error: err instanceof Error ? err.message : String(err),
      });
      throw new InvalidGrantError('Upstream token refresh failed. Please re-authenticate.');
     }
     logger.warn('Upstream NS refresh failed with transient error during refresh', {
      familyId,
      username: session.nsUsername,
      error: err instanceof Error ? err.message : String(err),
     });
     throw new TemporarilyUnavailableError('Upstream token refresh temporarily unavailable, please retry');
    }
   } else if (this.authMode === 'token') {
    // No upstream refresh exists in token mode: the user's key is the credential. Renew
    // the MCP session only while NetSapiens still accepts that key, so a revoked or
    // expired key ends the session at the next refresh instead of lingering.
    if (session.nsExpiresAt && now > session.nsExpiresAt) {
     throw new InvalidGrantError('NetSapiens token expired. Please re-authenticate.');
    }
    try {
     await this.validateNsToken(session.nsApiUrl ?? this.nsApiUrl, session.nsAccessToken);
    } catch (err: unknown) {
     const message = err instanceof Error ? err.message : String(err);
     if (message.includes('401')) {
      await this.store.sessions.revokeFamily(familyId);
      throw new InvalidGrantError('NetSapiens no longer accepts this key. Please re-authenticate.');
     }
     logger.warn('Token-mode refresh could not validate the NetSapiens key', { username: session.nsUsername, error: message });
     throw new TemporarilyUnavailableError('Could not reach NetSapiens to confirm the key, please retry');
    }
    refreshedSession = session;
   } else {
    logger.warn('MCP refresh attempted but no upstream NS refresh token on file', {
     username: session.nsUsername,
    });
    throw new InvalidGrantError('No upstream refresh token available. Please re-authenticate.');
   }
   await this.enforceRefreshPolicy({ ...refreshedSession, extra: session.extra }, familyId);

   const newAccessToken = randomBytes(32).toString('hex');
   const newRefreshToken = randomBytes(32).toString('hex');
   const newExpiresAt = now + (this.tokenLifetimeSec * 1000);

   const newStoredSession: StoredToken = {
    clientId: session.clientId,
    expiresAt: newExpiresAt,
    nsAccessToken: refreshedSession.nsAccessToken,
    nsRefreshToken: refreshedSession.nsRefreshToken ?? session.nsRefreshToken,
    nsExpiresAt: refreshedSession.nsExpiresAt,
    nsUsername: session.nsUsername,
    nsUserRole: session.nsUserRole,
    nsApiUrl: session.nsApiUrl,
    serverBaseUrl: session.serverBaseUrl,
    extra: session.extra,
   };

   const rotationResult = await this.store.sessions.rotate(
    refreshToken,
    {
     tokens: { accessToken: newAccessToken, refreshToken: newRefreshToken },
     session: newStoredSession,
    },
    client.client_id,
    now,
   );

   if (rotationResult.status === 'retry') {
    return {
     access_token: rotationResult.tokens.accessToken,
     token_type: 'Bearer',
     expires_in: Math.max(1, Math.round((rotationResult.session.expiresAt - now) / 1000)),
     refresh_token: rotationResult.tokens.refreshToken,
     scope: rotationResult.session.nsUserRole,
    };
   }

   if (rotationResult.status === 'claimed') {
    logger.info('MCP bearer refreshed via refresh_token', {
     username: session.nsUsername,
     clientId: session.clientId,
    });
    return {
     access_token: newAccessToken,
     token_type: 'Bearer',
     expires_in: this.tokenLifetimeSec,
     refresh_token: newRefreshToken,
     scope: session.nsUserRole,
    };
   }
   throw new InvalidGrantError('Invalid refresh token');
  } catch (err: unknown) {
   if (err instanceof InvalidGrantError || err instanceof TemporarilyUnavailableError) {
    throw err;
   }
   logger.warn('Unexpected error or store outage during token exchange', {
    error: err instanceof Error ? err.message : String(err),
   });
   throw new TemporarilyUnavailableError('Service temporarily unavailable, please retry');
  }
 }

 async forceRefreshUpstream(bearerToken: string): Promise<StoredSession | undefined> {
  const session = await this.store.sessions.get(bearerToken);
  if (!session) return undefined;
  if (!session.nsRefreshToken) return undefined;

  try {
   const refreshed = await this.store.sessions.refreshUpstream(
    session.refreshFamilyId ?? bearerToken,
    async (current) => {
     const refreshed = await this.nsRefreshGrant(current.nsRefreshToken!, current.nsApiUrl);
     return {
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      expires_in: refreshed.expires_in,
     };
    },
    { force: true },
   );
   if (refreshed.refreshFamilyId !== session.refreshFamilyId || refreshed.clientId !== session.clientId ||
       refreshed.nsUsername !== session.nsUsername ||
       normalizePlatformUrl(refreshed.nsApiUrl ?? this.nsApiUrl) !== normalizePlatformUrl(session.nsApiUrl ?? this.nsApiUrl)) {
    throw new Error('Refreshed grant identity does not match the original session');
   }
   await this.enforceRefreshPolicy(refreshed, session.refreshFamilyId);
   return refreshed;
  } catch (err: unknown) {
   if (err instanceof UpstreamGrantRejectedError) {
    logger.warn('Upstream NS refresh grant rejected definitively during forced refresh', {
     familyId: session.refreshFamilyId,
     error: err instanceof Error ? err.message : String(err),
    });
   }
   return undefined;
  }
 }

 // -----------------------------------------------------------------------
 // Token verification
 // -----------------------------------------------------------------------

 async verifyAccessToken(token: string): Promise<AuthInfo> {
  let stored = await this.store.sessions.get(token);
  if (!stored) {
   throw new InvalidTokenError('Invalid access token');
  }

  if (stored.serverBaseUrl && this.serverBaseUrl) {
   if (stored.serverBaseUrl.toLowerCase() !== this.serverBaseUrl.toLowerCase()) {
    logger.warn('Token rejected: serverBaseUrl mismatch (cross-server token)', {
     tokenServer: stored.serverBaseUrl,
     expectedServer: this.serverBaseUrl,
    });
    throw new InvalidTokenError('Access token was issued for a different server');
   }
  }

  if (Date.now() > stored.expiresAt) {
   const ageMs = Date.now() - stored.expiresAt;
   logger.info('MCP bearer expired: client should refresh', {
    username: stored.nsUsername,
    clientId: stored.clientId,
    ageSec: Math.round(ageMs / 1000),
    hadRefreshToken: !!stored.nsRefreshToken,
   });
   // Do not delete the token document here per C1; allow subsequent refresh.
   throw new InvalidTokenError('Access token expired');
  }

  const NS_REFRESH_SKEW_MS = 60_000;
  const nsExpired = stored.nsExpiresAt && Date.now() > stored.nsExpiresAt - NS_REFRESH_SKEW_MS;
  if (nsExpired) {
   if (stored.nsRefreshToken) {
    try {
     stored = await this.store.sessions.refreshUpstream(token, async (current) => {
      const refreshed = await this.nsRefreshGrant(current.nsRefreshToken!, current.nsApiUrl);
      return {
       access_token: refreshed.access_token,
       refresh_token: refreshed.refresh_token,
       expires_in: refreshed.expires_in,
      };
     });
    } catch (err: unknown) {
     const latest = await this.store.sessions.get(token);
     if (!latest) {
      throw new InvalidTokenError('Invalid access token');
     }

     if (err instanceof UpstreamGrantRejectedError) {
      logger.warn('Upstream NS refresh grant rejected by NetSapiens', { error: String(err) });
      await this.store.sessions.delete(token);
      throw new InvalidTokenError('Upstream access token expired and could not be refreshed');
     }

     if (err instanceof RetryableRefreshError || err instanceof LeaseLostError || err instanceof UpstreamUnavailableError || err instanceof UpstreamTimeoutError) {
      if (!latest.nsExpiresAt || Date.now() <= latest.nsExpiresAt - NS_REFRESH_SKEW_MS) {
       stored = latest;
      } else {
       logger.warn('Upstream NS refresh failed with retryable error', { error: String(err) });
       throw new ServerError('Upstream token refresh temporarily unavailable, please retry');
      }
     } else {
      throw err;
     }
    }

    if (stored.nsExpiresAt && Date.now() > stored.nsExpiresAt) {
     await this.store.sessions.delete(token);
     throw new InvalidTokenError('Upstream access token expired and could not be refreshed');
    }
   } else {
    await this.store.sessions.delete(token);
    throw new InvalidTokenError('Upstream access token expired');
   }
  }
  stored = { ...stored, extra: normalizeAssurance(stored.extra) };
  if (this.secondFactorPolicy?.applyToExistingSessions && this.policyAppliesToPlatform(stored.nsApiUrl)) {
   let allowed: boolean;
   try { allowed = await this.sessionSatisfiesPolicy(stored); }
   catch (err) {
    if (err instanceof PolicyReconnectRequired) {
     await this.store.sessions.revokeFamily(stored.refreshFamilyId);
     throw new InvalidTokenError('Account identity changed or credentials were rejected. Sign in again.');
    }
    throw new ServerError('Account role verification temporarily unavailable');
   }
   if (!allowed) {
    if (stored.refreshFamilyId) await this.store.sessions.revokeFamily(stored.refreshFamilyId);
    else await this.store.sessions.delete(token);
    throw new InvalidTokenError('Sign in again using an approved sign-in method');
   }
  }


  if (this.access !== undefined) {
   const refusal = await this.sessionAccessRefusal(stored, this.access);
   if (refusal !== undefined) throw new InvalidTokenError(refusal);
  }
  const authInfo: AuthInfo = {
   token,
   clientId: stored.clientId,
   scopes: [],
   expiresAt: Math.floor(stored.expiresAt / 1000),
   extra: {
    ...stored.extra,
    nsAccessToken: stored.nsAccessToken,
    nsUsername: stored.nsUsername,
    nsUserRole: stored.nsUserRole,
    nsApiUrl: stored.nsApiUrl ?? this.nsApiUrl,
    nsRefreshFamilyId: stored.refreshFamilyId,
   },
  };

  if (this.hooks?.onVerify) {
   try {
    const governance = await this.hooks.onVerify(hookSnapshot(stored));
    if (authInfo.extra) {
     authInfo.extra.governance = governance;
    }
   } catch (err: unknown) {
    if (err instanceof InvalidTokenError) {
     throw err;
    }
    logger.warn('Token verification hook failed with operational error', {
     error: err instanceof Error ? err.message : String(err),
    });
    throw new ServerError('Verification service temporarily unavailable, please retry');
   }
  }

  return authInfo;
 }

 // -----------------------------------------------------------------------
 // Revocation
 // -----------------------------------------------------------------------

 async revokeToken(
  _client: OAuthClientInformationFull,
  request: OAuthTokenRevocationRequest,
 ): Promise<void> {
  const { token } = request;
  const stored = await this.store.sessions.get(token);
  if (stored) {
   await this.store.sessions.delete(token);
   return;
  }
  const byRefresh = await this.store.sessions.getByRefreshToken(token);
  if (byRefresh) {
   await this.store.sessions.deleteByRefreshToken(token);
  }
 }

 // -----------------------------------------------------------------------
 // Lookup: get the upstream NS access token for a verified MCP token
 // -----------------------------------------------------------------------

 async getNsAccessToken(mcpToken: string): Promise<string | undefined> {
  const stored = await this.store.sessions.get(mcpToken);
  return stored?.nsAccessToken;
 }

 // -----------------------------------------------------------------------
 // Private helpers
 // -----------------------------------------------------------------------
 private policyAppliesToPlatform(apiUrl?: string): boolean {
  return !!this.secondFactorPolicy && normalizePlatformUrl(apiUrl ?? this.nsApiUrl) === normalizePlatformUrl(this.nsApiUrl);
 }

 private async sessionSatisfiesPolicy(session: StoredSession): Promise<boolean> {
  let info: { user: string; domain: string; scope: string; verifiedIdentity: boolean };
  try {
   info = await this.detectNsUserInfo(session.nsAccessToken, session.nsApiUrl, session.nsUsername, true);
  } catch (err) {
   if (this.authMode === 'token' && !session.nsRefreshToken && err && typeof err === 'object' && 'response' in err) {
    const response = err.response;
    if (response && typeof response === 'object' && 'status' in response && response.status === 401) {
     const data = 'data' in response ? response.data : undefined;
     const message = data && typeof data === 'object' && 'message' in data && typeof data.message === 'string' ? data.message : '';
     if (!/invalid scope/i.test(message)) throw new PolicyReconnectRequired('NetSapiens rejected the key');
    }
   }
   throw err;
  }
  if (!info.verifiedIdentity || !knownScope(info.scope)) throw new Error('Unable to verify upstream identity or role');
  if (`${info.user}@${info.domain}` !== session.nsUsername) {
   throw new PolicyReconnectRequired('Stored identity cannot be verified; reconnect');
  }
  return !scopeRequiresSecondFactor(this.secondFactorPolicy!, info.scope) ||
   (hasServerAssurance(session.extra, session.nsUsername, normalizePlatformUrl(session.nsApiUrl ?? this.nsApiUrl), getSessionSecret()) &&
    satisfiesSecondFactorPolicy(this.secondFactorPolicy!, session.extra));
 }

 private async enforceRefreshPolicy(session: StoredSession, familyId: string): Promise<void> {
  if (!this.secondFactorPolicy?.applyToExistingSessions || !this.policyAppliesToPlatform(session.nsApiUrl)) return;
  let allowed: boolean;
  try { allowed = await this.sessionSatisfiesPolicy(session); }
  catch (err) {
   if (err instanceof PolicyReconnectRequired) {
    await this.store.sessions.revokeFamily(familyId);
    throw new InvalidGrantError('Account identity changed or credentials were rejected. Sign in again.');
   }
   throw new TemporarilyUnavailableError('Account role verification temporarily unavailable');
  }
  if (!allowed) {
   await this.store.sessions.revokeFamily(familyId);
   throw new InvalidGrantError('Sign in again using an approved sign-in method');
  }
 }


 /**
  * The registry's verdict on an existing session (E2 and E3). A session without a registry identity, or whose identity
  * names another account than the one it runs as, signs in again. A denied tenant or an unapproved redirect refuses.
  * An unavailable registry lets the session continue, so people stay signed in. Returns the message for a refusal, or
  * undefined when the session may go on.
  */
private async sessionAccessRefusal(session: StoredToken, access: CausedAccessEnforcer): Promise<string | undefined> {
  const extra = session.extra ?? {};
  const identity = access.identityFromAuthInfo({ ...extra, nsApiUrl: session.nsApiUrl ?? this.nsApiUrl });
  const logBase = { tenant: identity?.tenant, subject: identity?.subject, clientId: session.clientId };
  if (identity === undefined || typeof extra.authRedirectUri !== 'string') {
   logger.info('Access session', { ...logBase, outcome: 'reauth_required', reason: 'no_registry_identity' });
   return 'Sign in again to continue.';
  }
  const principal = principalOf(session.nsUsername);
  if (principal?.subject !== identity.subject) {
   logger.info('Access session', { clientId: session.clientId, tenant: principal?.tenant, subject: principal?.subject, outcome: 'reauth_required', reason: 'principal_mismatch' });
   return 'Sign in again to continue.';
  }
  const view = await access.evaluate(identity);
  if (view.kind === 'unavailable') {
   logger.info('Access session', { ...logBase, outcome: 'unavailable_pass', ...unavailableFields(view) });
   return undefined;
  }
  if (view.kind === 'deny') {
   logger.info('Access session', { ...logBase, outcome: 'deny', reason: logReason(view.reason) });
   return 'Access to this connector is no longer approved. Sign in again.';
  }
  if (!view.policy.allowsRedirect(extra.authRedirectUri)) {
   logger.info('Access session', { ...logBase, outcome: 'platform_denied', reason: 'redirect_not_approved' });
   return 'This AI app is no longer approved. Sign in again.';
  }
  return undefined;
 }

 private async issueTokens(
  clientId: string,
  nsTokens: NsTokenResponse,
  extra?: Record<string, string>,
 ): Promise<OAuthTokens> {
  const accessToken = randomBytes(32).toString('hex');
  const refreshToken = randomBytes(32).toString('hex');
  const expiresAt = Date.now() + this.tokenLifetimeSec * 1000;
  const nsExpiresAt = nsTokens.expires_in
   ? Date.now() + nsTokens.expires_in * 1000
   : undefined;

  const username = nsTokens.username;
  if (!username) {
   throw new InvalidGrantError('Missing username in NetSapiens token response');
  }

  const stored: StoredToken = {
   clientId,
   expiresAt,
   extra,
   nsAccessToken: nsTokens.access_token,
   nsRefreshToken: nsTokens.refresh_token,
   nsExpiresAt,
   nsUsername: username,
   nsUserRole: nsTokens.nsUserRole,
   nsApiUrl: nsTokens.nsApiUrl,
   serverBaseUrl: this.serverBaseUrl,
  };

  await this.store.sessions.create({ accessToken, refreshToken }, stored);

  return {
   access_token: accessToken,
   token_type: 'Bearer',
   expires_in: this.tokenLifetimeSec,
   refresh_token: refreshToken,
  };
 }

 /** The operator's NetSapiens OAuth client. Only oauth mode has one. */
 private oauthClient(): { client_id: string; client_secret: string } {
  if (this.authMode !== 'oauth' || !this.nsClientId || !this.nsClientSecret) {
   throw new Error('NetSapiens OAuth client is not configured');
  }
  return { client_id: this.nsClientId, client_secret: this.nsClientSecret };
 }

 private async nsPasswordGrant(username: string, password: string): Promise<NsGrantResult> {
  const tokenUrl = `${this.nsApiUrl}/ns-api/v2/tokens`;
  try {
   const response = await axios.post(
    tokenUrl,
    {
     grant_type: 'password',
     ...this.oauthClient(),
     username,
     password,
    },
    { headers: { 'Content-Type': 'application/json', Accept: 'application/json' } },
   );

   const data = response.data || {};

   // A limited token means NetSapiens still owes a second factor. It is good only for the
   // mfa grant, so it never completes a sign-in on its own.
   const limited = isLimitedNsGrant(data);
   const hasToken = typeof data.access_token === 'string' && data.access_token.length > 0;

   // MFA challenge: NS returns mfa_type/mfa_vendor when a second factor is required.
   // The access_token in this response is only valid for the subsequent mfa grant call.
   if (data.mfa_type || data.mfa_vendor || limited) {
    if (!hasToken) throw new Error('NetSapiens did not return a usable MFA challenge');
    return {
     kind: 'mfa_required',
     partialAccessToken: data.access_token,
     mfaType: String(data.mfa_type || 'authenticator'),
     verifiedAuthenticator: typeof data.mfa_type === 'string' && data.mfa_type.toLowerCase() === 'authenticator',
     mfaVendor: String(data.mfa_vendor || 'google'),
     nsIdType: String(data.ns_id_type || 'subscriber'),
    };
   }

   if (!hasToken) throw new Error('NetSapiens did not return a completed token');
   return {
    kind: 'tokens',
    tokens: {
     access_token: data.access_token,
     refresh_token: data.refresh_token,
     expires_in: data.expires_in,
     username,
    },
   };
  } catch (err: any) {
   const status = err.response?.status;
   const data = err.response?.data;
   logger.warn('NS password grant failed', {
    tokenUrl,
    username,
    status,
    nsResponse: data,
   });
   const nsMessage = (typeof data === 'object' && data)
    ? (data.error_description || data.error || data.message)
    : (typeof data === 'string' ? data : undefined);
   const detail = nsMessage ? `${status}: ${nsMessage}` : err.message;
   throw new Error(detail);
  }
 }

 private async nsMfaGrant(challenge: MfaChallenge, passcode: string): Promise<NsTokenResponse> {
  const tokenUrl = `${this.nsApiUrl}/ns-api/v2/tokens`;
  try {
   const response = await axios.post(
    tokenUrl,
    {
     grant_type: 'mfa',
     ...this.oauthClient(),
     username: challenge.username,
     password: challenge.password,
     mfa_type: challenge.mfaType,
     mfa_vendor: challenge.mfaVendor,
     ns_id_type: challenge.nsIdType,
     passcode,
     access_token: challenge.partialAccessToken,
    },
    { headers: { 'Content-Type': 'application/json', Accept: 'application/json' } },
   );
   if (typeof response.data?.access_token !== 'string' || !response.data.access_token || response.data.mfa_type || response.data.mfa_vendor || isLimitedNsGrant(response.data)) {
    throw new Error('MFA grant did not return a completed token');
   }


   return {
    access_token: response.data.access_token,
    refresh_token: response.data.refresh_token,
    expires_in: response.data.expires_in,
    username: challenge.username,
   };
  } catch (err: unknown) {
   const status = axios.isAxiosError(err) ? err.response?.status : undefined;
   logger.warn('NS MFA grant failed', { status, category: status === 401 ? 'invalid_passcode' : 'upstream_failure' });
   throw new Error(status === 401 ? 'invalid_passcode' : 'upstream_failure');
  }
 }

 private async detectNsUserInfo(
  nsAccessToken: string,
  targetApiUrl?: string,
  username?: string,
  strict = false,
 ): Promise<{
  user: string;
  domain: string;
  scope: string;
  role: string;
  displayName: string;
  email: string;
  verifiedIdentity: boolean;
 }> {
  const url = targetApiUrl || this.nsApiUrl;
  const defaultUser = username && username.includes('@') ? username.split('@')[0] : (username ?? 'user');
  const defaultDomain = username && username.includes('@') ? username.split('@')[1] : '';

  try {
   const response = await axios.get(`${url}/ns-api/v2/domains/~/users/~`, {
    headers: { Authorization: `Bearer ${nsAccessToken}` },
    timeout: 15000,
   });
   const data = response.data;
   const scope = (data?.['user-scope'] ?? data?.scope ?? data?.type ?? '') as string;
   const role = nsScopeToTier(scope);
   const user = (data?.user as string | undefined) ?? defaultUser;
   const domain = (data?.domain as string | undefined) ?? defaultDomain;
   const verifiedIdentity = typeof data?.user === 'string' && !!data.user.trim() && typeof data?.domain === 'string' && !!data.domain.trim();
   if (strict && !verifiedIdentity) throw new UnverifiedIdentityError('Unable to verify account identity');
   const firstName = data?.['name-first-name'] ?? data?.['first-name'];
   const lastName = data?.['name-last-name'] ?? data?.['last-name'];
   const displayName = [firstName, lastName].filter(Boolean).join(' ') || data?.name || data?.description || user;
   const email = (data?.email || data?.['email-address'] || '') as string;

   logger.info('Detected NS user role', { scope, role, username: user });
   return { user, domain, scope, role, displayName, email, verifiedIdentity };
  } catch (err: unknown) {
   const status = (err as { response?: { status?: number } })?.response?.status;
   if (status === 400) {
    try {
     const keyRes = await axios.get(`${url}/ns-api/v2/apikeys/~`, {
      headers: { Authorization: `Bearer ${nsAccessToken}` },
      timeout: 15000,
     });
     const keyData = keyRes.data;
     if (strict) throw new UnverifiedIdentityError('API key does not establish a verified user identity');
     const scope = (keyData?.['user-scope'] ?? keyData?.scope ?? '') as string;
     const role = nsScopeToTier(scope);
     return {
      user: (keyData?.['key-id'] as string | undefined) ?? defaultUser,
      domain: defaultDomain,
      scope,
      role,
      displayName: (keyData?.description as string | undefined) ?? defaultUser,
      verifiedIdentity: false,
      email: '',
     };
    } catch (keyError) {
     if (strict) throw keyError;
     // Ignore
    }
   } else if (strict) {
    throw err;
   }
   logger.warn('NS role detection API call failed', { error: String(err) });
   return {
    user: defaultUser,
    domain: defaultDomain,
    scope: '',
    role: 'user',
    displayName: defaultUser,
    email: '',
    verifiedIdentity: false,
   };
  }
 }

 private async detectNsUserRole(
  nsAccessToken: string,
  targetApiUrl?: string,
  username?: string,
 ): Promise<string> {
  const info = await this.detectNsUserInfo(nsAccessToken, targetApiUrl, username);
  return info.role;
 }

 private async nsRefreshGrant(nsRefreshToken: string, targetApiUrl?: string): Promise<NsTokenResponse> {
  const url = targetApiUrl || this.nsApiUrl;
  try {
   const response = await axios.post(
    `${url}/ns-api/v2/tokens`,
    {
     grant_type: 'refresh_token',
     ...this.oauthClient(),
     refresh_token: nsRefreshToken,
    },
    {
     headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
     timeout: 10_000,
    },
   );

   return {
    access_token: response.data.access_token,
    refresh_token: response.data.refresh_token,
    expires_in: response.data.expires_in,
    username: '', // caller fills this in
    nsApiUrl: targetApiUrl,
   };
  } catch (err: unknown) {
   if (axios.isAxiosError(err)) {
    const status = err.response?.status ?? 500;
    const data = err.response?.data;
    const errorCode = (typeof data === 'object' && data && (data as Record<string, unknown>).error) ? String((data as Record<string, unknown>).error).toLowerCase() : '';
    const errorDesc = (typeof data === 'object' && data && (data as Record<string, unknown>).error_description) ? String((data as Record<string, unknown>).error_description).toLowerCase() : '';
    const combined = `${errorCode} ${errorDesc} ${String(err.message)}`.toLowerCase();
    const desc = (typeof data === 'object' && data && ((data as Record<string, unknown>).error_description || (data as Record<string, unknown>).error || (data as Record<string, unknown>).message)) || err.message;
    const isDefinitive = status === 400 && (combined.includes('invalid_grant') || combined.includes('interaction_required') || !data);
    if (isDefinitive) {
     throw new UpstreamGrantRejectedError(`Upstream refresh grant rejected (${status}): ${String(desc)}`, status);
    }
    if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || err.message?.toLowerCase().includes('timeout')) {
     throw new UpstreamTimeoutError(`Upstream refresh request timed out: ${err.message}`);
    }
    throw new UpstreamUnavailableError(`Upstream refresh grant transient failure (${status}): ${String(desc)}`, status);
   }
   throw err;
  }
 }

 async invalidateToken(mcpToken: string): Promise<void> {
  await this.store.sessions.delete(mcpToken);
 }
}


type NsGrantResult =
 | { kind: 'tokens'; tokens: NsTokenResponse }
 | {
  kind: 'mfa_required';
  partialAccessToken: string;
  mfaType: string;
  verifiedAuthenticator?: boolean;
  mfaVendor: string;
  nsIdType: string;
 };
