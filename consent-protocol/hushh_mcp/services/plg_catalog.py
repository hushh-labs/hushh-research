"""Read-only measurement projection of the existing action and agent catalogs.

This catalog never registers an executor or grants invocation/action authority.
"""

from __future__ import annotations

import hashlib
import json
import re
from functools import lru_cache

from hushh_mcp.services.generated_contracts import generated_contract_path
from hushh_mcp.services.plg_outcomes import outcome_coverage


def _runtime_name(value: str) -> str:
    return re.sub(r"[^a-z0-9_]", "_", value.lower()).strip("_")


# Closed static allowlist of authored runtime tools executed by Agent One and
# Personal World Model that are not enumerated in manifest tools[] entries.
# Dynamic/customer MCP tools are never listed here and continue collapsing into
# runtime-tool:<node_id> so private tool names never cross telemetry boundaries.
STATIC_MEASURED_RUNTIME_TOOLS: dict[str, tuple[str, ...]] = {
    "agent_one": (
        "ask_email_agent",
        "ask_location_agent",
        "ask_documents_agent",
        "ask_memory_agent",
        "ask_consent_agent",
        "ask_connected_systems_agent",
        "finance",
        "files",
        "add_to_pkm",
        "read_my_pkm_domain_summary",
        "read_my_profile_status",
        "read_core_file",
        "propose_core_file_edit",
        "search_wiki",
        "read_wiki_page",
        "trace_claim",
        "open_gmail_email_draft",
        "open_gmail_information_request_reply",
        "propose_gmail_mailbox_change",
        "propose_gmail_todo",
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "propose_calendar_cancellation",
        "calendar_events",
        "calendar_free_slots",
        "calendar_summary",
        "calendar_availability",
        "propose_drive_share",
        "propose_drive_bulk_share",
        "propose_document_request",
        "propose_information_request",
        "list_pending_information_requests",
        "list_active_grants",
        "list_my_location_circles",
        "list_my_location_shares",
        "get_my_location",
        "show_stock_preview",
        "show_portfolio_card",
        "show_portfolio_upload",
        "show_market_gainers",
        "get_market_quotes",
        "get_ticker_news",
        "get_cached_stock_verdict",
        "run_app_action",
        "propose_app_action",
        "start_app_goal",
        "open_screen",
        "manage_connector",
        "send_a2ui_json_to_client",
    ),
    "one_personal_world_model": (
        "search_public_web",
        "assess_identity",
        "record_findings",
    ),
    "agent_connections": (
        "list_my_connections",
        "list_pending_requests",
        "find_people",
        "propose_send_request",
        "propose_accept_request",
        "propose_reject_request",
        "propose_remove_connection",
        "request_person_choice",
    ),
}


