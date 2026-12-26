#!/usr/bin/env python3
"""Collect candidate-bound provider evidence and enforce UAT's any-provider rule.

Decides readiness, never invocation, information or action authority; retains no provider bodies, credentials or customer information.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import time
from functools import cache
from pathlib import Path
from uuid import UUID, uuid5

ROOT = Path(__file__).resolve().parents[2]
SCOPES = {"one_text_chat", "drive_document_requests"}
PROVIDERS = {"azure_openai", "vertex"}
PROVIDER_SCOPES = {provider: SCOPES for provider in PROVIDERS}


def candidate_qualification_mode():
    """A source declaration permits asking; the actual image must prove it."""
    path = ROOT / "consent-protocol/scripts/verify_managed_vertex_runtime.py"
    try:
        declarations = [
            node.value.value
            for node in ast.parse(path.read_text()).body
            if isinstance(node, ast.Assign)
            and any(
                isinstance(target, ast.Name)
                and target.id == "CORE_READINESS_CONTRACT_VERSION"
                for target in node.targets
            )
            and isinstance(node.value, ast.Constant)
        ]
    except (OSError, SyntaxError, UnicodeError):
        return "full"
    return "core" if declarations == [2] else "full"


def _runtime_contract():
    path = ROOT / "consent-protocol/hushh_mcp/managed_ai_config.py"
    spec = importlib.util.spec_from_file_location("managed_ai_contract", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def configured_provider(document, environment="uat"):
    """Use the runtime's pure configuration contract, never a second selector."""
    return _runtime_contract().configured_managed_provider(
        environment, document=document
    )


def qualification_provider(document, environment="uat", mode="full"):
    """Resolve the core evidence carrier without changing fleet runtime policy."""
    if mode not in {"core", "full"}:
        raise ValueError("Managed readiness qualification mode is invalid")
    configured = configured_provider(document, environment)
    if environment != "uat" or mode != "core":
        return configured
    if not any(key in document for key in ("one_chat_text_uat", "drive_text_uat")):
        return configured
    contract = _runtime_contract()
    if not callable(getattr(contract, "load_scoped_text_policy", None)):
        raise ValueError("Candidate runtime does not support declared scoped text policies")
    policies = [
        contract.load_scoped_text_policy(scope, environment=environment, document=document)
        for scope in sorted(SCOPES)
    ]
    if not all(policies):
        raise ValueError("Core readiness requires complete scoped text policies")
    providers = {policy["provider"] for policy in policies}
    if len(providers) != 1:
        raise ValueError("Core readiness requires one scoped evidence carrier")
    return providers.pop()


def qualified_selection(providers, document, expected, *, trust_failed=False):
    """Qualify effective core scopes while preserving unrelated fleet flags."""
    configured = configured_provider(document, expected["environment"])
    carrier = qualification_provider(
        document, expected["environment"], expected.get("qualification_mode", "full")
    )
    qualified = qualified_provider(providers, carrier, trust_failed=trust_failed)
    if carrier != configured:
        return configured if qualified == carrier else None
    return qualified


