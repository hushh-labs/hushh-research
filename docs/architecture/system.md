# How Private Agent One works

[Architecture](README.md) · [Product principles](../product/principles/README.md) · [Documentation](../README.md)

The Web, iOS, and Android clients deliver one unified experience on `one.hussh.si`. The zero-knowledge control plane coordinates identity, consent, and placement without ever seeing plaintext personal information. **One** executes inside an isolated single-container sovereign runtime, invoking bounded specialist tools rather than giving any model unrestricted access to your accounts or vault.

## Visual Map

```mermaid
flowchart TB
  client["Clients<br/>Web · iOS · Android"]
  replica["Encrypted Local Replica<br/>Sub-150ms Passive Reads"]
  control["Zero-Knowledge Control Plane<br/>Identity · PCHP Consent · Wake"]
  edge["Stateless TLS Edge Gateway<br/>12h Session · Fast Self-Heal"]
  runtime["Isolated Sovereign Runtime<br/>Confidential Sandbox · BYOC · Local Puppy"]
  pkm["Zero-Knowledge Encrypted PKM Mirror<br/>Sub-50ms Sync · Zero-Wake Sharing & MCP"]
  storage["Owner Encrypted Storage"]
  sentinel["Stateless Sentinel Egress + Audit"]
  services["Opted-In Models & Services"]

  client --> replica
  replica <--> pkm
  client --> control
  client <--> edge
  edge --> runtime
  control -->|"Signed coordination"| runtime
  runtime <--> pkm
  runtime --> storage
  runtime --> sentinel
  sentinel --> services
```

## Responsibilities

| Component | Owns | Never holds |
| --- | --- | --- |
| **Clients (`one.hussh.si`)** | Local vault unlock, encrypted IndexedDB read replica (`0ms to 150ms`), client-side encryption, and user review | Authority from UI visibility alone |
| **Zero-knowledge control plane** | Identity (`id.hussh.si`), placement, PCHP consent grants, zero-content wake doorbells, and settlement | Permission to read owner plaintext |
| **Encrypted PKM Mirror** | Owner-encrypted ciphertext for `<50ms` cross-device sync, scoped MCP exports, and Scope Paid Sharing without waking sleeping pods | Any `hussh`-held vault decryption key |
| **Single-container sovereign runtime** | `One` and bounded specialists (`Kai`, Mail, Calendar, Drive, Files, Browser, Terminal, Live Voice) inside a `2 vCPU / 4 GiB` container (`$0` asleep) | Shared-hub fallback for private pod state |
| **Stateless Sentinel egress gate** | Out-of-sandbox destination allowlisting, HMAC-chained audit logs, and stateless operator-key mediation outside user pods | User tokens or plaintext payloads |

## A turn through the system

1. **Instant local read:** Your device unlocks your vault in volatile memory and renders Chats, Files, and Personal Wiki in `0ms to 150ms` from its encrypted IndexedDB replica without waiting on cloud compute.
2. **Direct private execution:** Active turns route over 12-hour placement-bound sessions through the stateless TLS Edge Gateway into your isolated runtime while sandboxes pre-warm silently.
3. **Bounded specialist delegation:** **One** selects a specialist or tool through its Google ADK agent tree. Every tool verifies consent, owner binding, and current state before acting; consequential effects require explicit confirmation.

Explore the [runtime view](views/runtime.md), [information boundaries](views/information-boundary.md), [deployment view](views/deployment.md), and [hosting module](modules/hosting.md).

## Identity and naming

The root agent is **One**; **Kai** is its finance specialist. Some internal implementation identifiers retain legacy names for backward compatibility and do not represent a separate top-level product.

<details>
<summary><strong>For coding agents: system seams and verification</strong></summary>

- **Read vs compute plane:** Passive reads hydrate from `hushh-owner-ui-cache` (AES-256-GCM IndexedDB) and the Zero-Knowledge Central Encrypted PKM Mirror (`get_encrypted_scoped_export`), while active turns traverse `pst1.` 12-hour placement sessions via `edge_gateway_app.py`.
- **Single-container runtime invariant:** Every `hussh` Confidential Sandbox pod runs `1` container (`2 vCPU / 4 GiB`, zero mounted service-account tokens, out-of-sandbox `Sentinel` company-key mediation).
- **Verification:** Run `./bin/hushh docs verify` after any system topology edit.

</details>
