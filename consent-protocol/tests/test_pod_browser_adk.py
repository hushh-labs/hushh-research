"""Pinned ADK transport contracts; synthetic model fixtures are not cloud acceptance."""

import asyncio

import pytest

from hushh_mcp.services.pod_browser.contracts import BrowserRefused
from tests.helpers.pod_browser import (
    Authority,
    Executor,
    _BrowserConsent,
    approve_browser_processing,
    control,
    readiness,
)


@pytest.mark.parametrize(
    "first_tool,first_args,expected_action",
    [
        ("open_web_browser", {}, None),
        ("take_screenshot", {"intent": "Inspect"}, (640, 360)),
        (
            "drag_and_drop",
            {"start_x": 0, "start_y": 0, "end_x": 500, "end_y": 500},
            (0, 0, 640, 360),
        ),
    ],
)
async def test_native_adk_task_keeps_authored_instruction_png_and_finish_output(
    monkeypatch, first_tool, first_args, expected_action
):
    """Real pinned ADK/Gemini preprocessing, synthetic provider response only."""
    from pathlib import Path
    from types import SimpleNamespace

    from google.adk.models import Gemini
    from google.genai import types

    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.services.pod_browser.adk_task import NativeAdkBrowserModel
    from hushh_mcp.services.pod_browser.information import (
        BrowserInformation,
        BrowserModelProcessing,
    )

    monkeypatch.setenv("POD_COMPUTER_USE_ENABLED", "true")
    monkeypatch.setenv("ADK_TELEMETRY_IGNORE_RUN_CONFIG", "false")
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "hushh_mcp/agents/computer_use/agent.yaml")
    )
    consent = _BrowserConsent()
    driver = Executor()
    delivered = []
    execute = driver.execute

    async def record(action, *, scope=None):
        delivered.append(action)
        return await execute(action, scope=scope)

    monkeypatch.setattr(driver, "execute", record)
    model_name = "gemini-4-hydrogen" if first_tool == "open_web_browser" else "gemini-helium"
    runtime = control(
        ready=readiness(model_name=model_name), auth=Authority(approved=True), driver=driver
    )
    process = BrowserModelProcessing(
        BrowserInformation(SimpleNamespace(), consent),
        runtime.binding,
        (),
        model_name,
        readiness().model_transport,
        ("https://example.com",),
        "Review the requested public page.",
    )
    approve_browser_processing(consent, process)
    requests = []

    async def generate(**request):
        requests.append(request)
        if len(requests) == 1:
            name, args = first_tool, first_args
        elif len(requests) == 2 and first_tool == "take_screenshot":
            name, args = "click", {"x": 500, "y": 500, "intent": "Select"}
        else:
            name, args = (
                "finish_task",
                {"outcome": "completed", "summary": "The requested page was reviewed."},
            )
        return types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[types.Part(function_call=types.FunctionCall(name=name, args=args))],
                    ),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        )

    client = SimpleNamespace(
        vertexai=False, aio=SimpleNamespace(models=SimpleNamespace(generate_content=generate))
    )
    model = Gemini(model=process.model_name)
    # Supply only a synthetic HTTP client; all native ADK tool/model adaptation runs.
    model.__dict__["api_client"] = client
    result = await NativeAdkBrowserModel(manifest, model).run(
        control=runtime, processing=process, goal="Review the requested public page."
    )
    assert result.outcome == "completed" and len(requests) == (
        3 if first_tool == "take_screenshot" else 2
    )
    if first_tool == "take_screenshot":
        assert (delivered[-1].x, delivered[-1].y) == expected_action
    elif first_tool == "drag_and_drop":
        assert (
            delivered[-1].x,
            delivered[-1].y,
            delivered[-1].destination_x,
            delivered[-1].destination_y,
        ) == expected_action
    assert requests[0]["config"].system_instruction is None  # native Computer Use behaviour
    assert any(tool.computer_use for tool in requests[0]["config"].tools)
    # The deployed native API rejects the excluded-action list with HTTP 400.
    assert all(
        tool.computer_use.excluded_predefined_functions is None
        for tool in requests[0]["config"].tools
        if tool.computer_use
    )
    assert manifest.system_instruction in "\n".join(
        part.text or "" for content in requests[0]["contents"] for part in content.parts or []
    )
    frames = [
        media.inline_data
        for content in requests[1]["contents"]
        for part in content.parts or []
        if part.function_response
        for media in part.function_response.parts or []
        if media.inline_data
    ]
    assert frames and frames[0].mime_type == "image/png"
    assert (
        runtime.control_owner == "agent"
    )  # runner closes ephemeral tools, lifecycle stays runtime-owned

    assert "api_client" not in model.__dict__
    # Every explicit continuation gets a fresh client in production. Reinstall
    # the no-network fixture instead of letting the SDK create a real one.
    model.__dict__["api_client"] = client
    await _assert_closed_and_private(monkeypatch, manifest, model, runtime, process, requests)


@pytest.mark.parametrize("takeover", [False, True])
async def test_native_safety_review_resumes_exact_adk_call_or_fences_it(monkeypatch, takeover):
    from pathlib import Path
    from types import SimpleNamespace

    from google.adk.models import Gemini
    from google.genai import types

    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.services.pod_browser.adk_task import NativeAdkBrowserModel
    from tests.helpers.pod_browser import task_runtime_fixture

    monkeypatch.setenv("ADK_TELEMETRY_IGNORE_RUN_CONFIG", "false")
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "hushh_mcp/agents/computer_use/agent.yaml")
    )
    requests = []

    async def generate(**request):
        requests.append(request)
        name, args = (
            (
                "open_web_browser",
                {
                    "safety_decision": {
                        "decision": "require_confirmation",
                        "explanation": "Synthetic website warning.",
                    }
                },
            )
            if len(requests) == 1
            else ("finish_task", {"outcome": "completed", "summary": "Synthetic review complete."})
        )
        return types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[types.Part(function_call=types.FunctionCall(name=name, args=args))],
                    ),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        )

    model = Gemini(model=readiness().model_name)
    model.__dict__["api_client"] = SimpleNamespace(
        vertexai=False, aio=SimpleNamespace(models=SimpleNamespace(generate_content=generate))
    )
    fixture = task_runtime_fixture(monkeypatch, model=NativeAdkBrowserModel(manifest, model))
    started = await fixture.runtime.start(fixture.owner, fixture.request)
    task_id = started.binding.task_id
    task = fixture.runtime._tasks[task_id]
    receipt = "synthetic-owner-receipt-" + "x" * 32
    try:
        await task.worker
        status = await fixture.runtime.read(fixture.owner, task_id)
        await fixture.runtime.confirm_review(
            fixture.owner, task_id, status.review.review_id, receipt
        )
        worker = task.worker
        async with asyncio.timeout(3):
            while not task.review_waiting:
                await asyncio.sleep(0.01)
        status = await fixture.runtime.read(fixture.owner, task_id)
        assert status.review.purpose == "provider_safety" and len(requests) == 1
        assert fixture.driver.calls == ["initialize"]
        with pytest.raises(BrowserRefused, match="REVIEW_CHANGED"):
            await fixture.runtime.confirm_review(fixture.owner, task_id, "changed-call", receipt)
        if takeover:
            status = await fixture.runtime.control(
                fixture.owner, task_id, "takeover", status.control_epoch
            )
            assert status.control_owner == "owner" and worker.done()
            assert fixture.driver.calls == ["initialize"] and len(requests) == 1
        else:
            await fixture.runtime.confirm_review(
                fixture.owner, task_id, status.review.review_id, receipt
            )
            assert task.worker is worker  # no new goal or ADK invocation
            await asyncio.wait_for(worker, 3)
            assert (await fixture.runtime.read(fixture.owner, task_id)).phase == "completed"
            assert fixture.driver.calls.count("observe") == 1 and len(requests) == 2
        assert "Synthetic website warning" not in str(fixture.log.records)
    finally:
        await fixture.runtime.drain()


