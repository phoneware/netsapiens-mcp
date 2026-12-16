<p align="center">
  <img alt="NetSapiens MCP Server" src="https://github.com/phoneware/netsapiens-mcp/raw/main/docs/assets/mark.svg" width="160">
</p>

<h1 align="center">NetSapiens MCP Server</h1>

<p align="center">
  <b>Run your NetSapiens phone system from Claude, ChatGPT, or any MCP client.</b><br>
  Each person signs in as themselves, and their assistant gets tools for calls, voicemail, messages, queues, agents, and provisioning.
</p>

<p align="center">
  <a href="#-quickstart">Quickstart</a> &middot;
  <a href="#-connecting-mcp-clients">Connect a client</a> &middot;
  <a href="https://github.com/phoneware/netsapiens-mcp/blob/main/docs/reference.md">Reference</a> &middot;
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://github.com/phoneware/netsapiens-mcp/releases"><img src="https://img.shields.io/badge/release-v3.0.0-blue.svg" alt="Release"></a>
  <a href="https://github.com/phoneware/netsapiens-mcp/actions/workflows/ci.yml"><img src="https://github.com/phoneware/netsapiens-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://metrics.stoop.build/r/opz6gyj2wnirdeometh7kqgr7u"><img src="https://metrics.stoop.build/b/opz6gyj2wnirdeometh7kqgr7u.svg" alt="Net CI time saved in this repository over the last 30 days"></a>
  <img src="https://img.shields.io/badge/MCP-compatible-0891b2.svg" alt="MCP compatible">
  <img src="https://img.shields.io/badge/node-%E2%89%A522.13-3c873a.svg" alt="Node 22.13 or later">
</p>

---

## 💬 Ask it things

| Say this | The assistant uses |
|---|---|
| "Why did the call from 602-555-0143 go to voicemail?" | `diagnose_call` |
| "How many calls did we take yesterday?" | `call_volume` |
| "Which queues have people waiting right now?" | `queue_health` |
| "Tell me everything about Dana Reyes." | `user_profile` |
| "Summarize my new voicemails." | `voicemail_inbox_summary` |
| "Forward my calls to my cell." | `schedule_forwarding` |
| "Move me from Support to Sales." | `switch_queue` |
| "Set up a new user with a desk phone and a number." | `provision_user` |

## ✨ Highlights

