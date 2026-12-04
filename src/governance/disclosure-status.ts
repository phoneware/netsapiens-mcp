import { effectiveDisclosureMethod, readDisclosureConfig, readDisclosureDomainOff } from './disclosure.js';

/** Deployment-level status. A call's domain-specific method is resolved separately. */
export function disclosureStatus() {
 const { mode } = readDisclosureConfig();
 const domainOff = readDisclosureDomainOff();
 return {
  method: effectiveDisclosureMethod(mode, undefined, domainOff),
  domainOverrides: process.env.MCP_ACCESS_REGISTRY_URL === undefined ? 'none' : 'registry',
  domainOff,
  typesafe: {
   apiKey: Boolean(process.env.MCP_TYPESAFE_API_KEY),
   orgId: Boolean(process.env.MCP_TYPESAFE_ORG_ID),
   model: Boolean(process.env.MCP_TYPESAFE_MODEL),
   baaAttested: process.env.MCP_TYPESAFE_BAA_SIGNED === 'true',
   zdrAttested: process.env.MCP_TYPESAFE_ZDR_ENABLED === 'true',
   keyVerifier: Boolean(process.env.MCP_TYPESAFE_APPROVED_KEY_SALT_HEX && process.env.MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX),
  },
 };
}