async def test_azure_native_adk_round_trip_uses_pixels_exact_call_ids_and_private_history(
    monkeypatch,
):
    import base64
    import json
    from pathlib import Path
    from types import SimpleNamespace

    import httpx
    from openai import AsyncOpenAI

    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.runtime_providers.azure_browser_adk import (
        AzureBrowserAdkModel,
        ComputerCall,
        ComputerResult,
        computer_response,
    )
    from hushh_mcp.services.pod_browser.adk_task import NativeAdkBrowserModel
    from hushh_mcp.services.pod_browser.azure_computer import native_actions
    from hushh_mcp.services.pod_browser.information import (
        BrowserInformation,
        BrowserModelProcessing,
    )

    monkeypatch.setenv("POD_COMPUTER_USE_ENABLED", "true")
    monkeypatch.setenv("ADK_TELEMETRY_IGNORE_RUN_CONFIG", "false")
    requests = []
    native = {
        "type": "computer_call",
        "id": "cu_synthetic",
        "call_id": "call_synthetic",
        "status": "completed",
        "pending_safety_checks": [],
        "actions": [
            {"type": "click", "button": "left", "x": 1100, "y": 600},
            {"type": "type", "text": "synthetic text"},
        ],
    }
    commentary = {
        "type": "message",
        "id": "msg_synthetic",
        "role": "assistant",
        "status": "completed",
        "phase": "commentary",
        "content": [{"type": "output_text", "text": "I will inspect the page.", "annotations": []}],
    }

    def respond(request):
        requests.append(json.loads(request.content))
        for item in requests[-1]["input"]:
            assert "pending_safety_checks" not in item
            assert "acknowledged_safety_checks" not in item
        output = (
            [commentary, native]
            if len(requests) == 1
            else [
                {
                    "type": "function_call",
                    "name": "finish_task",
                    "call_id": "finish_synthetic",
                    "arguments": json.dumps(
                        {"outcome": "completed", "summary": "Synthetic Azure task complete."}
                    ),
                }
            ]
        )
        return httpx.Response(
            200,
            json={
                "id": f"resp_synthetic_{len(requests)}",
                "object": "response",
                "created_at": 1,
                "model": "qualified-owner-deployment",
                "status": "completed",
                "output": output,
            },
        )

    async def current():
        return None

    model = AzureBrowserAdkModel(
        model="qualified-owner-deployment",
        endpoint="https://synthetic.openai.azure.com/openai/v1/",
        token_supplier=lambda: "synthetic-token",
        require_current=current,
        client_factory=lambda **kwargs: AsyncOpenAI(
            **kwargs, http_client=httpx.AsyncClient(transport=httpx.MockTransport(respond))
        ),
    )
    transport = f"{type(model).__module__}.{type(model).__qualname__}"
    driver = Executor()
    runtime = control(
        ready=readiness(cloud="azure", model_name=model.model, model_transport=transport),
        auth=Authority(approved=True),
        driver=driver,
    )
    consent = _BrowserConsent()
    process = BrowserModelProcessing(
        BrowserInformation(SimpleNamespace(), consent),
        runtime.binding,
        (),
        model.model,
        transport,
        ("https://example.com",),
        "Synthetic Azure task.",
    )
    approve_browser_processing(consent, process)
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "hushh_mcp/agents/computer_use/agent.yaml")
    )
    try:
        result = await NativeAdkBrowserModel(manifest, model).run(
            control=runtime, processing=process, goal=process.task_goal
        )
        assert result.outcome == "completed" and len(requests) == 2
        assert driver.calls == ["initialize", "click", "type"]
        assert all(
            request["store"] is False
            and "previous_response_id" not in request
            and request["reasoning"]["effort"] == "low"
            for request in requests
        )
        assert {"type": "computer"} in requests[0]["tools"]
        history = requests[1]["input"]
        assert next(item for item in history if item.get("phase") == "commentary") == commentary
        assert next(item for item in history if item.get("type") == "computer_call") == {
            key: value for key, value in native.items() if key != "pending_safety_checks"
        }
        screenshot = next(item for item in history if item.get("type") == "computer_call_output")
        assert screenshot["call_id"] == native["call_id"]
        assert screenshot["output"]["image_url"].startswith("data:image/png;base64,")
        planned = native_actions(ComputerCall.from_provider(native), runtime)
        assert (planned[0].x, planned[0].y) == (1100, 600)  # no Gemini virtual-space scaling
        assert planned[1].x is None and planned[1].focus_existing
        with pytest.raises(BrowserRefused, match="NATIVE_ACTION_UNSUPPORTED"):
            native_actions(
                ComputerCall.from_provider(
                    {
                        **native,
                        "actions": [
                            native["actions"][0],
                            {"type": "click", "button": "right", "x": 1, "y": 1},
                        ],
                    }
                ),
                runtime,
            )
        with pytest.raises(ValueError, match="identity|changed"):
            ComputerResult(
                call_id="wrong", png_base64=base64.b64encode(b"\x89PNG\r\n\x1a\nfixture").decode()
            ).wire(ComputerCall.from_provider(native))
        with pytest.raises(ValueError, match="computer call"):
            computer_response(
                {
                    "status": "completed",
                    "output": [
                        {
                            "type": "function_call",
                            "name": "browser_native_call",
                            "call_id": "forged",
                            "arguments": json.dumps({"call": native}),
                        }
                    ],
                },
                allowed_names=set(),
            )
    finally:
        await runtime.stop()


async def _assert_closed_and_private(monkeypatch, manifest, model, runtime, process, requests):
    from google.adk.runners import Runner

    from hushh_mcp.services.pod_browser.adk_task import NativeAdkBrowserModel

    completed_request_count = len(requests)

    async def unconfirmed_model_close(_runner):
        raise OSError("synthetic model close failure")

    with monkeypatch.context() as cleanup:
        cleanup.setattr(Runner, "close", unconfirmed_model_close)
        with pytest.raises(BrowserRefused, match="MODEL_STOP_UNCONFIRMED"):
            await NativeAdkBrowserModel(manifest, model).run(
                control=runtime, processing=process, goal=process.task_goal
            )
    assert len(requests) == completed_request_count + 1
    await runtime.stop()

    with pytest.raises(BrowserRefused, match="PROCESSING_TERMS_MISMATCH"):
        await NativeAdkBrowserModel(manifest, model).run(
            control=runtime, processing=process, goal="An unapproved changed goal."
        )

    # OpenAI's SDK logs full request JSON at DEBUG, independently of ADK
    # telemetry. Suppressed spans alone cannot protect screenshots and goals.
    import logging

    sdk_logger = logging.getLogger("openai._base_client")
    original_level = sdk_logger.level
    try:
        sdk_logger.setLevel(logging.DEBUG)
        with pytest.raises(BrowserRefused, match="TELEMETRY_CONTENT_REFUSED"):
            await NativeAdkBrowserModel(manifest, model).run(
                control=runtime, processing=process, goal=process.task_goal
            )
    finally:
        sdk_logger.setLevel(original_level)

    monkeypatch.setenv("ADK_TELEMETRY_IGNORE_RUN_CONFIG", "true")
    monkeypatch.setenv("ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS", "true")
    with pytest.raises(BrowserRefused, match="TELEMETRY_CONTENT_REFUSED"):
        await NativeAdkBrowserModel(manifest, model).run(
            control=runtime, processing=process, goal=process.task_goal
        )
    assert len(requests) == completed_request_count + 1