- 🔐 **Sign in as yourself.** In HTTP mode, users log in through an OAuth 2.1 browser flow. Passwords never reach the model.
- 🎚️ **Sees what your role allows.** Four role tiers, from user to system admin, decide which tools each person gets.
- 🧬 **Matches your host.** The server reads your NetSapiens release (44.3 through 46.0) and serves the tools documented for it.
- 🛠️ **More than 40 task-shaped tools.** Find a user, trace a call, check a queue, read a voicemail, provision a queue.
- 🔎 **The whole API.** More than 1,300 operations are available through `search_api` and `call_api`.
- 💾 **Stays signed in.** Sessions live in an encrypted SQLite store and survive restarts. Add Firestore to share them across instances.
- 🛡️ **Guardrails you control.** Read-only mode, destructive-action confirmation, per-tool disable patterns, and automated secret scrubbing.
- **Optional disclosure review.** Withhold unreviewed tool output for every role, or measure eligible text in shadow mode without releasing it. Shadow requires a signed BAA and zero data retention for the TypeSafe key organization before using customer data. See the [reference](docs/reference.md#disclosure-review-optional).
- 📦 **Runs anywhere.** `npx` for a single user, Docker Compose for a team, or import it as a library.

## 🧭 How it works

<p align="center">
  <img alt="An AI client connects to the NetSapiens MCP Server, which calls the NetSapiens API as the signed-in user" src="https://github.com/phoneware/netsapiens-mcp/raw/main/docs/assets/how-it-works.svg" width="900">
</p>

The official server at `docs.ns-api.com/mcp` helps an assistant read the API documentation. This server lets the assistant work on your system as the signed-in user, with that user's permissions.

## 🚀 Quickstart

### Local Stdio (Single User via npx)

Run the server directly from the npm registry using `npx`:

```sh
export NETSAPIENS_API_URL="https://netsapiens.example.com"
export NETSAPIENS_API_TOKEN="your-api-token"

npx --yes netsapiens-mcp@3
```

Alternatively, provide OAuth credentials for stdio authentication:

```sh
export NETSAPIENS_API_URL="https://netsapiens.example.com"
export NETSAPIENS_OAUTH_CLIENT_ID="your-client-id"
export NETSAPIENS_OAUTH_CLIENT_SECRET="your-client-secret"
export NETSAPIENS_OAUTH_USERNAME="you@example.com"
export NETSAPIENS_OAUTH_PASSWORD="your-password"

npx --yes netsapiens-mcp@3
```

### Hosted HTTP (Docker Compose)

Deploy the multi-user HTTP service with SQLite persistence:

```sh
# Copy sample configuration and set your secret
cp .env.example .env
# Edit .env with NETSAPIENS_API_URL, a random 32+ character MCP_SESSION_SECRET,
# and a stable unique MCP_MFA_REPLAY_AUDIENCE for this persistent store.

docker compose up -d
```

The service will listen on port 3000 at `http://localhost:3000/mcp`.

The unauthenticated `/health` endpoint reports available sign-in methods, effective MFA configuration readiness, the MFA attempt limit, and deployment disclosure status without exposing credentials. Process health remains independent of MFA readiness.
For a direct listener, forwarded IP headers are ignored. Set `MCP_TRUST_PROXY_HOPS=1` only when every request reaches the server through one trusted proxy that controls those headers.
Sign-in attempts share a store-backed limit across server instances. If the store cannot count an attempt, sign-in returns 503. Configure Firestore TTL on `<namespace>_rate_limits.ttlAt`; SQLite upgrades its database to schema 4, which older releases cannot open. Before upgrading SQLite, take and verify a SQLite-aware backup with writes quiesced. Roll back with a schema-4-compatible binary or restore that backup, accepting that writes made after the backup are lost.

### Optional sign-in policy

HTTP operators can set `MCP_SECOND_FACTOR_POLICY` to this JSON object:

```json
{"tiers":["domain_admin","reseller","system_admin"],"acceptProviderSignIn":true,"acceptPastedToken":false,"applyToExistingSessions":true}
```

The policy is disabled when unset and applies only to the primary `NETSAPIENS_API_URL` platform. These tiers select the exact NetSapiens scopes Office Manager, Reseller, and Super User, not Site Manager, Domain Admin, or Call Center Supervisor. Unknown scope or an unavailable identity lookup fails closed without revoking the session.

Selected accounts must complete an explicitly identified NetSapiens authenticator challenge, or use an independently implemented trusted provider sign-in. Trusting provider sign-in is not evidence that the provider performed MFA. Pasted tokens are refused for these scopes with the configuration above. Existing sessions for selected scopes without signed server assurance must sign in again, including sessions issued before this policy existed.

This option rejects malformed configuration and cannot be combined with a custom HTTP auth provider. Rotating `MCP_SESSION_SECRET` invalidates stored assurance signatures, so affected privileged users must sign in again.

## Guardrails

Guardrails are optional. Set `MCP_ACCESS_REGISTRY_URL` to have an access registry decide, for each person who signs in, which accounts may sign in, from which AI apps, which tools they may use, and which kinds of content the connector refuses: call recordings, transcripts, voicemail, message text, AI call summaries and fax pages. Read-only profiles and refusal of unclassified output are available. The registry fails closed when unreachable. It can also select disclosure review per domain, including turning it off when the deployment permits that override. A content denial covers reads. With write access, a profile can still create destinations that carry content elsewhere, so regulated deployments should also deny write access. The registry is not HIPAA compliance and does not redact data. See [docs/access-registry.md](docs/access-registry.md).

## Disclosure review

With no disclosure settings and no domain override, disclosure review is off and adds no disclosure withholding to tool output. Access registry rules still apply when configured. `/health` and the startup log report `off`. In `withhold` mode, responses contain selected server-generated metadata and withheld counts rather than unreviewed fields, free text, identifiers, media, URLs or raw errors. In `shadow` mode, the same data remains withheld while eligible text is sent to TypeSafe for measurement. Model results never permit disclosure. `enforce` refuses startup until a measured profile is approved.

Never send customer data or PHI to TypeSafe until the API key's organization has a signed BAA and zero data retention enabled. The connector checks operator attestations and the approved key verifier, but does not verify the agreement, retention setting or key organization.

The disclosure settings are:

| Setting | Purpose |
|---|---|
| `MCP_DISCLOSURE_REVIEW` | Deployment method: `off` (default), `withhold`, `shadow`, or `enforce`. |
| `MCP_DISCLOSURE_REGISTRY_OFF` | `withhold` (default) keeps a protected deployment protected when a registry decision says `off`; `honor` permits that decision to turn review off. |
| `MCP_TYPESAFE_API_KEY` | Bearer key required for shadow. |
| `MCP_TYPESAFE_ORG_ID` | Key organization identifier, required for shadow and kept as an operator record. |
| `MCP_TYPESAFE_MODEL` | Pinned `jev-x.y.z` model version required for shadow. |
| `MCP_TYPESAFE_BAA_SIGNED` | Set to `true` only after verifying the key organization's signed BAA. |
| `MCP_TYPESAFE_ZDR_ENABLED` | Set to `true` only after verifying zero data retention for that organization. |
| `MCP_TYPESAFE_APPROVED_KEY_SALT_HEX` | Fresh, randomly generated 16-byte salt in lowercase hex for the key verifier. |
| `MCP_TYPESAFE_APPROVED_KEY_SCRYPT_HEX` | Lowercase hex scrypt verifier of the exact approved key. |
| `MCP_TYPESAFE_TIMEOUT_MS` | Shadow request timeout, 1 to 5000 milliseconds, default 5000. |

A registry decision with `disclosure: on` uses `withhold`. A decision with `disclosure: off` never sends text to TypeSafe and follows `MCP_DISCLOSURE_REGISTRY_OFF`. A decision without a setting uses the deployment method. If a call combines domains with different methods, it withholds rather than choosing either domain's preference. See the [reference](docs/reference.md#disclosure-review-optional) for the verifier parameters and [access registry contract](docs/access-registry.md) for the decision format.

`/health` reports the deployment method, the registry override setting and configuration presence flags, not keys, organization identifiers, model values or verifier material. Domain decisions are resolved per call. This is not HIPAA de-identification and does not track information accumulated across a session.

## 🔌 Connecting MCP Clients

[Connecting AI clients](docs/connecting-clients.md) has the steps for each client, the OAuth redirect URI to approve for it in an [access registry](docs/access-registry.md), and the troubleshooting. It covers Claude, ChatGPT and Codex, Gemini, GitHub Copilot, and Microsoft Copilot.

For a hosted deployment, the examples use `https://mcp.example.com/mcp` as a placeholder for your host. With Claude Code:

```sh
claude mcp add --transport http netsapiens https://mcp.example.com/mcp
```

To run the server on one computer over stdio, see [Claude Desktop](docs/connecting-clients.md#claude-desktop) and [Claude Code](docs/connecting-clients.md#claude-code).

## 📚 Documentation

| Guide | What's in it |
|---|---|
| [Reference](https://github.com/phoneware/netsapiens-mcp/blob/main/docs/reference.md) | Role tiers, supported versions, storage, security limits, every environment variable, library usage |
| [Connecting AI clients](docs/connecting-clients.md) | Steps, OAuth redirect URIs and troubleshooting for Claude, ChatGPT and Codex, Gemini, and GitHub or Microsoft Copilot |
| [Contributing](CONTRIBUTING.md) | Development setup and how to submit version observations |
| [Security](SECURITY.md) | Reporting a vulnerability |

## 📄 License

MIT License. See [LICENSE](LICENSE).
