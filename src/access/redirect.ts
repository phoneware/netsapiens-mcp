/**
 * Redirect URIs permitted by a registry platform list (docs/access-registry.md, "Platforms and redirect URIs").
 *
 * Host rules follow the monorepo's mcp-oauth-kit redirect policy: loopback is matched by host on any port,
 * anything else must be https with the same host and a trailing-slash-normalized path. This module also refuses
 * fragments, and any raw control character, space or backslash, which never appear in a valid URI.
 */

export const LOOPBACK_ENTRY = 'loopback';
export const ANY_ENTRY = '*';

const LOOPBACK_HOSTNAMES: Record<string, true> = {
  localhost: true,
  '127.0.0.1': true,
  '[::1]': true,
  '::1': true,
};

const FORBIDDEN_RAW_CHARS = /[\u0000-\u0020\u007f\\]/;

/** Userinfo in the authority of an absolute URI, even when empty. */
const USERINFO_IN_AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

/** Parses an absolute URI that carries no userinfo, no fragment and no forbidden raw character. */
function parseAbsoluteUri(raw: string): URL | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  if (FORBIDDEN_RAW_CHARS.test(raw) || raw.includes('#') || USERINFO_IN_AUTHORITY.test(raw)) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '') return undefined;
  return url;
}

export type PlatformEntry =
  | { readonly kind: 'any' }
  | { readonly kind: 'loopback' }
  | { readonly kind: 'https'; readonly host: string; readonly path: string }
  | { readonly kind: 'segment'; readonly host: string; readonly path: string };

/** Parses one registry platform entry, or returns undefined when it is none of the four forms. */
export function parsePlatformEntry(entry: string): PlatformEntry | undefined {
  if (typeof entry !== 'string') return undefined;
  if (entry === ANY_ENTRY) return { kind: 'any' };
  if (entry === LOOPBACK_ENTRY) return { kind: 'loopback' };
  // A registered callback with a query names a different endpoint than a match that ignores the query, so it is refused.
  if (entry.includes('?')) return undefined;
  if (entry.startsWith('segment:')) {
    const raw = entry.slice('segment:'.length);
    if (raw.includes('*')) return undefined;
    const parts = /^https:\/\/([^/?#]+)(\/[^?#]*)?(?:\?|#|$)/i.exec(raw);
    const authority = parts?.[1];
    const rawPath = parts?.[2];
    if (authority === undefined || /[%\\\u0000-\u0020\u007f]/.test(authority) || rawPath === undefined ||
        /[%*\\]/.test(rawPath) || rawPath.split('/').some((part) => part === '.' || part === '..')) return undefined;
    const url = parseAbsoluteUri(raw);
    if (url === undefined || url.protocol !== 'https:' || authority.toLowerCase().replace(/:443$/, '') !== url.host) return undefined;
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '' || path.includes('%')) return undefined;
    return { kind: 'segment', host: url.host, path };
  }
  const url = parseAbsoluteUri(entry);
  if (url === undefined || url.protocol !== 'https:') return undefined;
  return { kind: 'https', host: url.host, path: url.pathname.replace(/\/+$/, '') };
}

export function isValidPlatformEntry(entry: string): boolean {
  return parsePlatformEntry(entry) !== undefined;
}
/** Returns an entry that approves this URI, without its query. */
export function reportEntryFor(uri: string): string | undefined {
  const url = parseAbsoluteUri(uri);
  if (url === undefined) return undefined;
  if ((url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTNAMES[url.hostname] === true) {
    return LOOPBACK_ENTRY;
  }
  if (url.protocol !== 'https:') return undefined;
  const path = url.pathname;
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
  const prefix = `https://${url.host}`;
  if (prefix.length + end > 2048) return undefined;
  return prefix + path.slice(0, end);
}


export interface RedirectMatcher {
  allows(uri: string): boolean;
}

/**
 * Builds a matcher from parsed platform entries.
 * - "*" accepts any valid URI.
 * - "loopback" accepts http or https on localhost, 127.0.0.1, [::1] or ::1, on any port and path.
 * - An https entry accepts an https URI with the same host and the same trailing-slash-normalized path.
 * - A segment entry accepts the same host and port, its fixed path and exactly one additional safe path segment.
 * A query on the candidate is ignored, as it is in the monorepo policy.
 */
export function buildRedirectMatcher(entries: readonly PlatformEntry[]): RedirectMatcher {
  const acceptsAny = entries.some((entry) => entry.kind === 'any');
  const acceptsLoopback = entries.some((entry) => entry.kind === 'loopback');
  const httpsEntries = entries.filter((entry): entry is Extract<PlatformEntry, { kind: 'https' }> => entry.kind === 'https');
  const segmentEntries = entries.filter((entry): entry is Extract<PlatformEntry, { kind: 'segment' }> => entry.kind === 'segment');
  return {
    allows(uri: string): boolean {
      const candidate = parseAbsoluteUri(uri);
      if (candidate === undefined) return false;
      if (acceptsAny) return true;
      if (
        acceptsLoopback &&
        (candidate.protocol === 'http:' || candidate.protocol === 'https:') &&
        LOOPBACK_HOSTNAMES[candidate.hostname] === true
      ) {
        return true;
      }
      if (candidate.protocol !== 'https:') return false;
      const path = candidate.pathname.replace(/\/+$/, '');
      if (httpsEntries.some((entry) => entry.host === candidate.host && entry.path === path)) return true;
      // URL normalizes dot segments. Inspect the raw path to refuse them and percent escapes before matching.
      const parts = /^https:\/\/([^/?#]+)(\/[^?#]*)?(?:\?|#|$)/i.exec(uri);
      const authority = parts?.[1];
      const rawPath = parts?.[2];
      if (authority === undefined || /[%\\\u0000-\u0020\u007f]/.test(authority) ||
          rawPath === undefined || rawPath.includes('%') || candidate.pathname.includes('%') ||
          rawPath.endsWith('//') || rawPath.split('/').some((part) => part === '.' || part === '..')) return false;
      return segmentEntries.some((entry) => {
        if (entry.host !== authority.toLowerCase().replace(/:443$/, '') || !path.startsWith(`${entry.path}/`)) return false;
        const segment = path.slice(entry.path.length + 1);
        return segment !== '.' && segment !== '..' && /^[A-Za-z0-9._~-]{1,128}$/.test(segment);
      });
    },
  };
}