@pytest.mark.parametrize("resolution", ["fill", "manual"])
async def test_native_credential_hands_keep_only_handles_origins_and_explicit_targets_in_adk(
    monkeypatch,
    resolution,
):
    """Real pinned Runner confirmation pauses and resumes without another fill."""
    from pathlib import Path
    from types import SimpleNamespace

    from google.adk.models import Gemini
    from google.genai import types

    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.services.pod_browser.adk_task import NativeAdkBrowserModel
    from hushh_mcp.services.pod_browser.information import (
        BrowserInformation,
        BrowserModelProcessing,
    )
    from tests.test_pod_browser_interactive_review import _credential_fixture

    monkeypatch.setenv("POD_COMPUTER_USE_ENABLED", "true")
    monkeypatch.setenv("ADK_TELEMETRY_IGNORE_RUN_CONFIG", "false")
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "hushh_mcp/agents/computer_use/agent.yaml")
    )
    fixture = _credential_fixture()
    runtime = fixture.control
    await runtime.initialize()
    fixture.port.selection = fixture.port.lease_key = fixture.port.prepared = None
    consent = _BrowserConsent()
    processing = BrowserModelProcessing(
        BrowserInformation(SimpleNamespace(), consent),
        runtime.binding,
        (),
        readiness().model_name,
        readiness().model_transport,
        ("https://example.com",),
        "Sign in to the approved website.",
    )
    approve_browser_processing(consent, processing)
    requests = []

    async def generate(**request):
        requests.append(request)
        name, args = (
            ("saved_website_logins", {"origin": "https://example.com"})
            if len(requests) == 1
            else (
                "use_saved_website_login",
                {
                    "handle": "owner_selection",
                    "origin": "https://example.com",
                    "username_x": 10,
                    "username_y": 10,
                    "password_x": 10,
                    "password_y": 40,
                    "submit_x": 10,
                    "submit_y": 70,
                },
            )
            if len(requests) == 2
            else (
                "finish_task",
                {"outcome": "completed", "summary": "The owner-approved submission completed."},
            )
        )
        return types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[types.Part(function_call=types.FunctionCall(name=name, args=args))],
                    ),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        )

    model = Gemini(model=processing.model_name)
    model.__dict__["api_client"] = SimpleNamespace(
        vertexai=False, aio=SimpleNamespace(models=SimpleNamespace(generate_content=generate))
    )
    native = NativeAdkBrowserModel(manifest, model)
    try:
        result = await native.run(control=runtime, processing=processing, goal=processing.task_goal)
        assert result.outcome == "needs_owner" and len(requests) == 2
        assert not fixture.leases and fixture.driver.fills == 0
        # Gemini Computer Use emits 0..999 virtual coordinates; verify scaling onto 1280x720 viewport.
        assert fixture.port.selection.targets.model_dump(exclude_none=True) == {
            "username": {"x": 12, "y": 7},
            "password": {"x": 12, "y": 28},
            "submit": {"x": 12, "y": 50},
        }
        context = native._tasks[runtime.binding.task_id]
        assert context.confirmation and fixture.port.sdk_confirmation
        with pytest.raises(BrowserRefused, match="MODEL_OBSERVATION_PAUSED"):
            await native.run(control=runtime, processing=processing, goal=processing.task_goal)
        assert len(requests) == 2
        # Existing owner ledger and direct transient transaction settle before
        # the SDK is answered; SDK confirmation itself never opens a password.
        if resolution == "fill":
            selection = fixture.port.selection.model_copy(update={"handle": fixture.request.handle})
            transient = fixture.prepare_for(fixture.port, selection, runtime.binding)
            fixture.release.set()
            await fixture.port.use(selection, transient=transient)
            assert fixture.driver.fills == 1 and fixture.approvals[0][0] == "credential_fill"
            # A settled receipt for another operation cannot answer this SDK pause.
            actual = fixture.port.completed_confirmation
            fixture.port.completed_confirmation = {**actual, "operation_id": "foreign_operation"}
            with pytest.raises(BrowserRefused, match="CONFIRMATION_REFUSED"):
                await native.run(control=runtime, processing=processing, goal=processing.task_goal)
            fixture.port.completed_confirmation = actual
        else:
            await runtime.take_control()
            await runtime.resume_agent()
        result = await native.run(control=runtime, processing=processing, goal=processing.task_goal)
        assert result.outcome == "completed" and len(requests) == 3
        assert fixture.driver.fills == (1 if resolution == "fill" else 0)
        responses = [
            part.function_response
            for content in requests[-1]["contents"]
            for part in content.parts or []
            if part.function_response
        ]
        assert any(
            r.name == "use_saved_website_login"
            and r.response == {"state": "submitted" if resolution == "fill" else "cancelled"}
            for r in responses
        )
        assert "synthetic-private-password" not in str(requests)
        assert "synthetic-user" not in str(requests)
        declarations = [
            declaration
            for tool in requests[0]["config"].tools
            for declaration in tool.function_declarations or []
        ]
        hand = next(d for d in declarations if d.name == "use_saved_website_login")
        assert set(hand.parameters_json_schema["properties"]) == {
            "handle",
            "origin",
            "username_x",
            "username_y",
            "password_x",
            "password_y",
            "submit_x",
            "submit_y",
            "otp_x",
            "otp_y",
        }
    finally:
        await native.release_task(runtime.binding)
        await runtime.stop()


async def test_gemini_4_modern_typing_key_wait_scroll_click_and_text_completion(monkeypatch):
    """Gemini 4 Computer Use typing/key/wait/scroll/click verbs run cleanly without false refusals."""
    from pathlib import Path
    from types import SimpleNamespace

    from google.adk.models import Gemini
    from google.genai import types

    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.services.pod_browser.adk_task import NativeAdkBrowserModel
    from hushh_mcp.services.pod_browser.information import (
        BrowserInformation,
        BrowserModelProcessing,
    )

    monkeypatch.setenv("POD_COMPUTER_USE_ENABLED", "true")
    monkeypatch.setenv("ADK_TELEMETRY_IGNORE_RUN_CONFIG", "false")
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "hushh_mcp/agents/computer_use/agent.yaml")
    )
    consent = _BrowserConsent()
    driver = Executor()
    delivered = []
    execute = driver.execute

    async def record(action, *, scope=None):
        delivered.append(action)
        return await execute(action, scope=scope)

    monkeypatch.setattr(driver, "execute", record)
    runtime = control(
        ready=readiness(model_name="gemini-4-hydrogen"),
        auth=Authority(approved=True),
        driver=driver,
    )
    process = BrowserModelProcessing(
        BrowserInformation(SimpleNamespace(), consent),
        runtime.binding,
        (),
        "gemini-4-hydrogen",
        readiness().model_transport,
        ("https://example.com",),
        "Search for a 4K TV.",
    )
    approve_browser_processing(consent, process)
    scripted = [
        types.Part(
            function_call=types.FunctionCall(
                name="click", args={"x": 500, "y": 100, "intent": "Focus search box"}
            )
        ),
        types.Part(
            function_call=types.FunctionCall(
                name="type",
                args={"text": "best 4k tv", "press_enter": False, "x": None, "y": None},
            )
        ),
        types.Part(
            function_call=types.FunctionCall(
                name="press_key", args={"key": "return", "intent": "Submit search"}
            )
        ),
        types.Part(
            function_call=types.FunctionCall(
                name="wait", args={"seconds": 0, "intent": "Let results render"}
            )
        ),
        types.Part(
            function_call=types.FunctionCall(
                name="scroll", args={"direction": "down", "magnitude": 500}
            )
        ),
        types.Part(
            function_call=types.FunctionCall(name="double_click", args={"x": 400, "y": 400})
        ),
        types.Part(function_call=types.FunctionCall(name="right_click", args={"x": 400, "y": 400})),
        types.Part(text="Top pick: LG C4 65-inch OLED (4K 120Hz)."),
    ]
    step = 0

    async def generate(**_request):
        nonlocal step
        part = scripted[step]
        step += 1
        return types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(role="model", parts=[part]),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        )

    model = Gemini(model="gemini-4-hydrogen")
    model.__dict__["api_client"] = SimpleNamespace(
        vertexai=False, aio=SimpleNamespace(models=SimpleNamespace(generate_content=generate))
    )
    try:
        result = await NativeAdkBrowserModel(manifest, model).run(
            control=runtime, processing=process, goal=process.task_goal
        )
        assert result.outcome == "completed"
        assert "LG C4" in result.summary
        assert [a.operation for a in delivered] == [
            "click",
            "type",
            "keys",
            "observe",
            "scroll",
            "click",
            "click",
        ]
        assert delivered[1].focus_existing is True and delivered[1].text == "best 4k tv"
        assert delivered[2].keys == ("Enter",)
        assert delivered[4].x is None and delivered[4].direction == "down"
        assert delivered[5].click_count == 2 and delivered[5].button == "left"
        assert delivered[6].click_count == 1 and delivered[6].button == "right"
    finally:
        await runtime.stop()


