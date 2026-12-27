# Consent Protocol

> **Status**: Production Ready  
> **Last Updated**: February 2026  
> **Principle**: Consent-First, BYOK, Zero-Knowledge


## Visual Context

Canonical visual owner: [consent-protocol](../README.md). Use that map for the top-down system view; this page is the narrower detail beneath it.

## Visual Map

Two token lanes cross one trust boundary: the vault-owner lane bootstrapped from
Firebase, and the delegated-app lane that only ever yields ciphertext. Everything
below the client box is server-side; the vault key never appears there.

```mermaid
flowchart TB
  subgraph client["Client trust boundary, memory only"]
    fb["Firebase ID token<br/>identity only, about 1h"]
    vaultctx["hushh-webapp/lib/vault/vault-context.tsx<br/>vault key + VAULT_OWNER token<br/>React state, never persisted"]
  end

  subgraph bootstrap["Bootstrap, the only Firebase-auth consent route"]
    vot["POST /api/consent/vault-owner-token<br/>verify_firebase_bearer, reuse when over 1h left"]
    issue["issue_token<br/>hushh_mcp/consent/token.py<br/>HMAC-signed HCT, 24h"]
    internal["internal_access_events<br/>vault-owner session ledger"]
  end

  subgraph delegated["Delegated app lane, scoped tokens"]
    req["POST /api/v1/request-consent<br/>rejects vault.owner, pkm.read, pkm.write,<br/>and retired scopes"]
    audit["consent_audit<br/>REQUESTED, CONSENT_GRANTED,<br/>CONSENT_DENIED, REVOKED"]
    approve["POST /api/consent/pending/approve<br/>VAULT_OWNER only<br/>issue_token + store_consent_export"]
    exports["consent_exports<br/>encrypted_data, iv, tag,<br/>wrapped_key_bundle"]
  end

  subgraph enforce["Enforcement on every gated call"]
    dep["Token gates in api/middleware.py<br/>require_vault_owner_token, require_consent_scope"]
    vt["validate_token<br/>prefix, HMAC, expiry, retired-scope reject"]
    sm["scope_matches<br/>vault.owner satisfies every scope"]
    vtdb["validate_token_with_db<br/>scoped fail closed, vault.owner grace"]
    revoked["_revoked_tokens<br/>bounded in-memory cache"]
  end

  routes["Consent-gated routes<br/>/api/kai/*, /api/pkm/*,<br/>/api/consent/pending, /api/consent/data"]
  revoke["POST /api/consent/revoke"]

  fb --> vot
  vot --> issue
  issue --> internal
  issue --> vaultctx
  vaultctx --> dep
  req --> audit
  audit --> approve
  approve --> audit
  approve --> exports
  approve --> dep
  dep --> vt
  vt --> sm
  vt --> vtdb
  vtdb --> revoked
  vtdb --> routes
  routes --> exports
  revoke --> revoked
  revoke --> audit
```

---

## Overview

The Hussh platform enforces a **consent-first architecture** where all information access is gated by consent tokens. This document is the authoritative reference for the consent protocol implementation.

Founder-language mapping:

- `Capability Tokens` are implemented here as `VAULT_OWNER`, agent scoped tokens, and developer-token-backed grants
- `PCHP` is implemented today through the consent request, approval, status, and encrypted scoped export flow
- `Cryptographic Primitives` are implemented through BYOK, local unlock, ciphertext storage, and wrapped export keys
- `Tamper-Evident History` is implemented through audit tables and export revisions, not a Merkle-sealed ledger

**Core Principle**: All information access requires a consent token. In founder language this is the current Capability Token model. Vault owners are NOT special - they use `VAULT_OWNER` tokens.

```
Traditional     ❌  if (userOwnsVault) { allow(); }
Hussh Approach  ✅  if (validateToken(VAULT_OWNER)) { allow(); }
```

---

## Security Layers

