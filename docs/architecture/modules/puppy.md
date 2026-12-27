# Puppy

[Modules](README.md) · [Architecture](../README.md) · [Documentation](../../README.md)

**Setup and architecture** · Dev, UAT and production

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

You need One, a verified account with a private pod, and a Mac you can keep awake. Use the same account and environment on both devices. If the model menu says **Coming soon**, check that you have an enabled build before setting up the Mac.

1. **Choose a model on your Mac.** [Install Puppy One for Hermes](https://github.com/hushh-labs/hussh-one-hermes#hussh-one-fork). Start a local model server with an OpenAI-compatible endpoint, such as LM Studio. In Terminal, run `hermes model` and choose the local model.
2. **Link the Mac and keep the relay running.** In Hermes, run the command for your app below. Approve the connection in your browser with the same One account. In that Hermes profile, set `hussh_one.puppy.auto_start` to `true` and start the Hermes gateway. For a manual session instead, run `python scripts/hussh-one-puppy-inference-relay.py --direct --wait-for-activation` from the Hermes checkout in its Python environment and leave that terminal open. Use one launcher per profile.
3. **Allow model access in One.** Unlock your vault. Open **Settings > Security > Trusted devices**, refresh, check the Mac name, then choose **Enable Puppy** and **Test model**. Linking alone gives no permission to run a model. Leave time for the first model load. After a successful test, open the model menu in Chat and choose your Mac's model under **On-device**.

| Where you use One | Command inside Hermes |
|---|---|
| Production (regular app) | `/hussh-one connect production` |
| UAT (testing) | `/hussh-one connect uat` |
| Dev (development) | `/hussh-one connect dev` |

**If the Mac is missing**, check the account and command, then choose **Check connection**. If it appears but the test fails, check the model server and relay on the Mac. The test asks the default model for a short reply without using your chat history. It allows 256 output tokens including reasoning and 60 seconds for inference after setup. Only a completed reply with visible text passes.

**To withdraw access**, choose **Disable Puppy** for that Mac. It stays linked. The hub stops issuing new grants immediately. Existing pod authority ends when revocation arrives or the grant expires. If delivery is pending, reconnect and choose **Retry withdrawal**.

## Frontend-to-backend and environment configuration mapping

The release switches affect new builds and deployments. Check the installed build, the hub, the Edge gateway and the pod together. In the table, device route suffixes follow `/api/account/trusted-devices/{device_id}`.

| Setting or surface | Request or decision | What it controls |
|---|---|---|
| `PUPPY_ONE_UAT_ENABLED`, `PUPPY_ONE_PRODUCTION_ENABLED` | The matching release workflow maps exactly `1` to `PUPPY_ONE_ENABLED=1`, otherwise `0`. | Independent UAT and production build inputs. Dev uses its development default. |
| `_PUPPY_ONE_ENABLED`, `NEXT_PUBLIC_PUPPY_ONE_ENABLED` | Web Cloud Build passes the substitution to the Docker build argument. Native packaging writes the public flag into the app build. | Explicit `1` shows Puppy and `0` disables it. Without either value only development enables it. |
| `HUSSH_PUPPY_SANDBOX_RELAY_ENABLED` | Backend Cloud Build passes `_PUPPY_ONE_ENABLED` through the app settings. Cluster reconciliation sets the Edge and sandbox pool from `PUPPY_ONE_ENABLED`. | Dev defaults on. UAT requires `uat`, production requires `production`. A generic `1` cannot activate those lanes. |
| `HUSSH_TRUSTED_DEVICE_ENABLED` | Hub enrollment gate, separate from the public build flag. | The runtime must admit the owner and Mac. Each Mac still needs explicit inference consent. |
| `ModelRuntimeCombobox` | **Coming soon** on a disabled build. **Connect your Puppy** when unlinked or revoked. A linked Mac can show **Puppy One** or individual local models. | The picker reflects availability. The pod enforces access. |
| `PuppyPairingCard` | Browser device OAuth uses `POST /api/account/trusted-device-authorizations` and `POST /api/account/trusted-device-authorizations/exchange`. | Hermes links the account using S256 PKCE and a P-256 device signing key. |
| `PuppyLinkStore` | `GET /api/account/trusted-devices` and heartbeat data. | Owner-scoped states are `unlinked`, `revoked`, `live`, `quiet` and `unavailable`. A recent heartbeat is no guarantee of model availability. |
| Trusted devices (`TrustedDevices`) | `GET` and `PUT /puppy-access`, signed `/pod-binding`. | The unlocked owner enables or withdraws inference. `POST /puppy-inference-grant` serves only the older owner-cloud relay. |
| Wake and default model | `POST /puppy-activation`, `GET /status?afterActivationId=…`, `GET` and `POST /puppy-model-selection`, `POST /puppy-model-selection/ack`. | The hub signals an idle Mac and tracks the requested model and acknowledgment. An activation hint cannot authorize a turn. |
| Hermes and Edge | `wss://<edge>/u/{hushh_id}/api/one/puppy/relay` forwards to the pod's `/api/one/puppy/relay`. | The device session carries sealed frames. Owner-cloud pods use their direct endpoint. |
| Test and live catalog | `POST /api/one/pod/puppy/probe` and `GET /api/one/pod/puppy/models`, each with `deviceId`. | An app session tests the default model or reads models from the current relay. |
| `PrivatePuppyInferencePanel` | `POST /api/one/pod/turn/stream` through the owner's pod. | The pod sends inference to the selected Mac. Stop cancels work. Check interrupted turns before retrying. |
| Sandbox lifetime and Edge capacity | The relay's 600-second idle grace and the Edge's 600-second idle lease are separate. The Edge waits for no open sockets or active HTTP requests before reclamation. | Configured request timeout is 1,000 seconds in Dev and UAT and 300 seconds in production. Each Edge revision is capped at one instance with concurrency 80 shared across traffic. |

## Conversation context

In main Chat, select Puppy to see its own sidebar and model menu. On smaller screens, open the character sheet to choose the model. The private pod seals each completed question and answer together under the owner's chat key. A second signed-in device can reopen that conversation after vault unlock, even when the Mac is offline. The approved Mac must be available for a new answer. Deleting a conversation removes it from the active history and blocks late writes. Earlier ciphertext can remain in the recovery log until pod erasure.

Puppy rebuilds recent context from the saved conversation. The rolling window keeps about 20 user turns and moves in blocks of four. A bounded digest summarizes older exchanges. The pod trims whole exchanges to fit the context window Hermes reports for the loaded model. A small or unknown window can leave room for only the current question. Earlier temporary conversations remain in memory only.

The Mac can reuse matching system instructions, tool definitions and history through [LM Studio's MLX prefix cache](https://lmstudio.ai/blog/mlx-engine-agentic-workloads). A change to the prompt, eviction or model unload can require more processing. Keep `hussh_one.puppy.keep_model_loaded` set to `false` for on-demand inference. With [Hermes 30](https://github.com/hushh-labs/hussh-one-hermes/pull/30), LM Studio loads on the first request and can release idle weights after five minutes. Its default loopback listener admits one prediction across profiles. An unloaded model can remain selectable, and the first answer after eviction includes model loading time. Mac sleep and the ten-minute sandbox relay idle policy are unchanged. No dummy inference keeps the sandbox awake.

## Qualification

Qualify each enabled lane separately. Local protocol checks do not establish installed-device acceptance. Use a dedicated non-review owner and a physical Mac. Record the exact builds, model, placement, timings and outcomes without prompt content, identifiers or credentials.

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
- For rollback, set the switch to `0` on the hub, Edge and sandbox runtime. Drain old gateway connections and replace active sandbox instances under the normal deployment procedure. Confirm fresh grants, sockets and turns are refused. Preserve enrollment and owner-cloud routing. Disabling the relay alone does not erase recorded approvals.
- Verify binding, session, broker, pod turn and Edge tests, the Hermes direct relay suite, and `./bin/hushh protocol floci`. Use the Puppy harness for separate model quality evaluation.

</details>