async def test_start_browser_task_reassigns_slug_on_closed_recovered_task_only():
    """Model slug reuse across closed sessions recovers; outcome_uncertain stays blocked."""
    from types import SimpleNamespace

    from hushh_mcp.one_adk.computer_use_agent import browser_task_invocation, start_browser_task

    owner = SimpleNamespace(owner_id="owner-1")
    seen_ids: list[str] = []

    class _FakeRuntime:
        def __init__(self, prior_phase: str) -> None:
            self._requests = {"amazon-tv-1": "browser_old"}
            self._recovered = {"browser_old": SimpleNamespace(phase=prior_phase)}
            self._tasks = {}

        def capability(self):
            return SimpleNamespace(available=True)

        async def delegate(self, _owner, request):
            seen_ids.append(request.request_id)
            if request.request_id == "amazon-tv-1":
                raise BrowserRefused("BROWSER_TASK_RECOVERY_REQUIRES_OWNER")
            return SimpleNamespace(
                model_dump=lambda mode="json": {
                    "binding": {"task_id": "browser_new"},
                    "phase": "running",
                    "revision": 1,
                }
            )

    closed_runtime = _FakeRuntime("completed")
    with browser_task_invocation(closed_runtime, owner):
        ok = await start_browser_task("amazon-tv-1", "Search Amazon for a good TV")
    assert ok["status"] == "accepted"
    assert len(seen_ids) == 2 and seen_ids[1].startswith("chat_")

    seen_ids.clear()
    uncertain_runtime = _FakeRuntime("outcome_uncertain")
    with browser_task_invocation(uncertain_runtime, owner):
        blocked = await start_browser_task("amazon-tv-1", "Search Amazon for a good TV")
    assert blocked == {"status": "blocked", "code": "BROWSER_TASK_RECOVERY_REQUIRES_OWNER"}
    assert seen_ids == ["amazon-tv-1"]

    seen_ids.clear()
    with browser_task_invocation(closed_runtime, owner):
        omitted = await start_browser_task(goal="Search Amazon for a good TV")
    assert omitted["status"] == "accepted"
    assert len(seen_ids) == 1 and seen_ids[0].startswith("chat_")


@pytest.mark.parametrize(
    "bad_tool,bad_args,expected_code",
    [
        ("mouse_down", {}, "BROWSER_NATIVE_ACTION_UNSUPPORTED"),
        ("click", {"x": 1000, "y": 500}, "BROWSER_COORDINATES_INVALID"),
        ("scroll", {"direction": "diagonal"}, "BROWSER_ACTION_INVALID"),
        ("wait", {"seconds": 99}, "BROWSER_WAIT_LIMIT"),
    ],
)
async def test_browser_recovery_plugin_self_corrects_then_caps_benign_errors(
    monkeypatch, bad_tool, bad_args, expected_code
):
    """Benign model-action errors return origin-only FunctionResponse and cap at 3 retries."""
    from pathlib import Path
    from types import SimpleNamespace

    from google.adk.models import Gemini
    from google.genai import types

    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.services.pod_browser.adk_task import NativeAdkBrowserModel
    from hushh_mcp.services.pod_browser.information import (
        BrowserInformation,
        BrowserModelProcessing,
    )

    monkeypatch.setenv("POD_COMPUTER_USE_ENABLED", "true")
    monkeypatch.setenv("ADK_TELEMETRY_IGNORE_RUN_CONFIG", "false")
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "hushh_mcp/agents/computer_use/agent.yaml")
    )
    consent = _BrowserConsent()
    driver = Executor()
    delivered = []
    execute = driver.execute

    async def record(action, *, scope=None):
        delivered.append(action)
        return await execute(action, scope=scope)

    monkeypatch.setattr(driver, "execute", record)
    runtime = control(
        ready=readiness(model_name="gemini-4-hydrogen"),
        auth=Authority(approved=True),
        driver=driver,
    )
    process = BrowserModelProcessing(
        BrowserInformation(SimpleNamespace(), consent),
        runtime.binding,
        (),
        "gemini-4-hydrogen",
        readiness().model_transport,
        ("https://example.com",),
        "Inspect the public page safely.",
    )
    approve_browser_processing(consent, process)
    requests = []

    async def generate_recover(**request):
        requests.append(request)
        if len(requests) == 1:
            part = types.Part(function_call=types.FunctionCall(name=bad_tool, args=bad_args))
        elif len(requests) == 2:
            part = types.Part(
                function_call=types.FunctionCall(name="click", args={"x": 500, "y": 500})
            )
        else:
            part = types.Part(
                function_call=types.FunctionCall(
                    name="finish_task",
                    args={"outcome": "completed", "summary": "Recovered cleanly."},
                )
            )
        return types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(role="model", parts=[part]),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        )

    model = Gemini(model="gemini-4-hydrogen")
    model.__dict__["api_client"] = SimpleNamespace(
        vertexai=False,
        aio=SimpleNamespace(models=SimpleNamespace(generate_content=generate_recover)),
    )
    result = await NativeAdkBrowserModel(manifest, model).run(
        control=runtime, processing=process, goal=process.task_goal
    )
    assert result.outcome == "completed"
    assert len(delivered) == 1 and (delivered[0].x, delivered[0].y) == (640, 360)
    err_responses = [
        p.function_response
        for c in requests[1]["contents"]
        for p in (c.parts or ())
        if p.function_response and p.function_response.name == bad_tool
    ]
    assert len(err_responses) == 1
    assert err_responses[0].response["code"] == expected_code
    assert err_responses[0].response["url"] == "about:blank"
    assert err_responses[0].response["retry_attempt"] == 1

    # Repeating past max_recoverable_errors (3) raises exact BrowserRefused without execution.
    delivered.clear()
    loop_count = 0

    async def generate_loop(**_request):
        nonlocal loop_count
        loop_count += 1
        return types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(name=bad_tool, args=bad_args)
                            )
                        ],
                    ),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        )

    model.__dict__["api_client"] = SimpleNamespace(
        vertexai=False,
        aio=SimpleNamespace(models=SimpleNamespace(generate_content=generate_loop)),
    )
    try:
        with pytest.raises(BrowserRefused, match=expected_code):
            await NativeAdkBrowserModel(manifest, model).run(
                control=runtime, processing=process, goal=process.task_goal
            )
        assert loop_count == 4 and not delivered
    finally:
        await runtime.stop()


