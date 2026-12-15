# Connected services

[Modules](README.md) · [Architecture](../README.md) · [Documentation](../../README.md)  
**Status:** `Live` (Multi-Account OAuth, BYOC & Stateless Sentinel Mediation across Dev & UAT; Quarantined Background Prep live on Dev & UAT, dark-staged for Production) · **Intent:** Explanation & module reference

Connected services let **One** work across multi-account Gmail, Google Calendar, Google Drive, Contacts, financial accounts, and custom MCP servers using least-privilege grants, without turning a connector into an unrestricted copy of your digital life.

## Visual Map

```mermaid
flowchart TB
  subgraph OwnerControl["Owner Controls"]
    select["Connect account & grant scopes"]
    toggles["Per-connector Background Prep<br/>& Session-Only Lockdown (Dev & UAT)"]
  end

  subgraph GuardedRuntime["Private Agent / Connector Boundary"]
    cred["Sealed OAuth / MCP Credentials<br/>(Pod Commit Log or Device)"]
    quarantine["6-Surface Prompt-Injection Quarantine<br/>(Read + Stage Drafts Only)"]
    sentinel["Stateless Multi-Replica Sentinel Egress<br/>(Dev & UAT Live · Prod Dark Stage)"]
  end

  subgraph External["External Providers"]
    google["Google Workspace<br/>Mail · Calendar · Drive"]
    mcp["Curated & Custom MCP Servers"]
    contacts["Browser-Local / BYOC Contacts<br/>(Never on hussh Servers)"]
  end

  select --> cred
  toggles --> quarantine
  cred --> quarantine
  quarantine --> sentinel
  sentinel --> google
  sentinel --> mcp
  select -.->|Device or BYOC only| contacts
```

## Owner journey

1. **Connect with clarity:** Link one or more accounts per service with explicit scope explanations (for example, read-only vs drafts/changes after confirmation).
2. **Customize background help:** Linking a connector enables quiet background preparation by default on Dev and UAT; owners can toggle individual connectors in the detailed connector view or pause all offline wakes via **Session-only lockdown** in Hosting.
3. **Review every outbound action:** Even during automated background preparation, untrusted content from Mail, Calendar, Drive, Contacts, External MCPs, or Browser cannot trigger sends, deletes, or shares; drafts wait cleanly for your tap.
4. **Repair or disconnect:** Expired grants or revoked credentials fail visibly with a clear reconnect path rather than silent stale answers.

### Calendar verification

Opening Calendar from Chat or Settings checks the current owner’s accounts. A failed check leaves access unknown. Refresh before reconnecting. A readable account can still need permission to make changes. The Calendar permission rows require both a current connector status and a verified primary account. An account check cannot confirm that an earlier scheduling attempt succeeded.

For a link that expires after one booking, review **Single use** before confirming. A successful account check alone never publishes a link.

## Trust boundary and limits

> [!CAUTION]
> **Universal 6-Surface Prompt-Injection Quarantine & Contacts Privacy:** Background turns reading untrusted external text structurally strip all outbound mutation tools at the runtime boundary. Contact lookups (`people.googleapis.com`) never run on `hussh`-operated servers; they stay strictly browser-local or inside customer-owned BYOC agents.

- **Owner secrets vs. company secrets:** Redeemed user credentials (Gmail, Calendar, Drive, Plaid, and MCP tokens) belong to that single owner and stay sealed inside PKM in the single `Agent One` container. Platform-wide `hussh` operator credentials (such as Google Web OAuth client secrets across `hussh.si` and `.ai` transition origins, Plaid secrets, and model keys) stay outside user pods in the shared Sentinel egress gate so user sandboxes remain one container and never hold cross-tenant company keys.
- Provider caches never become durable PKM memory without consented curation or save.
- Unclassified custom MCP tools fail closed during quarantined background turns.

## Implementation and operation

- [Connector catalog](../one/curated-mcp-connectors.md)
- [Owner-approved email](../one/gmail-owner-approved-email.md)

<details>
<summary><strong>For coding agents: connector security invariants</strong></summary>

- The owner session reads Google account inventory with `pod.status`. A hosted grant has `custody: "hub"` and no local credential ID. Use it to display account permissions only. A per-account disconnect requires a local UUID and `pod.config`. Never send a broker reference to a local credential operation.
- **Contacts law:** Never reference `people.googleapis.com` in any Hussh-operated server module (`test_contacts_never_reach_the_server.py` fails CI immediately).
- **Quarantine & config:** Background prep reads `PodConfig` (`session_only_lockdown`, `background_prep_<connector>`, `background_daily_wake_cap`) and enforces `hushh_mcp/operons/background_quarantine.py`.
- **Verification:** Run `test_contacts_never_reach_the_server.py`, `test_stage2a_autonomous_wake_and_quarantine.py`, and `connectors-panel.test.tsx`.

</details>
