# Changelog

All notable changes to this project will be documented in this file.

## 3.5.0

### Added

- A versioned tool catalog with readable descriptions, policy groups, content classifications, API operations and a SHA-256 sidecar. The package exports both files.
- `/health` reports tool mode, read-only and promotion settings, disabled tool patterns and actions, and the catalog version, hash and runnable count.

### Compatibility

- Tool names, access enforcement and registry decisions are unchanged. The catalog lists multipart-only generated tools separately because dispatch refuses them.

## 3.4.0

### Added

- Optional disclosure review with deny-by-default output and a shadow-only TypeSafe measurement path. Both are off by default. Shadow requires a pinned model, key, organization and operator attestation of a signed BAA and zero data retention. No model verdict releases data. Enforce mode refuses startup until a measured profile is approved.
- Protected mode refuses actions whose selected targets or destructive confirmations cannot be reviewed without exposing withheld data. Shadow requires a key digest attestation and does not log per-category scores.
- Access registry domain decisions can select disclosure review per call. `/health` reports deployment disclosure status and configuration presence without secret values, and startup logs the deployment method.

### Changed

- With an access registry configured, supported explicit foreign-domain selectors in paths, query parameters, top-level request bodies and v1 parameters are judged against that domain's registry decision. Wildcards, comma-separated domains, arrays and unsupported domain-shaped selectors are refused before the request is sent. For example, `target-domain: "*"` is refused even where NetSapiens treats it as no filter; `~` still names the home domain. These checks also apply when disclosure review is off.

## 3.3.0

### Added

- Blocked redirect reports: when an access registry is configured and a signed-in person's AI app is refused because its sign-in return address is not allowed, the connector sends a coalesced report to the registry without blocking sign-in. The report includes no person, token or full address beyond the normalized entry. Reporting stops if the registry does not support it. See `docs/access-registry.md`, "Blocked redirect reports".
- `segment:` platform entries permit one extra path segment after a fixed path, with at most one trailing slash and a literal host. See `docs/access-registry.md`, "Platforms and redirect URIs".

### Changed

- Compatibility: connector 3.2.0 and earlier registry-enabled versions refuse a registry decision containing a `segment:` entry as an invalid contract. They continue serving their last decision for up to the stale limit, then close sign-in. A registry must not send `segment:` entries to a connector older than 3.3.0.

## 3.2.0

### Added

- Optional access registry. Set `MCP_ACCESS_REGISTRY_URL` and a registry decides, for each signed-in person, which accounts may sign in, from which AI apps, which tools they may use, whether they may write, and which content kinds the connector refuses: call recordings, transcripts, voicemail, message text, AI call summaries and fax pages. The registry can only narrow what the environment allows, and it fails closed. Related variables: `MCP_ACCESS_REGISTRY_AUTH`, `MCP_ACCESS_REGISTRY_TOKEN`, `MCP_ACCESS_REGISTRY_AUDIENCE`, `MCP_ACCESS_REGISTRY_CONNECTOR`, `MCP_ACCESS_REGISTRY_MAX_STALE_SECONDS` and `MCP_ACCESS_REGISTRY_TIMEOUT_MS`. It needs the HTTP transport, and `/health` reports `accessRegistry: enforced` while it is on. See `docs/access-registry.md`.
- `scripts/fake-access-registry.mjs`, a programmable registry for tests, and a `registry` leg in `scripts/consumer-e2e.mjs` that runs the packed package against it.
- `docs/connecting-clients.md`, with the steps, OAuth redirect URI and troubleshooting for connecting Claude, ChatGPT and Codex, Gemini, and GitHub Copilot to the hosted server. The README now links to it in place of its older client steps.

### Changed

