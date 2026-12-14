# Puppy

[Modules](README.md) · [Architecture](../README.md) · [Documentation](../../README.md)

**Preview for Confidential Sandbox on Dev** · Setup and architecture

Puppy lets you chat with a local model on a trusted Mac. Your private pod runs the conversation and sends model requests to that computer. You can keep your existing sandbox or owner-cloud pod. The Mac opens an outbound connection. It needs no public listener.

## Visual Map

```mermaid
flowchart LR
  subgraph Client["Owner devices"]
    app["One on Web, iOS or Android"]
    mac["Hermes on a trusted Mac"]
    model["Loopback model"]
  end
  subgraph Control["Control plane"]
    hub["Enrollment, consent and signed placement"]
  end
  subgraph Runtime["Owner's private runtime"]
    edge["Sandbox Edge Gateway"]
    pod["Private pod and Puppy broker"]
  end
  app -->|Approve this Mac| hub
  mac -->|Request device binding| hub
  app -->|App session| edge
  mac -->|Outbound secure WebSocket| edge
  edge <-->|Owner route| pod
  mac <-->|Model requests| model
```

The diagram shows the sandbox path. Google Cloud and Azure owner-cloud pods use their direct endpoint. Device frames are sealed between Hermes and the pod. The pod can read requests and replies. A model failure stays in Puppy and never selects a cloud model automatically.

## Connect and test

1. Use the same Dev account on the app and Mac. In Hermes, select a local OpenAI-compatible model and run `/hussh-one connect dev`. Complete browser approval. Use the installed Hermes version that supports the signed sandbox path.
2. Start the relay on the Mac. Run `python scripts/hussh-one-puppy-inference-relay.py --direct --wait-for-activation` in the Hermes environment, or opt into gateway supervision with `hussh_one.puppy.auto_start` set to `true` in that profile. Use one launcher per profile.
3. Unlock One. In **Settings > Security > Trusted devices**, refresh the list, check the Mac name and choose **Enable Puppy**. Enrollment alone grants no inference access.
4. Choose **Test model**. The pod asks the current default model for a short reply with a limit of 256 tokens including reasoning and a 60 second deadline to allow for model loading. Waking the Mac and reading its model list can take longer. Success requires visible text and a completed response. Reasoning alone does not count. The test uses no personal prompt or conversation history and measures reachability only.
5. Open **Puppy** and choose a model from the computer's list. Puppy has its own conversation history. Stop cancels the current request. After an interrupted turn, check its status before retrying.
6. Choose **Disable Puppy** to withdraw inference access without unlinking the Mac. If delivery is pending, reconnect and retry withdrawal. The hub stops issuing new grants immediately. Existing pod authority ends when the pod applies revocation or the grant expires.

## Conversation context

In main Chat, select Puppy to see its own sidebar and model menu. On smaller screens, open the character sheet to choose the model. The private pod seals each completed question and answer together under the owner's chat key. A second signed-in device can reopen that conversation after vault unlock, even when the Mac is offline. The approved Mac must be available for a new answer. Deleting a conversation removes it from the active history and blocks late writes. Earlier ciphertext can remain in the recovery log until pod erasure.

Puppy rebuilds recent context from the saved conversation. The rolling window keeps about 20 user turns and moves in blocks of four. A bounded digest summarizes older exchanges. The pod trims whole exchanges to fit the context window Hermes reports for the loaded model. A small or unknown window can leave room for only the current question. Earlier temporary conversations remain in memory only.

The Mac can reuse matching system instructions, tool definitions and history through [LM Studio's MLX prefix cache](https://lmstudio.ai/blog/mlx-engine-agentic-workloads). A change to the prompt, eviction or model unload can require more processing. Keep `hussh_one.puppy.keep_model_loaded` set to `false` for on-demand inference. With [Hermes 30](https://github.com/hushh-labs/hussh-one-hermes/pull/30), LM Studio loads on the first request and can release idle weights after five minutes. Its default loopback listener admits one prediction across profiles. An unloaded model can remain selectable, and the first answer after eviction includes model loading time. Mac sleep and the ten-minute sandbox relay idle policy are unchanged. No dummy inference keeps the sandbox awake.

## Qualification

Sandbox support is a Dev pilot. Local protocol checks do not establish installed-device acceptance. Use a dedicated non-review owner and a physical Mac. Record the exact builds, model, placement, timings and outcomes without prompt content, identifiers or credentials.

- On Web, iPhone and Android, confirm enrollment alone cannot run a turn. Approve one Mac, test the model, select a model and stream a reply in Puppy. Verify that One's history stays separate.
- Stop a streaming turn, start a new turn and verify a busy or offline device cannot trigger a cloud request. Test a stale model list, locked vault, changed owner, another device and revoked authority.
- Leave the relay idle for ten minutes. Check socket release, subsequent lease reclamation, wake on owner action and admission after a sandbox replacement. Verify the new epoch and reject old frames.
- Withdraw before first admission, after connection and while offline. Check pending delivery, a rejected old session after delivery and successful reapproval. Repeat owner-cloud checks on Google Cloud and Azure.

See [operational acceptance](../../operations/acceptance/private-agents.md), [on-device runtime](../ai/puppy-one-on-device.md) and [device connection](../ai/puppy-one-rendezvous.md).

<details>
<summary><strong>Engineering contract and rollback</strong></summary>

- The hub checks retained hosted ACE admission, owner, environment, direct readiness, key, service and configured Edge URL. Only a qualified row in an enabled environment exposes `puppySandboxRelayEnabled`. The switch `HUSSH_PUPPY_SANDBOX_RELAY_ENABLED` defaults on in Dev. UAT and production require their exact lane name. A generic enable bit cannot grant access in those environments.
- Web, iOS and Android use the same main chat, picker, composer and private history. Each release reads its own repository variable, `PUPPY_ONE_UAT_ENABLED` or `PUPPY_ONE_PRODUCTION_ENABLED`. Both default off. A value of `1` selects that lane for the next coordinated builds. The client receives `NEXT_PUBLIC_PUPPY_ONE_ENABLED`. The hub, Edge gateway and sandbox pool receive the matching relay setting. Existing clients still need a new build. Recheck placement, device approval, Stop and saved history on each promoted build. Keep withdrawal reachable when new access is disabled.
- The main chat places machine details inside the model menu. The standalone page keeps its own controls. Cloud and Puppy share presentation and maintain separate conversation stores.
- The Mac verifies both hub signatures and pins the owner, environment, URL, endpoint version and key. Only the matching `macos` device grant can carry `puppy.inference`. A sandbox uses `/u/{hushh_id}/api/one/puppy/relay`. The Edge forwards the bearer to the pod, which authenticates it. Device sessions cannot use app routes. The legacy hub relay remains owner-cloud only.
- An activation hint lasts 120 seconds and confers no authority. Idle Hermes can wait up to 15 seconds on the hub status request with `afterActivationId`. A device-specific notification triggers a fresh status read. Legacy hubs retain the polling interval. The sealed model list belongs to the current link. The app uses `POST /api/one/pod/puppy/probe` and the existing private turn stream. No desktop tools are exposed.
- For rollback, set the switch to `0` on the hub, Edge and sandbox runtime. Drain old gateway connections and replace active sandbox instances under the normal deployment procedure. Confirm fresh grants, sockets and turns are refused. Preserve enrollment and owner-cloud routing. Disabling the pilot alone does not erase recorded approvals.
- Verify binding, session, broker, pod turn and Edge tests, the Hermes direct relay suite, and `./bin/hushh protocol floci`. Use the Puppy harness for separate model quality evaluation.

</details>