```
┌─────────────────────────────────────────────────────────────────┐
│                     User Authentication Flow                     │
├─────────────────────────────────────────────────────────────────┤
│ Layer 1: Firebase Auth    → OAuth (ACCOUNT - who you are)       │
│          Google Sign-In → Firebase ID token                     │
│                                                                  │
│ Layer 2: Vault Unlock     → Passphrase/Recovery (KNOWLEDGE)     │
│          PBKDF2 key derivation (100k iterations)                │
│          Zero-knowledge (passphrase never sent to server)       │
│                                                                  │
│ Layer 3: VAULT_OWNER Token → Cryptographic Consent (DATA ACCESS)│
│          Issued after vault unlock, 24h expiry                  │
│                                                                  │
│ Layer 4: Agent Tokens     → Scoped Operations                   │
│          Domain-specific, 7-day expiry                          │
└─────────────────────────────────────────────────────────────────┘
```

---

## Token Hierarchy

### Single Token Model

```
┌─────────────────────────────────────────────────────────────────┐
│                    AUTHENTICATION FLOW                          │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  ┌──────────────┐    Firebase Token    ┌──────────────────────┐ │
│  │   Firebase   │ ─────────────────────▶ /vault-owner-token   │ │
│  │   Sign-In    │                      │ (Bootstrap ONLY)     │ │
│  └──────────────┘                      └──────────┬───────────┘ │
│                                                   │             │
│                                        Issues VAULT_OWNER       │
│                                                   │             │
│                                                   ▼             │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │                    VAULT_OWNER TOKEN                      │  │
│  │  Contains: user_id, agent_id, scope, expires_at, sig     │  │
│  │  Proves: Identity + Consent + Vault Unlocked             │  │
│  └──────────────────────────────────────────────────────────┘  │
│                              │                                  │
│              ┌───────────────┼───────────────┐                  │
│              ▼               ▼               ▼                  │
│       ┌──────────┐    ┌──────────┐    ┌──────────┐             │
│       │ Kai Chat │    │ Portfolio│    │ World    │             │
│       │ Routes   │    │ Routes   │    │ Model    │             │
│       └──────────┘    └──────────┘    └──────────┘             │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```

### Token Types

| Token Type             | Purpose                    | When Used                            | Duration |
| ---------------------- | -------------------------- | ------------------------------------ | -------- |
| **Firebase ID Token**  | Identity verification only | Bootstrap: issuing VAULT_OWNER token | 1 hour   |
| **VAULT_OWNER Token**  | Consent + Identity         | ALL consent-gated information operations    | 24 hours |
| **Agent Scoped Token** | Delegated access           | Third-party agent operations         | 7 days   |

**Key Principle**: VAULT_OWNER token proves both identity AND consent. Firebase is ONLY used to bootstrap the VAULT_OWNER token issuance.

### Delegated-Agent Boundary

The consent protocol has multiple delegated-agent mechanisms. They are related, but not interchangeable:

1. External MCP agents use scoped consent plus encrypted scoped exports. Hosted MCP returns ciphertext and wrapped key metadata, not plaintext user information.
2. Agent One's contained invocation preview uses `X-Consent-Token` scoped `cap.one.invoke` and developer-principal checks before framing intent. It is not advertised as official A2A v1.
3. Specialist A2A gates validate their own specialist scopes.
4. TrustLinks are signed A2A delegation proofs. They do not replace consent tokens or encrypted exports; session-bound TrustLinks should be verified with the server-derived session id when replay protection is required.

Cross-cutting contract: [docs/architecture/identity/agent-delegation-boundary.md](../../../docs/architecture/identity/agent-delegation-boundary.md).

### Automated Test Token Policy

- Automated test suites must use fixture-issued tokens from `consent-protocol/tests/conftest.py`.
- `consent-protocol/tests/dev_test_token.py` is for manual/debug workflows only.
- CI must not depend on `.env` token helpers or `HUSHH_DEVELOPER_TOKEN` for consent-route coverage.

### Streaming Contract Policy

- All Kai streaming routes use canonical SSE envelopes (`schema_version`, `stream_id`, `stream_kind`, `seq`, `event`, `terminal`, `payload`).
- Route producers must emit explicit `event:` frames with envelope `event` parity.
- No legacy stream shape support is permitted for new work.
- Contract reference: `docs/development/streaming/streaming-contract.md`.

---

## Route Categories

### 1. Public Routes (No Auth)

```
GET  /health
GET  /kai/health
GET  /api/investors/*          # Public SEC data
GET  /api/v1/list-scopes
```