- MFA challenges are single-use, expire ten minutes after the first prompt, and allow at most five attempts. Sign-in assurance is stored with the session, and `/health` reports sign-in options.
- Forwarded IP headers are ignored by default. Set `MCP_TRUST_PROXY_HOPS=1` only behind one trusted proxy that controls those headers and is the only path to the server.
- Sign-in attempts share one store-backed budget across instances; store failures return 503. SQLite upgrades to schema 4, which older releases refuse. Firestore requires a TTL policy on `<namespace>_rate_limits.ttlAt`. Library backends implement `StoreBackend.hitRateLimit`, stores expose `McpStore.rateLimits`, and `FirestoreCollections` includes `rateLimits`.
- HTTP startup binds the serving listener before opening its store and drops connections until initialization finishes. An occupied port therefore leaves SQLite untouched; failures after binding can still occur after a schema upgrade, so retain a verified pre-upgrade backup.
- A NetSapiens password grant that returns a limited token (`scope` or the token's `user_scope` is `mfa_required`) now shows the MFA prompt instead of signing the person in. A grant without a usable token shows "Authentication failed" and issues no code.
- Each account gets ten MFA passcode submissions an hour, whatever the client IP, across replicas that share one store. Each process with the in-memory store has its own budget. The eleventh submission in that hour gets 429 until the window resets. A store failure gets 503 before NetSapiens is called, and the challenge stays usable.
- Library: `RateLimitBucket` includes `mfa_account`.
- A hook or a resumed sign-in that supplies `nsDomain`, `nsUser`, `nsScope` or `authRedirectUri` now has those values dropped, in every mode. Nothing read them before.
- Strict identity failures are an `Error` subclass with the same message.
- `createApp` with a custom `authProvider` and `MCP_ACCESS_REGISTRY_URL` set throws a `ConfigError`.
- A request whose path value is empty or a dot segment (`.` or `..`, including percent-encoded forms) is refused before any HTTP request, with `success: false` and the message `The request was not sent`. Every other request is unchanged. In registry mode, a path value with a separator or a control character is refused as well.
- In registry mode, NetSapiens requests are sent with redirects disabled, and a 3xx answer is treated as an error.

## 3.1.0

### Added

- `NETSAPIENS_AUTH_MODE=token`: run the HTTP server without a NetSapiens OAuth client. The login page shows only the API key form, and each user pastes a key or token for their own NetSapiens user. The server holds no upstream credential, password and MFA sign-in are refused, and `NETSAPIENS_OAUTH_CLIENT_ID` and `NETSAPIENS_OAUTH_CLIENT_SECRET` are ignored. When an MCP client refreshes its session, the server checks that NetSapiens still accepts the key and ends the session if it does not. `oauth` stays the default and still requires the client. `/health` reports `authMode`.
- Library: `NetSapiensAuthProvider` takes `authMode`, and `nsClientId` and `nsClientSecret` are optional unless it is `oauth`. `RenderPagesOptions.login` receives `tokenOnly`.

### Changed

- The copyright notice in `LICENSE` and the `author` field in `package.json` now name the current copyright holder. The license is still MIT. The last code carried over from the project this was forked from has been rewritten, so the earlier notice is gone.
- Library types: `NetSapiensUser`, `NetSapiensDomain`, `NetSapiensCDR`, `NetSapiensDevice`, `NetSapiensPhoneNumber`, `NetSapiensCallQueue`, `NetSapiensAgent`, `NetSapiensAutoAttendant`, `NetSapiensAnswerRule`, `NetSapiensGreeting`, `NetSapiensVoicemail`, `NetSapiensMusicOnHold` and `NetSapiensBilling` now use the field names in the NetSapiens v2 API documents (for example `name-first-name`, not `first_name`) and keep an index signature for fields a host adds. Code that read the old guessed field names must switch.
- `NetSapiensApiResponse` defaults its type parameter to `unknown`. `loginAgent`, `logoutAgent` and `getAgentStatistics` return `NetSapiensApiResponse<unknown>`.

## 3.0.1

### Fixes

- Build prepared Firestore migration commitments in the same canonical candidate order as their plan.
- Clean up resources created by the Docker proof when an assertion fails.

## 3.0.0

### Breaking Changes

- Node floor: Node 22.13 or later is now required.
- Explicit NetSapiens configuration: `NETSAPIENS_API_URL` is required. The server never falls back to hardcoded default URLs.
- Storage architecture:
  - `store` parameter is now required when instantiating `NetSapiensAuthProvider`.
  - Default store is SQLite with encrypted credentials at rest.
  - `@google-cloud/firestore` is moved to optional peer dependencies. If using `MCP_PERSISTENCE=firestore`, install `@google-cloud/firestore` in the consumer environment.
  - Legacy file token storage (`http-tokens.json` and `MCP_PERSISTENCE=file`) has been removed.
  - `GOOGLE_CLOUD_PROJECT` no longer auto-selects Firestore; set `MCP_PERSISTENCE=firestore` explicitly.
  - `MCP_TOKEN_STORE_PATH`, `FIRESTORE_AUTH_CODES_COLLECTION`, and `FIRESTORE_RESUME_TOKENS_COLLECTION` are removed. Use `MCP_STORE_PATH` and `MCP_STORE_NAMESPACE`.
  - Upgrading to 3.0.0 requires users to sign in again because the encrypted session store format is updated.
- Removed library exports: legacy store implementations (`FirestoreTokenStore`, `FirestoreAuthCodeStore`, and file-based token stores) have been removed. Use `createStore`, `createSqliteStore`, `createFirestoreStore`, or `createMemoryStore`.
- Tool availability:
  - Version-aware tool filtering: tools are now gated based on the target NetSapiens host version.
  - NetSapiens 45.0 and 46.0 tools follow published API documentation.
- Corrected transfer_call semantics:
  - `type: "peer"` is removed because it invoked an undocumented route.
  - Attended transfer now accepts `consult_call_id`, looks up `core-server` and `call-session-id`, and bridges call legs.
  - Blind transfer sends `to` using the documented `call-term-user` parameter.
- AuthHooks: onVerify runs during refresh-token exchange before any upstream refresh grant. If onVerify throws InvalidTokenError, the family is revoked and the client receives 400 invalid_grant. Operational errors preserve the family and return 400 temporarily_unavailable.

### Features

- Encrypted default storage using SQLite on local disk with 0600 file mode.
- Distributed persistence support via Firestore with Cloud Firestore TTL policies.
- Role-aware tool visibility and execution gating across all supported NetSapiens versions.
- Guarded client layer preventing invocation of unsupported routes.
- Streamable HTTP and stdio transports with OAuth 2.1 authorization code flow and PKCE.
- OAuth permanence: permanent refresh families, 30-second replay grace window for response-lost retries, late-replay family revocation, tool-call 401 automatic upstream refresh retry, and transactional v2.4 Firestore adoption.
- Signed Firestore adoption can reconstruct a PR56 session from its complete, identity-consistent refresh record when its access document was removed by TTL, without extending the stored bearer expiry.
- Firestore adoption checks existing target graphs during dry runs and before preparation, rejecting partial or conflicting targets before migration writes.