async def test_browser_recovery_never_swallows_security_refusal_and_lifecycle_pauses_only_benign(
    monkeypatch,
):
    """Hard security refusals fail closed; exhausted benign errors keep live page in needs_owner."""
    from hushh_mcp.services.pod_browser.contracts import BrowserAction
    from tests.helpers.pod_browser import task_runtime_fixture

    class _FailingModel:
        model_name = readiness().model_name
        transport = readiness().model_transport

        def __init__(self, code: str, *, emit_frame: bool) -> None:
            self._code = code
            self._emit_frame = emit_frame

        async def run(self, *, control, processing, goal):
            del processing, goal
            if self._emit_frame:
                await control.execute(
                    BrowserAction(
                        operation="observe",
                        sequence=control.next_sequence,
                        control_epoch=control.control_epoch,
                    )
                )
            raise BrowserRefused(self._code)

        async def release_task(self, binding):
            del binding

    # Benign exhausted model error with a live frame pauses into needs_owner under owner control.
    benign_fx = task_runtime_fixture(
        monkeypatch, model=_FailingModel("BROWSER_NATIVE_ACTION_UNSUPPORTED", emit_frame=True)
    )
    started = await benign_fx.runtime.start(benign_fx.owner, benign_fx.request)
    task_id = started.binding.task_id
    task = benign_fx.runtime._tasks[task_id]
    receipt = "synthetic-owner-receipt-" + "x" * 32
    try:
        await task.worker
        status = await benign_fx.runtime.read(benign_fx.owner, task_id)
        await benign_fx.runtime.confirm_review(
            benign_fx.owner, task_id, status.review.review_id, receipt
        )
        await asyncio.wait_for(task.worker, 3)
        paused = await benign_fx.runtime.read(benign_fx.owner, task_id)
        assert paused.phase == "needs_owner"
        assert paused.code == "BROWSER_NATIVE_ACTION_UNSUPPORTED"
        assert paused.control_owner == "owner"
        assert task.closed is False
    finally:
        await benign_fx.runtime.drain()

    # Hard security / screen-processing refusal closes immediately fail-closed.
    sec_fx = task_runtime_fixture(
        monkeypatch, model=_FailingModel("BROWSER_SCREEN_PROCESSING_REFUSED", emit_frame=True)
    )
    started_sec = await sec_fx.runtime.start(sec_fx.owner, sec_fx.request)
    sec_id = started_sec.binding.task_id
    sec_task = sec_fx.runtime._tasks[sec_id]
    try:
        await sec_task.worker
        status = await sec_fx.runtime.read(sec_fx.owner, sec_id)
        await sec_fx.runtime.confirm_review(sec_fx.owner, sec_id, status.review.review_id, receipt)
        await asyncio.wait_for(sec_task.worker, 3)
        closed = await sec_fx.runtime.read(sec_fx.owner, sec_id)
        assert closed.phase == "unavailable"
        assert closed.code == "BROWSER_SCREEN_PROCESSING_REFUSED"
        assert sec_task.closed is True
    finally:
        await sec_fx.runtime.drain()


async def test_browser_screenshot_window_plugin_trims_outgoing_only_and_app_wires_cache(
    monkeypatch,
):
    """ContextFilterPlugin trims old PNGs transiently; session.events remain intact."""
    from google.adk.agents import LlmAgent
    from google.adk.models import Gemini
    from google.adk.models.llm_request import LlmRequest
    from google.genai import types

    from hushh_mcp.services.pod_browser.adk_plugins import (
        BrowserRecoveryPlugin,
        BrowserScreenshotWindowPlugin,
    )
    from hushh_mcp.services.pod_browser.adk_task import build_browser_adk_app

    png = b"\x89PNG\r\n\x1a\nfixture"
    contents = []
    for idx in range(8):
        fr_part = types.Part.from_function_response(
            name="take_screenshot",
            response={"url": f"https://example.com/step-{idx}"},
            parts=[types.FunctionResponsePart.from_bytes(data=png, mime_type="image/png")],
        )
        fr_part.function_response.id = f"call_{idx}"
        contents.append(types.Content(role="user", parts=[fr_part]))

    plugin = BrowserScreenshotWindowPlugin(max_screenshots=6)
    req = LlmRequest(contents=list(contents))
    await plugin.before_model_callback(callback_context=None, llm_request=req)  # type: ignore[arg-type]

    kept_pngs = [idx for idx, c in enumerate(req.contents) if c.parts[0].function_response.parts]
    assert kept_pngs == [2, 3, 4, 5, 6, 7]
    assert req.contents[0].parts[0].function_response.response["screenshot_omitted"] is True
    assert (
        req.contents[0].parts[0].function_response.response["url"] == "https://example.com/step-0"
    )
    # Original objects are never mutated in place.
    assert contents[0].parts[0].function_response.parts is not None
    assert "screenshot_omitted" not in contents[0].parts[0].function_response.response

    monkeypatch.setenv("HUSHH_ADK_CONTEXT_CACHE_FORCE_TEST", "1")
    monkeypatch.delenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", raising=False)
    monkeypatch.delenv("POD_SENTINEL_MODEL_ENABLED", raising=False)
    runtime = control(ready=readiness(model_name="gemini-helium"), driver=Executor())
    agent = LlmAgent(name="computer_use", model=Gemini(model="gemini-helium"))
    app = build_browser_adk_app(agent, control=runtime, is_gemini=True)
    assert app.name == "pod_browser"
    assert app.resumability_config is None
    assert app.events_compaction_config is None
    assert app.context_cache_config is not None
    assert any(isinstance(p, BrowserRecoveryPlugin) for p in app.plugins)
    assert any(isinstance(p, BrowserScreenshotWindowPlugin) for p in app.plugins)


async def test_browser_redirects_ignores_aborted_subresource_redirects_but_fails_main_document():
    """Cancelled read-only subresource redirects are ignored; main-frame and write redirects fail closed."""
    from hushh_mcp.services.pod_browser.contracts import BrowserResponse
    from hushh_mcp.services.pod_browser.playwright_interception import BrowserRedirects

    redirects = BrowserRedirects()
    # Read-only subresource GET/HEAD/OPTIONS redirects aborted on form submit settle cleanly.
    for method in ("GET", "HEAD", "OPTIONS"):
        redirects.begin_action()
        redirects.prepare(
            {
                "requestId": f"fetch-xhr-{method}",
                "networkId": f"net-xhr-{method}",
                "resourceType": "XHR",
                "frameId": "main-frame",
                "request": {
                    "url": "https://en.wikipedia.org/w/api.php?action=opensearch",
                    "method": method,
                },
            },
            BrowserResponse(status=302, headers=(("Location", "/w/api.php?next=1"),), body=b""),
            None,
            "main-frame",
        )
        redirects.finished({"requestId": f"net-xhr-{method}"}, failed=True)
        await redirects.settle(set())

    # Subframe read-only Document GET redirect aborted: non-main-frame read-only settles cleanly.
    redirects.begin_action()
    redirects.prepare(
        {
            "requestId": "fetch-sub-1",
            "networkId": "net-sub-1",
            "resourceType": "Document",
            "frameId": "sub-frame",
            "request": {"url": "https://en.wikipedia.org/iframe", "method": "GET"},
        },
        BrowserResponse(status=302, headers=(("Location", "/iframe-next"),), body=b""),
        None,
        "main-frame",
    )
    redirects.finished({"requestId": "net-sub-1"}, failed=True)
    await redirects.settle(set())

    # Non-idempotent subresource write redirects (POST/PUT/PATCH/DELETE) MUST fail closed.
    for write_method in ("POST", "PUT", "PATCH", "DELETE"):
        redirects.begin_action()
        redirects.prepare(
            {
                "requestId": f"fetch-write-{write_method}",
                "networkId": f"net-write-{write_method}",
                "resourceType": "XHR",
                "frameId": "main-frame",
                "request": {
                    "url": "https://example.com/api/checkout",
                    "method": write_method,
                },
            },
            BrowserResponse(status=307, headers=(("Location", "/api/checkout-v2"),), body=b""),
            None,
            "main-frame",
        )
        redirects.finished({"requestId": f"net-write-{write_method}"}, failed=True)
        with pytest.raises(BrowserRefused, match="^BROWSER_ACTION_FAILED$"):
            await redirects.settle(set())

    # Main-frame Document redirect failure MUST still fail settle() even for GET.
    redirects.begin_action()
    redirects.prepare(
        {
            "requestId": "fetch-doc-1",
            "networkId": "net-doc-1",
            "resourceType": "Document",
            "frameId": "main-frame",
            "request": {
                "url": "https://en.wikipedia.org/w/index.php?search=liverpool",
                "method": "GET",
            },
        },
        BrowserResponse(status=302, headers=(("Location", "/wiki/Liverpool"),), body=b""),
        None,
        "main-frame",
    )
    redirects.finished({"requestId": "net-doc-1"}, failed=True)
    with pytest.raises(BrowserRefused, match="^BROWSER_ACTION_FAILED$"):
        await redirects.settle(set())


