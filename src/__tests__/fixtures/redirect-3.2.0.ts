// parsePlatformEntry and its dependencies from 3.2.0, origin/main at 4171ff1.
const LOOPBACK_ENTRY = 'loopback';
const ANY_ENTRY = '*';
const FORBIDDEN_RAW_CHARS = /[\u0000-\u0020\u007f\\]/;
const USERINFO_IN_AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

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

type PlatformEntry =
  | { readonly kind: 'any' }
  | { readonly kind: 'loopback' }
  | { readonly kind: 'https'; readonly host: string; readonly path: string };

export function parsePlatformEntry(entry: string): PlatformEntry | undefined {
  if (typeof entry !== 'string') return undefined;
  if (entry === ANY_ENTRY) return { kind: 'any' };
  if (entry === LOOPBACK_ENTRY) return { kind: 'loopback' };
  if (entry.includes('?')) return undefined;
  const url = parseAbsoluteUri(entry);
  if (url === undefined || url.protocol !== 'https:') return undefined;
  return { kind: 'https', host: url.host, path: url.pathname.replace(/\/+$/, '') };
}
