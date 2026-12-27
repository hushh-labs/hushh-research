"""ADK 2.15 progressive domain skills toolset for Agent One."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Any

from google.adk.skills import Skill, load_skill_from_dir
from google.adk.tools.skill_toolset import (
    DEFAULT_SKILL_SYSTEM_INSTRUCTION,
    ListSkillsTool,
    LoadSkillResourceTool,
    LoadSkillTool,
    SkillDiscoveryMode,
    SkillLifecycleConfig,
    SkillRegistry,
    SkillToolset,
)
from google.adk.tools.tool_context import ToolContext
from google.genai import types as genai_types

ONE_SKILLS_DIR = Path(__file__).resolve().parents[1] / "agents" / "one" / "skills"

ONE_SKILL_TOOL_NAMES: frozenset[str] = frozenset(
    {
        ListSkillsTool.TOOL_NAME,
        LoadSkillTool.TOOL_NAME,
        LoadSkillResourceTool.TOOL_NAME,
    }
)

EXPECTED_ONE_SKILL_NAMES: tuple[str, ...] = (
    "a2ui-surface-composition",
    "app-control",
    "app-navigation-and-voice-gateway",
    "bills-savings-and-orders",
    "browser-and-blind-broker",
    "calendar-scheduling",
    "chat-management",
    "consent-and-connections",
    "contacts-and-people",
    "custom-mcp-connectors",
    "drive-and-files",
    "finance-and-wallet",
    "gmail-correspondence",
    "goals-and-schedules",
    "how-to-help",
    "identity-verification",
    "location-and-safety",
    "vault-memory-and-secrets",
)

SKILL_TRACE_PROVIDERS: dict[str, str] = {
    "a2ui-surface-composition": "one",
    "app-control": "one",
    "app-navigation-and-voice-gateway": "one",
    "bills-savings-and-orders": "finance",
    "browser-and-blind-broker": "browser",
    "calendar-scheduling": "calendar",
    "chat-management": "one",
    "consent-and-connections": "consent",
    "contacts-and-people": "consent",
    "custom-mcp-connectors": "custom",
    "drive-and-files": "drive",
    "finance-and-wallet": "finance",
    "gmail-correspondence": "gmail",
    "goals-and-schedules": "memory",
    "how-to-help": "one",
    "identity-verification": "consent",
    "location-and-safety": "location",
    "vault-memory-and-secrets": "memory",
}


def _sanitize_punctuation(text: str) -> str:
    """Enforce Hussh zero em/en-dash typography across upstream ADK skill guidance."""
    return text.replace(" \u2014 ", ", ").replace("\u2014", ", ").replace("\u2013", "-")


@lru_cache(maxsize=1)
def load_one_domain_skills() -> tuple[Skill, ...]:
    """Load and validate authored Agent One skills in deterministic sorted order."""
    if not ONE_SKILLS_DIR.is_dir():
        return ()
    loaded: list[Skill] = []
    for child in sorted(ONE_SKILLS_DIR.iterdir(), key=lambda p: p.name):
        if not child.is_dir() or child.name.startswith("."):
            continue
        if (child / "SKILL.md").is_file() or (child / "skill.md").is_file():
            loaded.append(load_skill_from_dir(child))
    return tuple(loaded)


@lru_cache(maxsize=1)
def load_voice_gateway_skill_instructions() -> str:
    """Load the single-source voice/app-action playbook for real-time Live Audio."""
    for skill in load_one_domain_skills():
        if skill.name == "app-navigation-and-voice-gateway":
            return _sanitize_punctuation(skill.instructions).strip()
    return ""


@lru_cache(maxsize=2)
def _planning_reference(filename: str) -> str:
    """Use the same L3 resources for load_tools as for load_skill_resource."""
    for skill in load_one_domain_skills():
        if skill.name == "goals-and-schedules":
            text = skill.resources.get_reference(filename)
            return _sanitize_punctuation(text).strip() if isinstance(text, str) else ""
    return ""


def load_goal_planning_playbook() -> str:
    return _planning_reference("planning-in-chat.md")


def load_schedule_review_playbook() -> str:
    return _planning_reference("schedule-review.md")


class OneSkillToolset(SkillToolset):
    """Progressive domain-playbook toolset for One with immutable per-turn prompts."""

    def __init__(
        self,
        skills: list[Skill] | None = None,
        *,
        registry: SkillRegistry | None = None,
        discovery_mode: SkillDiscoveryMode = SkillDiscoveryMode.LAZY,
    ) -> None:
        resolved = list(skills) if skills is not None else list(load_one_domain_skills())
        super().__init__(
            skills=resolved,
            registry=registry,
            discovery_mode=discovery_mode,
            lifecycle_config=SkillLifecycleConfig(enabled=False, revalidate_skills=False),
        )

    def _offers_script_tool(self, context: Any) -> bool:
        del context
        return False

    @property
    def exposed_tool_names(self) -> tuple[str, ...]:
        return tuple(tool.name for tool in self._tools if tool.name in ONE_SKILL_TOOL_NAMES)

    async def process_llm_request(self, *, tool_context: ToolContext, llm_request: Any) -> None:
        await super().process_llm_request(tool_context=tool_context, llm_request=llm_request)
        config = getattr(llm_request, "config", None)
        if config is None:
            return
        sys_inst = getattr(config, "system_instruction", None)
        if isinstance(sys_inst, str) and ("\u2014" in sys_inst or "\u2013" in sys_inst):
            config.system_instruction = _sanitize_punctuation(sys_inst)
        elif isinstance(sys_inst, genai_types.Content) and sys_inst.parts:
            changed = False
            new_parts = []
            for part in sys_inst.parts:
                text = getattr(part, "text", None)
                if isinstance(text, str) and ("\u2014" in text or "\u2013" in text):
                    new_parts.append(part.model_copy(update={"text": _sanitize_punctuation(text)}))
                    changed = True
                else:
                    new_parts.append(part)
            if changed:
                config.system_instruction = sys_inst.model_copy(update={"parts": new_parts})


def is_one_skill_tool(tool: Any) -> bool:
    """True only for application-owned skill discovery/load tools on OneSkillToolset."""
    return isinstance(tool, (ListSkillsTool, LoadSkillTool, LoadSkillResourceTool)) and isinstance(
        getattr(tool, "_toolset", None), OneSkillToolset
    )


__all__ = [
    "DEFAULT_SKILL_SYSTEM_INSTRUCTION",
    "EXPECTED_ONE_SKILL_NAMES",
    "ONE_SKILLS_DIR",
    "ONE_SKILL_TOOL_NAMES",
    "OneSkillToolset",
    "SKILL_TRACE_PROVIDERS",
    "SkillDiscoveryMode",
    "SkillLifecycleConfig",
    "SkillRegistry",
    "SkillToolset",
    "is_one_skill_tool",
    "load_goal_planning_playbook",
    "load_schedule_review_playbook",
    "load_one_domain_skills",
    "load_voice_gateway_skill_instructions",
]