async def test_browser_recovery_plugin_returns_none_when_uncertain_and_guides_action_failures():
    """Plugin must never raise BROWSER_UNCERTAIN inside ADK PluginManager; guides recoverable codes."""
    from types import SimpleNamespace

    from hushh_mcp.services.pod_browser.adk_plugins import BrowserRecoveryPlugin

    authority = Authority(approved=True)
    driver = Executor()
    runtime = control(auth=authority, driver=driver)
    await runtime.initialize()
    plugin = BrowserRecoveryPlugin(control=runtime, max_recoverable_errors=3)
    tool = SimpleNamespace(name="type_text_at", description="Type text")
    ctx = SimpleNamespace(invocation_id="inv-1")

    try:
        # Healthy control: recoverable BROWSER_ACTION_FAILED & BROWSER_NAVIGATION_TIMEOUT yield guidance.
        first = await plugin.on_tool_error_callback(
            tool=tool,  # type: ignore[arg-type]
            tool_args={},
            tool_context=ctx,  # type: ignore[arg-type]
            error=BrowserRefused("BROWSER_ACTION_FAILED"),
        )
        assert first is not None
        assert first["code"] == "BROWSER_ACTION_FAILED"
        assert first["retry_attempt"] == 1

        second = await plugin.on_tool_error_callback(
            tool=tool,  # type: ignore[arg-type]
            tool_args={},
            tool_context=ctx,  # type: ignore[arg-type]
            error=BrowserRefused("BROWSER_NAVIGATION_TIMEOUT"),
        )
        assert second is not None
        assert second["code"] == "BROWSER_NAVIGATION_TIMEOUT"
        assert second["retry_attempt"] == 2

        # Owner takeover pauses model observation: must return None cleanly, never raise.
        await runtime.take_control()
        paused_result = await plugin.on_tool_error_callback(
            tool=tool,  # type: ignore[arg-type]
            tool_args={},
            tool_context=ctx,  # type: ignore[arg-type]
            error=BrowserRefused("BROWSER_ACTION_FAILED"),
        )
        assert paused_result is None

        # Uncertain control: must return None cleanly, never raise BROWSER_UNCERTAIN.
        runtime._outcome_uncertain = True
        runtime._mode = "uncertain"
        uncertain_result = await plugin.on_tool_error_callback(
            tool=tool,  # type: ignore[arg-type]
            tool_args={},
            tool_context=ctx,  # type: ignore[arg-type]
            error=BrowserRefused("BROWSER_OUTCOME_UNCERTAIN"),
        )
        assert uncertain_result is None
    finally:
        await runtime.stop()