@cache
def _capability_proof():
    path = Path(__file__).with_name("managed_capability_proof.py")
    spec = importlib.util.spec_from_file_location("managed_capability_proof", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fingerprint(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def context(env):
    keys = (
        "BUILD_ID",
        "SOURCE_SHA",
        "IMAGE",
        "RUNTIME_ACCOUNT",
        "PROJECT",
        "REGION",
        "GITHUB_RUN",
        "ENVIRONMENT",
    )
    result = {key.lower(): env.get("READINESS_" + key, "") for key in keys}
    if (
        not re.fullmatch(r"[0-9a-f]{40}", result["source_sha"])
        or not re.fullmatch(
            r"gcr.io/[a-z0-9-]+/consent-protocol@sha256:[0-9a-f]{64}", result["image"]
        )
        or not re.fullmatch(r"[0-9a-f-]{36}", result["build_id"])
        or not result["runtime_account"]
        or not result["github_run"].isdigit()
    ):
        raise ValueError("Candidate readiness context is invalid")
    document = json.loads(
        (ROOT / "consent-protocol/config/managed-ai-runtime.json").read_text()
    )
    mode = env.get("READINESS_QUALIFICATION_MODE", "full")
    if mode not in {"core", "full"}:
        raise ValueError("Managed readiness qualification mode is invalid")
    if mode == "core":
        result["qualification_mode"] = mode
    result["config_fingerprint"] = fingerprint(document)
    result["legacy_exception"] = (
        env.get("READINESS_LEGACY_EXCEPTION", "false") == "true"
    )
    return result


def run_json(args):
    result = subprocess.run(
        [shutil.which("gcloud") or "gcloud", *args, "--format=json"],
        capture_output=True,
        text=True,
        timeout=300 if args[:3] == ["run", "services", "update"] else 60,
        check=False,
    )
    if result.returncode:
        raise ValueError("Provider execution evidence is unavailable")
    return json.loads(result.stdout)


def payload(entry):
    value = entry.get("jsonPayload")
    if isinstance(value, dict):
        return value
    text = entry.get("textPayload", "")
    marker = "managed_vertex_probe_result "
    if marker in text:
        text = text.split(marker, 1)[1]
    try:
        value = json.loads(text)
    except (ValueError, TypeError):
        return {}
    return value if isinstance(value, dict) else {}


def _valid_scoped_core(core, provider, expected, document, policies):
    """Verify the completed model and policy for each scope in the fleet job."""
    if (
        not isinstance(core, dict)
        or core.get("schema") != "managed_text_probe.v2"
        or core.get("provider") != provider
        or core.get("ready") is not True
        or core.get("config_fingerprint") != expected["config_fingerprint"]
        or not isinstance(core.get("scopes"), dict)
        or set(core["scopes"]) != SCOPES
        or not all(policies.values())
    ):
        return False
    contract = _runtime_contract()
    profile = document["environments"]["uat"]
    for scope, policy in policies.items():
        row = core["scopes"][scope]
        binding_hash = fingerprint(
            {
                "policy": policy,
                "project": profile["project"],
                "locations": profile["text_locations"],
            }
        )
        if row != {
            "ready": True,
            "provider": policy["provider"],
            "model": policy["model"],
            "location": profile["text_locations"][0],
            "policy_generation": contract.text_policy_generation(
                document["private_drive_text_uat"], policy["provider"], policy
            ),
            "binding_fingerprint": binding_hash,
        }:
            return False
    planner = core.get("activity_planner")
    if (
        expected.get("qualification_mode") == "core"
        and "activity_planner" in core
        and planner is None
    ):
        return True
    if not isinstance(planner, dict):
        return False
    manifest = json.loads(
        (ROOT / "consent-protocol/config/readiness-exam-manifest.v1.json").read_text()
    )
    cases = [
        case["input"]["probe_case"]
        for case in manifest["cases"]
        if case["stage"] == "managed_text.activity_planner"
    ]
    rows = planner.get("cases")
    return (
        planner.get("schema") == "drive.activity_planner.probe.v1"
        and planner.get("passed") is True
        and planner.get("provider") == policies["drive_document_requests"]["provider"]
        and planner.get("drive_calls") == 0
        and planner.get("per_item_model_calls") == 0
        and bool(cases)
        and isinstance(rows, list)
        and all(isinstance(row, dict) and row.get("passed") is True for row in rows)
        and [row.get("case") for row in rows] == cases
    )


def valid_core(core, provider, expected, document):
    environment = expected["environment"]
    if environment != "uat":
        if environment not in {"dev", "production"} or provider != "vertex":
            return False
        profile = document["environments"][environment]
        return (
            expected.get("qualification_mode") == "core"
            and isinstance(core, dict)
            and core.get("check") == "managed_vertex_runtime"
            and core.get("core_contract_version") == 2
            and core.get("environment") == environment
            and core.get("provider") == provider
            and core.get("qualification_mode") == "core"
            and core.get("ok") is True
            and core.get("classification") == "dependency_ok"
            and core.get("advisory") is False
            and core.get("core_models_exercised") is True
            and core.get("one_chat_probe_ok") is True
            and core.get("config_hash") == fingerprint(profile)
            and core.get("one_chat_project") == profile["project"]
            and core.get("models") == [profile["text_model"]]
            and core.get("locations") == profile["text_locations"]
        )
    if any(key in document for key in ("drive_text_uat", "one_chat_text_uat")):
        contract = _runtime_contract()
        policies = {
            scope: contract.load_scoped_text_policy(
                scope, environment="uat", document=document
            )
            for scope in SCOPES
        }
        return _valid_scoped_core(core, provider, expected, document, policies)
    if isinstance(core, dict) and core.get("schema") == "azure_managed_text_legacy.v1":
        return (
            expected.get("legacy_exception") is True
            and provider == "azure_openai"
            and core.get("scopes") == 2
            and core.get("http_status") == 200
            and core.get("deployment")
            == document["pwm_research_uat"]["azure"]["primary_deployment"]
        )
    if not isinstance(core, dict) or core.get("schema") != "managed_text_probe.v1":
        return False
    policy = document["private_drive_text_uat"]
    generation = str(
        uuid5(
            UUID(policy["policy_id"]),
            policy["version"] + (":vertex" if provider == "vertex" else ""),
        )
    )
    scopes = core.get("scopes")
    if (
        core.get("provider") != provider
        or core.get("ready") is not True
        or core.get("policy_generation") != generation
        or core.get("config_fingerprint") != expected["config_fingerprint"]
        or not isinstance(scopes, dict)
        or set(scopes) != PROVIDER_SCOPES[provider]
    ):
        return False
    model = (
        document["pwm_research_uat"]["azure"]["primary_deployment"]
        if provider == "azure_openai"
        else document["environments"]["uat"]["text_model"]
    )
    location = (
        ""
        if provider == "azure_openai"
        else document["environments"]["uat"]["text_locations"][0]
    )
    root = document["managed_runtime_uat"]["azure"].get("one_text_root")
    return all(
        isinstance(value, dict)
        and value.get("ready") is True
        and value.get("provider") == provider
        and value.get("model")
        == (
            root["deployment"]
            if provider == "azure_openai"
            and scope == "one_text_chat"
            and root is not None
            else model
        )
        and value.get("location") == location
        for scope, value in scopes.items()
    )


def valid_pwm_proof(proof, document):
    counts = ("production_contracts", "attribution_cases", "confirmed_guidance")
    return (
        isinstance(proof, dict)
        and [proof.get("azure_pwm_" + key) for key in counts] == [4, 8, 2]
        and proof.get("deployment")
        == document["pwm_research_uat"]["azure"]["primary_deployment"]
        and bool(re.fullmatch(r"[0-9a-f]{64}", str(proof.get("policy_sha256", ""))))
    )


def valid_capabilities(proof, provider, expected, document):
    # The runtime contract resolves the selected Azure account; never re-derive it.
    generation = _runtime_contract().load_managed_runtime_policy(
        environment="uat", provider=provider, document=document
    )["generation"]
    return _capability_proof().valid_capabilities(
        proof, provider, expected, document, generation=generation
    )


def collect(provider, expected, step_exit, job):
    result = {
        "schema": "managed_provider_execution.v1",
        "provider": provider,
        "context": expected,
        "step_exit": step_exit,
        "verified": False,
        "core_ready": False,
        "capabilities": {},
        "reason": "not_dispatched",
    }
    if not job:
        return result
    if expected["environment"] != "uat" and provider != "vertex":
        result["reason"] = "provider_not_admitted"
        return result
    prefix = "azure-pwm-" if provider == "azure_openai" else "genai-ready-"
    if job != prefix + expected["build_id"]:
        raise ValueError("Provider job does not match this build")
    common = ["--project=" + expected["project"], "--region=" + expected["region"]]
    executions = run_json(
        ["run", "jobs", "executions", "list", "--job=" + job, "--limit=2", *common]
    )
    if not isinstance(executions, list) or len(executions) != 1:
        result["reason"] = "execution_missing_or_ambiguous"
        return result
    execution = executions[0]["metadata"]["name"].rsplit("/", 1)[-1]
    observed = run_json(["run", "jobs", "executions", "describe", execution, *common])
    template = observed.get("spec", {}).get("template", {}).get("spec", {})
    containers = template.get("containers", [])
    owners = observed.get("metadata", {}).get("ownerReferences", [])
    terminal = [
        c
        for c in observed.get("status", {}).get("conditions", [])
        if c.get("type") == "Completed"
    ]
    environment = (
        {item.get("name"): item.get("value") for item in containers[0].get("env", [])}
        if len(containers) == 1
        else {}
    )
    if (
        len(containers) != 1
        or containers[0].get("image") != expected["image"]
        or containers[0].get("command") != ["python3"]
        or containers[0].get("args")
        != [
            "scripts/verify_azure_pwm_runtime.py"
            if provider == "azure_openai"
            else "scripts/verify_managed_vertex_runtime.py"
        ]
        or template.get("serviceAccountName") != expected["runtime_account"]
        or len(owners) != 1
        or owners[0].get("name") != job
        or environment.get("ENVIRONMENT") != expected["environment"]
        or environment.get("MANAGED_READINESS_MODE", "full")
        != expected.get("qualification_mode", "full")
        or len(terminal) != 1
        or terminal[0].get("status") not in {"True", "False"}
    ):
        result["reason"] = "execution_identity_or_terminal_mismatch"
        return result
    document = json.loads(
        (ROOT / "consent-protocol/config/managed-ai-runtime.json").read_text()
    )
    if provider == "vertex" and (
        environment.get("GENAI_GOOGLE_CLOUD_PROJECT")
        != document["environments"][expected["environment"]]["project"]
        or environment.get("HUSHH_GENAI_AUTH_MODE") != "vertex_adc"
    ):
        result["reason"] = "provider_project_mismatch"
        return result
    if expected["environment"] == "uat" and any(
        environment.get(key) != provider
        for key in ("HUSHH_UAT_MANAGED_AI_PROVIDER", "HUSHH_UAT_MANAGED_TEXT_PROVIDER")
    ):
        result["reason"] = "provider_selection_mismatch"
        return result
    values = []
    query = (
        'resource.type=cloud_run_job AND labels."run.googleapis.com/execution_name"="'
        + execution
        + '" AND (textPayload:managed_vertex_probe_result OR '
        "textPayload:managed_text_provider_probe OR jsonPayload.managed_text_provider_probe:* "
        "OR jsonPayload.azure_pwm_runtime_probe_result:* OR textPayload:azure_pwm_ "
        "OR jsonPayload.azure_pwm_production_contracts:* OR jsonPayload.azure_pwm_probe_failure:* "
        "OR jsonPayload.azure_managed_text_contract:* OR jsonPayload.azure_pwm_runtime_probe_stage:* "
        "OR jsonPayload.managed_capabilities_probe:* OR textPayload:managed_capabilities_probe)"
    )
    for attempt in range(6):
        entries = run_json(
            [
                "logging",
                "read",
                query,
                "--project=" + expected["project"],
                "--freshness=1h",
                "--limit=30",
            ]
        )
        values = [payload(entry) for entry in entries]
        complete = (
            any(value.get("check") == "managed_vertex_runtime" for value in values)
            if provider == "vertex"
            else any(
                value.get("azure_pwm_runtime_probe_result") == "ok" for value in values
            )
            and any("azure_pwm_production_contracts" in value for value in values)
            and (
                any("managed_text_provider_probe" in value for value in values)
                or expected.get("legacy_exception") is True
            )
        )
        terminal_failed = any(
            value.get("azure_pwm_runtime_probe_result") == "failed"
            or value.get("check") == "managed_vertex_runtime"
            and value.get("ok") is False
            for value in values
        )
        complete = (
            terminal_failed
            or complete
            and (
                expected.get("qualification_mode") == "core"
                or provider == "vertex"
                or any("managed_capabilities_probe" in value for value in values)
            )
        )
        if complete:
            break
        if attempt < 5:
            time.sleep(5)
    mode_verdicts = [
        value
        for value in values
        if (
            value.get("check") == "managed_vertex_runtime"
            if provider == "vertex"
            else value.get("azure_pwm_runtime_probe_result") == "ok"
        )
    ]
    if (
        expected.get("qualification_mode") == "core"
        and terminal[0].get("status") == "True"
        and step_exit == 0
        and (
            len(mode_verdicts) != 1
            or mode_verdicts[0].get("qualification_mode") != "core"
        )
    ):
        result["reason"] = "producer_qualification_mode_mismatch"
        return result
    cores = [
        value["managed_text_provider_probe"]
        for value in values
        if isinstance(value.get("managed_text_provider_probe"), dict)
    ]
    if expected["environment"] != "uat":
        cores = mode_verdicts
    document = json.loads(
        (ROOT / "consent-protocol/config/managed-ai-runtime.json").read_text()
    )
    if (
        not cores
        and provider == "azure_openai"
        and expected.get("legacy_exception") is True
    ):
        old = [
            v
            for v in values
            if v.get("azure_managed_text_contract") == "ok" and v.get("scopes") == 2
        ]
        primary = [
            v
            for v in values
            if v.get("azure_pwm_runtime_probe_stage") == "primary_http"
            and v.get("result") == "ok"
            and v.get("http_status") == 200
        ]
        if len(old) == len(primary) == 1:
            cores = [
                {
                    "schema": "azure_managed_text_legacy.v1",
                    "scopes": 2,
                    "http_status": 200,
                    "deployment": primary[0].get("deployment"),
                }
            ]
    result.update(
        verified=True,
        execution=execution,
        job=job,
        execution_image=containers[0]["image"],
        runtime_account=template["serviceAccountName"],
        execution_terminal=terminal[0]["status"],
        reason="core_not_proven",
    )
    capability_proofs = [
        value["managed_capabilities_probe"]
        for value in values
        if isinstance(value.get("managed_capabilities_probe"), dict)
    ]
    if len(capability_proofs) == 1 and valid_capabilities(
        capability_proofs[0], provider, expected, document
    ):
        result["capability_proof"] = capability_proofs[0]
    # A matching execution can fail optional modalities while its core text proof succeeds.
    if len(cores) == 1 and valid_core(cores[0], provider, expected, document):
        result.update(core_ready=True, core=cores[0], reason="core_ready")
    result.update(
        _capability_proof().execution_diagnostics(provider, values),
        **_execution_failure(provider, values),
    )
    if provider == "azure_openai":
        terminals = [
            v.get("azure_pwm_runtime_probe_result")
            for v in values
            if "azure_pwm_runtime_probe_result" in v
        ]
        result["capabilities"] = {
            "pwm_model_contract": terminals == ["ok"] and step_exit == 0
        }
        proofs = [v for v in values if "azure_pwm_production_contracts" in v]
        explicit_failure = any("azure_pwm_probe_failure" in v for v in values) or any(
            v.get("azure_pwm_runtime_probe_result") == "failed"
            and (
                v.get("pwm_trust_failure") is True
                or v.get("error_type")
                in {"ValueError", "ValidationError", "TypeError", "AzurePwmTrustError"}
            )
            for v in values
        )
        proven = (
            terminals == ["ok"]
            and step_exit == 0
            and len(proofs) == 1
            and valid_pwm_proof(proofs[0], document)
        )
        if proven:
            result["pwm_proof"] = proofs[0]
        result["pwm_trust"] = (
            "failed" if explicit_failure else "passed" if proven else "unverified"
        )
        result["capabilities"]["pwm_model_contract"] = proven and not explicit_failure
        # A successful ping cannot erase a later attribution/schema failure.
        result["core_ready"] = result["core_ready"] and proven and not explicit_failure
    return result


def _execution_failure(provider, values):
    if provider != "azure_openai":
        return {}
    failures = [v for v in values if "azure_pwm_runtime_probe_result" in v]
    if (
        len(failures) != 1
        or failures[0].get("azure_pwm_runtime_probe_result") != "failed"
        or failures[0].get("classification")
        not in _capability_proof().CLASSIFICATIONS - {"dependency_ok"}
    ):
        return {}
    classification = failures[0]["classification"]
    # A terminal outage cannot erase a retained hard capability failure.
    if any(
        row.get("classification") in {"candidate_misconfigured", "application_broken"}
        for row in failures[0].get("capability_failures", [])
    ):
        classification = "application_broken"
    return {"failure_classification": classification}


def _execution_bound(value, provider, expected):
    prefix = "azure-pwm-" if provider == "azure_openai" else "genai-ready-"
    return (
        value.get("verified") is True
        and value.get("execution_image") == expected["image"]
        and value.get("runtime_account") == expected["runtime_account"]
        and value.get("job") == prefix + expected["build_id"]
        and str(value.get("execution", "")).startswith(
            prefix + expected["build_id"] + "-"
        )
    )


def evaluate(envelopes, expected, *, document=None):
    document = (
        document
        if document is not None
        else json.loads(
            (ROOT / "consent-protocol/config/managed-ai-runtime.json").read_text()
        )
    )
    accepted = {}
    diagnostics = {}
    trust_failed = False
    alternate_diagnostics = []
    for provider in sorted(PROVIDERS):
        value = envelopes.get(provider)
        valid = (
            isinstance(value, dict)
            and value.get("schema") == "managed_provider_execution.v1"
            and value.get("provider") == provider
            and value.get("context") == expected
        )
        if (
            valid
            and value.get("verified") is True
            and value.get("pwm_trust") == "failed"
        ):
            trust_failed = True
        if valid and value.get("verified") is True:
            alternate_diagnostics.extend(
                name
                for name, classification in value.get(
                    "capability_classifications", {}
                ).items()
                if not name.startswith("one_chat:")
                and classification in {"candidate_misconfigured", "application_broken"}
            )
        bound = valid and _execution_bound(value, provider, expected)
        accepted[provider] = bool(
            bound
            and value.get("core_ready") is True
            and value.get("execution_terminal") == "True"
            and value.get("step_exit") == 0
            and valid_core(value.get("core"), provider, expected, document)
            and (
                expected.get("qualification_mode") == "core"
                or valid_capabilities(
                    value.get("capability_proof"), provider, expected, document
                )
            )
            and (
                provider != "azure_openai"
                or (
                    value.get("pwm_trust") == "passed"
                    and valid_pwm_proof(value.get("pwm_proof"), document)
                )
            )
        )
        diagnostics[provider] = _capability_proof().readiness_diagnostics(
            value, provider=provider, valid=valid, ready=accepted[provider]
        )
        if not bound:
            diagnostics[provider].pop("failure_classification", None)
    configured = configured_provider(document, expected["environment"])
    carrier = qualification_provider(
        document, expected["environment"], expected.get("qualification_mode", "full")
    )
    selected = qualified_selection(
        diagnostics, document, expected, trust_failed=trust_failed
    )
    return {
        "schema": "managed_provider_readiness.v1",
        "ready": selected is not None and not trust_failed,
        "alternate_failures": sorted(alternate_diagnostics),
        "selected_provider": selected,
        **({"core_provider": carrier} if carrier != configured else {}),
        "status": "blocked"
        if selected is None
        else ("healthy" if selected == configured else "degraded_fallback"),
        "pwm_trust": (
            "failed"
            if trust_failed
            else "passed"
            if diagnostics["azure_openai"]["capabilities"].get("pwm_model_contract")
            is True
            else "unverified"
        ),
        "required_scopes": sorted(SCOPES)
        if expected["environment"] == "uat"
        else ["one_text_chat"],
        "qualification_mode": expected.get("qualification_mode", "full"),
        "secondary_diagnostics": "not_run"
        if expected.get("qualification_mode") == "core"
        else "reported",
        "required_capabilities": []
        if expected.get("qualification_mode") == "core"
        else sorted(document["managed_runtime_uat"]["required_capabilities"]),
        "context": expected,
        "providers": diagnostics,
    }


def qualified_provider(providers, configured, *, trust_failed=False):
    """A complete alternate qualifies only a bound primary-provider outage.

    Missing evidence, quality failures and configuration faults never become an
    outage. Both providers retain the same capability inventory and graders.
    """
    if trust_failed:
        return None
    primary = providers.get(configured, {})
    if primary.get("ready") is True:
        return configured
    if (
        configured == "azure_openai"
        and primary.get("failure_classification") == "provider_unavailable"
        and providers.get("vertex", {}).get("ready") is True
    ):
        return "vertex"
    return None


def revision_provider(env, labels):
    """A revision has either a complete qualified override or a pinned image default."""
    text = "HUSHH_UAT_MANAGED_TEXT_PROVIDER"
    ai = "HUSHH_UAT_MANAGED_AI_PROVIDER"
    if text in env or ai in env:
        if env.get(text) not in PROVIDERS or env.get(ai) != env.get(text):
            raise ValueError("Candidate managed provider flags disagree")
        return env[text]
    document = json.loads(
        (ROOT / "consent-protocol/config/managed-ai-runtime.json").read_text()
    )
    configured = configured_provider(document)
    if labels.get("managed-default") != configured:
        raise ValueError("Candidate managed default is absent or stale")
    return configured


def worker_provider(sha, image, run_id, account):
    """Inherit the promoted API's binding; never choose a second worker policy."""
    common = ["--project=hushh-pda-uat", "--region=us-central1"]
    service = run_json(["run", "services", "describe", "consent-protocol", *common])
    traffic = [
        v
        for v in service.get("status", {}).get("traffic", [])
        if v.get("percent", 0) > 0
    ]
    if len(traffic) != 1 or traffic[0].get("percent") != 100:
        raise ValueError("Managed worker binding requires one promoted API revision")
    revision = traffic[0].get("revisionName", "")
    if not re.fullmatch(r"consent-protocol-[a-z0-9-]+", revision):
        raise ValueError("Managed worker API revision is invalid")
    observed = run_json(["run", "revisions", "describe", revision, *common])
    spec = observed.get("spec", {})
    containers = spec.get("containers", [])
    env = (
        {v.get("name"): v.get("value") for v in containers[0].get("env", [])}
        if len(containers) == 1
        else {}
    )
    provider = revision_provider(env, observed.get("metadata", {}).get("labels", {}))
    if (
        observed.get("metadata", {}).get("name") != revision
        or len(containers) != 1
        or containers[0].get("image") != image
        or spec.get("serviceAccountName") != account
        or env.get("HUSHH_DEPLOY_SHA") != sha
        or env.get("HUSHH_DEPLOY_RUN_ID") != run_id
        or env.get("HUSHH_DEPLOY_ENV") != "uat"
        or not any(
            v.get("type") == "Ready" and v.get("status") == "True"
            for v in observed.get("status", {}).get("conditions", [])
        )
    ):
        raise ValueError("Managed worker binding does not match the promoted release")
    return provider


def candidate(service, expected, tag):
    revision = service.get("status", {}).get("latestCreatedRevisionName")
    spec = service.get("spec", {}).get("template", {}).get("spec", {})
    containers = spec.get("containers", [])
    env = (
        {v.get("name"): v.get("value") for v in containers[0].get("env", [])}
        if len(containers) == 1
        else {}
    )
    traffic = service.get("status", {}).get("traffic", [])
    tagged = [v for v in traffic if v.get("tag") == tag]
    if (
        not revision
        or service.get("status", {}).get("latestReadyRevisionName") != revision
        or len(containers) != 1
        or containers[0].get("image") != expected["image"]
        or spec.get("serviceAccountName") != expected["runtime_account"]
        or env.get("HUSHH_DEPLOY_SHA") != expected["source_sha"]
        or env.get("HUSHH_DEPLOY_RUN_ID") != expected["github_run"]
        or env.get("HUSHH_DEPLOY_ENV") != "uat"
        or len(tagged) != 1
        or tagged[0].get("revisionName", revision) != revision
        or any(
            v.get("percent", 0) > 0
            and (v.get("revisionName") == revision or v.get("latestRevision") is True)
            for v in traffic
        )
    ):
        raise ValueError(
            "Managed provider selection requires the exact no-traffic candidate"
        )
    labels = service["spec"]["template"].get("metadata", {}).get("labels", {})
    selected = revision_provider(env, labels)
    return revision, selected


def select(result, expected, folder):
    document = json.loads(
        (ROOT / "consent-protocol/config/managed-ai-runtime.json").read_text()
    )
    configured = configured_provider(document, expected["environment"])
    carrier = qualification_provider(
        document, expected["environment"], expected.get("qualification_mode", "full")
    )
    selected = qualified_selection(
        result.get("providers", {}),
        document,
        expected,
        trust_failed=result.get("pwm_trust") == "failed",
    )
    if (
        result.get("ready") is not True
        or result.get("context") != expected
        or selected is None
        or result.get("selected_provider") != selected
        or result.get("core_provider") != (carrier if carrier != configured else None)
    ):
        raise ValueError("One UAT requires the qualified configured processor")
    service = os.environ["READINESS_SERVICE"]
    tag = os.environ["READINESS_TAG"]
    if (
        expected["project"] != "hushh-pda-uat"
        or expected["region"] != "us-central1"
        or service != "consent-protocol"
        or expected["runtime_account"]
        != "consent-protocol-runtime@hushh-pda-uat.iam.gserviceaccount.com"
        or tag != "account-deletion-" + expected["github_run"]
    ):
        raise ValueError("Managed provider selection is outside UAT authority")
    args = ["--project=" + expected["project"], "--region=" + expected["region"]]
    current = run_json(["run", "services", "describe", service, *args])
    revision, provider = candidate(current, expected, tag)
    selected = result["selected_provider"]
    if provider != selected:
        result["selection"] = {
            "status": "requested",
            "provider": selected,
            "previous_revision": revision,
        }
        write(folder / "result.json", result)
        run_json(
            [
                "run",
                "services",
                "update",
                service,
                *args,
                "--no-traffic",
                "--tag=" + tag,
                "--update-env-vars=HUSHH_UAT_MANAGED_TEXT_PROVIDER="
                + selected
                + ",HUSHH_UAT_MANAGED_AI_PROVIDER="
                + selected,
                "--quiet",
            ]
        )
        current = run_json(["run", "services", "describe", service, *args])
    revision, provider = candidate(current, expected, tag)
    if provider != selected:
        raise ValueError("Candidate did not adopt the verified managed provider")
    result["selection"] = {
        "status": "verified",
        "provider": provider,
        "revision": revision,
        "image": expected["image"],
        "traffic_percent": 0,
    }
    write(folder / "result.json", result)
    print(
        json.dumps(
            {"managed_provider_selection": result["selection"], "context": expected},
            sort_keys=True,
        )
    )


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, sort_keys=True) + "\n")
    temporary.replace(path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "action",
        choices=(
            "record",
            "evaluate",
            "select",
            "worker-provider",
            "configured-provider",
            "qualification-provider",
            "qualification-mode",
        ),
    )
    parser.add_argument("--provider", choices=sorted(PROVIDERS))
    parser.add_argument("--job", default="")
    parser.add_argument("--sha")
    parser.add_argument("--image")
    parser.add_argument("--run-id")
    parser.add_argument("--account")
    args = parser.parse_args()
    if args.action == "qualification-mode":
        print(candidate_qualification_mode())
        return 0
    if args.action in {"configured-provider", "qualification-provider"}:
        document = json.loads(
            (ROOT / "consent-protocol/config/managed-ai-runtime.json").read_text()
        )
        environment = os.getenv("READINESS_ENVIRONMENT", "uat")
        print(
            qualification_provider(
                document, environment, os.getenv("READINESS_QUALIFICATION_MODE", "full")
            )
            if args.action == "qualification-provider"
            else configured_provider(document, environment)
        )
        return 0
    if args.action == "worker-provider":
        print(worker_provider(args.sha, args.image, args.run_id, args.account))
        return 0
    build_id = os.environ["READINESS_BUILD_ID"]
    UUID(build_id)
    folder = Path("/workspace/managed-readiness") / build_id
    if (
        os.environ["READINESS_ENVIRONMENT"] != "uat"
        and os.environ.get("READINESS_QUALIFICATION_MODE", "full") != "core"
    ):
        path = folder / "legacy-vertex.json"
        if args.action == "record":
            if args.provider == "vertex":
                write(
                    path,
                    {
                        "build_id": build_id,
                        "step_exit": int(os.environ["READINESS_STEP_EXIT"]),
                    },
                )
            return 0
        try:
            legacy = json.loads(path.read_text())
        except (OSError, ValueError):
            raise SystemExit(
                "The original Vertex release check is unverified"
            ) from None
        if legacy != {"build_id": build_id, "step_exit": 0}:
            raise SystemExit("The original Vertex release check did not pass")
        return 0
    expected = context(os.environ)
    if args.action == "record":
        code = int(os.environ["READINESS_STEP_EXIT"])
        try:
            value = collect(args.provider, expected, code, args.job)
        except Exception:
            value = {
                "schema": "managed_provider_execution.v1",
                "provider": args.provider,
                "context": expected,
                "step_exit": code,
                "verified": False,
                "core_ready": False,
                "reason": "collection_unavailable",
            }
        write(folder / (args.provider + ".json"), value)
        print(
            json.dumps(
                {
                    "managed_provider_collected": args.provider,
                    "core_ready": value["core_ready"],
                }
            )
        )
        return 0
    envelopes = {}
    for provider in PROVIDERS:
        try:
            envelopes[provider] = json.loads(
                (folder / (provider + ".json")).read_text()
            )
        except (OSError, ValueError):
            pass
    result = evaluate(envelopes, expected)
    write(folder / "result.json", result)
    print(json.dumps({"managed_provider_readiness": result}, sort_keys=True))
    if not result["ready"]:
        raise SystemExit("No usable managed text provider passed readiness")
    if args.action == "select":
        if expected["environment"] != "uat":
            raise SystemExit("Provider selection is only admitted for UAT")
        select(result, expected, folder)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