### 2. Developer Routes (Developer API Enabled)

```
GET  /api/v1/list-scopes              # Generic scope catalog
GET  /api/v1/user-scopes/{user_id}    # Developer-token protected dynamic scope discovery
POST /api/v1/request-consent          # Create or reuse consent for one discovered scope
```

### 3. Bootstrap Route (Firebase Only)

Exactly one consent route accepts a Firebase bearer, and it exists to mint the
VAULT_OWNER token:

```
POST /api/consent/vault-owner-token    # Issues VAULT_OWNER token
```

The `/api/consent/pending*` routes are **not** bootstrap routes. Every one of
them takes `Depends(require_vault_owner_token)` in `api/routes/consent.py`, so
the vault must already be unlocked before pending requests can be listed,
approved, or denied.

### 4. Consent-Gated Routes (VAULT_OWNER Required)

ALL information access routes require VAULT_OWNER token:

```
# Kai Chat
POST /api/kai/chat
GET  /api/kai/chat/history/{id}
GET  /api/kai/chat/conversations/{user_id}
GET  /api/kai/chat/initial-state/{user_id}
POST /api/kai/chat/analyze-loser

# Kai Portfolio & PKM Data Retrieval
POST /api/kai/portfolio/import
GET  /api/kai/portfolio/summary/{user_id}
GET  /api/consent/data                  # Get encrypted export
GET  /api/consent/active                # List active tokens (api/routes/session.py)
GET  /api/consent/pending               # Dashboard: View pending
POST /api/consent/pending/approve       # Dashboard: Approve request

# Third-party consent requests enter through the developer surface,
# POST /api/v1/request-consent. There is no /api/consent/request-consent.

# Kai personalization storage
# Optional intro data is stored in encrypted PKM path `financial.profile`.
# No `/api/kai/preferences/*` endpoints exist.

# MCP Server Data Access
# MCP tools access vault data via the consent-gated endpoint:
GET  /api/consent/data                   # MCP reads data with consent token
```

---

## Implementation

### Backend Middleware

The `require_vault_owner_token` dependency validates VAULT_OWNER tokens:

```python
# consent-protocol/api/middleware.py
from api.middleware import require_vault_owner_token

@router.post("/chat")
async def kai_chat(
    request: KaiChatRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    # token_data contains: user_id, agent_id, scope, token
    if token_data["user_id"] != request.user_id:
        raise HTTPException(status_code=403, detail="User ID mismatch")
    # Proceed with consent-gated operation
```

### Token Validation (Hierarchical)

```python
# consent-protocol/hushh_mcp/consent/token.py
def validate_token(token_str, expected_scope=None):
    """
    Validates token and checks scope.
    HIERARCHICAL CHECK: VAULT_OWNER satisfies ALL scopes.
    """
    # Check in-memory revocation
    if token_str in _revoked_tokens:
        return False, "Token has been revoked", None

    # Decode and verify signature...

    # VAULT_OWNER satisfies any scope (Master Key)
    is_owner = scope == ConsentScope.VAULT_OWNER

    # Use scope_str for dynamic dot-notation matching
    granted_scope_str = token_obj.scope_str
    if expected_scope and not is_owner:
        from hushh_mcp.consent.scope_helpers import scope_matches
        if not scope_matches(granted_scope_str, expected_scope):
            return False, f"Scope mismatch: token has '{granted_scope_str}', but '{expected_scope}' required", None

    return True, None, token_obj
```

### Frontend Credential Storage (Memory-Only for Secrets)

**CRITICAL SECURITY MODEL**: Both vault key and VAULT_OWNER token are stored in React state (Zustand / memory only). Browser storage may still be used for selected non-sensitive UI/cache information.

```typescript
// hushh-webapp/lib/vault/vault-context.tsx
const unlockVault = useCallback(
  (key: string, token: string, expiresAt: number) => {
    // SECURITY: Both key and token stored in React state (memory only)
    // This avoids storage persistence; it does not make runtime state XSS-safe.
    setVaultKey(key);
    setVaultOwnerToken(token);
    setTokenExpiresAt(expiresAt);

    // Sensitive credentials stay in memory; no storage persistence for key/token
  },
  [],
);
```

**Storage Policy**: Sensitive credentials remain memory-only. Non-sensitive cache/settings values may use `localStorage`/`sessionStorage` where explicitly documented.

### Service Layer Token Access

Services MUST receive the token as an explicit parameter from components that have access to `useVault()` hook:

```typescript
// ✅ CORRECT - Token passed explicitly from useVault() hook
async deleteAccount(vaultOwnerToken: string): Promise<Result> {
  if (!vaultOwnerToken) {
    throw new Error("VAULT_OWNER token required");
  }
  // Use token...
}

// ✅ CORRECT - Component passes token from context
const { vaultOwnerToken } = useVault();
await AccountService.deleteAccount(vaultOwnerToken);
```

---

## Tri-Flow Architecture

### Web Flow

```
Component → Service → Next.js Proxy → Python Backend
                         ↓
              Authorization: Bearer {vault_owner_token}

### Integrated Notification Flow (FCM-Only)
The system uses a unified FCM (Firebase Cloud Messaging) pipeline for both Web and Native.
1. **Backend** signals the first-party app over the SSE stream in
   `api/routes/sse.py` (`/api/consent/events/{user_id}`); push helpers in
   `hushh_mcp/services/push_notifications.py` cover the data and connection
   cases.
2. **Device** receives notification (Foreground: custom event, Background: system tray).
3. **App** UI polls `/api/consent/pending` or refreshes state from the event.
```

### Native Flow (iOS/Android)

```
Component → Service → Capacitor Plugin → Python Backend
                           ↓
              Authorization: Bearer {vault_owner_token}
```

### Plugin Implementation

**iOS (Swift)**:

```swift
@objc func chat(_ call: CAPPluginCall) {
    guard let vaultOwnerToken = call.getString("vaultOwnerToken") else {
        call.reject("Missing vaultOwnerToken")
        return
    }
    request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
}
```

**Android (Kotlin)**:

```kotlin
@PluginMethod
fun chat(call: PluginCall) {
    val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
        call.reject("Missing vaultOwnerToken")
        return
    }
    requestBuilder.addHeader("Authorization", "Bearer $vaultOwnerToken")
}
```

---

## Consent Scopes

### Master Scope

| Scope           | Value         | Description                                                                           |
| --------------- | ------------- | ------------------------------------------------------------------------------------- |
| **VAULT_OWNER** | `vault.owner` | Master scope - satisfies ANY other scope. Granted only to vault owner via BYOK login. |

### Static Scopes

| Category | Scope | Description |
| -------- | ----- | ----------- |
| **Master** | `vault.owner` | Master scope - satisfies ALL other scopes |
| **Portfolio** | `portfolio.import` | Import portfolio information |
| | `portfolio.analyze` | Analyze portfolio holdings |
| | `portfolio.read` | Read portfolio summaries |
| **Chat** | `chat.history.read` | Read chat conversation history |
| | `chat.history.write` | Write/create chat messages |
| **Embeddings** | `embedding.profile.read` | Read computed embedding profiles |
| | `embedding.profile.compute` | Compute new embedding profiles |
| **PKM** | `pkm.read` | Read PKM attributes |
| | `pkm.write` | Write PKM attributes |
| | `pkm.metadata` | Access PKM metadata |
| **Agent One** | `cap.one.invoke` | Create or resume a task only; downstream information and actions require exact attenuated authority |
| **Agent Kai** | `agent.kai.analyze` | Run Kai analysis pipelines |
| | `agent.kai.debate` | Run Kai debate/reasoning |
| | `agent.kai.infer` | Run Kai inference |
| | `agent.kai.chat` | Kai chat interactions |
| **Agent Nav** | `agent.nav.review` | Review consent, privacy, vault, and scope decisions |
| **Agent KYC** | `agent.kyc.process` | Process identity workflow requirements inside the granted scope |
| **External** | `external.sec.filings` | Access SEC filing information |
| | `external.news.api` | Access news API information |
| | `external.market.data` | Access market information feeds |
| | `external.renaissance.data` | Access Renaissance information |

### Dynamic Scopes

```
attr.{domain}.{attribute_key}   # Specific attribute
attr.{domain}.*                  # All attributes in domain
attr.{domain}.{subintent}.*      # All attributes under a subintent subtree
```

Examples:

- `attr.financial.holdings`
- `attr.{domain}.{path}`
- `attr.{domain}.*`
- `attr.financial.profile.*`

Dynamic scopes are discovered at runtime from PKM metadata and `domain_registry`.
Use `GET /api/pkm/scopes/{user_id}` (or MCP
`search_user_scopes(user_identifier, query?, domain?)`) instead of hardcoding
domains. Omit the MCP query to page through every scope available to that user;
the identifier is resolved internally and is never returned.

### Scope Hierarchy

```
vault.owner (Master - satisfies ALL scopes)
    ├── portfolio.*
    ├── chat.history.*
    ├── embedding.profile.*
    ├── pkm.*
    ├── agent.kai.*
    ├── external.*
    └── Dynamic attribute scopes:
        pkm.read
            └── attr.{domain}.*
                └── attr.{domain}.{key}
```

---

## Token Lifecycle

```
┌─────────────────────────────────────────────────────────────────┐
│                    VAULT_OWNER TOKEN LIFECYCLE                   │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│ 1. ISSUANCE                                                      │
│    User unlocks vault → Backend issues token → Stored in DB     │
│                                                                  │
│ 2. REUSE                                                         │
│    User unlocks again → Backend finds existing → Returns same   │
│                         (while valid, >1h remaining)             │
│                                                                  │
│ 3. VALIDATION                                                    │
│    Every API call → validate_token() → Allow/Deny               │
│                                                                  │
│ 4. EXPIRY                                                        │
│    After 24h → Token invalid → User must unlock again           │
│                                                                  │
│ 5. LOGOUT                                                        │
│    User logs out → Token cleared from memory → Session ended    │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

---

## Database Tables

### consent_audit (PRIMARY TABLE)

The `consent_audit` table is the **single source of truth** for all consent token operations. It uses an event-sourcing pattern where each action creates a new row, and the latest **state-transition** row per request (or per scope, for scope-keyed reads) determines current state.

Action catalogue:

- `REQUESTED`: a request was opened; the row carries `request_id`, `scope_description` and `poll_timeout_at`.
- `CONSENT_GRANTED`: the owner approved; the row carries the token and `expires_at`.
- `CONSENT_DENIED`: the owner declined the request.
- `CANCELLED`: the requester withdrew the request before the owner answered; it is terminal, and a withdrawn request never gains a later `TIMEOUT` row.
- `REVOKED`: the owner (or the expiry worker) withdrew a grant that had been issued.
- `TIMEOUT`: the timeout job closed a `REQUESTED` row that passed `poll_timeout_at` with no resolving action; a request already carrying `CANCELLED`, `CONSENT_DENIED`, `CONSENT_GRANTED`, `REVOKED` or `TIMEOUT` is skipped.
- `EXPORT_READ`: the requester opened a live grant; it is an audit record, not a state transition.
- `MEMORY_DELETED`, `REPLY_STOPPED`, `DEVICE_REMOVED`: the owner's receipt for something they took back inside their private agent. The pod reports it on its heartbeat; the hub writes it once, by the receipt id in `token_id`. It has no `request_id`, sends no notification and never names the memory, reply or device.

State rule: `EXPORT_READ` is a non-transition audit row. `get_request_status`, `get_recent_consent_events` and the background-action set (`_BACKGROUND_CONSENT_ACTIONS`) exclude it, so a read of a live grant never shadows the `CONSENT_GRANTED` row that is the request's current state.

```sql
CREATE TABLE consent_audit (
  id SERIAL PRIMARY KEY,
  token_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,          -- 'self' for VAULT_OWNER, agent name otherwise
  scope TEXT NOT NULL,             -- 'vault.owner', 'agent.kai.analyze', etc.
  action TEXT NOT NULL,            -- see the action catalogue above
  issued_at BIGINT NOT NULL,
  expires_at BIGINT,
  revoked_at BIGINT,
  metadata JSONB,
  token_type VARCHAR(20) DEFAULT 'consent',
  ip_address VARCHAR(45),
  user_agent TEXT,
  request_id VARCHAR(32),          -- For consent request tracking
  scope_description TEXT,
  poll_timeout_at BIGINT           -- For pending consent requests
);

CREATE INDEX idx_consent_user ON consent_audit(user_id);
CREATE INDEX idx_consent_token ON consent_audit(token_id);
CREATE INDEX idx_consent_audit_created ON consent_audit(issued_at DESC);
CREATE INDEX idx_consent_audit_user_action ON consent_audit(user_id, action);
CREATE INDEX idx_consent_audit_request_id ON consent_audit(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_consent_audit_pending ON consent_audit(user_id) WHERE action = 'REQUESTED';
```

---

## Security Properties

### 1. Consent-First

- No information access without valid VAULT_OWNER token
- Token proves user has unlocked their vault (consented)
- All routes enforce token validation at middleware level
- Async MCP tool auth paths and async ADK tools use DB-backed validation (`validate_token_with_db`) to reject revoked tokens consistently across Cloud Run instances. Sync-decorated tools remain memory-only until they migrate to async execution.

### 2. BYOK (Bring Your Own Key)

- Vault key stays client-side (memory only)
- Backend stores ciphertext only
- VAULT_OWNER token proves key possession without revealing key

### 3. Zero-Knowledge

- Server cannot decrypt user information
- Token validation is cryptographic (HMAC signature)
- Cross-instance revocation via database check

### 4. Token Hierarchy

- VAULT_OWNER scope satisfies ALL other scopes
- Scoped tokens for delegated access
- Time-limited tokens with expiration

### 5. XSS Protection (Memory-Only Storage)

**CRITICAL**: Both vault key AND VAULT_OWNER token are stored ONLY in React state (memory). This limits persistence and exposure through browser storage; it does not prevent malicious same-origin JavaScript from accessing the running application.

```
┌─────────────────────────────────────────────────────────────┐
│                    MEMORY ONLY (not persisted)              │
├─────────────────────────────────────────────────────────────┤
│  Vault Key        → React State (VaultContext / Zustand)    │
│  VAULT_OWNER Token → React State (VaultContext / Zustand)   │
├─────────────────────────────────────────────────────────────┤
│  Secrets in memory: vault key/token are not persisted       │
│  Non-sensitive cache/settings may use browser storage       │
└─────────────────────────────────────────────────────────────┘
```

**Why this matters**:
- XSS attacks can read `sessionStorage` and `localStorage`
- React component state is not an isolation boundary against XSS
- Storage reads cannot retrieve keys or tokens that the application never persisted; memory-only handling does not protect against malicious same-origin JavaScript.
- Script admission, output sanitization and other XSS defenses remain necessary

**Service layer pattern**:
- Services MUST receive token as explicit parameter
- Services MUST NOT access browser storage APIs
- Components with `useVault()` access pass token to services

---

### 6. Consent inside One chat

A person asks One about someone else; One offers what that person can share and
the asker sends the request from the chat. The asking turn shows `Waiting for
{name}'s approval`. The owner gets a bare push (`{Name} asked to see your
information`) and reviews the details in their app after unlock. Approving
encrypts the export in the owner's browser to the requester's connector key
(`X25519-AES256-GCM` wrapped key; the server stores ciphertext and the wrapped
key only, `export_key` is null). When the ledger shows the answer, the
requester's own device decrypts the export and One's follow-up turn in the same
conversation reads it as a one-turn, in-memory block. That turn runs no tools
(enforced in code), so it can only answer in words. One's answer is part of the
requester's conversation, sealed with their chat key like any message they
received; it is not withdrawn when the grant later ends or is revoked. Declines
and expiries continue the chat with an honest outcome and carry no values.

What reaches the model:

- **The person's own memory**, sensitive categories included (Health,
  Financial), decrypted on their device and sent as the per-turn packet. The
  packet is filled fairly across sections, shallow facts first, so one large
  category cannot crowd others out. Credentials, regulated identifiers, raw
  source material and quarantined records stay excluded, as before.
- **Another person's information only through an approved grant**: the server
  admits it only for the requester who owns the bundle, only in the
  conversation that sent the request, only when the ledger's current outcome is
  an approval, and only once. The decrypted text is never persisted or logged,
  and no tool runs in that turn, so it cannot be saved to the requester's memory.

## Compliance

### CCPA

| Requirement      | Implementation                            |
| ---------------- | ----------------------------------------- |
| Right to Know    | Export `consent_audit` table              |
| Right to Delete  | Token revocation + vault deletion         |
| Right to Opt-Out | No information sharing without consent tokens    |
| Proof of Consent | Cryptographic tokens = verifiable consent |

### GDPR

| Requirement        | Implementation                        |
| ------------------ | ------------------------------------- |
| Lawful Basis       | Consent tokens = explicit consent     |
| Consent Management | Token expiry, revocation, audit trail |
| Information Minimization  | Scoped tokens limit agent access      |
| Right to Erasure   | Vault deletion + token revocation     |

---

## Files Reference

### Backend

- `consent-protocol/api/middleware.py` - Token validation dependencies
- `consent-protocol/hushh_mcp/consent/token.py` - Token crypto + validation
- `consent-protocol/api/routes/consent.py` - Consent endpoints
- `consent-protocol/api/routes/finance/chat.py` - Chat endpoints
- `consent-protocol/api/routes/finance/portfolio.py` - Portfolio endpoints

### Frontend

- `hushh-webapp/lib/vault/vault-context.tsx` - Token storage
- `hushh-webapp/lib/services/api-service.ts` - Service layer
- `hushh-webapp/lib/capacitor/kai.ts` - Plugin interface
- `hushh-webapp/lib/capacitor/plugins/kai-web.ts` - Web fallback

### Native

- `hushh-webapp/ios/App/App/Plugins/KaiPlugin.swift` - iOS plugin
- `hushh-webapp/android/app/src/main/java/com/hussh/app/plugins/Kai/KaiPlugin.kt` - Android plugin

---

## See Also

- [Personal Knowledge Model](./personal-knowledge-model.md) -- Database architecture
- [Agent Development](./agent-development.md) -- Building new agents and operons
- [Kai Agents](./kai-agents.md) -- Multi-agent financial analysis system
- [Environment Variables](./env-vars.md) -- Backend configuration reference

### First-party Calendar workspace authority

`POST /api/one/calendar/schedule/today`,
`POST /api/one/calendar/schedule/availability`,
`POST /api/one/calendar/invitations`, and
`POST /api/one/calendar/board/day` use verified Firebase identity
plus the owner's active, scoped Google Calendar OAuth consent grant instead of
a VAULT_OWNER token. The server derives the owner from the bearer and verifies
the selected owner-bound Calendar connection/grant before and after provider reads. Firebase
alone, a Mail-only grant, or a disconnected Calendar never authorizes a read.
The direct Calendar workspace also has explicit Firebase-authenticated mutation
routes: `/attendance/rsvp/review|confirm` for mail-free accept/decline,
`/attendance/workspace/review|confirm` for owner-reviewed organizer Mail and
alternative times, and `/conflicts/workspace/review|confirm` for reviewed
cross-account resolution. These use the selected owner's active Google Calendar
and, where needed, Gmail OAuth grants. Sealed, short-lived review plans bind
the exact owner, account, event version, recipient and message; confirmation
claims the review once and reports Calendar and Mail outcomes separately.
The RSVP confirm route rejects a plan with Mail or proposed-time effects.
None of these routes grants vault/PKM or delegated-agent authority or mints a
broad owner token. Vault lock/HCT revocation does not revoke this first-party
workspace grant; Calendar disconnect and Firebase invalidation do. Responses
are private/no-store. Legacy chat, pod and delegated routes retain their HCT gates.


Calendar Follow-ups workspace routes additionally use Firebase plus the selected
account's current Gmail read grant and enabled monitor generation. This bounded
authority covers saved projections, original-email links, reminder mutations,
scan scheduling and follow-up-specific booking review/execute/linkage. Booking
reviews are sealed to owner/account/request/revision, Mail epoch, monitor
generation and the expiring one-use Calendar proposal. Creation rechecks the
request and grants immediately before provider dispatch. General Calendar
proposal routes and the legacy raw Follow-ups `/source` endpoint retain their
vault-owner gates. Vault lock does not withdraw this workspace grant; sign-out,
Google grant loss and monitoring opt-out do. No vault/PKM authority is minted.