async def test_browser_control_partial_type_and_post_dispatch_ambiguity_stay_uncertain(
    caplog,
):
    """Unconfirmed effectful failures stay uncertain; pre-dispatch & read-only stay recoverable."""
    import logging
    import time
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services.pod_browser.contracts import BrowserAction
    from hushh_mcp.services.pod_browser.control import BrowserControl
    from hushh_mcp.services.pod_browser.playwright_executor import PlaywrightExecutor
    from tests.helpers.pod_browser import binding

    # 1. Partial type + Enter TimeoutError via real PlaywrightExecutor -> BROWSER_NAVIGATION_TIMEOUT
    # MUST settle journal as uncertain and prevent blind replay.
    inserted_texts: list[str] = []
    clicked_before_invalid = False

    async def _run_partial_type_case(enter_exc: Exception, expected_code: str) -> None:
        inserted_texts.clear()

        async def _insert(text: str) -> None:
            inserted_texts.append(text)

        async def _press(key: str) -> None:
            if key == "Enter":
                raise enter_exc

        page = SimpleNamespace(
            is_closed=lambda: False,
            mouse=SimpleNamespace(click=AsyncMock()),
            keyboard=SimpleNamespace(insert_text=_insert, press=_press),
            viewport_size={"width": 1280, "height": 720},
            url="https://en.wikipedia.org/wiki/Main_Page",
        )
        pw_driver = PlaywrightExecutor(
            network=SimpleNamespace(fetch=AsyncMock()), chromium_sandbox=True
        )
        pw_driver._page = page
        pw_driver._cdp = SimpleNamespace(send=AsyncMock())
        auth = Authority(approved=True)
        rt = BrowserControl(
            binding=binding(expires_at=int(time.time()) + 600),
            readiness=readiness(),
            executor=pw_driver,
            authority=auth,
            wall_clock=time.time,
        )
        rt._initialized = True
        try:
            with pytest.raises(BrowserRefused, match=f"^{expected_code}$"):
                await rt.execute(
                    BrowserAction(
                        operation="type",
                        sequence=rt.next_sequence,
                        control_epoch=rt.control_epoch,
                        x=200,
                        y=100,
                        text="liverpool",
                        press_enter=True,
                    )
                )
            assert inserted_texts == ["liverpool"]
            assert rt.outcome_uncertain is True
            assert rt.control_owner == "uncertain"
            assert auth.journal == [(1, "dispatch"), (1, "uncertain")]
            # Blind replay MUST be refused once uncertain.
            with pytest.raises(BrowserRefused, match="^BROWSER_UNCERTAIN$"):
                await rt.execute(
                    BrowserAction(
                        operation="type",
                        sequence=rt.next_sequence,
                        control_epoch=rt.control_epoch,
                        x=200,
                        y=100,
                        text="liverpool",
                        press_enter=True,
                    )
                )
        finally:
            await rt.stop()

    await _run_partial_type_case(TimeoutError("enter-timeout"), "BROWSER_NAVIGATION_TIMEOUT")
    await _run_partial_type_case(RuntimeError("enter-runtime-error"), "BROWSER_ACTION_FAILED")

    # 2. Pre-dispatch validation in perform_action: type with missing text never clicks mouse.
    async def _track_click(*_args, **_kwargs) -> None:
        nonlocal clicked_before_invalid
        clicked_before_invalid = True

    invalid_page = SimpleNamespace(
        is_closed=lambda: False,
        mouse=SimpleNamespace(click=_track_click),
        keyboard=SimpleNamespace(insert_text=AsyncMock(), press=AsyncMock()),
        viewport_size={"width": 1280, "height": 720},
        url="https://example.com/",
    )
    pw_invalid = PlaywrightExecutor(
        network=SimpleNamespace(fetch=AsyncMock()), chromium_sandbox=True
    )
    pw_invalid._page = invalid_page
    pw_invalid._cdp = SimpleNamespace(send=AsyncMock())
    pre_auth = Authority(approved=True)
    pre_rt = BrowserControl(
        binding=binding(expires_at=int(time.time()) + 600),
        readiness=readiness(),
        executor=pw_invalid,
        authority=pre_auth,
        wall_clock=time.time,
    )
    pre_rt._initialized = True
    try:
        with pytest.raises(BrowserRefused, match="^BROWSER_ACTION_INVALID$"):
            await pre_rt.execute(
                BrowserAction.model_construct(
                    operation="type",
                    sequence=pre_rt.next_sequence,
                    control_epoch=pre_rt.control_epoch,
                    x=100,
                    y=100,
                    text=None,
                    focus_existing=False,
                    clear_before_typing=False,
                    press_enter=True,
                )
            )
        assert clicked_before_invalid is False
        assert pre_rt.outcome_uncertain is False
        assert pre_rt.control_owner == "agent"
        assert pre_auth.journal == [(1, "dispatch"), (1, "settled")]
    finally:
        await pre_rt.stop()

    class _ScriptedExecutor(Executor):
        def __init__(self) -> None:
            super().__init__()
            self.next_error: Exception | None = None

        async def execute(self, action, *, scope=None):
            if self.next_error is not None:
                err, self.next_error = self.next_error, None
                raise err
            return await super().execute(action, scope=scope)

    # 3. Click-then-navigation-timeout & lost IPC fail closed to uncertain=True.
    for op, err_code in (
        ("click", "BROWSER_NAVIGATION_TIMEOUT"),
        ("click", "BROWSER_ACTION_FAILED"),
        ("click", "BROWSER_TRANSPORT_UNAVAILABLE"),
        ("click", "BROWSER_OUTCOME_UNCERTAIN"),
    ):
        auth = Authority(approved=True)
        driver = _ScriptedExecutor()
        rt = control(auth=auth, driver=driver)
        await rt.initialize()
        try:
            driver.next_error = BrowserRefused(err_code)
            with pytest.raises(BrowserRefused, match=f"^{err_code}$"):
                await rt.execute(
                    BrowserAction(
                        operation=op,
                        sequence=rt.next_sequence,
                        control_epoch=rt.control_epoch,
                        x=100,
                        y=100,
                    )
                )
            assert rt.outcome_uncertain is True
            assert rt.control_owner == "uncertain"
            assert auth.journal == [(1, "dispatch"), (1, "uncertain")]
        finally:
            await rt.stop()

    # 4. Failed journal settlement on an explicit pre-dispatch refusal STILL fails closed.
    class _FailingSettleAuthority(Authority):
        async def settle_dispatch(self, binding, action, *, uncertain):
            del binding, action, uncertain
            raise RuntimeError("ledger-write-failed")

    fail_auth = _FailingSettleAuthority(approved=True)
    fail_driver = _ScriptedExecutor()
    fail_rt = control(auth=fail_auth, driver=fail_driver)
    await fail_rt.initialize()
    try:
        fail_driver.next_error = BrowserRefused("BROWSER_ACTION_INVALID")
        with pytest.raises(BrowserRefused, match="^BROWSER_ACTION_INVALID$"):
            await fail_rt.execute(
                BrowserAction(
                    operation="click",
                    sequence=fail_rt.next_sequence,
                    control_epoch=fail_rt.control_epoch,
                    x=100,
                    y=100,
                )
            )
        assert fail_rt.outcome_uncertain is True
        assert fail_rt.control_owner == "uncertain"
    finally:
        await fail_rt.stop()

    # 5. Pre-dispatch refusals & read-only observation controls stay non-uncertain & retryable.
    ok_auth = Authority(approved=True)
    ok_driver = _ScriptedExecutor()
    ok_rt = control(auth=ok_auth, driver=ok_driver)
    await ok_rt.initialize()
    try:
        for pre_code in (
            "BROWSER_ACTION_INVALID",
            "BROWSER_COORDINATES_INVALID",
            "BROWSER_NATIVE_ACTION_UNSUPPORTED",
            "BROWSER_WAIT_LIMIT",
        ):
            ok_driver.next_error = BrowserRefused(pre_code)
            with pytest.raises(BrowserRefused, match=f"^{pre_code}$"):
                await ok_rt.execute(
                    BrowserAction(
                        operation="click",
                        sequence=ok_rt.next_sequence,
                        control_epoch=ok_rt.control_epoch,
                        x=100,
                        y=100,
                    )
                )
            assert ok_rt.outcome_uncertain is False
            assert ok_rt.control_owner == "agent"
            assert ok_auth.journal[-1][1] == "settled"

        # Read-only observe/scroll hitting BROWSER_ACTION_FAILED or BROWSER_NAVIGATION_TIMEOUT
        # never writes an uncertain effect and emits content-free diagnostics.
        caplog.clear()
        ok_driver.next_error = BrowserRefused("BROWSER_NAVIGATION_TIMEOUT")
        with caplog.at_level(logging.WARNING):
            with pytest.raises(BrowserRefused, match="^BROWSER_NAVIGATION_TIMEOUT$"):
                await ok_rt.execute(
                    BrowserAction(
                        operation="observe",
                        sequence=ok_rt.next_sequence,
                        control_epoch=ok_rt.control_epoch,
                    )
                )
        assert ok_rt.outcome_uncertain is False
        assert ok_rt.control_owner == "agent"
        assert any(
            "pod_browser.control.execute_error" in rec.message
            and "op=observe" in rec.message
            and "actor=agent" in rec.message
            and "exc_type=BrowserRefused" in rec.message
            and (
                "reason=BROWSER_NAVIGATION_TIMEOUT" in rec.message
                or "reason=[REDACTED]" in rec.message
            )
            and "uncertain=False" in rec.message
            and "https://" not in rec.message
            for rec in caplog.records
        )
        # Follow-up read-only observe succeeds cleanly.
        frame = await ok_rt.execute(
            BrowserAction(
                operation="observe",
                sequence=ok_rt.next_sequence,
                control_epoch=ok_rt.control_epoch,
            )
        )
        assert frame.sequence == 6
    finally:
        await ok_rt.stop()


async def test_connected_worker_preserves_recoverable_action_errors_without_closing_chromium():
    """Allowlisted non-uncertain action codes cross IPC without killing the live worker."""
    import socket
    from unittest.mock import AsyncMock, Mock

    from hushh_mcp.services.pod_browser.connected_executor import (
        ConnectedBrowserExecutor,
        ConnectedBrowserWorker,
    )
    from hushh_mcp.services.pod_browser.contracts import BrowserAction
    from tests.helpers.pod_browser import binding

    class _ActionErrorDriver(Executor):
        def __init__(self) -> None:
            super().__init__()
            self.fail_code: str | None = None
            self.raise_runtime_error = False

        async def execute(self, action, *, scope=None):
            if self.fail_code is not None:
                code, self.fail_code = self.fail_code, None
                raise BrowserRefused(code)
            if self.raise_runtime_error:
                self.raise_runtime_error = False
                raise RuntimeError("sensitive-page-detail-never-leaked")
            return await super().execute(action, scope=scope)

    left, right = socket.socketpair()
    terminated = False

    async def terminate() -> None:
        nonlocal terminated
        terminated = True

    broker = Mock(check_observation=AsyncMock(), close=AsyncMock())
    worker = ConnectedBrowserWorker(binding())
    driver = _ActionErrorDriver()
    serving = asyncio.create_task(worker.serve(right, driver))
    host = await ConnectedBrowserExecutor.connect(
        left, binding=binding(), broker=broker, terminate=terminate
    )
    try:
        await host.initialize()
        driver.fail_code = "BROWSER_ACTION_FAILED"
        with pytest.raises(BrowserRefused, match="^BROWSER_ACTION_FAILED$"):
            await host.execute(BrowserAction(operation="observe", sequence=1, control_epoch=1))
        assert terminated is False
        assert host._shutdown is None

        # Follow-up action still works on the SAME open Chromium worker.
        ok = await host.execute(BrowserAction(operation="observe", sequence=2, control_epoch=1))
        assert ok.sequence == 2

        # Unexpected RuntimeError still fails closed as BROWSER_EXECUTOR_REFUSED and closes worker.
        driver.raise_runtime_error = True
        with pytest.raises(BrowserRefused, match="^BROWSER_EXECUTOR_REFUSED$"):
            await host.execute(BrowserAction(operation="observe", sequence=3, control_epoch=1))
        assert terminated is True
    finally:
        await host.close()
        await asyncio.wait_for(serving, 2)


