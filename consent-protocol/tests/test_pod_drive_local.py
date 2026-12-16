"""Drive runs in the owner's own agent on its own login; every hub table is refused.

``pod_drive`` keeps the hub transport's REST operations and swaps what sits around
them: the agent's own Drive token at the level the operation needs, a fence on that
login's credential id, the owner's own log for reviewed writes. The hub's OAuth rows,
lifecycle rows, directive ledger and owner-token check are each refused by name, the
tools refuse a hosted pod and a voice turn, and they appear in One's roster only in an
owner-cloud agent.
"""

from __future__ import annotations

import pytest

from hushh_mcp.one_adk import drive_tools, drive_write_tools
from hushh_mcp.one_adk.pod_connector_tools import pod_connector_roster, pod_tool_owner
from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.pod_drive import (
    HUB_TABLES_REFUSED,
    HubDriveTableRefused,
    PodDriveRestTransport,
)
from tests import pod_connector_harness as h

FILES = "https://www.googleapis.com/drive/v3/files"


@pytest.fixture
def agent(monkeypatch, tmp_path):
    log, tokens, google = h.install(
        monkeypatch, tmp_path, connectors={"drive": h.credential("drive", h.SCOPES["drive"])}
    )
    google.on(
        "GET",
        FILES,
        {"files": [{"id": "f1", "name": "Plan", "mimeType": "text/plain"}], "nextPageToken": ""},
    )
    yield log, tokens, google
    h.uninstall()


async def test_a_drive_read_uses_the_agents_own_read_token(agent):
    _log, tokens, google = agent
    result = await drive_tools.read_google_drive(
        "list_recent_files", {"pageSize": 5}, h.tool_context()
    )
    assert result["status"] == "ok", result
    assert tokens.asks == [("drive", "read")]
    assert {r.url.host for r in google.requests} == {"www.googleapis.com"}


async def test_connected_pod_finds_link_with_offered_tools_and_one_metadata_request(agent):
    from hushh_mcp.one_adk import agent_tree
    from hushh_mcp.one_adk.workspace_toolsets import DriveToolset

    _, tokens, google = agent
    link = "https://drive.google.com/open?id=notes"
    item = {"id": "notes", "name": "Travel notes", "mimeType": "text/plain", "webViewLink": link}
    google.on("GET", FILES, {"files": [item]})
    ctx = h.tool_context()
    (drive,) = [t for t in agent_tree._one_roster_tools() if isinstance(t, DriveToolset)]
    tools = {tool.name: tool for tool in await drive.get_tools(ctx)}
    available = await tools["discover_workspace_tools"].run_async(
        args={"provider": "drive"}, tool_context=ctx
    )
    assert available["status"] == "ok"
    schema = next(t for t in available["tools"] if t["name"] == "search_files")
    assert "text" in schema["inputSchema"]["properties"]
    assert not google.requests
    result = await tools["read_google_drive"].run_async(
        args={"tool_name": schema["name"], "arguments": {"text": "Travel notes"}},
        tool_context=ctx,
    )
    assert result["status"] == "ok"
    (match,) = result["result"]["files"]
    assert (match["id"], match["title"], match["viewUrl"]) == ("notes", "Travel notes", link)
    (request,) = google.requests
    assert request.method == "GET" and request.url.path == "/drive/v3/files"
    assert "Travel notes" in request.url.params["q"] and "alt" not in request.url.params
    assert tokens.asks and set(tokens.asks) == {("drive", "read")}


async def test_a_reconnect_during_a_read_is_never_published(agent, monkeypatch):
    transport = PodDriveRestTransport(h.OWNER_UID)
    real = transport._list_recent_files

    async def swap(arguments, token):
        payload = await real(arguments, token)
        store.set_active_connector_credentials(
            {
                "drive": h.credential(
                    "drive", h.SCOPES["drive"], credential_id="88888888-2222-4333-8444-555555555555"
                )
            }
        )
        return payload

    monkeypatch.setattr(transport, "_list_recent_files", swap)
    with pytest.raises(Exception) as refused:
        await transport.read_tool(user_id=h.OWNER_UID, tool_name="list_recent_files", arguments={})
    assert getattr(refused.value, "status_code", None) == 409


async def test_every_hub_table_is_refused_by_name(agent):
    transport = PodDriveRestTransport(h.OWNER_UID)
    with pytest.raises(HubDriveTableRefused):
        await transport._oauth.current_credential(user_id=h.OWNER_UID, required_profile="live")
    with pytest.raises(HubDriveTableRefused):
        await transport._oauth.lifecycle.read(user_id=h.OWNER_UID, connector_id="google_drive")
    assert set(HUB_TABLES_REFUSED) >= {
        "external_connector_oauth_credentials",
        "external_connector_lifecycle",
        "action_directive_ledger",
    }


async def test_a_reviewed_share_is_kept_in_the_owners_log_not_the_hub_ledger(agent, monkeypatch):
    from hushh_mcp.services import action_directive_ledger

    def _ledger(*_a, **_k):
        raise AssertionError("the hub directive ledger must not be touched in the agent")

    monkeypatch.setattr(action_directive_ledger.ActionDirectiveStore, "issue", _ledger)
    log, _tokens, google = agent
    google.on(
        "GET",
        f"{FILES}/f1",
        {"id": "f1", "name": "Plan", "mimeType": "text/plain", "trashed": False},
    )
    result = await drive_write_tools.propose_drive_file_share("f1", "a@b.com", h.tool_context())
    assert result["status"] == "confirmation_required", result
    directive = result["directive"]["payload"]
    assert directive["directiveId"].startswith("gdrv_")
    kinds = [r["kind"] for r in await log.replay()]
    assert kinds == ["pod_action_proposal_v1"]


