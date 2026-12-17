# agent-orchestration-governance — Anti-Rationalization Table

| Rationalization | Reality |
|---|---|
| "This agent needs the full skill text in its prompt" | "Duplicating broad skill guidance into agent files instead of keeping agents thin" — agents are thin evidence lanes; skills stay the single source. Duplication forks the contract. |
| "Pin the model so the agent is reproducible" | "Pinning model and reasoning in baseline agent files instead of inheriting the parent runtime choice" — the parent runtime owns model selection; pinning creates silent staleness. |
| "Write access would make this agent so much more useful" | "Making wave-1 custom agents write-capable without an explicit need and review" — read-only is the default for a reason: evidence lanes that write become second decision-makers (Doctrine #5). |
| "Let a Neon worker spawn a Carbon child or recurse at equal tier forever" | "Violating N-level lexicographic monotonic lattice decay (`Model(child) <= Model(parent)` across `Carbon: medium/high` -> `Neon: medium/high/xhigh` -> `Hydrogen: low/medium/high`, strict step-down for `depth >= 2`)" - unbounded or upward delegation multiplies drift and cost; every multi-hop chain must decay monotonically toward read-only leaves within `max_depth = 6`. |
| "The child agent verified it, so it's decided" | "Letting child agents self-authorize merge, deploy, or governance outcomes" — children return evidence; the parent or governor decides. Always. |
| "I'll add the manifest now and the workflow pack later" | "Adding a skill manifest without a matching workflow pack or docs discoverability update" — undiscoverable lanes are dead lanes that still cost audit surface. |
| "The validator can be wired in a follow-up" | "Failing to wire the orchestration validator into the existing governance path" — an unwired validator validates nothing; wiring IS the task. |

## Red Flags

- An agent Markdown whose developer_instructions restate a SKILL.md section
- A new agent with write access and no recorded need/review
- A child handoff that contains a decision ("merge it", "safe to deploy") instead of classified evidence
- Upward model/thinking escalation or non-decaying `depth >= 2` recursion outside monotonic `Carbon -> Neon -> Hydrogen` lattice bounds (`max_depth = 6`)
- Mutating a warm domain subagent's system prompt with timestamps or task state instead of sending append-only tail messages