@pytest.mark.parametrize("code", ["BROWSER_ACTION_FAILED", "BROWSER_NAVIGATION_TIMEOUT"])
async def test_browser_lifecycle_keeps_live_page_open_for_owner_on_recoverable_action_pause(
    monkeypatch, code
):
    """Exhausted recoverable action/timeout errors pause under owner control with live page open."""
    from hushh_mcp.services.pod_browser.contracts import BrowserAction
    from hushh_mcp.services.pod_browser.task_findings import plain_reason
    from tests.helpers.pod_browser import task_runtime_fixture

    class _ExhaustedActionModel:
        model_name = readiness().model_name
        transport = readiness().model_transport

        async def run(self, *, control, processing, goal):
            del processing, goal
            await control.execute(
                BrowserAction(
                    operation="observe",
                    sequence=control.next_sequence,
                    control_epoch=control.control_epoch,
                )
            )
            raise BrowserRefused(code)

        async def release_task(self, binding):
            del binding

    fx = task_runtime_fixture(monkeypatch, model=_ExhaustedActionModel())
    started = await fx.runtime.start(fx.owner, fx.request)
    task_id = started.binding.task_id
    task = fx.runtime._tasks[task_id]
    receipt = "synthetic-owner-receipt-" + "x" * 32
    try:
        await task.worker
        status = await fx.runtime.read(fx.owner, task_id)
        await fx.runtime.confirm_review(fx.owner, task_id, status.review.review_id, receipt)
        await asyncio.wait_for(task.worker, 3)
        paused = await fx.runtime.read(fx.owner, task_id)
        assert paused.phase == "needs_owner"
        assert paused.code == code
        assert paused.control_owner == "owner"
        assert task.closed is False
        assert task.control is not None and task.control.latest_frame is not None
        assert "open" in plain_reason(paused).lower()
    finally:
        await fx.runtime.drain()


@pytest.mark.parametrize("code", ["BROWSER_ACTION_FAILED", "BROWSER_NAVIGATION_TIMEOUT"])
async def test_browser_plain_reason_never_claims_open_on_closed_negative_paths(monkeypatch, code):
    """No-frame, failed-takeover, idle-expiry, revocation, and uncertain paths never claim open."""
    from hushh_mcp.services.pod_browser.contracts import BrowserAction
    from hushh_mcp.services.pod_browser.task_findings import plain_reason
    from tests.helpers.pod_browser import task_runtime_fixture

    receipt = "synthetic-owner-receipt-" + "x" * 32

    class _ScriptedModel:
        model_name = readiness().model_name
        transport = readiness().model_transport

        def __init__(self, *, emit_frame: bool, break_takeover: bool = False) -> None:
            self._emit_frame = emit_frame
            self._break_takeover = break_takeover

        async def run(self, *, control, processing, goal):
            del processing, goal
            if self._emit_frame:
                await control.execute(
                    BrowserAction(
                        operation="observe",
                        sequence=control.next_sequence,
                        control_epoch=control.control_epoch,
                    )
                )
            if self._break_takeover:

                async def _fail_take_control(*_args, **_kwargs):
                    raise BrowserRefused("BROWSER_STOPPED")

                control.take_control = _fail_take_control
            raise BrowserRefused(code)

        async def release_task(self, binding):
            del binding

    # 1. No-frame path: closes unavailable, must NOT claim browser stayed open.
    no_frame_fx = task_runtime_fixture(monkeypatch, model=_ScriptedModel(emit_frame=False))
    started = await no_frame_fx.runtime.start(no_frame_fx.owner, no_frame_fx.request)
    task_id = started.binding.task_id
    task = no_frame_fx.runtime._tasks[task_id]
    try:
        await task.worker
        status = await no_frame_fx.runtime.read(no_frame_fx.owner, task_id)
        await no_frame_fx.runtime.confirm_review(
            no_frame_fx.owner, task_id, status.review.review_id, receipt
        )
        await asyncio.wait_for(task.worker, 3)
        closed = await no_frame_fx.runtime.read(no_frame_fx.owner, task_id)
        assert closed.phase == "unavailable"
        assert closed.code == code
        assert closed.control_owner == "stopped"
        assert task.closed is True
        assert "open" not in plain_reason(closed).lower()
    finally:
        await no_frame_fx.runtime.drain()

    # 2. Failed-takeover path: closes unavailable, must NOT claim browser stayed open.
    takeover_fx = task_runtime_fixture(
        monkeypatch, model=_ScriptedModel(emit_frame=True, break_takeover=True)
    )
    started = await takeover_fx.runtime.start(takeover_fx.owner, takeover_fx.request)
    task_id = started.binding.task_id
    task = takeover_fx.runtime._tasks[task_id]
    try:
        await task.worker
        status = await takeover_fx.runtime.read(takeover_fx.owner, task_id)
        await takeover_fx.runtime.confirm_review(
            takeover_fx.owner, task_id, status.review.review_id, receipt
        )
        await asyncio.wait_for(task.worker, 3)
        closed = await takeover_fx.runtime.read(takeover_fx.owner, task_id)
        assert closed.phase == "unavailable"
        assert closed.code == code
        assert closed.control_owner == "stopped"
        assert task.closed is True
        assert "open" not in plain_reason(closed).lower()
    finally:
        await takeover_fx.runtime.drain()

    # 3. Idle-expiry path: live paused session later closed by close_if_idle -> timed out, not open.
    idle_fx = task_runtime_fixture(monkeypatch, model=_ScriptedModel(emit_frame=True))
    started = await idle_fx.runtime.start(idle_fx.owner, idle_fx.request)
    task_id = started.binding.task_id
    task = idle_fx.runtime._tasks[task_id]
    try:
        await task.worker
        status = await idle_fx.runtime.read(idle_fx.owner, task_id)
        await idle_fx.runtime.confirm_review(
            idle_fx.owner, task_id, status.review.review_id, receipt
        )
        await asyncio.wait_for(task.worker, 3)
        assert task.closed is False and task.control is not None
        task.control._last_activity -= 601.0
        assert await task.control.close_if_idle() is True
        await idle_fx.runtime._lifecycle.close(
            task, phase="unavailable", code="BROWSER_IDLE_CLOSED"
        )
        expired = await idle_fx.runtime.read(idle_fx.owner, task_id)
        assert expired.phase == "unavailable"
        assert expired.code == "BROWSER_IDLE_CLOSED"
        assert task.closed is True
        assert "open" not in plain_reason(expired).lower()
        assert "timed out" in plain_reason(expired).lower()
    finally:
        await idle_fx.runtime.drain()

    # 4. Revocation path: live paused session revoked -> cancelled, must NOT claim browser open.
    revoke_fx = task_runtime_fixture(monkeypatch, model=_ScriptedModel(emit_frame=True))
    started = await revoke_fx.runtime.start(revoke_fx.owner, revoke_fx.request)
    task_id = started.binding.task_id
    task = revoke_fx.runtime._tasks[task_id]
    try:
        await task.worker
        status = await revoke_fx.runtime.read(revoke_fx.owner, task_id)
        await revoke_fx.runtime.confirm_review(
            revoke_fx.owner, task_id, status.review.review_id, receipt
        )
        await asyncio.wait_for(task.worker, 3)
        assert task.closed is False
        await revoke_fx.runtime._lifecycle.close(
            task, phase="cancelled", code="BROWSER_AUTHORIZATION_ENDED"
        )
        revoked = await revoke_fx.runtime.read(revoke_fx.owner, task_id)
        assert revoked.phase == "cancelled"
        assert revoked.code == "BROWSER_AUTHORIZATION_ENDED"
        assert task.closed is True
        assert "open" not in plain_reason(revoked).lower()

        # 5. outcome_uncertain snapshot with timeout/action code reports uncertainty, never open.
        uncertain_snap = revoked.model_copy(
            update={"phase": "outcome_uncertain", "code": code, "control_owner": "stopped"}
        )
        reason = plain_reason(uncertain_snap).lower()
        assert "uncertain" in reason
        assert "open" not in reason
    finally:
        await revoke_fx.runtime.drain()
