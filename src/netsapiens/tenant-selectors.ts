import { normalizeTenant } from '../access/identity.js';

/** A call may consult only this many different foreign tenants. */
export const MAX_FOREIGN_TENANTS = 16;

/** The operation keys below are the generated operations that name additional tenants. */
const EXTRA_SELECTORS: Readonly<Record<string, readonly string[]>> = {
  'GET /accesslog': ['target-domain', 'by-domain'],
  'GET /auditlog': ['target-domain', 'by-domain'],
  'POST /domains/{}/brands/{}/{}/copy': ['new-domain'],
  'POST /resellers/{}/brands/{}/{}/copy': ['new-domain'],
  'v1:address:copyEndpoint': ['original_domain', 'to_domain'],
  'v1:agent:update': ['huntgroup_domain', 'owner_domain'],
  'v1:audio:delete': ['owner_domain'],
  'v1:audio:link_delete': ['owner_domain'],
  'v1:audio:link_update': ['owner_domain'],
  'v1:audio:update': ['owner_domain'],
  'v1:audio:upload': ['owner_domain'],
  'v1:cdr2:update': ['domain_name'],
  'v1:conference:count': ['owner_domain'],
  'v1:conference:update': ['owner_domain'],
  'v1:device:update': ['subscriber_domain'],
  'v1:phonenumber:count': ['dest_domain'],
  'v1:phonenumber:create': ['dest_domain'],
  'v1:phonenumber:read': ['dest_domain'],
  'v1:phonenumber:update': ['dest_domain'],
  'v1:timeframe:create': ['owner_domain'],
  'v1:timeframe:update': ['owner_domain'],
  'v1:timerange:create': ['owner_domain'],
  'v1:timerange:update': ['owner_domain'],
};

/** Invalid selectors carry no input value in their error or logs. */
export class InvalidTenantSelector extends Error {
  constructor() { super('Invalid or unsupported tenant selector.'); }
}

/**
 * Resolve explicitly named tenants for one operation. Callers validate the tool schema first;
 * the request gate independently checks actual path, query and body values before sending.
 */
export function resolveTenantSelectors(
  operationKey: string,
  sources: readonly (Readonly<Record<string, unknown>> | undefined)[],
): string[] {
  const supported = EXTRA_SELECTORS[operationKey];
  const result = new Set<string>();
  for (const source of sources) {
    if (source === undefined) continue;
    for (const name in source) {
      if (!Object.prototype.hasOwnProperty.call(source, name)) continue;
      const value = source[name];
      // These names are domain-related settings, not tenant selectors.
      if (name === 'iotum_domain') continue;
      const looksLikeSelector = /^(?:domain|tenant|domain_name|[a-z]+[-_]domain)(?:\[\])?$/i.test(name);
      if (name !== 'domain' && !supported?.includes(name)) {
        if (looksLikeSelector && value !== undefined && value !== null) throw new InvalidTenantSelector();
        continue;
      }
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string' || value.length > 253) throw new InvalidTenantSelector();
      if (/^[ \t]*$/.test(value)) continue;
      let domain: string;
      try { domain = normalizeTenant(value); } catch { throw new InvalidTenantSelector(); }
      if (domain === '~') continue;
      // Wildcards and repeated parameter syntax do not name a single judged tenant.
      if (/[*?,&;\\/]/.test(domain)) throw new InvalidTenantSelector();
      result.add(domain);
      if (result.size > MAX_FOREIGN_TENANTS) throw new InvalidTenantSelector();
    }
  }
  return [...result];
}
