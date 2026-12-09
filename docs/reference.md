# Reference

Role tiers, supported NetSapiens versions, storage, security limits, every environment variable, and library usage. Back to the [README](https://github.com/phoneware/netsapiens-mcp#readme).

## Tool catalog and health

The package exports `netsapiens-mcp/tool-catalog.json` and `netsapiens-mcp/tool-catalog.json.sha256`. The catalog describes each runnable tool, its API operations, access groups and content classifications. It also names generated tools shadowed by built-in tools and multipart uploads the connector cannot run.

`GET /health` reports the active tool mode, read-only and promotion settings, disabled tool patterns and disabled actions. Its `tools.catalog` object gives the catalog version, SHA-256 and runnable tool count. Compare the hash with the exact catalog bytes before using a local copy to display permissions.

## Role Tiers

Tools are filtered by the authenticated user's NetSapiens role tier:

<!-- facts:roles -->
| Role Tier | Priority | NetSapiens User Scopes |
|---|---|---|
| `system_admin` | 4 | Super User, System Admin |
| `reseller` | 3 | Reseller |
| `domain_admin` | 2 | Office Manager, Site Manager, Domain Admin, Call Center Supervisor |
| `user` | 1 | Call Center Agent, Advanced User, Basic User, Simple User, No Portal |
<!-- /facts:roles -->

## Supported NetSapiens Versions

The server detects each connected host's API version via `GET /ns-api/v2/version` and serves tools documented for that release.

<!-- facts:version-matrix -->
| Host line | Documentation used | Observed on a live host | Read tools | Write tools |
|---|---|---|---|---|
| 44.3 | 44.3 (retrieved 2026-10-29) | not yet | 132 | 198 |
| 44.4 | 44.4 (retrieved 2026-10-29) | 44.4.10 (maintainer), 44.5.2 (maintainer) | 139 | 199 |
| 45.0 | 45.0 (retrieved 2026-10-29) | not yet | 207 | 247 |
| 46.0 | 46.0 (retrieved 2026-10-29) | not yet | 568 | 548 |
| newer than 46 | 46.0 (newer than documented) | not yet | 568 | 548 |
<!-- /facts:version-matrix -->

## Storage & Persistence

The server supports three storage engines for session and token persistence:

<!-- facts:backends -->
| Backend | Persistent | Multi-instance | Concurrency / Locking | Expiry Mechanism |
|---|---|---|---|---|
| `sqlite` (default) | Yes | No (single process) | Exclusive SQLite lock (`StoreLockedError`) | In-process sweep on interval |
| `firestore` (optional) | Yes | Yes (distributed) | Atomic document CAS & refresh lease | Cloud Firestore TTL policy |
| `memory` (test/ephemeral) | No | No (single process) | In-process Map/Set memory isolation | In-process sweep on interval |
<!-- /facts:backends -->

### Firestore Collections & TTL Fields

When configured with `MCP_PERSISTENCE=firestore`, the following collection layout is created under `MCP_STORE_NAMESPACE`:

<!-- facts:firestore-collections -->
| Collection Name | Document Contents | TTL Field | Lifecycle / Retention |
|---|---|---|---|
| `<namespace>_sessions` | Encrypted access tokens & family bindings | `ttlAt` | Cleaned up after 30 days access retention |
| `<namespace>_refresh` | Refresh token pointers & successor states | None | Permanent until explicit revocation or replay |
| `<namespace>_refresh_families` | Refresh family generation & client bindings | None | Permanent until explicit revocation or replay |
| `<namespace>_upstream` | Encrypted NetSapiens credentials & leases | None | Permanent until explicit revocation |
| `<namespace>_retired_refresh` | Bounded retired refresh token replay index | None | Permanent until replay detection |
| `<namespace>_meta` | Migration census and durable adoption marker | None | Persistent operational metadata |
| `<namespace>_auth_codes` | PKCE authorization codes | `ttlAt` | Single-use, expires in 5 minutes |
| `<namespace>_resume_tokens` | MCP resumption nonces | `ttlAt` | Single-use, expires in 2 hours |
| `<namespace>_oauth_clients` | Registered OAuth clients | None | Persistent client configurations |
| `<namespace>_usage` | Per-user tool call counts | None | Persistent call count telemetry |
| `<namespace>_rate_limits` | Sign-in attempt counters | `ttlAt` | Expired windows removed by Firestore TTL |
<!-- /facts:firestore-collections -->

### Runtime & Node Support

Node 22.13 or later. On Node 22, Node marks `node:sqlite` experimental and prints a warning when the default store opens; Node 24.15 and later mark it a release candidate. The Docker image uses Node 24.

## Security & Architecture Limits

- **Local Storage Isolation:** SQLite database files are initialized with mode 0600 permissions on POSIX systems.
- **Windows SQLite ACLs:** On Windows systems, POSIX permission bits are not supported by the underlying operating system. The SQLite database, WAL, and journal files inherit access controls from their parent directory. Operators running on Windows should ensure the directory containing the SQLite database is restricted to the desired service account.
- **Credential Protection at Rest:** In HTTP mode, session tokens, refresh tokens, and credentials are encrypted using AES-256-GCM before storage. Dynamic Client Registration records (`oauth_clients`) are unencrypted metadata containing client names and redirect URIs.
- **Stdio Token Cache:** In stdio mode, tokens are cached unencrypted in `~/.netsapiens-mcp-tokens.json` (mode 0600 on POSIX).
- **Secret Invalidation:** Rotating `MCP_SESSION_SECRET` immediately terminates and invalidates all existing HTTP sessions. `MCP_SESSION_SECRET` is required in HTTP mode; stdio mode uses an ephemeral in-memory key and ignores this variable.
- **MFA replay audience:** Configure `MCP_MFA_REPLAY_AUDIENCE` before relying on MFA with a persistent HTTP store. Without it, the server logs an error and starts, and MFA challenge creation and submission return 503; existing sessions and non-MFA sign-in remain available. Give each physical replay store its own stable non-secret identity and use the same identity only on replicas sharing that store. Changing it or upgrading from a version without this binding invalidates outstanding MFA challenges, which must be restarted. For embedded providers, pass the same identity as `replayAudience`. During a rolling upgrade, older replicas do not enforce the audience; retire or isolate them before relying on this protection.
- **Usage Retention:** Per-user tool call counters do not expire automatically.
- **Permanent Refresh Credentials:** Refresh tokens belong to permanent refresh families that persist until explicit revocation, detection of token replay outside the 30-second retry grace window, or definitive upstream rejection. Access tokens carry a 30-day retention window after expiry for audit records before being purged, while refresh families have no calendar expiration.
- **Plaintext Token Non-Migration:** Plaintext 2.x `http-tokens*.json` files are not migrated and must be re-authenticated.

### Access registry (optional)

Set `MCP_ACCESS_REGISTRY_URL` and a registry decides, for each signed-in person, which accounts may sign in, from which AI apps, which tools they may use, whether they may write, and which content kinds the connector refuses. The registry fails closed. It can also select disclosure review per domain, including turning it off when the deployment permits that override. Unset, none of this applies. The contract, the policy grammar and the failure rules are in [access-registry.md](access-registry.md).

- **Content denial covers reads.** A profile that denies a content kind refuses the tools and NetSapiens operations that read or transmit it, and removes classified content fields from other results.
- **Writes can route content elsewhere.** With write access, an administrator can create destinations that carry content outside the connector, such as forwarding, schedules, storage, push registrations, SMTP relays, queue agents and carrier URLs. The connector refuses the destinations it knows under a denied kind. No list of destinations can be complete.
- **Recommended for regulated data: deny content and set `access: read`.** A profile that denies any content kind should also be read-only. That is the recommended configuration for regulated data, and `access: read` is the control that closes this whole class.
- **Routing and capture are not content.** Live-audio routing (transfers, answering a live call to another party, forwarding rules, dialing a number into a conference, call and queue routing) and capture enablement (switching recording, transcription or sentiment on) are not content operations. Only `access: read` or tool selection controls them.
- **What it does not do.** It is not HIPAA compliance, de-identification, or PHI or PII redaction. Numbers, names, times, durations, queue and contact data still reach the AI. Fields the connector has not classified are not guaranteed removed; `unclassifiedOutput: deny` is the control for those. Other paths, such as the NetSapiens portal, direct API use and other hosts, are not covered. A request that names no domain follows the caller's own profile.

### Disclosure review (optional)

`MCP_DISCLOSURE_REVIEW` defaults to `off`. Without a domain override, an unset setting adds no disclosure withholding to tool output. Access registry rules still apply when configured. For calls using `withhold`, every role receives only selected server-generated metadata and withheld counts. Unreviewed fields, errors, non-JSON text, media and URLs are withheld. Existing access policies still apply.

Protected mode refuses `find_and_call` because its selected match is withheld. It also refuses non-dry-run `deprovision_user` and `deprovision_call_queue` because their targets depend on hidden plans. Dry runs remain available when destructive tools are enabled, with their data withheld. When `MCP_CONFIRM_DESTRUCTIVE=true`, protected mode refuses write and unclassified actions rather than exposing arguments in a confirmation or accepting an incomplete one. Off-mode confirmation behavior is unchanged.

`shadow` keeps the same output and sends eligible content text to TypeSafe for measurement. Before enabling it with customer data, independently verify that the key's organization has a signed BAA and zero data retention, then attest with `MCP_TYPESAFE_BAA_SIGNED=true` and `MCP_TYPESAFE_ZDR_ENABLED=true`. Set `MCP_TYPESAFE_APPROVED_KEY_SALT_HEX` to a fresh, randomly generated 16-byte salt for this deployment and `MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX` to the 32-byte scrypt verifier of the exact approved API key, both in lowercase hex. Use scrypt with N=32768, r=8, p=3 and maxmem=67108864 bytes. A changed key is refused until its verifier is updated. The connector checks the match, not the salt's randomness, the BAA, retention setting, or key's organization. Shadow also requires the key, organization identifier and an exact model version. The organization identifier is an operator record, not a request parameter. Provider scores never authorize disclosure and category scores are not logged.

Generate a fresh salt with a cryptographic random generator such as Node's `randomBytes(16)` and do not reuse it across deployments. Store the verifier with appropriate access controls.

An access registry may set `disclosure: on` or `disclosure: off` for a domain. `on` uses `withhold` even when the deployment is off or in shadow. `off` never sends text to TypeSafe: it turns review off when the deployment is off or `MCP_DISCLOSURE_REGISTRY_OFF=honor`, and otherwise uses `withhold`. An unset domain value uses the deployment method. For calls combining domains with different methods, the connector uses `withhold`. Other access decisions remain in force.

`enforce` refuses startup because no measured profile has been approved. This gate does not track information accumulated across a session and does not establish HIPAA de-identification. `/health` reports deployment-level disclosure status and presence flags only, not secret values. Domain overrides are resolved per call.

## Configuration Reference

<!-- facts:env-table -->
| Variable | Transports | Required | Default | Description |
|---|---|---|---|---|
| `NETSAPIENS_API_URL` | http, stdio | Yes | None | NetSapiens host origin. |
| `NETSAPIENS_PLATFORMS` | http | No | None | JSON object of allowed platforms; ignored in stdio mode. |
| `NETSAPIENS_VERSION_TTL_SECONDS` | http, stdio | No | `3600` | Version cache TTL in seconds; positive integer or exit 1. |
| `MCP_PLATFORMS` | http, stdio | No | None | Removed in 3.0.0; use NETSAPIENS_PLATFORMS. |
| `MCP_PERSISTENCE` | http | No | `sqlite` | sqlite, firestore or memory; any other value exits 1. file exits 1 with ConfigError: MCP_PERSISTENCE=file was removed in 3.0.0; the default store is sqlite (see MCP_STORE_PATH). Unset with GOOGLE_CLOUD_PROJECT exits 1 with ConfigError: MCP_PERSISTENCE is not set. 2.x chose Firestore because GOOGLE_CLOUD_PROJECT is set; 3.0.0 never infers the store. Set MCP_PERSISTENCE=firestore or MCP_PERSISTENCE=sqlite. Firestore without its package exits 1 with ConfigError: MCP_PERSISTENCE=firestore needs @google-cloud/firestore: npm install @google-cloud/firestore. Memory logs warn: memory store: every sign-in is lost on restart; one process only. |
| `MCP_STORE_NAMESPACE` | http | No | `mcp, or readonly_mcp when MCP_READ_ONLY=true` | Must match ^[a-z][a-z0-9_]{0,30}$ or exit 1. Firestore collection prefix and SQLite default filename; the SQLite file records it and refuses any other. |
| `MCP_STORE_PATH` | http | No | `<os.homedir()>/.netsapiens-mcp/<namespace>.sqlite` | SQLite only; a relative path or setting it with another backend exits 1. |
| `MCP_SESSION_SECRET` | http | Yes | None | At least 32 characters or exit 1 with ConfigError: MCP_SESSION_SECRET must be at least 32 characters. Signs and seals login state and derives the store key; changing it signs everyone out. |
| `MCP_MFA_REPLAY_AUDIENCE` | http | No | None | Required for MFA with persistent stores; without it startup logs an error and MFA returns 503. Stable non-secret replay-store identity, unique to each physical store and shared by its replicas; 1 to 256 letters, digits, periods, underscores, colons or hyphens, starting with a letter or digit. |
| `GOOGLE_CLOUD_PROJECT` | http | No | None | Does not select a store. With MCP_PERSISTENCE=firestore, the Google client library reads it as usual. |
| `MCP_TOKEN_STORE_PATH` | http | No | None | ConfigError: MCP_TOKEN_STORE_PATH was removed in 3.0.0; use MCP_STORE_PATH |
| `FIRESTORE_AUTH_CODES_COLLECTION` | http | No | None | ConfigError: FIRESTORE_AUTH_CODES_COLLECTION was removed in 3.0.0; use MCP_STORE_NAMESPACE |
| `FIRESTORE_RESUME_TOKENS_COLLECTION` | http | No | None | ConfigError: FIRESTORE_RESUME_TOKENS_COLLECTION was removed in 3.0.0; use MCP_STORE_NAMESPACE |
| `NETSAPIENS_API_TOKEN` | stdio | No | None | Static API token, or provide all four OAuth credentials. |
| `NETSAPIENS_AUTH_MODE` | http | No | `oauth` | oauth or token, otherwise exit 1. token needs no OAuth client: users paste a NetSapiens API key or token for their own user, the server holds no upstream credential and never refreshes, and password sign-in is off. oauth requires NETSAPIENS_OAUTH_CLIENT_ID and NETSAPIENS_OAUTH_CLIENT_SECRET. |
| `MCP_SECOND_FACTOR_POLICY` | http | No | None | Optional JSON policy for exact NetSapiens scopes on the primary platform. Provider sign-in is a trusted method, not proof of MFA. |
| `NETSAPIENS_OAUTH_CLIENT_ID` | http, stdio | No | None | OAuth client ID; required in HTTP mode when NETSAPIENS_AUTH_MODE is oauth, or for stdio OAuth. Ignored when NETSAPIENS_AUTH_MODE is token. |
| `NETSAPIENS_OAUTH_CLIENT_SECRET` | http, stdio | No | None | OAuth client secret; required in HTTP mode when NETSAPIENS_AUTH_MODE is oauth, or for stdio OAuth. Ignored when NETSAPIENS_AUTH_MODE is token. |
| `NETSAPIENS_OAUTH_USERNAME` | stdio | No | None | OAuth username for stdio. |
| `NETSAPIENS_OAUTH_PASSWORD` | stdio | No | None | OAuth password for stdio. |
| `MCP_TRANSPORT` | http, stdio | No | `stdio` | Transport selection. |
| `DEBUG` | http, stdio | No | `false` | Enable debug output. |
| `LOG_LEVEL` | http, stdio | No | None | Logging level. |
| `MCP_BASE_URL` | http | No | None | Public server base URL. |
| `MCP_PORT` | http | No | `3000` | HTTP listening port. |
| `MCP_HOST` | http | No | `0.0.0.0` | HTTP listening address. |
| `MCP_TRUST_PROXY_HOPS` | http | No | `0` | 0 or 1, otherwise exit 1. Set to 1 only when a trusted proxy controls forwarding headers and is the sole path to the listener. |
| `MCP_CORS_ORIGIN` | http | No | `*` | CORS origin. |
| `MCP_ICON_URL` | http, stdio | No | None | Server icon URL. |
| `MCP_LOGIN_HEADER` | http | No | None | Login page heading. |
| `MCP_LOGIN_LOGO_URL` | http | No | None | Login page logo URL. |
| `MCP_SERVER_TITLE` | http, stdio | No | None | Server title. |
| `MCP_WEBSITE_URL` | http, stdio | No | None | Server website URL. |
| `MCP_STATELESS` | http | No | None | Control HTTP session mode. |
| `MCP_TOKEN_LIFETIME_HOURS` | http | No | `168` | Issued token lifetime in hours. |
| `MCP_READ_ONLY` | http, stdio | No | `false` | Disable modifying tools. |
| `MCP_DISCLOSURE_REVIEW` | http, stdio | No | `off` | off preserves tool output when no domain override applies; withhold removes unreviewed data; shadow also sends eligible text to TypeSafe without releasing it; enforce refuses startup until a measured profile is approved. |
| `MCP_DISCLOSURE_REGISTRY_OFF` | http, stdio | No | `withhold` | withhold keeps deployment withholding for a registry off value; honor permits that value to turn withholding off. Either value prevents TypeSafe review for the domain. |
| `MCP_TYPESAFE_API_KEY` | http, stdio | No | None | TypeSafe bearer key, required only for shadow. |
| `MCP_TYPESAFE_APPROVED_KEY_SALT_HEX` | http, stdio | No | None | Shadow requires a randomly generated, deployment-specific 16-byte salt in lowercase hex for the approved key verifier. |
| `MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX` | http, stdio | No | None | Shadow requires a lowercase hex scrypt verifier of the exact approved API key; a match does not verify BAA, zero retention or organization claims. |
| `MCP_TYPESAFE_ORG_ID` | http, stdio | No | None | TypeSafe key organization identifier, required only for shadow; retained as an operator attestation and not sent in the request. |
| `MCP_TYPESAFE_MODEL` | http, stdio | No | None | Pinned jev-x.y.z model, required only for shadow. |
| `MCP_TYPESAFE_BAA_SIGNED` | http, stdio | No | None | Shadow requires true after the operator independently verifies a signed BAA for the key organization. |
| `MCP_TYPESAFE_ZDR_ENABLED` | http, stdio | No | None | Shadow requires true after the operator independently verifies zero data retention for the key organization. |
| `MCP_TYPESAFE_TIMEOUT_MS` | http, stdio | No | `5000` | Shadow request timeout in milliseconds, 1 to 5000. |
| `MCP_TOOL_MODE` | http, stdio | No | None | Select tool catalog. |
| `MCP_TOOLS_PAGE_SIZE` | http, stdio | No | None | Tool list page size. |
| `MCP_DISABLED_TOOLS` | http, stdio | No | None | Tool name patterns to disable. |
| `MCP_DISABLED_ACTIONS` | http, stdio | No | None | Actions to disable. |
| `MCP_DISABLE_DESTRUCTIVE` | http, stdio | No | `false` | Disable destructive tools. |
| `MCP_DISABLE_ROLE_FILTER` | http, stdio | No | `false` | Disable role filtering. |
| `MCP_CONFIRM_DESTRUCTIVE` | http, stdio | No | `false` | Request confirmation for destructive operations. |
| `MCP_CONFIRM_FALLBACK` | http, stdio | No | None | Confirmation fallback policy. |
| `MCP_DISABLE_PROMOTION` | http, stdio | No | `false` | Disable tool promotion. |
| `MCP_PROMOTE_THRESHOLD` | http, stdio | No | None | Tool promotion threshold. |
| `MCP_PROMOTE_WINDOW_DAYS` | http, stdio | No | None | Tool promotion window. |
| `MCP_SYNCHRONOUS_WRITES` | http, stdio | No | None | Control synchronous upstream writes. |
| `MCP_ACCESS_REGISTRY_URL` | http | No | None | Access registry base URL. Unset disables the registry. Must be https unless it is loopback. Stdio exits 1 with a ConfigError when it is set. |
| `MCP_ACCESS_REGISTRY_AUTH` | http | No | None | Required when the URL is set: bearer, google-id-token or none. none is for loopback URLs only. Any other value is a ConfigError. |
| `MCP_ACCESS_REGISTRY_TOKEN` | http | No | None | Bearer secret for the registry. Required when MCP_ACCESS_REGISTRY_AUTH is bearer. |
| `MCP_ACCESS_REGISTRY_AUDIENCE` | http | No | None | Identity token audience. Required when MCP_ACCESS_REGISTRY_AUTH is google-id-token. |
| `MCP_ACCESS_REGISTRY_CONNECTOR` | http | No | `netsapiens-mcp` | Connector ID sent to the registry. |
| `MCP_ACCESS_REGISTRY_MAX_STALE_SECONDS` | http | No | `600` | Last-known-good window in seconds, 0 to 3600. The registry cannot extend it. |
| `MCP_ACCESS_REGISTRY_TIMEOUT_MS` | http | No | `3000` | Registry request timeout in milliseconds, 500 to 30000. |
<!-- /facts:env-table -->

## Library Usage

`netsapiens-mcp` exposes its core auth, storage, and client primitives as an importable library for custom servers:

```typescript
import {
  NetSapiensClient,
  NetSapiensAuthProvider,
  createStore,
  createSqliteStore,
  createFirestoreStore,
  createMemoryStore,
} from 'netsapiens-mcp/lib';
```

Standalone legacy fence operations require an explicit `identityKey`. Derive it with `deriveStoreKey` from the namespace's existing `MCP_SESSION_SECRET`, and use the same pinned secret version for every writer in that namespace. Pass the key to `withLegacyOperation`, direct upstream claim and reconciliation calls, and `getCutoverOperationDocRef`. Missing or mismatched keys are refused; existing raw-ID operation records require an explicit upgrade.

Caller-supplied operation IDs remain unchanged in `ctx.id`. The separate `ctx.storageId` identifies the keyed durable record; do not treat an ID's prefix as evidence that it is already encoded.