@lru_cache(maxsize=4)
def activity_catalog(environment: str = "production") -> dict:
    if environment not in {"dev", "uat", "production"}:
        raise ValueError("Invalid activity catalog environment")
    registry_environment = "development" if environment == "dev" else environment
    registry = json.loads(
        generated_contract_path("agents", "product-agent-registry.v2.json").read_text()
    )
    graph = json.loads(generated_contract_path("kai", "one-capability-graph.v1.json").read_text())
    agents: list[dict] = []
    actions: dict[str, dict] = {}
    aliases: dict[str, dict] = {}
    for agent in registry["agents"]:
        agent_id = agent["id"]
        exposure = agent.get("one_exposure") or {}
        public = agent_id == "agent_one" or bool(exposure)
        enabled = (
            public
            and registry_environment in agent["availability"]["environments"]
            and exposure.get("exposure_status") != "disabled"
        )
        agents.append(
            {
                "id": agent_id,
                "label": agent["name"],
                "public": public,
                "available": enabled,
                "outcome": outcome_coverage(agent_id, public=public),
            }
        )
        # Closed measurement identities for the existing One chat entrypoints.
        # They do not register chat executors or infer a delegated effect.
        if agent_id in {
            "agent_one",
            "agent_email",
            "agent_location",
            "agent_personal_information",
            "agent_kai",
        }:
            key = f"chat:{agent_id}"
            actions[key] = {
                "id": key,
                "agentId": agent_id,
                "label": f"{agent['name']} conversation",
                "kind": "action",
                "proof": "client_reported",
            }

        def add_execution(node, agent_id=agent_id, exposure=exposure):
            node_id = node["id"]
            names = {
                node_id.replace("-", "_").replace(".", "_"),
                _runtime_name(node.get("name", "")),
            }
            if node_id == agent_id and exposure.get("service_id"):
                names.add(exposure["service_id"])
            if node_id == "agent_one":
                # Root LlmAgent executes under name="one" (one_adk/agent_tree.py)
                # while the authored manifest declares id="agent_one" / name="Agent One".
                names.add("one")
            elif node_id == "agent_nav":
                # Nav LlmAgent executes under name="nav" (agents/nav/agent.py).
                names.add("nav")
            elif node_id == "agent_connections":
                # Connections LlmAgent executes under name="connections"
                # (agents/connections/agent.py).
                names.add("connections")
            for name in names - {""}:
                if name in aliases and aliases[name]["agentId"] != agent_id:
                    raise ValueError("Ambiguous product agent measurement identity")
                aliases[name] = {"agentId": agent_id, "actionId": f"agent:{node_id}"}
            actions[f"agent:{node_id}"] = {
                "id": f"agent:{node_id}",
                "agentId": agent_id,
                "label": node.get("name", node_id),
                "kind": "agent",
                "proof": "execution_observed",
            }
            actions[f"runtime-tool:{node_id}"] = {
                "id": f"runtime-tool:{node_id}",
                "agentId": agent_id,
                "label": "Other admitted tools",
                "kind": "tool",
                "proof": "execution_observed",
            }
            for tool in node.get("tools", []):
                key = f"tool:{node_id}:{tool['name']}"
                actions[key] = {
                    "id": key,
                    "agentId": agent_id,
                    "label": tool["name"],
                    "kind": "tool",
                    "proof": "execution_observed",
                }
            for tool_name in STATIC_MEASURED_RUNTIME_TOOLS.get(node_id, ()):
                key = f"tool:{node_id}:{tool_name}"
                actions.setdefault(
                    key,
                    {
                        "id": key,
                        "agentId": agent_id,
                        "label": tool_name,
                        "kind": "tool",
                        "proof": "execution_observed",
                    },
                )
            for child in node.get("subagents", []):
                add_execution(child)

        add_execution(agent)
    ownership = {}
    for service in graph["services"]:
        owner = service.get("specialist_agent_id") or "agent_one"
        for action_id in service.get("action_ids", []):
            ownership[action_id] = owner
    for action in graph["actions"]:
        key = action["capability_id"]
        actions[key] = {
            "id": key,
            "agentId": ownership.get(key, "agent_one"),
            "label": action["label"],
            "kind": "action",
            "proof": "client_reported",
        }
    # The graph excludes some authored compatibility/setup actions. Measure
    # them without restoring Search visibility or execution eligibility.
    gateway = json.loads(
        generated_contract_path("kai", "kai-action-gateway.vnext.json").read_text()
    )
    agent_ids = {agent["id"] for agent in agents}
    for action in gateway["actions"]:
        key = action["action_id"]
        # Manual controls retain their authored participant/consent handlers.
        # This attributes observations; it enables no executor.
        surface_owner = {
            "one_document_delivery": "agent_documents",
            "pkm": "agent_personal_information",
        }.get(action["surface_id"])
        if key == "route.one_location":
            surface_owner = "agent_location"
        if action["surface_id"] == "profile_world_model" and key in {
            "profile.world_model.confirm_fact",
            "profile.world_model.reject_fact",
            "profile.world_model.edit_fact",
            "profile.world_model.remove_fact",
        }:
            surface_owner = "agent_personal_information"
        if action["surface_id"] == "gmail" and key.startswith("profile.gmail."):
            surface_owner = "agent_email"
        if action["surface_id"] == "gmail" and key == "kyc.save_profile":
            surface_owner = "agent_kyc"
        if action["surface_id"] == "one_files" and key == "files.upload":
            surface_owner = "agent_files"
        if action["surface_id"] == "one_calendar" and key in {
            "calendar.connection.connect",
            "calendar.connection.disconnect",
        }:
            surface_owner = "agent_calendar"
        if key in actions:
            if surface_owner:
                actions[key]["agentId"] = surface_owner
            continue
        owner = (
            action.get("delegate_agent_id")
            or surface_owner
            or aliases.get(action["surface_id"], {}).get("agentId", "agent_one")
        )
        actions[key] = {
            "id": key,
            "agentId": owner if owner in agent_ids else "agent_one",
            "label": action["label"],
            "kind": "action",
            "proof": "client_reported",
        }
    observations = json.loads(
        generated_contract_path("plg", "observability-actions.v1.json").read_text()
    )
    # Explicit measurement ownership, not semantic product routing. A new
    # unclassified feature stays with One until its authored owner is declared.
    owners = {
        "one_memory_": "agent_personal_information",
        "agent_pkm_": "agent_personal_information",
        "one_wallet_": "agent_wallet",
        "one_calendar_": "agent_calendar",
        "one_kyc_": "agent_kyc",
        "one_career_": "agent_career",
        "one_document_request_": "agent_documents",
        "one_crm_": "agent_connected_systems",
        "one_location_": "agent_location",
        "gmail_": "agent_email",
        "hushh_mail_": "agent_email",
        "consent_": "agent_nav",
        "analysis_": "agent_kai",
        "portfolio_": "agent_kai",
        "import_": "agent_portfolio_import",
        "market_": "agent_kai",
        "recommendation_": "agent_kai",
        "ria_": "agent_kai",
        "drive_": "agent_documents",
        "career_": "agent_career",
        "connect_": "agent_connections",
    }
    for event, tokens in observations["events"].items():
        owner = next(
            (agent for prefix, agent in owners.items() if event.startswith(prefix)), "agent_one"
        )
        for token in tokens or [""]:
            key = f"observation:{event}" + (f":{token}" if token else "")
            actions[key] = {
                "id": key,
                "agentId": owner,
                "label": (event + " " + token).replace("_", " ").strip(),
                "kind": "action",
                "proof": "client_reported",
            }
    public = {"agents": agents, "actions": sorted(actions.values(), key=lambda row: row["id"])}
    revision = hashlib.sha256(json.dumps(public, sort_keys=True).encode()).hexdigest()
    return {"revision": revision, **public, "aliases": aliases}


def public_activity_catalog(environment: str = "production") -> dict:
    catalog = activity_catalog(environment)
    return {key: catalog[key] for key in ("revision", "agents", "actions")}


def action_descriptor(action_id: str) -> dict | None:
    return next((row for row in activity_catalog()["actions"] if row["id"] == action_id), None)


def runtime_descriptor(agent_name: str, tool_name: str | None = None) -> dict | None:
    identity = activity_catalog()["aliases"].get(_runtime_name(agent_name))
    if not identity:
        return None
    action_id = identity["actionId"]
    if tool_name is not None:
        action_id = "tool:" + action_id.removeprefix("agent:") + ":" + tool_name
    return action_descriptor(action_id) or (
        action_descriptor("runtime-tool:" + identity["actionId"].removeprefix("agent:"))
        if tool_name is not None
        else None
    )
