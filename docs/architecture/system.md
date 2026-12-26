# How Private Agent One works

[Architecture](README.md) · [Product overview](../product/README.md) · [Documentation](../README.md)

Every part of **`hussh` One** is designed around one simple rule: **your vault stays encrypted with a key only you hold, and nothing leaves it without your explicit consent.** Where your agent runs decides who operates it: `hussh` operates the Private Sandbox, while Bring Your Own Cloud keeps data and keys in your own account.

1. **Your Device (`one.hussh.si` on Web, iOS, Android):** Unlocks your encrypted vault locally in memory and caches encrypted reads on-device so chats, files, and notes open instantly.
2. **Control Plane:** Coordinates sign-in (`id.hussh.ai`), consent grants, and waking sleeping agents. It never holds your vault key. For the managed Private Sandbox it wraps the pod data key with a server secret and model prompts pass through the `Sentinel` proxy, so `hussh` can technically read that agent's data.
3. **Isolated Agent One Runtime:** Runs **One** and its specialists (`Kai` for finance, Mail, Calendar, Files, Browser, Terminal, Live Voice) inside a single-use Managed Sandbox, your own cloud (BYOC), or your own computer (`Puppy`).
4. **Out-of-Sandbox Sentinel Egress:** Mediates every external network call outside your agent container so user pods never store raw platform credentials.

## Visual Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/brand/one-how-it-works-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/brand/one-how-it-works-light.png" />
    <img alt="How hussh One protects your information across Your Device, Isolated Agent One, and Approved Services" src="../assets/brand/one-how-it-works-light.png" width="100%" />
  </picture>
</p>

```mermaid
flowchart TB
  client["Your Device<br/>Web · iOS · Android"]
  replica["Encrypted Local Read Cache<br/>Sub-150ms Passive Reads"]
  control["Control Plane<br/>Identity · Consent · Wake"]
  edge["Stateless TLS Edge Gateway<br/>12h Session · Fast Self-Heal"]
  runtime["Isolated Agent One Runtime<br/>Managed Sandbox · BYOC · Puppy"]
  pkm["Encrypted PKM Mirror<br/>Sub-50ms Sync · Zero-Wake Sharing"]
  storage["Owner Encrypted Storage"]
  sentinel["Stateless Sentinel Proxy + Audit"]
  services["Only Approved Models & Services"]

  client --> replica
  replica <--> pkm
  client --> control
  client <--> edge
  edge --> runtime
  control -->|"Zero-content wake"| runtime
  runtime <--> pkm
  runtime --> storage
  runtime --> sentinel
  sentinel --> services
```

## Responsibilities

| Component | Owns | Never holds |
| --- | --- | --- |
| **Clients (`one.hussh.si`)** | Local vault unlock, encrypted local read cache (`0ms to 150ms`), client-side encryption, and user review | Authority from UI visibility alone |
| **Control plane** | Identity (`id.hussh.ai`), placement, revocable consent grants, zero-content wake signals, and settlement. Today it also wraps Private Sandbox data keys, so it is not zero-knowledge for that placement ([custody](modules/hosting.md)) | Permission to read owner plaintext |
| **Encrypted PKM Mirror** | Owner-encrypted ciphertext for `<50ms` cross-device sync, scoped MCP exports, and sharing without waking sleeping pods | Any `hussh`-held vault decryption key |
| **Isolated Agent One runtime** | `One` and bounded specialists (`Kai`, Mail, Calendar, Files, Browser, Terminal, Live Voice) inside a `2 vCPU / 4 GiB` container (`$0` asleep) | Shared-hub fallback for private pod state |
| **Stateless Sentinel egress proxy** | Out-of-sandbox destination allowlisting, HMAC-chained audit logs, and stateless credential mediation outside user pods | User tokens or plaintext payloads |

## Follow a single request from start to finish

1. **Open the app:** Your device unlocks your vault in volatile memory and renders Chats, Files, and Personal Wiki in `0ms to 150ms` from its encrypted local cache without waiting on cloud compute.
2. **Ask One to act:** Active turns connect directly through the stateless TLS Edge Gateway into your isolated runtime while sandboxes pre-warm silently in the background.
3. **Bounded specialist execution:** **One** delegates to the right specialist tool (`Kai`, Mail, Files, Browser, Terminal) after verifying your consent scope. Consequential external actions pause for your explicit confirmation.

Explore the [runtime view](views/runtime.md), [information boundaries](views/information-boundary.md), [deployment view](views/deployment.md), and [hosting module](modules/hosting.md).

## Naming clarity

The root private agent is **One**; **Kai** is its finance specialist. Some internal code identifiers keep legacy names for backward compatibility and do not represent a separate top-level product.

<details>
<summary><strong>For coding agents: system seams and verification</strong></summary>

- **Read vs compute plane:** Passive reads hydrate from `hushh-owner-ui-cache` (AES-256-GCM IndexedDB) and the Zero-Knowledge Central Encrypted PKM Mirror (`get_encrypted_scoped_export`), while active turns traverse `pst1.` 12-hour placement sessions via `edge_gateway_app.py`.
- **Single-container runtime invariant:** Every `hussh` Private Sandbox pod runs `1` container (`2 vCPU / 4 GiB`, zero mounted service-account tokens, out-of-sandbox `Sentinel` company-key mediation).
- **Verification:** Run `./bin/hushh docs verify` after any system topology edit.

</details>