async def test_the_tools_refuse_a_hosted_pod_and_a_voice_turn(agent, monkeypatch):
    assert await pod_tool_owner(h.tool_context(), "drive") == h.OWNER_UID
    voice = h.tool_context(**{"temp:one_execution_surface": "voice"})
    assert await pod_tool_owner(voice, "drive") is None
    raw = h.tool_context(**{"hussh:consent_token": "pod-session:raw-not-a-reference"})
    assert await pod_tool_owner(raw, "drive") is None
    assert await pod_tool_owner(h.tool_context(owner="someone-else"), "drive") is None
    monkeypatch.delenv("HUSSH_POD_KMS_KEY")
    assert await pod_tool_owner(h.tool_context(), "drive") is None
    assert pod_connector_roster() == []


def test_the_roster_carries_the_connector_tools_only_in_an_owner_cloud_agent(agent):
    names = {tool.__name__ for tool in pod_connector_roster()}
    assert {
        "read_google_drive",
        "create_drive_file",
        "propose_drive_file_share",
        "propose_gmail_mailbox_change",
        "search_my_contacts",
    } <= names


async def test_pod_discover_drive_tools_returns_rest_schemas_without_preview_mcp_egress(agent):
    from hushh_mcp.services.google_drive_rest_transport import REST_TOOLS
    from hushh_mcp.services.pod_drive import discover_drive_tools

    _log, tokens, google = agent
    tools = await discover_drive_tools(token_source=tokens)
    assert {tool["name"] for tool in tools} == set(REST_TOOLS)
    search_schema = next(tool for tool in tools if tool["name"] == "search_files")["inputSchema"]
    assert {"text", "mimeType", "owner", "folderId", "query"} <= set(search_schema["properties"])
    assert tokens.asks == [("drive", "read")]
    assert google.requests == []


async def test_pod_drive_search_compiles_bare_keywords_and_surfaces_drive_read_error_code(agent):
    _log, _tokens, google = agent
    result = await drive_tools.read_google_drive(
        "search_files", {"query": "Hussh OAuth Verification Brief"}, h.tool_context()
    )
    assert result["status"] == "ok", result
    params = dict(google.requests[-1].url.params)
    assert "name contains 'Hussh OAuth Verification Brief'" in params["q"]
    assert "fullText contains '\"Hussh OAuth Verification Brief\"'" in params["q"]
    assert "orderBy" not in params

    # Negative control: a Drive 400 error returns structured unavailable status via error.code
    # instead of raising AttributeError.
    google.on("GET", FILES, {"error": {"message": "Invalid query"}}, status=400)
    failed = await drive_tools.read_google_drive("list_recent_files", {}, h.tool_context())
    assert failed["status"] == "unavailable"
    assert failed["reason"] == "provider_response_invalid"


async def test_information_exchange_reads_the_actual_pod_drive_transport(agent, monkeypatch):
    from types import SimpleNamespace

    from hushh_mcp.services import pod_session_authority
    from hushh_mcp.services.information_exchange.connector_reader import ConnectorReader
    from hushh_mcp.services.information_exchange.contracts import PreparationRequest
    from hushh_mcp.services.information_exchange.preparation_dispatcher import PreparationDispatcher

    log, tokens, google = agent
    authority = pod_session_authority.active_session_authority()
    monkeypatch.setattr(
        pod_session_authority,
        "active_session_authority",
        lambda: SimpleNamespace(
            hushh_id=h.OWNER_HUSHH,
            store=SimpleNamespace(_log=log),
            require_held=authority.require_held,
        ),
    )
    metadata = {
        "id": "f1",
        "name": "Plan",
        "mimeType": "text/plain",
        "trashed": False,
        "version": "4",
        "modifiedTime": "2026-12-12T08:00:00Z",
        "capabilities": {"canDownload": True},
        "size": "16",
    }
    google.on(
        "GET",
        FILES + "/f1",
        lambda req: "Plan 2026-12" if req.url.params.get("alt") == "media" else metadata,
    )
    page = await ConnectorReader().search_and_inspect(owner_user_id=h.OWNER_UID, query="Plan")
    [file] = page.candidates
    assert file.file_id == "f1"
    assert file.source_revision == "4"
    assert "Plan 2026-12" in file.excerpt_text
    assert file.source_sha256 is None
    assert tokens.asks == [("drive", "read")] * 3

    result = await PreparationDispatcher().prepare(
        owner_user_id=h.OWNER_UID,
        request=PreparationRequest(
            request_id="request", query=" Plan ", requested_periods=["2026-12"]
        ),
    )
    assert result.hosting_mode == "byoc"
    assert result.status == "ready"
    assert result.assessment.coverage_status == "matched"
    assert result.assessment.covered_periods == ["2026-12"]
    assert tokens.asks == [("drive", "read")] * 6
